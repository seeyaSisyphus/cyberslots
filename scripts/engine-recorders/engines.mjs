/**
 * engine-wire-recorder 各引擎版本探测、Pre-flight 健康探针与运行时驱动表。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import {
  EngineWireRecorderError,
  RecorderErrorCode,
} from './constants.mjs';
import {
  bindScenarioAnswerer,
  createScenarioObserver,
  prepareScenario,
  runCompactPhase,
  runResumePhases,
  runScenario,
} from './observer.mjs';
import {
  ACTIVE_ENGINE_PORTS,
  createAntigravityProcTap,
  createRecordingOmpTransport,
  createRecordingProcess,
  killPortListeners,
} from './taps.mjs';

export const CLI_VERSION_TIMEOUT_MS = 10_000;

/**
 * 现场版本探测：`<cli> --version` + stdout 正则（解析失败一律 undefined）。
 */
export function probeCliVersionSync(spawnSpec, pattern, spawnSyncImpl = spawnSync) {
  const result = spawnSyncImpl(spawnSpec.command, spawnSpec.args, {
    encoding: 'utf8',
    timeout: CLI_VERSION_TIMEOUT_MS,
    windowsHide: true,
    shell: spawnSpec.shell === true,
    env: process.env,
  });
  if (result.error || result.status !== 0) return { ok: false, error: result.error, status: result.status, stderr: result.stderr };
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const version = stdout.trim().match(pattern)?.[1];
  return { ok: Boolean(version), version, stdout: stdout.trim(), stderr: result.stderr };
}

function commandExistsIfPath(command, existsImpl) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return existsImpl(resolve(command));
  }
  return true;
}

const SEMVER_CORE = '(?:\\d+\\.\\d+\\.\\d+(?:\\.\\d+)*)';
const SEMVER_TWO_OR_MORE = '(?:\\d+\\.\\d+(?:\\.\\d+)*)';
const SEMVER_PRE_BUILD =
  '(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const SEMVER_END = '(?![0-9A-Za-z_-]|\\.[0-9A-Za-z_-])';
const CLI_SEMVER_RE = new RegExp(`(?<![0-9A-Za-z.])(?:v(?=\\d))?(${SEMVER_CORE}${SEMVER_PRE_BUILD})${SEMVER_END}`);
const CLI_SEMVER_ANCHORED_RE = new RegExp(`^v?(${SEMVER_CORE}${SEMVER_PRE_BUILD})${SEMVER_END}`);
const CODEX_SEMVER_RE = new RegExp(`codex-cli\\s+v?(${SEMVER_CORE}${SEMVER_PRE_BUILD})${SEMVER_END}`);
const OPENCODE_SEMVER_RE = new RegExp(`(?<![0-9A-Za-z.])(?:v(?=\\d))?(${SEMVER_TWO_OR_MORE}${SEMVER_PRE_BUILD})${SEMVER_END}`);
const ANTIGRAVITY_SEMVER_RE = new RegExp(`^v?(${SEMVER_CORE}${SEMVER_PRE_BUILD})${SEMVER_END}$`);

const ENGINE_VERSION_PROBES = {
  async dsh(mod, { existsImpl }) {
    const snapshot = await mod.readDshSnapshotAsync({});
    const version = snapshot?.version;
    const binPath = snapshot?.binPath ?? snapshot?.command;
    if (binPath && !existsImpl(binPath)) {
      return { ok: false, command: binPath, reason: `二进制不存在：${binPath}` };
    }
    return {
      ok: Boolean(version && version !== 'unknown'),
      version,
      command: binPath ?? 'dsh',
      reason: version ? undefined : 'readDshSnapshotAsync 未返回版本',
    };
  },
  async kimi(mod, { existsImpl }) {
    const info = mod.detectKap();
    const version = info?.version;
    const binPath = info?.binPath ?? info?.path ?? info?.command;
    if (binPath && !existsImpl(binPath)) {
      return { ok: false, command: binPath, reason: `kap 二进制不存在：${binPath}` };
    }
    return {
      ok: Boolean(info && version),
      version,
      command: binPath ?? 'kap',
      reason: info ? (version ? undefined : 'detectKap 未返回版本') : '未检测到 kap CLI',
    };
  },
  async omp(mod, { existsImpl }) {
    const snapshot = await mod.readOmpSnapshotAsync();
    const version = snapshot?.version;
    const binPath = snapshot?.binPath ?? snapshot?.command;
    if (binPath && !existsImpl(binPath)) {
      return { ok: false, command: binPath, reason: `omp 二进制不存在：${binPath}` };
    }
    return {
      ok: Boolean(version && version !== 'unknown'),
      version,
      command: binPath ?? 'omp',
      reason: version ? undefined : 'readOmpSnapshotAsync 未返回版本',
    };
  },
  async claude(mod, deps) {
    const spec = mod.resolveClaudeCli(['--version']);
    return probeCliSpec(spec, CLI_SEMVER_RE, deps);
  },
  async codex(mod, deps) {
    const spec = mod.resolveCodexCli(['--version']);
    return probeCliSpec(spec, CODEX_SEMVER_RE, deps);
  },
  async pi(_mod, deps) {
    return probeCliSpec({ command: 'pi', args: ['--version'] }, CLI_SEMVER_ANCHORED_RE, deps);
  },
  async opencode(mod, deps) {
    const spec = mod.resolveOpencodeCli(['--version']);
    return probeCliSpec(spec, OPENCODE_SEMVER_RE, deps);
  },
  async qoder(mod) {
    const version = await mod.probeQoderVersion();
    return {
      ok: Boolean(version && version !== 'unknown'),
      version,
      command: 'qodercli',
      reason: version ? undefined : 'probeQoderVersion 未返回版本',
    };
  },
  async antigravity(mod, deps) {
    const spec = mod.resolveAntigravityCli(['--version']);
    return probeCliSpec(spec, ANTIGRAVITY_SEMVER_RE, deps);
  },
};

function probeCliSpec(spec, pattern, { spawnSyncImpl, existsImpl }) {
  if (!spec?.command || !commandExistsIfPath(spec.command, existsImpl)) {
    return {
      ok: false,
      command: spec?.command,
      reason: `CLI 可执行文件不存在：${String(spec?.command ?? '')}`,
    };
  }
  const probed = probeCliVersionSync(spec, pattern, spawnSyncImpl);
  if (!probed.ok) {
    const detail = probed.error?.message ?? `exit=${String(probed.status ?? 'unknown')}`;
    return {
      ok: false,
      command: spec.command,
      reason: `--version 探测失败（${detail}）`,
    };
  }
  return { ok: true, version: probed.version, command: spec.command };
}

export async function probeEngineVersion(mod, engine, deps = {}) {
  const fn = ENGINE_VERSION_PROBES[engine];
  if (!fn) return undefined;
  try {
    const res = await fn(mod, {
      spawnSyncImpl: deps.spawnSyncImpl ?? spawnSync,
      existsImpl: deps.existsImpl ?? existsSync,
    });
    return res?.ok ? res.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 录制前轻量健康探针（0 token 消耗）：
 * 核验 CLI 二进制存在、可执行 `--version` / snapshot、以及显式配置可用性。
 * 失败一律标 `{ retryable: false }`，避免无意义重试浪费配额与时间。
 */
export async function runPreflightProbe({ engine, mod, args = {}, spawnSyncImpl = spawnSync, existsImpl = existsSync, checkAuth }) {
  const probeFn = ENGINE_VERSION_PROBES[engine];
  if (!probeFn) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.PREFLIGHT_FAILED,
      `preflight: 未登记引擎 ${String(engine)}`,
      { retryable: false },
    );
  }
  let res;
  try {
    res = await probeFn(mod, { spawnSyncImpl, existsImpl });
  } catch (err) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.PREFLIGHT_FAILED,
      `preflight(${engine}) 执行异常：${err instanceof Error ? err.message : String(err)}`,
      { retryable: false },
    );
  }
  if (!res?.ok) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.PREFLIGHT_FAILED,
      `preflight(${engine}) 失败：${res?.reason ?? 'CLI/版本探测未通过'}`,
      { retryable: false },
    );
  }
  if (args.cwdExplicit && args.cwd && !existsImpl(args.cwd)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.PREFLIGHT_FAILED,
      `preflight(${engine}) 失败：显式 --cwd 目录不存在：${args.cwd}`,
      { retryable: false },
    );
  }
  if (args.cwd && !existsImpl(dirname(args.cwd))) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.PREFLIGHT_FAILED,
      `preflight(${engine}) 失败：父目录不存在：${dirname(args.cwd)}`,
      { retryable: false },
    );
  }
  if (typeof checkAuth === 'function') {
    const auth = await checkAuth({ engine, mod, args });
    if (auth && auth.ok === false) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.PREFLIGHT_FAILED,
        `preflight(${engine}) 凭据/模型预检失败：${auth.reason ?? 'unknown'}`,
        { retryable: false },
      );
    }
  }
  return {
    ok: true,
    engine,
    version: res.version,
    command: res.command,
  };
}

async function runStandardLifecycle(makeAdapter, { engine, args, observer, recorder, supportsCompact = false }) {
  if (args.scenario === 'resume') {
    await runResumePhases({ engine, args, observer, recorder, makeAdapter });
    return observer.report;
  }
  const adapter = makeAdapter();
  bindScenarioAnswerer(observer, adapter);
  try {
    await adapter.start();
    await prepareScenario(adapter, args);
    await runScenario(adapter, args, observer);
    if (supportsCompact && args.scenario === 'compact') {
      await runCompactPhase(adapter, observer, recorder);
    }
  } finally {
    await adapter.dispose().catch(() => undefined);
  }
  return observer.report;
}

const ENGINE_RUNNERS = {
  async dsh({ mod, args, recorder, cwd }) {
    const observer = createScenarioObserver(args.scenario);
    const host = new mod.DshServerHost({});
    const makeAdapter = (extra = {}) =>
      new mod.DshAdapter(
        {
          cwd,
          sessionId: `wire-${Date.now().toString(36)}`,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...extra,
        },
        host,
        observer.emit,
      );
    try {
      return await runStandardLifecycle(makeAdapter, { engine: 'dsh', args, observer, recorder, supportsCompact: true });
    } finally {
      host.stop();
    }
  },

  async kimi({ mod, args, recorder, cwd }) {
    const observer = createScenarioObserver(args.scenario);
    const host = new mod.KapServerHost({ adoptExternal: false });
    const catalog = await host.fetchModelCatalog().catch(() => []);
    const modelId = args.modelId ?? catalog[0]?.model;
    const makeAdapter = (extra = {}) =>
      new mod.KimiKapAdapter(
        { host, cwd, ...(modelId ? { modelId } : {}), permissionMode: 'default', turnTimeoutMin: 10, ...extra },
        observer.emit,
      );
    try {
      return await runStandardLifecycle(makeAdapter, { engine: 'kimi', args, observer, recorder, supportsCompact: true });
    } finally {
      host.stop();
    }
  },

  async claude({ mod, engine, args, recorder, cwd }) {
    const observer = createScenarioObserver(args.scenario);
    const AdapterCtor = engine === 'claude' ? mod.ClaudeAdapter : mod.CodexAdapter;
    const makeAdapter = (extra = {}) =>
      new AdapterCtor(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          createProcess: (options) => createRecordingProcess(spawn, recorder, options, engine),
          ...extra,
        },
        observer.emit,
      );
    return runStandardLifecycle(makeAdapter, { engine, args, observer, recorder, supportsCompact: true });
  },

  async codex(ctx) {
    return ENGINE_RUNNERS.claude(ctx);
  },

  async antigravity({ mod, args, recorder, cwd }) {
    const observer = createScenarioObserver(args.scenario);
    const procTap = createAntigravityProcTap(recorder);
    const makeAdapter = (extra = {}) =>
      new mod.AntigravityAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          accountSlot: 1,
          credentialIsolated: true,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          createProcess: (options) =>
            mod.createAntigravityAcpProcess({ ...options, tap: procTap.tap }),
          ...extra,
        },
        observer.emit,
      );
    try {
      return await runStandardLifecycle(makeAdapter, { engine: 'antigravity', args, observer, recorder, supportsCompact: false });
    } finally {
      procTap.flush();
    }
  },

  async pi({ mod, args, recorder, cwd, plan }) {
    process.env.PI_NODE = process.env.PI_NODE ?? process.execPath;
    const observer = createScenarioObserver(args.scenario);
    const tapOptions = (options) => ({
      ...options,
      onFrame: (frame) => {
        recorder.record('rpc', 'in', frame);
        options.onFrame(frame);
      },
    });
    const tapChannel = (channel) => {
      const write = channel.write.bind(channel);
      const request = channel.request.bind(channel);
      channel.write = (frame) => {
        recorder.record('rpc', 'out', frame);
        write(frame);
      };
      channel.request = (command, opts) => {
        recorder.record('rpc', 'out', command);
        return request(command, opts);
      };
      return channel;
    };
    const piSessionDir = plan.sessionDir;
    mkdirSync(piSessionDir, { recursive: true });
    const makeAdapter = (extra = {}) =>
      new mod.PiAdapter(
        {
          cwd,
          sessionDir: piSessionDir,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          createChannel: (options) => tapChannel(mod.createPiProcessChannel(tapOptions(options))),
          ...extra,
        },
        observer.emit,
      );
    return runStandardLifecycle(makeAdapter, { engine: 'pi', args, observer, recorder, supportsCompact: true });
  },

  async qoder({ mod, args, recorder, cwd }) {
    const observer = createScenarioObserver(args.scenario);
    const recordingChannel = (options) => {
      const channel = mod.createQoderProcessChannel({
        ...options,
        onMessage: (msg) => {
          recorder.record('rpc', 'in', msg);
          options.onMessage(msg);
        },
      });
      const request = channel.request.bind(channel);
      const notify = channel.notify.bind(channel);
      const respond = channel.respond.bind(channel);
      const respondError = channel.respondError.bind(channel);
      channel.request = (method, params, opts) => {
        recorder.record('rpc', 'out', { method, params });
        return request(method, params, opts).then(
          (result) => {
            recorder.record('rpc', 'in', { method, result });
            return result;
          },
          (err) => {
            recorder.record('rpc', 'in', {
              method,
              error: { code: err?.code, message: err?.message ?? String(err) },
            });
            throw err;
          },
        );
      };
      channel.notify = (method, params) => {
        recorder.record('rpc', 'out', { method, params });
        notify(method, params);
      };
      channel.respond = (id, result) => {
        recorder.record('rpc', 'out', { id, result });
        respond(id, result);
      };
      channel.respondError = (id, code, message) => {
        recorder.record('rpc', 'out', { id, error: { code, message } });
        respondError(id, code, message);
      };
      return channel;
    };
    const makeAdapter = (extra = {}) =>
      new mod.QoderAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          createChannel: recordingChannel,
          ...extra,
        },
        observer.emit,
      );
    return runStandardLifecycle(makeAdapter, { engine: 'qoder', args, observer, recorder, supportsCompact: false });
  },

  async opencode({ mod, args, recorder, cwd }) {
    if (args.configProfile === 'permission-ask') {
      if (process.env.OPENCODE_CONFIG_CONTENT === undefined) {
        process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          agent: { build: { permission: { bash: 'ask', edit: 'ask', external_directory: 'ask' } } },
        });
        console.error(
          '[engine-wire-recorder] configProfile=permission-ask：已注入 agent 级 permission=ask（仅本次录制）',
        );
      } else {
        console.error(
          '[engine-wire-recorder] 警告：OPENCODE_CONFIG_CONTENT 已存在，permission-ask 档不覆盖它（记下的配置档可能名不副实）',
        );
      }
    }
    const observer = createScenarioObserver(args.scenario);
    const host = new mod.OpencodeServerHost();
    const hub = new mod.OpencodeEventHub(host);
    const makeAdapter = (extra = {}) =>
      new mod.OpencodeAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          onSseTap: (evt) => recorder.record('ws', 'in', evt),
          ...extra,
        },
        host,
        hub,
        observer.emit,
      );
    let adapter;
    try {
      if (args.scenario === 'resume') {
        await runResumePhases({ engine: 'opencode', args, observer, recorder, makeAdapter });
      } else {
        adapter = makeAdapter();
        bindScenarioAnswerer(observer, adapter);
        await adapter.start();
        const activePort = (() => {
          try {
            return new URL(host.url).port;
          } catch {
            return undefined;
          }
        })();
        if (activePort !== undefined) ACTIVE_ENGINE_PORTS.add(activePort);
        await prepareScenario(adapter, args);
        await runScenario(adapter, args, observer);
        if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
      }
    } finally {
      await adapter?.dispose().catch(() => undefined);
      const serverPort = (() => {
        try {
          return new URL(host.url).port;
        } catch {
          return undefined;
        }
      })();
      host.stop();
      if (serverPort !== undefined) ACTIVE_ENGINE_PORTS.delete(serverPort);
      const killed = killPortListeners(serverPort);
      if (killed > 0) {
        console.error(`[engine-wire-recorder] 已清理 ${killed} 个残留 opencode serve（端口 ${serverPort}）`);
      }
    }
    return observer.report;
  },

  async omp({ mod, args, recorder, cwd, plan }) {
    const observer = createScenarioObserver(args.scenario);
    const sessionDir = plan.sessionDir;
    mkdirSync(sessionDir, { recursive: true });
    const makeAdapter = (extra = {}) =>
      new mod.OmpAdapter(
        {
          cwd,
          sessionDir,
          turnTimeoutMin: 10,
          createTransport: (options) => createRecordingOmpTransport(mod.OmpTransport, options, recorder),
          ...extra,
        },
        observer.emit,
      );
    return runStandardLifecycle(makeAdapter, { engine: 'omp', args, observer, recorder, supportsCompact: true });
  },
};

export async function runEngine(mod, engine, args, recorder, plan) {
  const runner = ENGINE_RUNNERS[engine];
  if (!runner) {
    throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `未知引擎：${String(engine)}`);
  }
  return runner({ mod, engine, args, recorder, cwd: plan.workspace, plan });
}
