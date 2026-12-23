#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseFiniteIntegerOption, parseJsonArgument, positionalArgs, ROOT } from './common.mjs';
import { act, callApi, createUidRegistry, findInSnapshot, layoutLint, snapshot, withCdp } from './cdp.mjs';
import { mobileDown, mobileUp } from './mobile.mjs';
import { downProfile, ensureSyntheticProfile, harnessRequest, profileDoctor, profilePaths, readLiveInstance, restartProfile, settleSession, upProfile } from './profile.mjs';
import { beginRun, finishRun, recordAction, recordArtifact, recordFailureArtifact } from './recorder.mjs';

function option(name, fallback) {
  const exact = process.argv.indexOf(name);
  if (exact >= 0) return process.argv[exact + 1] ?? fallback;
  const prefix = process.argv.find((arg) => arg.startsWith(`${name}=`));
  return prefix ? prefix.slice(name.length + 1) : fallback;
}

function has(flag) {
  return process.argv.includes(flag);
}

function integerOption(name, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  const raw = option(name, fallback);
  return parseFiniteIntegerOption(raw, name, { min, max });
}

async function liveInstance(paths) {
  const instance = await readLiveInstance(paths, { rendererReady: true });
  if (!instance) throw new Error(`Harness ${paths.profile} is not running; execute up first`);
  return instance;
}

async function execute(paths, action, task, { newRun = false } = {}) {
  const instance = await liveInstance(paths);
  const run = await beginRun(paths, instance, action, { newRun });
  try {
    const result = await recordAction(run, action, (errors) => task(errors, run));
    if (!result.ok) {
      await finishRun(run, false);
      throw new Error(`Harness action ${action} failed: ${(result.reasons ?? []).join(', ') || 'unknown failure'}`);
    }
    await finishRun(run, true);
    return result.value;
  } catch (error) {
    await finishRun(run, false).catch(() => undefined);
    throw error;
  }
}

async function executeCdp(paths, action, task) {
  return execute(paths, action, async (errors, run) => {
    try {
      const { value, errors: cdpErrors } = await withCdp(await liveInstance(paths), async (page, cdp) => {
        try {
          return await task(page, cdp, run);
        } catch (error) {
          await recordFailureArtifact(run, page, action, { action }).catch(() => undefined);
          throw error;
        }
      });
      errors.push(...cdpErrors);
      return value;
    } catch (error) {
      errors.push(...(error.harnessErrors ?? []));
      throw error;
    }
  });
}

function print(value, asJson = false) {
  if (asJson || typeof value !== 'string') console.log(JSON.stringify(value, null, 2));
  else console.log(value);
}

async function main() {
  const [, , command, ...args] = process.argv;
  const paths = profilePaths(option('--profile', 'default'));
  if (!command || command === 'help' || command === '--help') {
    console.log(`CyberSlots Dev Harness\n\nprofile init|up|down|restart|doctor\napi <method> [jsonArgs]\nsnap|find|act|layout|screenshot|settle|benchmark|state|events|logs|run\nOptions: --profile <name> --fresh --live --with-remote --with-mobile --pair --out <file> --json`);
    return;
  }
  if (command === 'profile') {
    const sub = positionalArgs(args)[0];
    if (sub === 'init') {
      await ensureSyntheticProfile(paths);
      print({ ok: true, profileDir: paths.profileDir, sandbox: paths.demoRepo });
      return;
    }
    throw new Error(`Unknown profile command: ${sub}`);
  }
  if (command === 'up') {
    const instance = await upProfile(paths, { fresh: has('--fresh'), live: has('--live'), withRemote: has('--with-remote') });
    const attachedExisting = instance.started === false;
    try {
      if (has('--pair') && instance.withRemote !== true) {
        throw new Error('Mobile pairing requires a desktop Harness started with --with-remote');
      }
      await execute(paths, 'up', async () => ({ attached: true, bootId: instance.bootId }));
      const mobile = has('--with-mobile') ? await mobileUp({ profile: paths.profile, pair: has('--pair') }) : undefined;
      print({ ok: true, bootId: instance.bootId, harnessPort: instance.harnessPort, cdpPort: instance.cdpPort, profileDir: paths.profileDir, ...(mobile ? { mobile } : {}) });
    } catch (error) {
      if (attachedExisting) throw error;
      const cleanupErrors = [];
      await mobileDown({ profile: paths.profile }).catch((cleanupError) => cleanupErrors.push(cleanupError));
      await downProfile(paths).catch((cleanupError) => cleanupErrors.push(cleanupError));
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Harness up and rollback failed');
      throw error;
    }
    return;
  }
  if (command === 'mobile') {
    const sub = positionalArgs(args)[0] ?? 'up';
    if (sub === 'up') print(await mobileUp({ profile: paths.profile, pair: has('--pair') }), true);
    else if (sub === 'down') print(await mobileDown({ profile: paths.profile }), true);
    else throw new Error(`Unknown mobile command: ${sub}`);
    return;
  }
  if (command === 'down') {
    const errors = [];
    const mobileResult = await mobileDown({ profile: paths.profile }).catch((error) => {
      errors.push(error);
      return undefined;
    });
    const running = await readLiveInstance(paths).catch(() => undefined);
    if (running) {
      await harnessRequest(running, 'POST', '/logs/flush', {}, 5000).catch(() => undefined);
    }
    await downProfile(paths).catch((error) => errors.push(error));
    if (errors.length > 0) throw new AggregateError(errors, 'Harness cleanup failed');
    print({ ok: true, ...(mobileResult ? { mobile: mobileResult } : {}) });
    return;
  }
  if (command === 'restart') {
    const instance = await restartProfile(paths, { live: has('--live'), withRemote: has('--with-remote') });
    await execute(paths, 'restart', async () => ({ restarted: true, bootId: instance.bootId }));
    print({ ok: true, bootId: instance.bootId });
    return;
  }
  if (command === 'doctor') {
    print(await profileDoctor(paths), true);
    return;
  }
  if (command === 'mcp') {
    process.env.CS_HARNESS_PROFILE = paths.profile;
    await import('./mcp.mjs');
    return;
  }
  if (command === 'api') {
    const [method] = args;
    if (!method) throw new Error('api requires a method name');
    const rawArgs = positionalArgs(args.slice(1))[0];
    const apiArgs = parseJsonArgument(rawArgs, []);
    if (!Array.isArray(apiArgs)) throw new Error('api arguments must be a JSON array');
    const result = await executeCdp(paths, `api:${method}`, (page) => callApi(page, method, apiArgs));
    print(result, has('--json') || typeof result !== 'string');
    return;
  }
  if (command === 'snap') {
    const rawUid = option('--uid');
    const targetUid = rawUid === undefined ? undefined : parseFiniteIntegerOption(rawUid, '--uid', { min: 1 });
    const maxChars = integerOption('--max-chars', { min: 1, max: 1_000_000, fallback: '16000' });
    const result = await executeCdp(paths, 'snap', async (page) => {
      const registry = await createUidRegistry();
      return snapshot(page, registry, { targetUid, maxChars });
    });
    print(has('--json') ? result : result.text, has('--json'));
    return;
  }
  if (command === 'find') {
    const query = positionalArgs(args).join(' ');
    const maxChars = integerOption('--max-chars', { min: 1, max: 1_000_000, fallback: '8000' });
    const result = await executeCdp(paths, 'find', async (page) => findInSnapshot(page, await createUidRegistry(), query, { regex: has('--regex'), maxChars }));
    print(has('--json') ? result : result.text, has('--json'));
    return;
  }
  if (command === 'act') {
    const [action, ...actionArgs] = positionalArgs(args);
    const result = await executeCdp(paths, `act:${action}`, async (page) => {
      const registry = await createUidRegistry();
      const current = await snapshot(page, registry);
      return act(page, registry, current.backendByKey, action, actionArgs);
    });
    print(result, true);
    return;
  }
  if (command === 'layout') {
    const result = await executeCdp(paths, 'layout', (page) => layoutLint(page, option('--selector')));
    print(result, true);
    if (result.blind) process.exitCode = 3;
    else if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'screenshot') {
    const file = await executeCdp(paths, 'screenshot', async (page, _cdp, run) => {
      const { screenshot } = await import('./cdp.mjs');
      const out = option('--out', join(run.dir, 'artifacts', `visual-${Date.now()}.png`));
      await screenshot(page, out);
      return recordArtifact(run, page, 'screenshot', { file: out, action: 'screenshot' });
    });
    print({ ok: true, file }, true);
    return;
  }
  if (command === 'settle') {
    const [sessionId] = positionalArgs(args);
    if (!sessionId) throw new Error('settle requires a sessionId');
    const rawTurn = option('--turn');
    const turnId = rawTurn === undefined ? undefined : parseFiniteIntegerOption(rawTurn, '--turn', { min: 1 });
    const timeoutMs = integerOption('--timeout', { min: 0, max: 120_000, fallback: '30000' });
    const result = await execute(paths, 'settle', async () => settleSession(await liveInstance(paths), { sessionId, turnId, timeoutMs }));
    print(result, true);
    if (!result.settled) process.exitCode = 2;
    return;
  }
  if (command === 'state') {
    print(await execute(paths, 'state', async () => harnessRequest(await liveInstance(paths), 'GET', '/state')), true);
    return;
  }
  if (command === 'events') {
    const since = option('--since', args[0]);
    print(await execute(paths, 'events', async () => harnessRequest(await liveInstance(paths), 'GET', `/events/ring${since ? `?since=${encodeURIComponent(since)}` : ''}`)), true);
    return;
  }
  if (command === 'logs') {
    print(await execute(paths, 'logs:flush', async () => harnessRequest(await liveInstance(paths), 'POST', '/logs/flush', {})), true);
    return;
  }
  if (command === 'benchmark') {
    const rawCount = positionalArgs(args)[0] ?? option('--count', '100');
    const count = parseFiniteIntegerOption(rawCount, 'benchmark --count', { min: 1, max: 1000 });
    const result = await executeCdp(paths, 'benchmark', async (page) => {
      let last;
      for (let index = 0; index < count; index += 1) {
        last = await callApi(page, 'sessionList');
        if (!Array.isArray(last)) throw new Error(`sessionList returned ${typeof last} at call ${index}`);
      }
      const perf = await harnessRequest(await liveInstance(paths), 'POST', '/logs/flush', {});
      return { count, errors: 0, lastCount: last.length, ipc: perf.ipc };
    });
    print(result, true);
    return;
  }
  if (command === 'run' && has('--changed')) {
    const result = spawnSync(process.execPath, ['scripts/run-seam-tests.mjs', '--e2e'], { cwd: ROOT, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`Changed E2E selection failed with exit ${result.status ?? 1}`);
    return;
  }
  if (command === 'run') {
    const scenario = positionalArgs(args)[0];
    if (!scenario) throw new Error('run requires a scenario module path');
    const module = await import(pathToFileURL(resolve(ROOT, scenario)).href);
    const scenarioFn = module.default;
    if (typeof scenarioFn !== 'function') throw new Error('Scenario must export a default async function');
    const result = await execute(paths, `scenario:${scenario}`, async (errors) => scenarioFn({
      paths,
      instance: await liveInstance(paths),
      errors,
      withCdp,
      callApi,
      snapshot,
      createUidRegistry,
      act,
      harnessRequest,
      execute,
      executeCdp,
    }));
    print(result ?? { ok: true }, true);
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`[harness] ${error?.message ?? error}`);
  process.exitCode = 1;
});
