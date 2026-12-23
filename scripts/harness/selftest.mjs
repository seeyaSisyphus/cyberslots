#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, errorSignature, parseFiniteIntegerOption, positionalArgs } from './common.mjs';
import { mobileDown, recordMobileCleanup } from './mobile.mjs';
import { acquireProfileLock, processAlive, processIdentity, terminateProcessTree } from './process.mjs';
import { assertSandboxCwd, downProfile, ensureSyntheticProfile, freePort, harnessEnv, profilePaths } from './profile.mjs';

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
