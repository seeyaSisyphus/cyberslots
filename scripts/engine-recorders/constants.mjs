/**
 * engine-wire-recorder 公共常量、错误码、通道注册表与原子落盘原语。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..', '..');
export const REAL_HOME = homedir();
export const DEFAULT_SCENARIO = 'basic-turn';
export const TRAILING_SETTLE_MS = 500;
export const SCENARIO_ACTIVITY_TIMEOUT_MS = 90_000;
export const MAX_BODY_TEXT = 4 * 1024 * 1024;
export const SANITIZER_POLICY = 'wire-sanitize-v2';

/** 写盘与前置探测错误面（selftest / 单测按 code / retryable 断言）。 */
export const RecorderErrorCode = Object.freeze({
  OVERWRITE_RECORDED: 'E_OVERWRITE_RECORDED',
  BAD_ARGS: 'E_BAD_ARGS',
  RECORD_FAILED: 'E_RECORD_FAILED',
  PREFLIGHT_FAILED: 'E_PREFLIGHT_FAILED',
});

/** wire.jsonl 允许的通道枚举（回放侧按 channel 过滤；新增通道必须同批登记）。
 *  proc = stdio 子进程：direction=out 是适配器写入 stdin，in 是适配器从 stdout 读出。 */
export const WIRE_CHANNELS = Object.freeze(['http', 'ws', 'rpc', 'proc']);

export class EngineWireRecorderError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'EngineWireRecorderError';
    this.code = code;
    this.retryable =
      options.retryable ??
      (code !== RecorderErrorCode.BAD_ARGS &&
        code !== RecorderErrorCode.OVERWRITE_RECORDED &&
        code !== RecorderErrorCode.PREFLIGHT_FAILED);
  }
}

/**
 * 引擎注册表 = normalizer / protocolGen / sanitizer 结构键白名单的唯一真源。
 *
 * `preserveKeys` 只放宽「结构键名」：值仍必须过 STRUCTURAL_TOKEN_RE，正文/路径/URL/
 * 敏感键照旧脱敏。dsh/omp 必须是**空集**——白名单只为新增量协议补结构键，
 * 不改旧引擎的录制产物（本次改动前/后逐字节一致）。
 */
/** `background` 场景生命周期契约枚举（与 `src/main/engine/plugins/*.plugin.ts` 的 `protocolProfile.background.scenarioLifecycle` 一一对应）。 */
export const BACKGROUND_SCENARIO_LIFECYCLES = Object.freeze([
  'spontaneous-two-turn',
  'intra-or-spontaneous',
  'held-single-turn',
  'dispatch-pending',
  'subagent-intra-turn',
  'unsupported',
]);

export const ENGINE_DEFAULTS = Object.freeze({
  dsh: Object.freeze({
    normalizer: 'dsh.normalizeFollowItem',
    protocolGen: 'dsh.follow.v1',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'intra-or-spontaneous',
    preserveKeys: Object.freeze([]),
  }),
  kimi: Object.freeze({
    normalizer: 'kimi.kap.wire',
    protocolGen: 'kimi.kap.conv.v1',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'spontaneous-two-turn',
    preserveKeys: Object.freeze([
      'item_id',
      'outcome',
      'end_reason',
      'stage',
      'field',
      'placement',
      'prompt_ids',
      'agent_ids',
      'turn_ids',
      'removed_turn_ids',
      'trigger',
      'permission_mode',
      'notification_id',
      'notification_type',
      'severity',
      'finish_reason',
      'operation',
      'media_type',
      'task_kind',
      'decision',
      'option_ids',
      'state_reason',
      'change',
      'activity',
      'last_turn_outcome',
      'pending_interaction',
    ]),
  }),
  omp: Object.freeze({
    normalizer: 'omp.rpc.frame',
    protocolGen: 'omp.rpc.v2',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'spontaneous-two-turn',
    preserveKeys: Object.freeze([]),
  }),
  pi: Object.freeze({
    normalizer: 'pi.replayEvents',
    protocolGen: 'pi.rpc.v1',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'unsupported',
    preserveKeys: Object.freeze(['id', 'toolCallId', 'sessionId']),
  }),
  opencode: Object.freeze({
    normalizer: 'opencode.onSse',
    protocolGen: 'opencode.sse.v2',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'spontaneous-two-turn',
    preserveKeys: Object.freeze(['sessionID', 'assistantMessageID', 'messageID', 'id', 'callID']),
  }),
  claude: Object.freeze({
    normalizer: 'claude.streamJson',
    protocolGen: 'claude.stream.v1',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'held-single-turn',
    preserveKeys: Object.freeze([
      'subtype',
      'terminal_reason',
      'tool_use_id',
      'parent_tool_use_id',
      'parent_task_id',
      'task_type',
      'command_uuid',
      'new_conversation_id',
      'behavior',
      'permissionMode',
      'compact_result',
      'capabilities',
      'tools',
      'slash_commands',
      'skills',
    ]),
  }),
  codex: Object.freeze({
    normalizer: 'codex.appServer',
    protocolGen: 'codex.appserver.v1',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'subagent-intra-turn',
    preserveKeys: Object.freeze([
      'threadId',
      'itemId',
      'agentThreadId',
      'agentRole',
      'receiverThreadIds',
      'tool',
      'decision',
      'scope',
      'permissions',
      'codexErrorInfo',
      'clientUserMessageId',
    ]),
  }),
  antigravity: Object.freeze({
    normalizer: 'antigravity.acp',
    protocolGen: 'antigravity.acp.v1',
    driverType: 'adapter',
    backgroundScenarioLifecycle: 'dispatch-pending',
    preserveKeys: Object.freeze([
      'jsonrpc',
      'sessionUpdate',
      'optionId',
      'currentValue',
      'configId',
      'TypeName',
      'currentModelId',
      'value',
      'outcome',
    ]),
  }),
});

/** 已登记引擎名（报错/usage 从这里派生，禁止再硬写引擎列表）。 */
export const ENGINE_NAMES = Object.freeze(Object.keys(ENGINE_DEFAULTS));

export function engineDefaults(engine) {
  const defaults = ENGINE_DEFAULTS[engine];
  if (!defaults) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `--engine 只能是 ${ENGINE_NAMES.join(' / ')}，收到：${engine}`,
    );
  }
  return defaults;
}

export function backgroundScenarioLifecycle(engine) {
  return engineDefaults(engine).backgroundScenarioLifecycle;
}

/**
 * 各引擎的最小可回放通道（in/out 必须都有；空缺一律不算完整录制）。
 * **fail-closed**：未登记引擎直接抛错。
 */
export const REQUIRED_CHANNELS = Object.freeze({
  dsh: Object.freeze(['http:out', 'http:in', 'ws:out', 'ws:in']),
  kimi: Object.freeze(['http:out', 'http:in', 'ws:out', 'ws:in']),
  omp: Object.freeze(['rpc:out', 'rpc:in']),
  claude: Object.freeze(['proc:out', 'proc:in']),
  codex: Object.freeze(['proc:out', 'proc:in']),
  antigravity: Object.freeze(['proc:out', 'proc:in']),
  opencode: Object.freeze(['ws:in']),
  pi: Object.freeze(['rpc:out', 'rpc:in']),
});

/** 兼容旧导出名（同一份注册表，不另存副本）。 */
export const REQUIRED_CHANNEL_DIRECTIONS = REQUIRED_CHANNELS;

/** 协议层不把「命令非零退出」映射到状态机的引擎。 */
export const STATUSLESS_FAILURE_ENGINES = Object.freeze(
  new Set(['antigravity', 'dsh', 'pi']),
);

/** 各引擎 cancel 场景可接受的终态。claude/codex 的适配器发 `interrupted`。 */
export const CANCEL_STATES = Object.freeze({
  dsh: Object.freeze(['cancelled']),
  kimi: Object.freeze(['cancelled']),
  omp: Object.freeze(['cancelled']),
  claude: Object.freeze(['cancelled', 'interrupted']),
  codex: Object.freeze(['cancelled', 'interrupted']),
  antigravity: Object.freeze(['cancelled']),
  pi: Object.freeze(['cancelled']),
  opencode: Object.freeze(['cancelled']),
});

export function acceptedCancelStates(engine) {
  if (engine === undefined) return CANCEL_STATES.omp;
  const states = CANCEL_STATES[engine];
  if (!states) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `CANCEL_STATES 未登记引擎：${String(engine)}；请先在注册表登记取消终态`,
    );
  }
  return states;
}

/** 任何已有产物（含 expected）都受保护：未 --force 一律拒绝覆盖。 */
export function assertOutputWritable(outputDir, force) {
  if (force) return;
  const existing = ['snapshot.json', 'wire.jsonl', 'expected.json'].filter((name) =>
    existsSync(join(outputDir, name)),
  );
  if (existing.length > 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.OVERWRITE_RECORDED,
      `${outputDir} 已有 ${existing.join(', ')}；拒绝覆盖，需显式 --force`,
    );
  }
}

export function assertRequiredChannels(lines, engine) {
  const required = REQUIRED_CHANNELS[engine];
  if (!required) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `assertRequiredChannels: 未登记引擎 ${String(engine)}；不允许 fail-open，请先把通道登记进 REQUIRED_CHANNELS`,
    );
  }
  if (lines.length === 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `${engine}: 录制为空，拒绝写 recorded`,
    );
  }
  const protocolLines = lines.filter((line) => line?.payload?.type !== '__non_json__');
  const seen = new Set(protocolLines.map((line) => `${line.channel}:${line.direction}`));
  const missing = required.filter((key) => !seen.has(key));
  if (missing.length > 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `${engine}: 缺少必要通道 ${missing.join(', ')}；拒绝写 recorded`,
    );
  }
}

/** 同目录临时文件 + rename；不跨盘，失败时清理临时文件。 */
export function atomicWriteFile(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(tmp, file);
    } catch (renameErr) {
      const code = renameErr && typeof renameErr === 'object' ? renameErr.code : undefined;
      if (!existsSync(file) || !['EPERM', 'EEXIST', 'EACCES'].includes(code)) throw renameErr;
      rmSync(file, { force: true });
      renameSync(tmp, file);
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不改变原错误 */
    }
    throw err;
  }
}

export function wireJsonl(recorder, header) {
  const lines = header ? [`// ${header}`] : [];
  for (const line of recorder.lines) lines.push(JSON.stringify(line));
  return `${lines.join('\n')}\n`;
}

/** 落盘 wire.jsonl + snapshot.json；永不写（并清理 force 下的陈旧）expected.json。 */
export function writeRecording(outputDir, recorder, meta, options = {}) {
  assertOutputWritable(outputDir, options.force === true);
  if (options.allowIncomplete !== true) assertRequiredChannels(recorder.lines, meta.engine);
  if (options.force === true) {
    rmSync(join(outputDir, 'expected.json'), { force: true });
  }
  const header = [
    'engine-wire-recorder',
    `engine=${meta.engine ?? 'unknown'}`,
    `scenario=${meta.scenario ?? 'unknown'}`,
    "source='recorded'",
    `configProfile=${meta.configProfile ?? 'probe-default'}`,
    'sanitized',
  ].join(' | ');
  atomicWriteFile(join(outputDir, 'wire.jsonl'), wireJsonl(recorder, header));
  const snapshot = {
    description: meta.description,
    engineVersion: meta.engineVersion ?? 'unknown',
    protocolGen: meta.protocolGen ?? 'unknown',
    source: 'recorded',
    engineVersionSource: meta.engineVersionSource ?? 'unknown',
    recordedAt: meta.recordedAt ?? new Date().toISOString(),
    sanitizerPolicy: meta.sanitizerPolicy ?? SANITIZER_POLICY,
    normalizer: meta.normalizer,
    driverType: meta.driverType ?? 'adapter',
    configProfile: meta.configProfile ?? 'probe-default',
    assembly: meta.assembly ?? 'public-adapter-direct',
    ...(meta.serverPolicy ? { serverPolicy: meta.serverPolicy } : {}),
    ...(meta.isolation ? { isolation: meta.isolation } : {}),
    ...(Array.isArray(meta.phases) ? { phases: meta.phases } : {}),
    ...(meta.capabilityProbe && typeof meta.capabilityProbe === 'object'
      ? { capabilityProbe: meta.capabilityProbe }
      : {}),
    ...(meta.modelSwitchProbe && typeof meta.modelSwitchProbe === 'object'
      ? { modelSwitchProbe: meta.modelSwitchProbe }
      : {}),
    ...(meta.sideChannelSchema && typeof meta.sideChannelSchema === 'object'
      ? { sideChannelSchema: meta.sideChannelSchema }
      : {}),
    ...(meta.sideChannelError && typeof meta.sideChannelError === 'object'
      ? {
          sideChannelError: {
            binding: String(meta.sideChannelError.binding ?? ''),
            code: String(meta.sideChannelError.code ?? 'SIDE_CHANNEL_ERROR'),
            ...(typeof meta.sideChannelError.malformedLines === 'number'
              ? { malformedLines: meta.sideChannelError.malformedLines }
              : {}),
            ...(typeof meta.sideChannelError.readErrors === 'number'
              ? { readErrors: meta.sideChannelError.readErrors }
              : {}),
            ...(typeof meta.sideChannelError.parsedRecords === 'number'
              ? { parsedRecords: meta.sideChannelError.parsedRecords }
              : {}),
          },
        }
      : {}),
    ...(typeof meta.modelId === 'string' && meta.modelId !== '' ? { modelId: meta.modelId } : {}),
  };
  atomicWriteFile(join(outputDir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  return { wire: join(outputDir, 'wire.jsonl'), snapshot: join(outputDir, 'snapshot.json') };
}

/** 判断某场景目录是否已存在完整有效的真机录制产物（供 --resume-dir 跳过已完成场景）。 */
export function hasRecordedFixture(outputDir) {
  const snapFile = join(outputDir, 'snapshot.json');
  const wireFile = join(outputDir, 'wire.jsonl');
  if (!existsSync(snapFile) || !existsSync(wireFile)) return false;
  try {
    const snap = JSON.parse(readFileSync(snapFile, 'utf8'));
    if (snap?.source !== 'recorded') return false;
    const wire = readFileSync(wireFile, 'utf8');
    return wire.split('\n').some((line) => line.trim().startsWith('{'));
  } catch {
    return false;
  }
}
