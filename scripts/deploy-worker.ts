import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

type Deployment = {
  id: string;
  versions: Array<{ version_id: string; percentage: number }>;
};
type Health = {
  status?: string;
  service?: string;
  deployment?: { id: string; tag: string };
};
type WorkerConfig = {
  name: string;
  account_id?: string;
  observability?: { redact_query_string?: boolean };
};
type Settings = {
  success?: boolean;
  result?: { observability?: { redact_query_string?: boolean } };
};

const worker = 'quantdata';
const healthUrl = 'https://quantdata.mcgeelee.com/healthz';
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const revision = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const dryRun = args.length === 1 && args[0] === '--dry-run';
const verifyOnly = args.length === 1 && args[0] === '--verify-redaction';
if (args.length && !dryRun && !verifyOnly) throw new Error('Use --dry-run or --verify-redaction as the sole optional argument.');
if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Expected a full Git commit SHA.');
if (process.env.WORKERS_CI_COMMIT_SHA && process.env.WORKERS_CI_COMMIT_SHA !== revision) {
  throw new Error('Workers Builds commit and checked-out Git commit differ.');
}
if (!dryRun && !verifyOnly && execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) {
  throw new Error('Commit or stash working-tree changes before publishing a Git-tagged release.');
}

const redirectFile = '.wrangler/deploy/config.json';
const redirect = JSON.parse(readFileSync(redirectFile, 'utf8')) as { configPath: string };
const builtConfig = JSON.parse(readFileSync(resolve(dirname(redirectFile), redirect.configPath), 'utf8')) as WorkerConfig;
if (builtConfig.name !== worker || builtConfig.observability?.redact_query_string !== true) {
  throw new Error('The built QuantData Worker configuration must enable query-string redaction.');
}

function wranglerJson<T>(args: string[], failure: string, env = process.env): T {
  try {
    return JSON.parse(execFileSync(process.execPath, [wrangler, ...args], {
      encoding: 'utf8',
      env: { ...env, WRANGLER_SEND_METRICS: 'false' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    })) as T;
  } catch {
    // Both subprocess output and parse errors can contain credentials.
    throw new Error(failure);
  }
}

function resolveAccountId(config: WorkerConfig): string {
  let accountId = config.account_id || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
  if (!accountId) {
    const identity = wranglerJson<{ accounts?: Array<{ id: string }> }>(
      ['whoami', '--json'], 'Could not resolve the Cloudflare account from the existing Wrangler identity.',
    );
    if (identity?.accounts?.length === 1) accountId = identity.accounts[0]?.id;
  }
  if (!accountId || !/^[0-9a-f]{32}$/.test(accountId)) {
    throw new Error('Expected one valid Cloudflare account. Set CLOUDFLARE_ACCOUNT_ID when the Wrangler identity has multiple accounts.');
  }
  return accountId;
}

async function readRedaction(accountId: string, requireEnabled: boolean): Promise<boolean> {
  const credentials = wranglerJson<{ type?: string; token?: string }>(
    ['auth', 'token', '--json'], 'Could not read the existing Wrangler identity for the Cloudflare settings check.',
  );
  if (
    (credentials?.type !== 'api_token' && credentials?.type !== 'oauth') ||
    typeof credentials.token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(credentials.token)
  ) {
    throw new Error('The Cloudflare settings check requires an existing Wrangler API token or OAuth identity.');
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${worker}/settings`;
  let failure = 'Could not reach the Cloudflare Worker settings API.';
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(url, {
      headers: { accept: 'application/json', authorization: `Bearer ${credentials.token}` },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined);
    if (response?.ok) {
      const settings = await response.json<Settings>().catch(() => undefined);
      const value = settings?.result?.observability?.redact_query_string;
      if (settings?.success !== true || typeof value !== 'boolean') {
        throw new Error('Cloudflare did not return a boolean observability.redact_query_string setting.');
      }
      if (value || !requireEnabled) return value;
      failure = 'Live observability.redact_query_string is false.';
    } else if (response) {
      failure = `Cloudflare Worker settings request failed (HTTP ${response.status}).`;
      if (response.status !== 429 && response.status < 500) throw new Error(failure);
    } else {
      failure = 'Could not reach the Cloudflare Worker settings API.';
    }
    if (attempt < 3) await delay(1_500);
  }
  throw new Error(failure);
}

function activeDeployment(env: NodeJS.ProcessEnv) {
  const status = wranglerJson<Deployment>(
    ['deployments', 'status', '--name', worker, '--json'], 'Could not read the active Cloudflare Worker deployment.', env,
  );
  const [active] = status.versions ?? [];
  if (!status.id || status.versions?.length !== 1 || active.percentage !== 100 || !active.version_id) {
    throw new Error('Expected one active Worker version at 100% traffic after deploy.');
  }
  return { deploymentId: status.id, versionId: active.version_id };
}

async function verifyHealth(versionId: string) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await fetch(healthUrl, {
        headers: { accept: 'application/json', 'user-agent': 'Worker-Release-Verification/1.0' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      const health = response.ok ? await response.json<Health>() : null;
      if (
        health?.status === 'ok' &&
        health.service === 'quant-data' &&
        health.deployment?.id === versionId &&
        health.deployment.tag === revision
      ) return;
    } catch {
      // The custom domain can take a short time to serve the new deployment.
    }
    if (attempt < 11) await delay(2000);
  }
  throw new Error(`Health check did not confirm Git ${revision} on active Worker version ${versionId}.`);
}

const deploymentArgs = ['deploy', '--tag', revision, '--message', `Git commit ${revision}`];
if (dryRun) {
  execFileSync(process.execPath, [wrangler, ...deploymentArgs, '--dry-run'], { stdio: 'inherit' });
} else {
  const accountId = resolveAccountId(builtConfig);
  if (verifyOnly) {
    const redactQueryString = await readRedaction(accountId, true);
    console.log(JSON.stringify({ worker, redactQueryString }));
  } else {
    await readRedaction(accountId, false);
    console.info('Cloudflare Worker settings API read succeeded before upload.');
    const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId };
    execFileSync(process.execPath, [wrangler, ...deploymentArgs], { stdio: 'inherit', env });

    const active = activeDeployment(env);
    await verifyHealth(active.versionId);
    const redactQueryString = await readRedaction(accountId, true);
    const confirmed = activeDeployment(env);
    if (active.deploymentId !== confirmed.deploymentId || active.versionId !== confirmed.versionId) {
      throw new Error('The active Worker deployment changed during verification.');
    }
    console.log(JSON.stringify({ worker, gitSha: revision, ...active, health: 'ok', redactQueryString }));
  }
}
