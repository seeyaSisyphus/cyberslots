#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveScenarioRun } from './cli.mjs';
import { assert, errorSignature, parseFiniteIntegerOption, positionalArgs } from './common.mjs';
import { mobileDown, recordMobileCleanup } from './mobile.mjs';
import { acquireProfileLock, processAlive, processIdentity, terminateProcessTree, waitProcessExit } from './process.mjs';
import { assertSandboxCwd, cleanupE2eProfile, downProfile, ensureSyntheticProfile, freePort, gcE2eProfiles, harnessEnv, profilePaths } from './profile.mjs';

const previousHome = process.env.CS_DEV_HOME;
const temp = await mkdtemp(join(tmpdir(), 'cs-harness-selftest-'));
try {
  process.env.CS_DEV_HOME = join(process.cwd(), '.dev', 'harness-home');
  let overlapRejected = false;
  try {
    profilePaths('selftest');
  } catch (error) {
    overlapRejected = String(error?.message ?? error).includes('overlap');
  }
  assert(overlapRejected, 'CS_DEV_HOME overlapping the source repository must be rejected');
  process.env.CS_DEV_HOME = 'relative-dev-home';
  let relativeRejected = false;
  try {
    profilePaths('selftest');
  } catch {
    relativeRejected = true;
  }
  assert(relativeRejected, 'relative CS_DEV_HOME must be rejected');
  process.env.CS_DEV_HOME = temp;
  const paths = profilePaths('selftest');
  assert(!paths.profileDir.startsWith(`${process.cwd()}/`), 'profile must live outside the source repository');
  assert(!paths.backupsDir.startsWith(`${paths.profileDir}/`), 'fresh backups must be siblings of the profile');
  await ensureSyntheticProfile(paths);
  assert(await realpath(join(paths.profileDir, 'node_modules')) === await realpath(join(process.cwd(), 'node_modules')), 'external dev bundle must resolve repository dependencies through the profile link');
  assertSandboxCwd(paths, paths.demoRepo);
  let rejected = false;
  try {
    assertSandboxCwd(paths, process.cwd());
  } catch {
    rejected = true;
  }
  assert(rejected, 'real repository cwd must be rejected');
  const mobileState = join(paths.profileDir, 'mobile-sim.json');
  await writeFile(mobileState, JSON.stringify({ url: 'http://127.0.0.1:49999/', vitePid: 999999, viteIdentity: 'dead:selftest', deviceId: 'offline-device' }));
  let offlineDownRejected = false;
  try {
    await mobileDown({ profile: paths.profile });
  } catch {
    offlineDownRejected = true;
  }
  assert(offlineDownRejected, 'strict mobile down must preserve state when the desktop is offline');
  assert((await readFile(mobileState, 'utf8')).includes('offline-device'), 'failed strict down must retain the device id');
  const cleanupRunId = 'mobile-cleanup-selftest';
  const cleanupRunsDir = join(temp, 'mobile-evidence-runs');
  const cleanupRunDir = join(cleanupRunsDir, cleanupRunId);
  await mkdir(cleanupRunDir, { recursive: true });
  await writeFile(join(cleanupRunDir, 'manifest.json'), JSON.stringify({
    runId: cleanupRunId,
    profile: 'selftest',
    bootId: 'boot-selftest',
    ok: true,
    actions: [],
    artifacts: [],
    blind: [],
    degradedStreams: [],
    failureReasons: [],
    failedActions: [],
    expectedFailures: [],
    mobile: { status: 'observed' },
  }));
  await recordMobileCleanup({ runsDir: cleanupRunsDir }, { evidenceRunId: cleanupRunId }, [new Error('revoke failed')]);
  const cleanupManifest = JSON.parse(await readFile(join(cleanupRunDir, 'manifest.json'), 'utf8'));
  assert(cleanupManifest.ok === false && cleanupManifest.cleanupOk === false, 'failed mobile cleanup must fail its evidence run');
  assert(cleanupManifest.failureReasons.some((reason) => reason.includes('revoke failed')), 'cleanup failure reason must be retained');
  assert((await readFile(join(cleanupRunDir, 'errors.ndjson'), 'utf8')).includes('revoke failed'), 'cleanup failure must be parseable JSONL evidence');
  await mobileDown({ profile: paths.profile, skipRevoke: true, preserveState: true });
  assert((await readFile(mobileState, 'utf8')).includes('offline-device'), 'fresh preparation must preserve state until profile archival succeeds');
  await mobileDown({ profile: paths.profile, skipRevoke: true });
  assert((await readFile(mobileState, 'utf8').catch(() => '')) === '', 'fresh local cleanup must remove stale mobile state without a desktop');
  const port = await freePort();
  assert(port >= 1024 && port <= 65535, 'renderer port must be valid');
  const identity = await processIdentity(process.pid);
  assert(identity, 'own process identity must be readable');
  const lock = await acquireProfileLock(paths.lockFile);
  let doubleLocked = false;
  try {
    await acquireProfileLock(paths.lockFile);
  } catch {
    doubleLocked = true;
  }
  assert(doubleLocked, 'a live profile lock must exclude a second writer');
  await lock.release();
  await writeFile(paths.lockFile, JSON.stringify({ generation: 'foreign-generation', launcherPid: process.pid }));
  let lostLockUpdateRejected = false;
  try {
    await lock.update({ bootId: 'must-not-write' });
  } catch {
    lostLockUpdateRejected = true;
  }
  assert(lostLockUpdateRejected, 'a stale lock owner must not overwrite another generation');
  await lock.release();
  assert((await readFile(paths.lockFile, 'utf8')).includes('foreign-generation'), 'stale release must not delete another generation lock');
  const guard = `${paths.lockFile}.mutate`;
  await mkdir(guard, { recursive: true, mode: 0o700 });
  await writeFile(join(guard, 'owner.json'), JSON.stringify({ pid: 999999, identity: 'dead:selftest', createdAt: 0 }));
  const recoveredLock = await acquireProfileLock(paths.lockFile);
  await recoveredLock.release();
  assert(!(await readFile(guard, 'utf8').catch(() => '')).includes('dead:selftest'), 'stale mutation guard must be recovered');
  await writeFile(paths.supervisorFile, JSON.stringify({ pid: process.pid, identity: 'definitely-not-the-current-identity' }));
  let staleRejected = false;
  try {
    await downProfile(paths);
  } catch (error) {
    staleRejected = String(error?.message ?? error).includes('inconclusive');
  }
  assert(staleRejected, 'a stale supervisor identity must fail closed instead of killing the current process');
  assert(await processIdentity(process.pid), 'the current process must survive stale supervisor recovery');
  // waitProcessExit 的等待语义：存活且身份一致必须继续等；身份被替换（pid 复用）按「原进程已退出」放行。
  const probe = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const probeIdentity = await processIdentity(probe.pid);
    assert(probeIdentity, 'child process identity must be readable');
    let earlyReturn = false;
    try {
      await waitProcessExit(probe.pid, probeIdentity, 500);
      earlyReturn = true;
    } catch (error) {
      assert(String(error?.message ?? error).includes('did not exit'), 'a live process with matching identity must keep waiting until the deadline');
    }
    assert(!earlyReturn, 'waitProcessExit must not return while the tracked process is still alive');
    const reuseStartedAt = Date.now();
    await waitProcessExit(probe.pid, 'reused:selftest', 5000);
    assert(Date.now() - reuseStartedAt < 4000, 'a reused pid must be treated as exited instead of waiting for the deadline');
  } finally {
    probe.kill('SIGKILL');
  }
  await writeFile(paths.lockFile, '{not-json');
  let corruptRejected = false;
  try {
    await acquireProfileLock(paths.lockFile);
  } catch {
    corruptRejected = true;
  }
  assert(corruptRejected, 'a corrupt profile lock must fail closed');
  const signature = errorSignature(new Error('failed /home/user/project/file.ts with 0123456789abcdef'));
  assert(!signature.includes('/home/user') && !signature.includes('0123456789abcdef'), 'error signature must normalize paths and hex ids');
  const secretSignature = errorSignature(
    new Error('https://user:SENTINEL@x/cb?code=SENTINEL sk-ant-SENTINEL MCP_TOKEN=SENTINEL BUGSNAKE_API_KEY=SENTINEL'),
  );
  assert(!secretSignature.includes('SENTINEL'), 'error signature must redact URL query, userinfo, env tokens and API keys');
  const quotedSecrets = errorSignature(new Error('{"api_key":"abc123secret","password":"hunter2"} token: "super secret value" ghp_abcdefghijklmnopqrstuvwxyz Authorization: Basic QTo='));
  for (const secret of ['abc123secret', 'hunter2', 'super secret value', 'ghp_abcdefghijklmnopqrstuvwxyz', 'QTo=']) {
    assert(!quotedSecrets.includes(secret), `quoted or prefixed credential must be redacted: ${secret}`);
  }
  const normalizedSignature = errorSignature(new Error('\u001b[2mfailed src/foo/bar.ts:12:3 after 25MS\u001b[22m'));
  assert(!normalizedSignature.includes('\u001b') && !normalizedSignature.includes('src/foo') && normalizedSignature.includes('<ms>'), 'ANSI, relative paths and durations must be normalized');
  const pageError = errorSignature(new Error("Error invoking remote method 'fs:git-base-content': denied"));
  const runtimeError = errorSignature(new Error("Error: Error invoking remote method 'fs:git-base-content': denied"));
  assert(pageError === runtimeError, 'pageerror and Runtime.exceptionThrown must share one canonical signature');
  const navigationSignature = errorSignature(new Error('navigating to "http://127.0.0.1:42787/"'));
  assert(navigationSignature.includes('<url>') && !navigationSignature.includes('http:/<path>'), 'URL normalization must not degrade into a partial path');
  assert(positionalArgs(['--', '--json']).join(' ') === '--json', 'standalone -- must stop option parsing');
  assert(positionalArgs(['--turn', '2', 'session-1']).join(' ') === 'session-1', '--turn must not enter positional arguments');
  let invalidNumber = false;
  try {
    parseFiniteIntegerOption('2x', '--turn');
  } catch {
    invalidNumber = true;
  }
  assert(invalidNumber, 'non-integer numeric option must be rejected');
  assert(positionalArgs(['--count', '5', '--json']).length === 0, 'benchmark options must not become positional arguments');
  assert(positionalArgs(['foo', '--regex', '--max-chars', '10']).join(' ') === 'foo', 'find options must not enter the query');
  assert(positionalArgs(['--profile', 'x', 'session-1']).join(' ') === 'session-1', 'profile options must leave the session id');
  const vitestScenarioFile = join(temp, 'sample.scenario.ts');
  const moduleScenarioFile = join(temp, 'sample.mjs');
  await writeFile(vitestScenarioFile, 'export {};\n');
  await writeFile(moduleScenarioFile, 'export default async () => ({ ok: true });\n');
  const standalonePlan = resolveScenarioRun('sample.scenario.ts', {
    root: temp,
    argv: ['node', 'cli.mjs', 'run', 'sample.scenario.ts'],
    env: { CS_HARNESS_E2E_ATTACH: '1', CS_HARNESS_E2E_PROFILE: 'stale-profile', KEEP: 'yes' },
  });
  assert(
    standalonePlan.mode === 'vitest' &&
      standalonePlan.scenarioArg === 'sample.scenario.ts' &&
      standalonePlan.attachProfile === undefined &&
      standalonePlan.env.CS_HARNESS_E2E_ATTACH === undefined &&
      standalonePlan.env.CS_HARNESS_E2E_PROFILE === undefined &&
      standalonePlan.env.KEEP === 'yes',
    'vitest .scenario.ts without --profile must run standalone and clear inherited attach env',
  );
  const attachPlan = resolveScenarioRun('./sample.scenario.ts', {
    root: temp,
    argv: ['node', 'cli.mjs', 'run', './sample.scenario.ts', '--', '--profile', 'feature-a'],
    env: {},
  });
  assert(
    attachPlan.mode === 'vitest' &&
      attachPlan.attachProfile === 'feature-a' &&
      attachPlan.env.CS_HARNESS_E2E_ATTACH === '1' &&
      attachPlan.env.CS_HARNESS_E2E_PROFILE === 'feature-a',
    'vitest .scenario.ts with -- --profile must attach to the explicit profile',
  );
  const eqAttachPlan = resolveScenarioRun('sample.scenario.ts', {
    root: temp,
    argv: ['node', 'cli.mjs', 'run', 'sample.scenario.ts', '--profile=feature-b'],
    env: {},
  });
  assert(
    eqAttachPlan.mode === 'vitest' && eqAttachPlan.attachProfile === 'feature-b',
    'vitest .scenario.ts with --profile=name must attach to the explicit profile',
  );
  for (const badArgv of [
    ['node', 'cli.mjs', 'run', 'sample.scenario.ts', '--profile'],
    ['node', 'cli.mjs', 'run', 'sample.scenario.ts', '--profile='],
    ['node', 'cli.mjs', 'run', 'sample.scenario.ts', '--profile', '--json'],
  ]) {
    let badProfileRejected = false;
    try {
      resolveScenarioRun('sample.scenario.ts', { root: temp, argv: badArgv, env: {} });
    } catch {
      badProfileRejected = true;
    }
    assert(badProfileRejected, `invalid --profile flag must fail: ${badArgv.join(' ')}`);
  }
  let missingScenarioRejected = false;
  try {
    resolveScenarioRun('missing.scenario.ts', { root: temp, argv: ['node', 'cli.mjs', 'run', 'missing.scenario.ts'], env: {} });
  } catch (error) {
    missingScenarioRejected = String(error?.message ?? error).includes('not found');
  }
  assert(missingScenarioRejected, 'missing scenario file must fail closed');
  const modulePlan = resolveScenarioRun('sample.mjs', {
    root: temp,
    argv: ['node', 'cli.mjs', 'run', 'sample.mjs'],
    env: {},
  });
  assert(modulePlan.mode === 'module', 'non-.scenario.ts module must keep default-export module mode');
  {
    const gcBase = join(temp, 'gc-base');
    const deadDir = join(gcBase, 'e2e-999999');
    const namedDir = join(gcBase, 'default');
    const lockedDir = join(gcBase, 'e2e-888888');
    await mkdir(deadDir, { recursive: true });
    await mkdir(namedDir, { recursive: true });
    await mkdir(lockedDir, { recursive: true });
    await mkdir(join(gcBase, 'locks'), { recursive: true });
    await writeFile(join(gcBase, 'locks', 'e2e-888888.lock.json'), JSON.stringify({ launcherPid: process.pid }));
    const dry = await gcE2eProfiles(gcBase, { dryRun: true });
    assert(dry.wouldRemove === 1 && dry.skipped === 1 && dry.removed === 0, 'gc dry-run must only plan dead e2e-* removal');
    const real = await gcE2eProfiles(gcBase, { dryRun: false });
    assert(real.removed === 1 && real.skipped === 1, 'gc must remove dead e2e-* and skip live-locked e2e-*');
    assert((await stat(namedDir)).isDirectory(), 'gc must never remove non-ephemeral named profiles');
    assert((await stat(lockedDir)).isDirectory(), 'gc must skip live-locked e2e-* profiles');
    let nonE2eRejected = false;
    try {
      await cleanupE2eProfile({ ...profilePaths('default'), base: gcBase, profileDir: namedDir });
    } catch {
      nonE2eRejected = true;
    }
    assert(nonE2eRejected, 'cleanupE2eProfile must refuse non-e2e profile names');
  }
  const savedEnv = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, CS_HARNESS_LIVE_KEYS: process.env.CS_HARNESS_LIVE_KEYS };
  process.env.OPENAI_API_KEY = 'selftest-secret';
  process.env.GIT_CONFIG_GLOBAL = '/tmp/selftest-gitconfig';
  try {
    const isolatedEnv = await harnessEnv(paths, 4010, 9223, false);
    assert(!('OPENAI_API_KEY' in isolatedEnv), 'harness env must strip API keys by default');
    assert(!('GIT_CONFIG_GLOBAL' in isolatedEnv), 'harness env must strip git global config');
    assert(isolatedEnv.CS_PERF_LOG === '1', 'harness env must keep perf logging on');
    assert(isolatedEnv.CS_DEV_OUT_DIR === join(paths.profileDir, 'electron-vite'), 'each Harness profile must own an external dev output directory');
    const liveEnv = await harnessEnv(paths, 4010, 9223, true);
    assert(!('OPENAI_API_KEY' in liveEnv), 'live env must require explicit key allowlist');
    process.env.CS_HARNESS_LIVE_KEYS = 'OPENAI_API_KEY';
    const liveAllowed = await harnessEnv(paths, 4010, 9223, true);
    assert(liveAllowed.OPENAI_API_KEY === 'selftest-secret', 'explicit live allowlist key must pass through');
  } finally {
    if (savedEnv.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedEnv.OPENAI_API_KEY;
    if (savedEnv.CS_HARNESS_LIVE_KEYS === undefined) delete process.env.CS_HARNESS_LIVE_KEYS;
    else process.env.CS_HARNESS_LIVE_KEYS = savedEnv.CS_HARNESS_LIVE_KEYS;
    delete process.env.GIT_CONFIG_GLOBAL;
  }
  if (process.platform !== 'win32') {
    const script =
      "const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setTimeout(()=>process.exit(0),1200);";
    const root = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    let childPid = 0;
    try {
      await new Promise((resolveLine) => {
        const timer = setTimeout(resolveLine, 1500);
        root.stdout.on('data', (chunk) => {
          output += String(chunk);
          if (output.includes('\n')) {
            clearTimeout(timer);
            resolveLine();
          }
        });
        root.once('exit', () => resolveLine());
      });
      childPid = Number(output.trim().split(/\s+/)[0]);
      assert(Number.isSafeInteger(childPid) && childPid > 0, 'grandchild pid must be observable');
      const rootIdentity = await processIdentity(root.pid);
      assert(rootIdentity, 'detached root identity must be readable');
      await new Promise((resolveExit) => (processAlive(root.pid) ? root.once('exit', resolveExit) : resolveExit()));
      assert(processAlive(childPid), 'grandchild must outlive the dead root before cleanup');
      await terminateProcessTree(root.pid, rootIdentity, 10_000);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && processAlive(childPid)) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      assert(!processAlive(childPid), 'dead-root process group must be fully reclaimed');
    } finally {
      if (childPid > 0 && processAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      try {
        if (processAlive(root.pid)) process.kill(-root.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  console.log('dev-test selftest: OK（仓外隔离、sibling 备份、cwd 硬拒、端口、身份/单写者锁、guard 自愈、env 净化与死根进程组回收正常）');
} finally {
  if (previousHome === undefined) delete process.env.CS_DEV_HOME;
  else process.env.CS_DEV_HOME = previousHome;
  await rm(temp, { recursive: true, force: true });
}
