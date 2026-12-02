import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileSync, readFileSync } = vi.hoisted(() => ({
  execFileSync: vi.fn<(command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => string>(),
  readFileSync: vi.fn<(path: string) => string>(),
}));
vi.mock('node:child_process', () => ({ execFileSync }));
vi.mock('node:fs', () => ({ readFileSync }));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }));

const commit = 'a'.repeat(40);
const accountId = 'b'.repeat(32);
const fixtureToken = 'fixture-api-token';
const settingsUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/quantdata/settings`;
const healthUrl = 'https://quantdata.mcgeelee.com/healthz';
const originalArgv = process.argv;
const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
const readSettings = (value: unknown) => Response.json({ success: true, result: { observability: { redact_query_string: value } } });

function importedRelease(...args: string[]) {
  process.argv = [...originalArgv.slice(0, 2), ...args];
  return import('../scripts/deploy-worker');
}

describe('QuantData release redaction verification', () => {
  let steps: string[];
  let secondVersion: string;

  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubEnv('WORKERS_CI_COMMIT_SHA', commit);
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', accountId);
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    steps = [];
    secondVersion = 'version';
    let statusReads = 0;

    readFileSync.mockImplementation((path) => path.endsWith('.wrangler/deploy/config.json')
      ? JSON.stringify({ configPath: 'built.json' })
      : JSON.stringify({ name: 'quantdata', observability: { redact_query_string: true } }));
    execFileSync.mockImplementation((command, args) => {
      if (command === 'git') return args[0] === 'rev-parse' ? commit : '';
      const [, subcommand] = args;
      steps.push(subcommand);
      if (subcommand === 'auth') return JSON.stringify({ type: 'api_token', token: fixtureToken });
      if (subcommand === 'deployments') {
        const version_id = statusReads++ === 0 ? 'version' : secondVersion;
        return JSON.stringify({ id: 'deployment', versions: [{ version_id, percentage: 100 }] });
      }
      if (subcommand === 'deploy') return '';
      throw new Error('Unexpected release command');
    });
    fetch.mockImplementation(async (url, options) => {
      const headers = new Headers(options.headers);
      if (url === settingsUrl) {
        steps.push('settings');
        expect(headers.get('authorization')).toBe(`Bearer ${fixtureToken}`);
        expect(options.redirect).toBe('manual');
        return readSettings(true);
      }
      expect(url).toBe(healthUrl);
      expect(headers.has('authorization')).toBe(false);
      steps.push('health');
      return Response.json({ status: 'ok', service: 'quant-data', deployment: { id: 'version', tag: commit } });
    });
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('provides a read-only mode for checking hosted build credentials', async () => {
    await importedRelease('--verify-redaction');
    expect(steps).toEqual(['auth', 'settings']);
    expect(console.log).toHaveBeenCalledWith('{"worker":"quantdata","redactQueryString":true}');
  });

  it('keeps dry runs independent of Cloudflare credentials and the settings API', async () => {
    await importedRelease('--dry-run');
    expect(steps).toEqual(['deploy']);
    expect(execFileSync).toHaveBeenLastCalledWith(expect.any(String), expect.arrayContaining(['--dry-run']), expect.anything());
    expect(fetch).not.toHaveBeenCalled();
  });

  it('can correct prior drift and verifies redaction between two checks of the active version', async () => {
    fetch.mockImplementationOnce(async () => {
      steps.push('settings');
      return readSettings(false);
    });
    await importedRelease();
    expect(steps).toEqual(['auth', 'settings', 'deploy', 'deployments', 'health', 'auth', 'settings', 'deployments']);
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({
      worker: 'quantdata', gitSha: commit, deploymentId: 'deployment', versionId: 'version', health: 'ok', redactQueryString: true,
    }));
  });

  it.each([302, 403])('rejects HTTP %s before upload without exposing the API response', async (status) => {
    fetch.mockResolvedValueOnce(new Response(fixtureToken, { status, headers: { location: 'https://other.example/' } }));
    await expect(importedRelease()).rejects.toThrow(`Cloudflare Worker settings request failed (HTTP ${status}).`);
    expect(steps).toEqual(['auth']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(console.log).not.toHaveBeenCalled();
  });

  it.each([undefined, 'true'])('rejects a non-boolean value (%s) before upload', async (value) => {
    fetch.mockResolvedValueOnce(readSettings(value));
    await expect(importedRelease()).rejects.toThrow('Cloudflare did not return a boolean');
    expect(steps).toEqual(['auth']);
  });

  it('sanitizes credential retrieval failures before making a network request', async () => {
    execFileSync.mockReturnValueOnce(commit).mockReturnValueOnce('').mockReturnValueOnce(fixtureToken);
    await expect(importedRelease()).rejects.toThrow('Could not read the existing Wrangler identity');
    expect(fetch).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('retries a temporary Cloudflare API failure', async () => {
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await importedRelease('--verify-redaction');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(console.log).toHaveBeenCalledWith('{"worker":"quantdata","redactQueryString":true}');
  });

  it('fails after a bounded number of reads if live redaction stays false', async () => {
    fetch.mockResolvedValueOnce(readSettings(true));
    fetch.mockResolvedValueOnce(Response.json({ status: 'ok', service: 'quant-data', deployment: { id: 'version', tag: commit } }));
    fetch.mockImplementation(async () => readSettings(false));
    await expect(importedRelease()).rejects.toThrow('Live observability.redact_query_string is false.');
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('rejects success if the active version changes during verification', async () => {
    secondVersion = 'different-version';
    await expect(importedRelease()).rejects.toThrow('The active Worker deployment changed during verification.');
    expect(console.log).not.toHaveBeenCalled();
  });
});
