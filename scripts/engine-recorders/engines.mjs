/**
 * engine-wire-recorder 各引擎版本探测、Pre-flight 健康探针与运行时驱动表。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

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

const SAFE_SIDE_CHANNEL_SEG_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const FORBIDDEN_SIDE_CHANNEL_KEYS = new Set([
  'args',
  'input',
  'arguments',
  'answers',
  'metadata',
  'env',
  'headers',
  'rawinput',
  'rawoutput',
]);
const PROTOCOL_CONTAINER_KEYS = new Set([
  'tool_calls',
  'usage',
  'metrics',
  'token_usage',
  'tokenUsage',
  'model_usage',
  'planner_response',
]);
const TOOL_CALL_STRUCTURAL_KEYS = new Set([
  'name',
  'type',
  'id',
  'status',
  'call_id',
  'tool_call_id',
  'duration_ms',
  'durationMs',
]);
const BRAIN_TRANSCRIPT_CHILD_RE =
  /[\\/]brain[\\/]([A-Za-z0-9_.-]{1,64})[\\/]\.system_generated[\\/]logs[\\/](transcript_full\.jsonl|transcript\.jsonl)$/;

/**
 * 从本地旁路 JSONL 记录抽取**零隐私脱敏结构摘要**：
 * 仅保留记录条数、type 计数、深度<=3 且仅沿着显式协议容器白名单向下递归的合法标识符键路径
 * （`tool_calls[]` 仅保留白名单结构键；`parameters`/`params`/`payload`/`files`/`variables`/
 * `context`/`data`/`args`/`answers`/`metadata`/`env`/`headers` 等未知嵌套对象绝不向下递归收集动态键）；
 * 绝不保留任何路径值、正文、命令原文或秘密令牌。
 */
export function extractSanitizedSideChannelSchema(binding, records) {
  const list = Array.isArray(records)
    ? records.filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    : [];
  const typeCounts = {};
  const keyPaths = new Set();
  let stepMetricCount = 0;
  let timestampCount = 0;
  let toolCallCount = 0;

  const collectKeyPaths = (node, prefix, depth, inToolCall = false) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      if (depth >= 3 || node.length === 0) return;
      const limit = Math.min(node.length, 64);
      for (let idx = 0; idx < limit; idx += 1) {
        const el = node[idx];
        if (el !== null && typeof el === 'object' && !Array.isArray(el)) {
          collectKeyPaths(el, `${prefix}[]`, depth + 1, inToolCall);
        }
      }
      return;
    }
    const keys = Object.keys(node);
    if (depth > 0 && keys.length > 64) return;
    for (const k of keys) {
      const lower = k.toLowerCase();
      if (FORBIDDEN_SIDE_CHANNEL_KEYS.has(lower)) continue;
      if (!SAFE_SIDE_CHANNEL_SEG_RE.test(k)) continue;
      if (inToolCall) {
        if (!TOOL_CALL_STRUCTURAL_KEYS.has(k)) continue;
        keyPaths.add(prefix ? `${prefix}.${k}` : k);
        continue;
      }
      const path = prefix ? `${prefix}.${k}` : k;
      keyPaths.add(path);
      if (depth < 3 && PROTOCOL_CONTAINER_KEYS.has(k)) {
        const val = node[k];
        if (val !== null && typeof val === 'object') {
          collectKeyPaths(val, path, depth + 1, k === 'tool_calls');
        }
      }
    }
  };

  for (const rec of list) {
    if (typeof rec.type === 'string' && SAFE_SIDE_CHANNEL_SEG_RE.test(rec.type)) {
      typeCounts[rec.type] = (typeCounts[rec.type] ?? 0) + 1;
    }
    collectKeyPaths(rec, '', 0, false);
    const hasStepMetric =
      typeof rec.input_tokens === 'number' ||
      typeof rec.output_tokens === 'number' ||
      typeof rec.cache_read_tokens === 'number' ||
      typeof rec.cache_write_tokens === 'number' ||
      (rec.usage !== null && typeof rec.usage === 'object' && !Array.isArray(rec.usage));
    if (hasStepMetric) stepMetricCount += 1;
    if (
      (typeof rec.created_at === 'string' && rec.created_at.trim() !== '') ||
      (typeof rec.timestamp === 'string' && rec.timestamp.trim() !== '') ||
      (typeof rec.started_at === 'string' && rec.started_at.trim() !== '') ||
      (typeof rec.completed_at === 'string' && rec.completed_at.trim() !== '') ||
      (typeof rec.updated_at === 'string' && rec.updated_at.trim() !== '')
    ) {
      timestampCount += 1;
    }
    if (Array.isArray(rec.tool_calls)) {
      toolCallCount += rec.tool_calls.length;
    }
  }

  return {
    binding: String(binding ?? ''),
    recordCount: list.length,
    typeCounts: Object.fromEntries(Object.entries(typeCounts).sort(([a], [b]) => a.localeCompare(b))),
    keyPaths: [...keyPaths].sort(),
    metrics: {
      stepMetricCount,
      timestampCount,
      toolCallCount,
    },
  };
}

function isWithinDir(realPath, realRoot) {
  const normPath = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const rel = relative(normRoot, normPath);
  if (!rel) return false;
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return false;
  return !isAbsolute(rel);
}

function tryRealpath(target) {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function collectAntigravityBaseDirs(accountSlot = 1, plan = undefined) {
  const dirs = [];
  const addDir = (p) => {
    if (typeof p === 'string' && p.trim() !== '' && !dirs.includes(p)) dirs.push(p);
  };
  const homes = [];
  if (plan?.tempHome) homes.push(plan.tempHome);
  if (plan?.electronHome) homes.push(plan.electronHome);
  const envHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir();
  if (envHome) homes.push(envHome);
  const uniqueHomes = [...new Set(homes)];

  const slot = Number(accountSlot);
  if (Number.isInteger(slot) && slot > 1) {
    if (typeof plan?.tempRoot === 'string' && plan.tempRoot.trim() !== '') {
      addDir(
        join(
          plan.tempRoot.trim(),
          'electron-user-data',
          'antigravity',
          'accounts',
          `slot-${slot}`,
          'home',
          '.gemini',
          'antigravity-cli',
        ),
      );
    }
    if (typeof plan?.userDataDir === 'string' && plan.userDataDir.trim() !== '') {
      addDir(
        join(
          plan.userDataDir.trim(),
          'antigravity',
          'accounts',
          `slot-${slot}`,
          'home',
          '.gemini',
          'antigravity-cli',
        ),
      );
    }
    const cfgDirs = [];
    if (process.env.XDG_CONFIG_HOME?.trim()) cfgDirs.push(process.env.XDG_CONFIG_HOME.trim());
    if (process.env.APPDATA?.trim()) cfgDirs.push(process.env.APPDATA.trim());
    for (const h of uniqueHomes) {
      cfgDirs.push(
        join(h, '.config'),
        join(h, 'Library', 'Application Support'),
        join(h, 'AppData', 'Roaming'),
      );
    }
    for (const cfgBase of [...new Set(cfgDirs)]) {
      addDir(
        join(cfgBase, 'CyberSlots', 'antigravity', 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli'),
      );
    }
  }

  if (process.env.GEMINI_HOME?.trim()) {
    addDir(join(process.env.GEMINI_HOME.trim(), 'antigravity-cli'));
  }
  for (const h of uniqueHomes) {
    addDir(join(h, '.gemini', 'antigravity-cli'));
  }
  return dirs;
}

function isSafeRegularTranscriptFile(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) return false;
  if (candidate.split(/[\\/]/).includes('..')) return false;
  if (!existsSync(candidate)) return false;
  try {
    const st = lstatSync(candidate);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveSafeTranscriptRealPath(candidate, allowedRealRoots) {
  if (!isSafeRegularTranscriptFile(candidate)) return undefined;
  const realPath = tryRealpath(candidate);
  if (!realPath) return undefined;
  if (!allowedRealRoots.some((realRoot) => isWithinDir(realPath, realRoot))) return undefined;
  return realPath;
}

/**
 * @param {string} childId
 * @param {number} [accountSlot]
 * @param {{ tempRoot?: string; userDataDir?: string; tempHome?: string; electronHome?: string }} [plan]
 * @returns {string | undefined}
 */
export function findAntigravityChildTranscriptFile(childId, accountSlot = 1, plan = undefined) {
  if (!SAFE_SIDE_CHANNEL_SEG_RE.test(String(childId ?? '')) || String(childId).includes('..')) {
    return undefined;
  }
  const appDataCandidates = collectAntigravityBaseDirs(accountSlot, plan);
  for (const base of appDataCandidates) {
    const realBase = tryRealpath(base);
    if (!realBase) continue;
    for (const file of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(base, 'brain', childId, '.system_generated', 'logs', file);
      if (resolveSafeTranscriptRealPath(candidate, [realBase])) return candidate;
    }
  }
  return undefined;
}

/**
 * @param {{ getSubagentChildIds?: () => string[]; getSubagentSessionFiles?: () => string[] }} observer
 * @param {number} [accountSlot]
 * @param {{ tempRoot?: string; userDataDir?: string; tempHome?: string; electronHome?: string }} [plan]
 * @returns {{ sideChannelSchema?: ReturnType<typeof extractSanitizedSideChannelSchema>; sideChannelError?: { binding: string; code: string; malformedLines: number; readErrors: number; parsedRecords: number } } | undefined}
 */
export function readAntigravitySideChannelSchema(observer, accountSlot = 1, plan = undefined) {
  const childIds =
    typeof observer.getSubagentChildIds === 'function' ? observer.getSubagentChildIds() : [];
  const sessionFiles =
    typeof observer.getSubagentSessionFiles === 'function' ? observer.getSubagentSessionFiles() : [];

  const allowedRealRoots = [];
  const seenRealRoots = new Set();
  for (const base of collectAntigravityBaseDirs(accountSlot, plan)) {
    const realBase = tryRealpath(base);
    if (!realBase) continue;
    const rootKey = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
    if (seenRealRoots.has(rootKey)) continue;
    seenRealRoots.add(rootKey);
    allowedRealRoots.push(realBase);
  }

  const sessionEntriesByChild = new Map();
  const extraSessionFiles = [];
  for (const sf of sessionFiles) {
    if (typeof sf !== 'string' || !isAbsolute(sf)) continue;
    const realPath = resolveSafeTranscriptRealPath(sf, allowedRealRoots);
    if (!realPath) continue;
    const match = sf.match(BRAIN_TRANSCRIPT_CHILD_RE) ?? realPath.match(BRAIN_TRANSCRIPT_CHILD_RE);
    if (match) {
      const childId = match[1].toLowerCase();
      const fileName = match[2];
      const prev = sessionEntriesByChild.get(childId);
      if (!prev || (prev.fileName !== 'transcript_full.jsonl' && fileName === 'transcript_full.jsonl')) {
        sessionEntriesByChild.set(childId, { path: sf, realPath, fileName });
      }
    } else {
      extraSessionFiles.push({ path: sf, realPath });
    }
  }

  const candidateFiles = [];
  const seenRealFiles = new Set();
  const coveredChildIds = new Set();
  const addUniqueFile = (filePath, realPath) => {
    const realKey = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
    if (seenRealFiles.has(realKey)) return;
    seenRealFiles.add(realKey);
    candidateFiles.push(filePath);
  };

  for (const [childId, entry] of sessionEntriesByChild) {
    coveredChildIds.add(childId);
    coveredChildIds.add(childId.toLowerCase());
    addUniqueFile(entry.path, entry.realPath);
  }
  for (const entry of extraSessionFiles) {
    addUniqueFile(entry.path, entry.realPath);
  }
  for (const childId of childIds) {
    if (typeof childId !== 'string' || !SAFE_SIDE_CHANNEL_SEG_RE.test(childId) || childId.includes('..')) {
      continue;
    }
    if (coveredChildIds.has(childId) || coveredChildIds.has(childId.toLowerCase())) continue;
    const file = findAntigravityChildTranscriptFile(childId, accountSlot, plan);
    if (!file) continue;
    const realPath = resolveSafeTranscriptRealPath(file, allowedRealRoots);
    if (!realPath) continue;
    coveredChildIds.add(childId);
    coveredChildIds.add(childId.toLowerCase());
    addUniqueFile(file, realPath);
  }

  const records = [];
  let malformedLines = 0;
  let readErrors = 0;
  for (const file of candidateFiles) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      readErrors += 1;
      continue;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed);
        else malformedLines += 1;
      } catch {
        malformedLines += 1;
      }
    }
  }
  const sideChannelError =
    malformedLines > 0 || readErrors > 0
      ? {
          binding: 'antigravity.subagent.brain',
          code: records.length > 0 ? 'SIDE_CHANNEL_PARTIAL_CORRUPT' : readErrors > 0 ? 'SIDE_CHANNEL_READ_ERROR' : 'SIDE_CHANNEL_CORRUPT',
          malformedLines,
          readErrors,
          parsedRecords: records.length,
        }
      : undefined;
  if (records.length === 0) {
    return sideChannelError ? { sideChannelError } : undefined;
  }
  return {
    sideChannelSchema: extractSanitizedSideChannelSchema('antigravity.subagent.brain', records),
    ...(sideChannelError ? { sideChannelError } : {}),
  };
}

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

/**
 * 把场景定义里的作答时机/选项显式传给观察器。
 *
 * 观察器也会从已注册定义里回退解析，但真实 runner 显式传一份才不会被
 * 「只在 replay/selftest 里注册过定义」的路径掩盖 —— 录真机时必须生效。
 */
function observerOptionsFor(args) {
  const definition = args?.scenarioDefinition;
  if (!definition || typeof definition !== 'object') return {};
  return {
    ...(typeof definition.answerTiming === 'string' ? { answerTiming: definition.answerTiming } : {}),
    ...(definition.options && typeof definition.options === 'object' ? definition.options : {}),
  };
}

function createObserver(args, engine = undefined) {
  return createScenarioObserver(args.scenario, engine, observerOptionsFor(args));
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
    await prepareScenario(adapter, args, observer);
    await runScenario(adapter, args, observer);
    if (supportsCompact && args.scenario === 'compact') {
      await runCompactPhase(adapter, observer, recorder);
    }
  } finally {
    await adapter.dispose().catch(() => undefined);
  }
  return observer.report;
}


/** pi 提问面探针：写一个只在 agent_start 触发一次的扩展，走官方 `ctx.ui` 对话框通道。 */
function writePiUiProbeExtension(dir, method) {
  const file = `${dir}/wire-ui-${method}.mjs`;
  const call =
    method === 'select'
      ? "const value = await ctx.ui.select('WIRE question', ['red', 'blue']);"
      : "const value = await ctx.ui.input('WIRE free text', 'type something...');";
  writeFileSync(
    file,
    [
      'export default function (pi) {',
      '  let fired = false;',
      "  pi.on('agent_start', async (_event, ctx) => {",
      "    if (fired || ctx.mode !== 'rpc') return;",
      '    fired = true;',
      `    ${call}`,
      "    ctx.ui.notify(`WIRE_UI_ANSWER:${String(value)}`, 'info');",
      '  });',
      '}',
      '',
    ].join('\n'),
  );
  return file;
}

const ENGINE_RUNNERS = {
  async dsh({ mod, args, recorder, cwd }) {
    const observer = createObserver(args);
    const host = new mod.DshServerHost({});
    const makeAdapter = (extra = {}) =>
      new mod.DshAdapter(
        {
          cwd,
          sessionId: `wire-${Date.now().toString(36)}`,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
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
    const observer = createObserver(args);
    const host = new mod.KapServerHost({ adoptExternal: false });
    const catalog = await host.fetchModelCatalog().catch(() => []);
    const modelId = args.modelId ?? catalog[0]?.model;
    const makeAdapter = (extra = {}) =>
      new mod.KimiKapAdapter(
        { host, cwd, ...(modelId ? { modelId } : {}), permissionMode: 'default', turnTimeoutMin: 10, ...(args.effort ? { effort: args.effort } : {}), ...extra },
        observer.emit,
      );
    try {
      return await runStandardLifecycle(makeAdapter, { engine: 'kimi', args, observer, recorder, supportsCompact: true });
    } finally {
      host.stop();
    }
  },

  async claude({ mod, engine, args, recorder, cwd }) {
    const observer = createObserver(args);
    const AdapterCtor = engine === 'claude' ? mod.ClaudeAdapter : mod.CodexAdapter;
    const makeAdapter = (extra = {}) =>
      new AdapterCtor(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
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

  async antigravity({ mod, args, recorder, cwd, plan }) {
    const observer = createObserver(args);
    const procTap = createAntigravityProcTap(recorder);
    const makeAdapter = (extra = {}) =>
      new mod.AntigravityAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          accountSlot: args.antigravitySlot ?? 1,
          credentialIsolated: true,
          quota: mod.DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
          createProcess: (options) =>
            mod.createAntigravityAcpProcess({ ...options, tap: procTap.tap }),
          ...extra,
        },
        observer.emit,
      );
    try {
      const report = await runStandardLifecycle(makeAdapter, { engine: 'antigravity', args, observer, recorder, supportsCompact: false });
      const side = readAntigravitySideChannelSchema(observer, args.antigravitySlot ?? 1, plan);
      if (side?.sideChannelSchema) report.sideChannelSchema = side.sideChannelSchema;
      if (side?.sideChannelError) report.sideChannelError = side.sideChannelError;
      return report;
    } finally {
      procTap.flush();
    }
  },

  async pi({ mod, args, recorder, cwd, plan }) {
    process.env.PI_NODE = process.env.PI_NODE ?? process.execPath;
    // 传引擎 id：pi 是**延迟落盘**引擎（首条消息才建 .jsonl），observer 需要允许
    // 用 `session.meta.patch.engineSessionId` 兜底会话锚点，否则 resume 录制必然失败。
    const observer = createObserver(args, 'pi');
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
    const uiProbeExtension =
      args.scenario === 'question'
        ? writePiUiProbeExtension(piSessionDir, 'select')
        : args.scenario === 'question-free-text'
          ? writePiUiProbeExtension(piSessionDir, 'input')
          : undefined;
    const makeAdapter = (extra = {}) =>
      new mod.PiAdapter(
        {
          cwd,
          sessionDir: piSessionDir,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
          ...(args.systemPrompt ? { systemPrompt: args.systemPrompt } : {}),
          ...(uiProbeExtension ? { extraExtensions: [uiProbeExtension] } : {}),
          createChannel: (options) => tapChannel(mod.createPiProcessChannel(tapOptions(options))),
          ...extra,
        },
        observer.emit,
      );
    return runStandardLifecycle(makeAdapter, { engine: 'pi', args, observer, recorder, supportsCompact: true });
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
    const observer = createObserver(args);
    const host = new mod.OpencodeServerHost();
    const hub = new mod.OpencodeEventHub(host);
    const makeAdapter = (extra = {}) =>
      new mod.OpencodeAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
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
        await prepareScenario(adapter, args, observer);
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
    const observer = createObserver(args);
    const sessionDir = plan.sessionDir;
    mkdirSync(sessionDir, { recursive: true });
    const makeAdapter = (extra = {}) =>
      new mod.OmpAdapter(
        {
          cwd,
          sessionDir,
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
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
