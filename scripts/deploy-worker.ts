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

const worker = 'quantdata';
const healthUrl = 'https://quantdata.mcgeelee.com/healthz';
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const revision = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const dryRun = args.length === 1 && args[0] === '--dry-run';
if (args.length && !dryRun) throw new Error('This command releases the configured production Worker. The optional argument is --dry-run.');
if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Expected a full Git commit SHA.');
if (process.env.WORKERS_CI_COMMIT_SHA && process.env.WORKERS_CI_COMMIT_SHA !== revision) {
  throw new Error('Workers Builds commit and checked-out Git commit differ.');
}
if (!dryRun && execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) {
  throw new Error('Commit or stash working-tree changes before publishing a Git-tagged release.');
}

const redirectFile = '.wrangler/deploy/config.json';
const redirect = JSON.parse(readFileSync(redirectFile, 'utf8')) as { configPath: string };
const builtConfig = JSON.parse(readFileSync(resolve(dirname(redirectFile), redirect.configPath), 'utf8')) as {
  name: string;
  observability?: { redact_query_string?: boolean };
};
if (builtConfig.name !== worker || builtConfig.observability?.redact_query_string !== true) {
  throw new Error('The built QuantData Worker configuration must enable query-string redaction.');
}

const deploymentArgs = ['deploy', '--tag', revision, '--message', `Git commit ${revision}`];
if (dryRun) deploymentArgs.push('--dry-run');
execFileSync(process.execPath, [wrangler, ...deploymentArgs], { stdio: 'inherit' });

if (!dryRun) {
  const status = JSON.parse(execFileSync(process.execPath, [wrangler, 'deployments', 'status', '--name', worker, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })) as Deployment;
  const [active] = status.versions ?? [];
  if (status.versions?.length !== 1 || active.percentage !== 100 || !active.version_id) {
    throw new Error('Expected one active Worker version at 100% traffic after deploy.');
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await fetch(healthUrl, {
        headers: { accept: 'application/json', 'user-agent': 'Worker-Release-Verification/1.0' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      const health = response.ok ? await response.json<Health>() : null;
      if (
        health?.status === 'ok' &&
        health.service === 'quant-data' &&
        health.deployment?.id === active.version_id &&
        health.deployment.tag === revision
      ) {
        console.log(JSON.stringify({ worker, gitSha: revision, versionId: active.version_id, deploymentId: status.id, health: 'ok' }));
        process.exit(0);
      }
    } catch {
      // The custom domain can take a short time to serve the new deployment.
    }
    if (attempt < 11) await delay(2000);
  }
  throw new Error(`Health check did not confirm Git ${revision} on active Worker version ${active.version_id}.`);
}
