// A fresh local-only database for destructive integration fixtures. Never uses DATABASE_URL.
import { mkdtempSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import net from 'node:net';

const cwd = dirname(dirname(fileURLToPath(import.meta.url)));
const cluster = mkdtempSync(join(tmpdir(), 'bago-integration-'));
const data = join(cluster, 'data');
const socket = net.createServer();
await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const db = 'bago_integration_test';
const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: userInfo().username, PGDATABASE: db };
function run(command, args, extra = {}) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', ...extra });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}
let started = false;
try {
  run('initdb', ['-D', data, '-A', 'trust', '--no-locale', '-E', 'UTF8']);
  run('pg_ctl', ['-D', data, '-l', join(cluster, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${cluster}`, '-w', 'start']);
  started = true;
  run('createdb', [db]);
  run('psql', ['-v', 'ON_ERROR_STOP=1', '-c', 'CREATE ROLE anon; CREATE ROLE authenticated;']);
  for (const file of [
    'tests/fixtures/bago2_stub_schema.sql',
    'migrations/20261128_bago2_foundations.sql',
    'migrations/20261129_checkout_funding.sql',
    'migrations/20261129_reward_email_outbox.sql',
    'migrations/20261129_operational_incidents.sql',
    'migrations/20261130_local_trips_live_tracking.sql',
    'migrations/20261130_referral_activity_requirement.sql',
    'migrations/20261201_rewards_multi_currency.sql',
    'migrations/20261202_enable_local_trip_posting.sql',
    'migrations/20261202_rewards_campaign_limits.sql',
    'migrations/20261202_z_reward_email_html.sql',
  ]) run('psql', ['-v', 'ON_ERROR_STOP=1', '-f', file]);
  // Suites truncate shared fixtures, so they must not run concurrently.
  run('npm', ['test', '--', '--no-file-parallelism'], { env: { ...env,
    BAGO_TEST_PG_URL: `postgresql://${encodeURIComponent(env.PGUSER)}@127.0.0.1:${port}/${db}`,
  } });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (started) {
    const result = spawnSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'], { cwd, env, stdio: 'inherit' });
    if (result.status !== 0) process.exitCode = 1;
  }
  console.log(`Disposable database files and logs: ${cluster}`);
}
