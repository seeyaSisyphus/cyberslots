import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { assert, readJson, ROOT, sha1, sleep, writeJsonAtomic } from './common.mjs';
import { acquireProfileLock, processAlive, processIdentity, terminateProcessTree, terminateUnverifiedProcess, waitProcessExit } from './process.mjs';

const execFileAsync = promisify(execFile);

function canonicalPath(path) {
  const resolved = resolve(path);
  try {
    return realpathSync.native(resolved);
  } catch {
    /* 路径末级尚不存在：回溯到最近存在的祖先做 realpath，再拼回尾部，
       防止父目录是 symlink 时绕过仓库重叠检查。 */
  }
  let cursor = resolved;
  const trailing = [];
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    trailing.push(basename(cursor));
    cursor = parent;
    try {
      const real = realpathSync.native(cursor);
      return join(real, ...trailing.reverse());
    } catch {
      /* keep walking up */
    }
  }
  return resolved;
}

function pathsOverlap(left, right) {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  const aToB = relative(a, b);
  const bToA = relative(b, a);
  const inside = (rel) => rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  return inside(aToB) || inside(bToA);
}

export function profilePaths(profile = 'default') {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(profile)) throw new Error(`Invalid profile: ${profile}`);
  const explicitHome = process.env.CS_DEV_HOME?.trim();
  if (explicitHome !== undefined ? !isAbsolute(explicitHome) : false) {
    throw new Error(`CS_DEV_HOME must be an absolute path: ${explicitHome}`);
  }
  if (explicitHome && pathsOverlap(explicitHome, ROOT)) {
    throw new Error('CS_DEV_HOME must not overlap the source repository');
  }
  const home = explicitHome || (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'CyberSlots-dev')
    : join(homedir(), '.cyberslots-dev'));
  const repoKey = `${basename(ROOT).replace(/[^A-Za-z0-9_-]/g, '_')}-${sha1(canonicalPath(ROOT)).slice(0, 12)}`;
  const base = resolve(home, repoKey);
  if (pathsOverlap(base, ROOT)) throw new Error('Harness profile directory must not overlap the source repository');
  const profileDir = join(base, profile);
  const userdata = join(profileDir, 'userdata');
  const sandboxDir = join(profileDir, 'sandboxes');
  return {
    profile,
    base,
    profileDir,
    userdata,
    sandboxDir,
    demoRepo: join(sandboxDir, 'demo-repo'),
    instanceFile: join(profileDir, 'instance.json'),
    supervisorFile: join(profileDir, 'supervisor.json'),
    lockFile: join(base, 'locks', `${profile}.lock.json`),
    backupsDir: join(base, 'backups'),
    runsDir: join(ROOT, '.dev', 'test-runs'),
    currentRunFile: join(ROOT, '.dev', `harness-current-${repoKey}-${profile}.json`),
  };
}

export async function ensureSyntheticProfile(paths) {
  const home = join(paths.profileDir, 'home');
  const homeDirs = [
    home,
    join(home, '.config'),
    join(home, '.local', 'share'),
    join(home, '.local', 'state'),
    join(home, '.cache'),
    join(home, 'AppData', 'Roaming'),
    join(home, 'AppData', 'Local'),
    join(home, 'tmp'),
  ];
  await Promise.all([
    mkdir(paths.userdata, { recursive: true, mode: 0o700 }),
    mkdir(paths.demoRepo, { recursive: true, mode: 0o700 }),
    mkdir(paths.sandboxDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.base, { recursive: true, mode: 0o700 }),
    ...homeDirs.map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
    ...['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi'].map((engine) =>
      mkdir(join(paths.profileDir, 'engine-homes', engine), { recursive: true, mode: 0o700 })),
    mkdir(join(paths.profileDir, 'engine-homes', 'opencode', 'config'), { recursive: true, mode: 0o700 }),
  ]);
  const dependencyLink = join(paths.profileDir, 'node_modules');
  const dependencyTarget = join(ROOT, 'node_modules');
  const existingLink = await lstat(dependencyLink).catch(() => undefined);
  if (existingLink) {
    if (!existingLink.isSymbolicLink() || await realpath(dependencyLink) !== await realpath(dependencyTarget)) {
      throw new Error(`Harness dependency link points to an unexpected target: ${dependencyLink}`);
    }
  } else {
    await symlink(dependencyTarget, dependencyLink, process.platform === 'win32' ? 'junction' : 'dir');
  }
  await writeFile(join(paths.demoRepo, 'README.md'), '# Synthetic Harness Sandbox\n', { flag: 'wx', mode: 0o600 }).catch((error) => {
    if (error?.code !== 'EEXIST') throw error;
  });
  await execFileAsync('git', ['init'], { cwd: paths.demoRepo }).catch(() => undefined);
  return paths;
}

export async function freePorts(count = 1) {
  const servers = await Promise.all(Array.from({ length: count }, async () => {
    const server = createServer();
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    return server;
  }));
  try {
    const ports = servers.map((server) => {
      const address = server.address();
      return typeof address === 'object' && address ? address.port : 0;
    });
    if (ports.some((port) => !port) || new Set(ports).size !== ports.length) throw new Error('Failed to allocate distinct Harness ports');
    return ports;
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolveClose) => server.close(resolveClose))));
  }
}

export async function freePort() {
  return (await freePorts(1))[0];
}

export async function harnessRequest(instance, method, path, body, timeoutMs = 30_000) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${instance.harnessPort}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${instance.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`${method} ${path} request failed: ${error?.message ?? String(error)}`, { cause: error });
  }
  const text = await response.text();
  let value;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = { error: text };
  }
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${value?.error ?? text}`);
  return value;
}

export async function readLiveInstance(paths, { rendererReady = false, allowTransientHealth = false } = {}) {
  let instance;
  try {
    instance = JSON.parse(await readFile(paths.instanceFile, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw new Error(`Harness instance file is unreadable: ${paths.instanceFile}`, { cause: error });
  }
  if (
    !instance ||
    typeof instance !== 'object' ||
    !Number.isSafeInteger(instance.pid) ||
    instance.pid <= 0 ||
    typeof instance.identity !== 'string' ||
    !instance.identity ||
    !Number.isSafeInteger(instance.harnessPort) ||
    !instance.harnessPort ||
    typeof instance.token !== 'string' ||
    !instance.token ||
    typeof instance.canonicalUserData !== 'string' ||
    !instance.canonicalUserData
  ) {
    throw new Error(`Harness instance file is malformed: ${paths.instanceFile}`);
  }
  const expectedUserData = await realpath(paths.userdata).catch(() => paths.userdata);
  const actualUserData = await realpath(instance.canonicalUserData).catch(() => instance.canonicalUserData);
  const identityOf = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (identityOf(expectedUserData) !== identityOf(actualUserData)) throw new Error(`Instance userData mismatch: ${actualUserData} != ${expectedUserData}`);
  if (!instance.cdpPort) {
    const devtools = await readFile(join(paths.userdata, 'DevToolsActivePort'), 'utf8').catch(() => '');
    const port = Number(devtools.split(/\r?\n/)[0]);
    if (Number.isSafeInteger(port) && port > 0) instance.cdpPort = port;
  }
  const health = await harnessRequest(instance, 'GET', '/health', undefined, 10_000).catch((error) => {
    if (!processAlive(instance.pid)) return undefined;
    if (allowTransientHealth) return undefined;
    throw new Error(`inconclusive: live instance ${instance.pid} health unavailable: ${error?.message ?? error}`);
  });
  if (!health) return undefined;
  if (health.bootId !== instance.bootId || health.pid !== instance.pid || health.identity !== instance.identity) {
    throw new Error(`inconclusive: live instance identity mismatch for pid ${instance.pid}`);
  }
  const healthUserData = await realpath(health.canonicalUserData).catch(() => health.canonicalUserData);
  if (identityOf(expectedUserData) !== identityOf(healthUserData)) {
    throw new Error(`Instance health userData mismatch: ${healthUserData} != ${expectedUserData}`);
  }
  if (rendererReady && !health.rendererReady) return undefined;
  return { ...instance, health };
}

/** @param {{ sessionId: string, turnId?: number, timeoutMs?: number, intervalMs?: number }} options */
export async function settleSession(instance, options) {
  const { sessionId, turnId, timeoutMs = 0, intervalMs = 100 } = options;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await harnessRequest(instance, 'POST', '/session/settle', {
      sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
    });
    if (result.settled || Date.now() >= deadline) return result;
    await sleep(intervalMs);
  }
}

async function waitForInstance(paths, supervisor, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  let lastHealth;
  while (Date.now() < deadline) {
    const instance = await readLiveInstance(paths, { allowTransientHealth: true });
    if (instance) {
      lastHealth = instance.health;
      if (lastHealth.rendererReady) return instance;
    }
    if (supervisor?.exitCode !== null && supervisor?.exitCode !== undefined) {
      throw new Error(`Dev supervisor exited with code ${supervisor.exitCode}`);
    }
    if (supervisor?.signalCode) throw new Error(`Dev supervisor exited with signal ${supervisor.signalCode}`);
    await sleep(200);
  }
  throw new Error(`Harness startup timed out; last health=${JSON.stringify(lastHealth ?? null)}`);
}

async function productionDataDirs() {
  const hostHome = process.env.USERPROFILE || homedir();
  const configHome = process.platform === 'win32'
    ? process.env.APPDATA || join(hostHome, 'AppData', 'Roaming')
    : process.platform === 'darwin'
      ? join(hostHome, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || join(hostHome, '.config');
  const defaultDir = join(configHome, 'CyberSlots');
  const dirs = new Set([defaultDir]);
  for (const file of [join(defaultDir, 'data-path.json'), join(ROOT, '.data-path.json')]) {
    const pointer = await readJson(file, {});
    if (typeof pointer.dataDir === 'string' && isAbsolute(pointer.dataDir.trim())) dirs.add(pointer.dataDir.trim());
  }
  const inherited = process.env.CS_USER_DATA_DIR?.trim();
  if (inherited && isAbsolute(inherited)) dirs.add(inherited);
  return [...dirs];
}

export async function harnessEnv(paths, rendererPort, cdpPort, live, { launcher = true } = {}) {
  const env = { ...process.env };
  const liveKeys = new Set(
    (process.env.CS_HARNESS_LIVE_KEYS ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean),
  );
  const sensitiveKey = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS?|_KEY|_AUTH)$/i;
  const sensitivePrefix = /^(?:ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|CODEBUDDY_|OPENCODE_|KIMI_|MOONSHOT_|CLAUDE_|CODEX_|DSH_|DEEPSEEK_|OMP_|PI_|AWS_|AZURE_|GITHUB_|GH_|NPM_|GIT_)/i;
  for (const key of Object.keys(env)) {
    const processLocal = /^(?:SSH_AUTH_SOCK|GIT_ASKPASS|PI_CONFIG_DIR|PI_PROFILE|OMP_PROFILE|XDG_CACHE_HOME|XDG_STATE_HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|HOMEDRIVE|HOMEPATH)/i.test(key);
    const sensitive = sensitiveKey.test(key) || sensitivePrefix.test(key);
    if (processLocal || (sensitive && !(live && liveKeys.has(key)))) {
      delete env[key];
    }
  }
  const home = join(paths.profileDir, 'home');
  Object.assign(env, {
    CS_USER_DATA_DIR: paths.userdata,
    CS_HARNESS_PROFILE_DIR: paths.profileDir,
    CS_HARNESS_SANDBOX_DIR: paths.sandboxDir,
    CS_PERF_LOG: '1',
    CS_LOG_LEVEL: process.env.CS_LOG_LEVEL || 'info',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    TMPDIR: join(home, 'tmp'),
    HOMEDRIVE: process.platform === 'win32' ? resolve(home).slice(0, 2) : '',
    HOMEPATH: process.platform === 'win32' ? resolve(home).slice(2) : home,
    CODEX_HOME: join(paths.profileDir, 'engine-homes', 'codex'),
    CLAUDE_CONFIG_DIR: join(paths.profileDir, 'engine-homes', 'claude'),
    KIMI_CODE_HOME: join(paths.profileDir, 'engine-homes', 'kimi'),
    PI_CODING_AGENT_DIR: join(paths.profileDir, 'engine-homes', 'pi'),
    OPENCODE_CONFIG_DIR: join(paths.profileDir, 'engine-homes', 'opencode', 'config'),
    DSH_HOME: join(paths.profileDir, 'engine-homes', 'dsh'),
    GEMINI_HOME: join(paths.profileDir, 'engine-homes', 'antigravity'),
    CS_HARNESS_WITH_REMOTE: '0',
  });
  if (launcher) {
    Object.assign(env, {
      CS_TEST_HARNESS: '1',
      CS_STRICT_ISOLATION: '1',
      CS_HARNESS_PRODUCTION_DATA_DIRS: JSON.stringify(await productionDataDirs()),
      CS_DEV_RENDERER_PORT: String(rendererPort),
      CS_DEV_CDP_PORT: String(cdpPort),
      CS_DEV_OUT_DIR: join(paths.profileDir, 'electron-vite'),
    });
  } else {
    delete env.CS_TEST_HARNESS;
    delete env.CS_STRICT_ISOLATION;
    delete env.CS_HARNESS_PRODUCTION_DATA_DIRS;
  }
  delete env.OPENCODE_CONFIG;
  delete env.OPENCODE_CONFIG_CONTENT;
  if (live) env.CS_TEST_LIVE = '1';
  else delete env.CS_TEST_LIVE;
  return env;
}

async function stopUsingInstance(paths) {
  const errors = [];
  let instance;
  try {
    instance = await readLiveInstance(paths);
  } catch (error) {
    errors.push(error);
  }
  let state;
  if (instance) {
    try {
      state = await harnessRequest(instance, 'GET', '/state', undefined, 5000);
      if (!state || typeof state !== 'object') throw new Error('state payload is not an object');
    } catch (error) {
      errors.push(new Error(`inconclusive: cannot enumerate managed children: ${error?.message ?? error}`));
    }
    try {
      if (!instance.identity) throw new Error(`inconclusive: Electron ${instance.pid} has no persisted identity`);
      await harnessRequest(instance, 'POST', '/quit', {}).catch(() => undefined);
      await waitProcessExit(instance.pid, instance.identity, 35_000);
    } catch (error) {
      errors.push(error);
    }
  }
  const supervisor = await readJson(paths.supervisorFile, undefined);
  if (!instance && supervisor?.pid && processAlive(supervisor.pid)) {
    errors.push(new Error('inconclusive: live instance health unavailable; managed children cannot be enumerated'));
  }
  if (supervisor?.pid && processAlive(supervisor.pid)) {
    try {
      if (!supervisor.identity) throw new Error(`inconclusive: supervisor ${supervisor.pid} has no persisted identity`);
      await terminateProcessTree(supervisor.pid, supervisor.identity);
    } catch (error) {
      errors.push(error);
    }
  }
  const managedChildren = Array.isArray(state?.managedChildren)
    ? state.managedChildren
    : [...new Set(state?.managedChildPids ?? [])].map((pid) => ({ pid }));
  const childDeadline = Date.now() + 5_000;
  while (Date.now() < childDeadline) {
    const alive = managedChildren.filter((child) => processAlive(child.pid));
    if (alive.length === 0) break;
    let allGone = true;
    for (const child of alive) {
      if (!child.identity) {
        allGone = false;
        continue;
      }
      const current = await processIdentity(child.pid).catch(() => undefined);
      if (!current || current === child.identity) allGone = false;
    }
    if (allGone) break;
    await sleep(100);
  }
  for (const child of managedChildren) {
    if (!processAlive(child.pid)) continue;
    if (!child.identity) {
      errors.push(new Error(`inconclusive: managed child ${child.pid} has no verified identity`));
      continue;
    }
    const current = await processIdentity(child.pid).catch(() => undefined);
    if (!current) {
      errors.push(new Error(`inconclusive: managed child ${child.pid} identity is unreadable while alive`));
      continue;
    }
    if (current !== child.identity) continue;
    try {
      await terminateProcessTree(child.pid, child.identity, 10_000);
    } catch (error) {
      errors.push(new Error(`inconclusive: managed child ${child.pid} cleanup failed: ${error?.message ?? error}`));
      continue;
    }
    if (processAlive(child.pid)) {
      const after = await processIdentity(child.pid).catch(() => undefined);
      if (after === child.identity) errors.push(new Error(`inconclusive: managed child ${child.pid} is still alive`));
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, errors.map((error) => error?.message ?? String(error)).join('; '));
  }
  await rm(paths.instanceFile, { force: true });
  await rm(paths.supervisorFile, { force: true });
}

export async function upProfile(paths, { fresh = false, live = false, withRemote = false } = {}) {
  await ensureSyntheticProfile(paths);
  if (!fresh) {
    const existing = await readLiveInstance(paths);
    if (existing && withRemote && existing.withRemote !== true) throw new Error('Harness is already running; restart with --with-remote to change remote mode');
    if (existing) return { ...(await waitForInstance(paths, undefined)), started: false };
  }
  await mkdir(join(paths.base, 'locks'), { recursive: true });
  const lock = await acquireProfileLock(paths.lockFile);
  let supervisor;
  let supervisorIdentity;
  let result;
  let started = false;
  let failure;
  try {
    if (fresh) {
      const { mobileDown } = await import('./mobile.mjs');
      await mobileDown({ profile: paths.profile, skipRevoke: true, preserveState: true });
      await stopUsingInstance(paths);
      const backup = join(paths.backupsDir, `${paths.profile}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      await mkdir(paths.backupsDir, { recursive: true });
      await rename(paths.profileDir, backup);
      await ensureSyntheticProfile(paths);
    } else {
      const existing = await readLiveInstance(paths);
      if (existing) {
        await lock.update({
          electronPid: existing.pid,
          electronIdentity: await processIdentity(existing.pid),
          bootId: existing.bootId,
          canonicalUserData: existing.canonicalUserData,
        });
        result = existing;
      } else {
        await stopUsingInstance(paths);
      }
    }
    if (!result) {
      const [rendererPort, cdpPort, lanPort] = await freePorts(withRemote ? 3 : 2);
      const env = await harnessEnv(paths, rendererPort, cdpPort, live);
      if (withRemote) {
        env.CS_HARNESS_WITH_REMOTE = '1';
        env.CS_HARNESS_LAN_PORT = String(lanPort);
        const settingsFile = join(paths.userdata, 'settings.json');
        const current = await readJson(settingsFile, {});
        const remote = { ...(current.remote ?? {}) };
        delete remote.tailscaleRelayEnabled;
        await writeJsonAtomic(settingsFile, {
          ...current,
          remote: {
            ...remote,
            enabled: true,
            relayUrl: '',
            relayExtraUrls: [],
            providers: {
              lan: { ...(current.remote?.providers?.lan ?? {}), enabled: true },
            },
          },
        });
      }
      await execFileAsync(process.execPath, [join(ROOT, 'scripts', 'ensure-electron.mjs'), '--quiet'], { cwd: ROOT, env });
      // 必须全平台 detached：Scenario 在 Vitest test worker 内调用 restartProfile() 时，
      // 新 supervisor 若跟随 worker 进程组/生命周期，worker 回收会连带杀死 Harness，
      // 后续场景全部 attach 失败（Windows 上 detached:false 已实测复现）。
      supervisor = spawn(process.execPath, [join(ROOT, 'scripts', 'dev.mjs'), '--frozen'], {
        cwd: ROOT,
        env,
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      supervisorIdentity = await processIdentity(supervisor.pid);
      if (!supervisorIdentity) throw new Error('Cannot establish dev supervisor identity');
      await writeJsonAtomic(paths.supervisorFile, { pid: supervisor.pid, identity: supervisorIdentity, startedAt: Date.now() });
      supervisor.unref();
      const instance = await waitForInstance(paths, supervisor);
      const electronIdentity = await processIdentity(instance.pid);
      if (!electronIdentity) throw new Error(`Cannot establish Electron identity for pid ${instance.pid}`);
      await lock.update({
        electronPid: instance.pid,
        electronIdentity,
        bootId: instance.bootId,
        canonicalUserData: instance.canonicalUserData,
      });
      if (withRemote) {
        const { withCdp, callApi } = await import('./cdp.mjs');
        await withCdp(instance, (page) =>
          callApi(page, 'remoteConfigure', [{ enabled: true, providers: { lan: { enabled: true } } }]),
        );
        const { waitForRemoteReady } = await import('./remoteReady.mjs');
        await waitForRemoteReady(instance, paths);
      }
      result = instance;
      started = true;
    }
  } catch (error) {
    failure = error;
    if (supervisor?.pid) {
      if (supervisorIdentity) await terminateProcessTree(supervisor.pid, supervisorIdentity).catch(() => undefined);
      else await terminateUnverifiedProcess(supervisor.pid);
    }
  }
  try {
    await lock.release();
  } catch (error) {
    if (!failure) failure = error;
  }
  if (failure) throw failure;
  return { ...result, started };
}

export async function downProfile(paths) {
  await mkdir(join(paths.base, 'locks'), { recursive: true });
  const lock = await acquireProfileLock(paths.lockFile);
  try {
    await stopUsingInstance(paths);
  } finally {
    await lock.release();
  }
  return { ok: true };
}

export async function restartProfile(paths, options = {}) {
  await downProfile(paths);
  return upProfile(paths, options);
}

export async function profileDoctor(paths) {
  const instance = await readLiveInstance(paths).catch((error) => ({ error: error.message }));
  const safeInstance = instance
    ? Object.fromEntries(Object.entries(instance).filter(([key]) => key !== 'token'))
    : null;
  return {
    profile: paths.profile,
    profileDir: paths.profileDir,
    userdata: paths.userdata,
    sandboxDir: paths.sandboxDir,
    running: Boolean(instance?.pid),
    instance: safeInstance,
  };
}

export function assertSandboxCwd(paths, cwd) {
  const sandbox = realpathSync(paths.sandboxDir);
  const requested = resolve(cwd);
  const resolved = realpathSync(requested);
  const rel = relative(sandbox, resolved);
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  assert(inside, `cwd is outside Harness sandbox: ${resolved}`);
  return resolved;
}
