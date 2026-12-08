#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const acceptIndex = args.indexOf('--accept-regression');
const reasonIndex = args.indexOf('--reason');
const env = { ...process.env };
if (acceptIndex >= 0) {
  const metric = args[acceptIndex + 1];
  const reason = reasonIndex >= 0 ? args[reasonIndex + 1] : undefined;
  if (!metric || metric.startsWith('--') || !reason?.trim()) {
    console.error('用法：node scripts/perf-envelope.mjs --accept-regression <metric> --reason <理由>');
    process.exit(2);
  }
  env.CS_ENVELOPE_ACCEPT_METRIC = metric;
  env.CS_ENVELOPE_ACCEPT_REASON = reason;
}
const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'test/perf/envelope.test.ts'], {
  cwd: process.cwd(),
  env,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
