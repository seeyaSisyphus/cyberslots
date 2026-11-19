import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type {
  SessionMeta,
  SubagentTranscriptEntry,
  ToolCallContent,
  WorkflowAgentTranscript,
} from '@shared/types';
import { isAntigravityAccountSlot, type AntigravityAccountSlotId } from '@shared/antigravity';

import { log } from '../../log/logger';
import {
  collectAntigravityReadOnlySlotContexts,
  realDescendantPath,
} from '../../swarm/swarmPath';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { acpSwarmWorkerName, acpToolKind, antigravityArg } from './antigravityAcp';
import { str } from './antigravityProtocol';
import { canonicalSwarmToolName } from './dialect';
import { agyRecord } from './dialect/wireParse';
import {
  antigravityAppDataPath,
  antigravityTranscriptCandidates,
  buildTranscriptToolCallUpdate,
  isValidAntigravitySessionId,
  parseAntigravityTranscriptStep,
  resolveAntigravityTranscriptFile,
  streamCompleteLines,
  type AntigravityTranscriptStep,
  type TranscriptToolCall,
} from './antigravityTranscriptWatch';

export const ANTIGRAVITY_SUBAGENT_FILE_MAX_BYTES = 4 * 1024 * 1024;
export const ANTIGRAVITY_SUBAGENT_FILE_MAX_ENTRIES = 20_000;
const FILE_READ_CHUNK_BYTES = 64 * 1024;

export interface AntigravityTranscriptToolDescription {
  toolName: string;
  toolKind: string;
  text: string;
  input?: string;
}

/**
 * 将 `brain/<child>/transcript_full.jsonl` 中的工具调用投影为 `SubagentTranscriptEntry` 契约口径：
 *  - `toolName` 恒保留引擎原始工具名（契约 438）；
 *  - `toolKind === 'execute'` 时 `text` 为原始命令行（契约 364）；
 *  - `input` 保留完整入参 JSON（契约 225）。
 */
export function describeAntigravityTranscriptToolCall(
  call: TranscriptToolCall,
  cwd: string,
): AntigravityTranscriptToolDescription {
  const update = buildTranscriptToolCallUpdate(call, cwd);
  const rawInput: Record<string, unknown> = agyRecord(update.rawInput) ?? { name: call.name, ...call.args };
  const toolKind = acpToolKind(str(update.kind), rawInput, str(update.title), call.name);
  const rawPath =
    str(call.args.Path) ??
    str(call.args.path) ??
    str(call.args.TargetFile) ??
    str(call.args.target_file) ??
    str(call.args.DirectoryPath) ??
    str(call.args.SearchPath) ??
    str(call.args.AbsolutePath);
  const displayPath =
    rawPath && cwd && isAbsolute(rawPath) ? relative(cwd, rawPath) || rawPath : rawPath;

  const queryText =
    str(call.args.Query) ??
    str(call.args.Pattern) ??
    str(call.args.query) ??
    str(call.args.pattern);

  let text: string;
  if (toolKind === 'execute') {
    text = str(call.args.CommandLine) ?? str(call.args.command) ?? call.name;
  } else if (toolKind === 'search' || (toolKind === 'read' && queryText !== undefined)) {
    text = queryText ?? displayPath ?? call.name;
  } else if (toolKind === 'read' || toolKind === 'edit') {
    text = displayPath ?? call.name;
  } else if (canonicalSwarmToolName(call.name) !== undefined) {
    text =
      (toolKind === 'task' ? acpSwarmWorkerName(rawInput) : undefined) ??
      str(update.title) ??
      call.name;
  } else if (toolKind === 'task') {
    const promptLine = (str(call.args.Prompt) ?? str(call.args.prompt))?.split(/\r?\n/, 1)[0]?.trim();
    text = antigravityArg(call.args, 'role', 'subagent_type', 'type_name') ?? promptLine ?? call.name;
  } else if (call.name.toLowerCase() === 'send_message') {
    text = str(call.args.Recipient) ?? str(call.args.recipient) ?? call.name;
  } else {
    text =
      displayPath ??
      str(call.args.Url) ??
      str(call.args.url) ??
      call.name;
  }

  const input = Object.keys(call.args).length > 0 ? JSON.stringify(call.args) : undefined;
  return { toolName: call.name, toolKind, text, ...(input !== undefined ? { input } : {}) };
}

function transcriptToolCallId(stepIndex: number, childTag?: string): string {
  return childTag ? `${childTag}_tx_step_${stepIndex}` : `tx_step_${stepIndex}`;
}

/** 把单条解析出的子代理步骤推进 `SubagentStream`（`system` 步骤不入转录流）。 */
export function pushAntigravityStepToStream(
  stream: SubagentStream,
  step: AntigravityTranscriptStep,
  options: { cwd: string; childTag?: string; openedTools: Map<number, string> },
): void {
  if (step.kind === 'system') return;

  if (step.kind === 'planner') {
    if (step.thinking) {
      const prevKind = stream.transcript.at(-1)?.kind;
      if (prevKind !== 'think') stream.clearLineSource();
      stream.pushThink(prevKind === 'think' ? `\n\n${step.thinking}` : step.thinking);
    }
    for (const call of step.toolCalls) {
      const toolCallId = transcriptToolCallId(call.resultStepIndex, options.childTag);
      const desc = describeAntigravityTranscriptToolCall(call, options.cwd);
      options.openedTools.set(call.resultStepIndex, toolCallId);
      const lineHead = desc.text.split(/\r?\n/, 1)[0]?.trim() || call.name;
      stream.clearLineSource();
      stream.setLine(`⚙ ${lineHead}`, { force: true });
      stream.pushToolCall({
        toolCallId,
        toolName: desc.toolName,
        toolKind: desc.toolKind,
        text: desc.text,
        ...(desc.input !== undefined ? { input: desc.input } : {}),
      });
    }
    if (step.content) {
      const prevKind = stream.transcript.at(-1)?.kind;
      if (prevKind !== 'text') stream.clearLineSource();
      stream.pushText(prevKind === 'text' ? `\n\n${step.content}` : step.content);
    }
    return;
  }
  if (step.kind === 'checkpoint') return;

  const toolCallId = options.openedTools.get(step.stepIndex);
  if (!toolCallId) return;
  if (step.status === 'RUNNING') {
    stream.patchTool(toolCallId, {
      streaming: true,
      ...(step.content !== undefined ? { output: step.content } : {}),
    });
    return;
  }
  options.openedTools.delete(step.stepIndex);
  const ok = !(step.status === 'ERROR' || step.status === 'INVALID');
  const output = step.content ?? step.error;
  const patched = stream.patchTool(toolCallId, {
    streaming: false,
    ok,
    ...(output !== undefined ? { output } : {}),
  });
  if (!patched) {
    stream.pushToolResult({
      toolCallId,
      ok,
      ...(output !== undefined ? { output } : {}),
    });
  }
}

export interface AntigravitySubagentTailSnapshot {
  line?: string;
  transcript?: SubagentTranscriptEntry[];
  model?: string;
  modelsUsed?: string[];
}

interface TrackedChildStream {
  childId: string;
  ordinal: number;
  childTag?: string;
  stream: SubagentStream;
  openedTools: Map<number, string>;
  modelsUsed: string[];
  file?: string;
  offset: number;
  lastStepIndex: number;
  skipUntilStepIndex: number;
  settled: boolean;
}

interface TrackedCallStreams {
  callId: string;
  children: Map<string, TrackedChildStream>;
  latestLine: string;
  suppressEmit: boolean;
  lastEmittedModelSig: string;
  emittedDuringPoll: boolean;
}

function collectCallModelMeta(call: TrackedCallStreams): { model?: string; modelsUsed?: string[] } {
  const models: string[] = [];
  for (const entry of call.children.values()) {
    for (const m of entry.modelsUsed) {
      if (!models.includes(m)) models.push(m);
    }
  }
  if (models.length === 0) return {};
  return {
    model: models[models.length - 1]!,
    ...(models.length > 1 ? { modelsUsed: models } : {}),
  };
}

export interface AntigravitySubagentTranscriptTailerHost {
  cwd(): string;
  acpArgs(): readonly string[];
  env(): NodeJS.ProcessEnv | undefined;
  pollMs(): number;
  isDisposed(): boolean;
  onProgress(callId: string, progress: AntigravitySubagentTailSnapshot): void;
}

/**
 * 尾随运行中 Antigravity 子代理的本地 `brain/<childId>/.system_generated/logs/transcript_full.jsonl`：
 *  - 子代理与父会话各自独立落盘，因此在父回合进行中（`turnActive=true`）及后台等待期间都可持续轮询；
 *  - 经共享 `SubagentStream` 组装增量 `progress.transcript` / `progress.line`；
 *  - 子代理结算前先同步补读一次并 `close()`，绝不丢最后一截。
 */
export class AntigravitySubagentTranscriptTailer {
  private readonly calls = new Map<string, TrackedCallStreams>();
  private readonly childToCall = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly getHost: () => AntigravitySubagentTranscriptTailerHost) {}

  track(callId: string, childIds: readonly string[]): void {
    if (this.getHost().isDisposed() || childIds.length === 0) return;
    let call = this.calls.get(callId);
    if (!call) {
      call = {
        callId,
        children: new Map(),
        latestLine: '',
        suppressEmit: false,
        lastEmittedModelSig: '',
        emittedDuringPoll: false,
      };
      this.calls.set(callId, call);
    }
    const newlyAdded: TrackedChildStream[] = [];
    for (const childId of childIds) {
      if (!isValidAntigravitySessionId(childId)) continue;
      if (call.children.has(childId)) continue;
      const ordinal = call.children.size;
      const childTag = ordinal > 0 ? `c${ordinal}` : undefined;
      const state: TrackedChildStream = {
        childId,
        ordinal,
        ...(childTag !== undefined ? { childTag } : {}),
        stream: new SubagentStream(
          {
            emit: (frame) => this.handleStreamFrame(callId, frame),
          },
          { seqBase: ordinal * 1_000_000 },
        ),
        openedTools: new Map(),
        modelsUsed: [],
        offset: 0,
        lastStepIndex: -1,
        skipUntilStepIndex: -1,
        settled: false,
      };
      call.children.set(childId, state);
      this.childToCall.set(childId, callId);
      newlyAdded.push(state);
    }
    for (const child of newlyAdded) {
      this.pollChild(call, child);
    }
    this.ensureTimerIfActive();
  }

  /** 子代理结算：先同步补读遗留增量，再 flush/close 对应 stream，返回卡上当前可写入的 `progress` 快照。 */
  settleChild(
    childId: string,
    emitProgress: boolean,
  ): AntigravitySubagentTailSnapshot | undefined {
    const callId = this.childToCall.get(childId);
    if (!callId) return undefined;
    const call = this.calls.get(callId);
    const child = call?.children.get(childId);
    if (!call || !child) {
      this.childToCall.delete(childId);
      return undefined;
    }

    if (!child.settled) {
      // 同步补读 + close() 时压制中间增量事件，由调用方在结算帧一次性合入终态卡。
      call.suppressEmit = true;
      try {
        if (emitProgress && !this.getHost().isDisposed()) {
          this.pollChild(call, child);
        }
        child.stream.close();
        if (child.stream.line) call.latestLine = child.stream.line;
        child.settled = true;
      } finally {
        call.suppressEmit = false;
      }
    }

    const transcript = [...call.children.values()].flatMap((entry) => [...entry.stream.transcript]);
    const line = call.latestLine || child.stream.line;
    const modelMeta = collectCallModelMeta(call);
    const hasRunningSibling = [...call.children.values()].some((entry) => !entry.settled);
    if (!hasRunningSibling) {
      this.cleanupCall(callId);
    } else {
      this.ensureTimerIfActive();
    }
    if (transcript.length === 0 && !line && !modelMeta.model) return undefined;
    return {
      ...(line ? { line } : {}),
      ...(transcript.length > 0 ? { transcript } : {}),
      ...modelMeta,
    };
  }

  forgetCall(callId: string): void {
    this.cleanupCall(callId);
  }

  /** 取消或退出前尽可能同步补读在途步，并在停表后清理定时器（disposed 时静默不发事件）。 */
  interruptAll(): Map<string, AntigravitySubagentTailSnapshot> {
    const snapshots = new Map<string, AntigravitySubagentTailSnapshot>();
    for (const [callId, call] of [...this.calls]) {
      call.suppressEmit = true;
      try {
        for (const child of call.children.values()) {
          if (child.settled) continue;
          if (!this.getHost().isDisposed()) {
            this.pollChild(call, child);
          }
          child.stream.close();
          if (child.stream.line) call.latestLine = child.stream.line;
          child.settled = true;
        }
      } finally {
        call.suppressEmit = false;
      }
      const transcript = [...call.children.values()].flatMap((entry) => [...entry.stream.transcript]);
      const line = call.latestLine;
      const modelMeta = collectCallModelMeta(call);
      if (transcript.length > 0 || line || modelMeta.model) {
        snapshots.set(callId, {
          ...(line ? { line } : {}),
          ...(transcript.length > 0 ? { transcript } : {}),
          ...modelMeta,
        });
      }
      this.cleanupCall(callId);
    }
    return snapshots;
  }

  dispose(): void {
    this.stopTimer();
    for (const call of this.calls.values()) {
      for (const child of call.children.values()) {
        child.stream.cancel();
      }
    }
    this.calls.clear();
    this.childToCall.clear();
  }

  private handleStreamFrame(callId: string, frame: SubagentProgressFrame): void {
    const host = this.getHost();
    if (host.isDisposed()) return;
    const call = this.calls.get(callId);
    if (!call) return;
    if (frame.line) call.latestLine = frame.line;
    if (call.suppressEmit) return;
    const modelMeta = collectCallModelMeta(call);
    call.lastEmittedModelSig = modelMeta.modelsUsed?.join('\n') ?? modelMeta.model ?? '';
    call.emittedDuringPoll = true;
    host.onProgress(callId, {
      ...(frame.line ? { line: frame.line } : {}),
      ...(frame.transcript && frame.transcript.length > 0 ? { transcript: frame.transcript } : {}),
      ...modelMeta,
    });
  }

  private pollChild(call: TrackedCallStreams, child: TrackedChildStream): void {
    const host = this.getHost();
    if (host.isDisposed() || child.settled) return;
    const file = resolveAntigravityTranscriptFile(child.childId, host.acpArgs(), host.env());
    if (!file) return;

    if (child.file && child.file !== file) {
      // 从 transcript.jsonl 切换到 transcript_full.jsonl：游标与去重基准必须归零（仅用 lastStepIndex 跳过已消费步）。
      child.offset = 0;
      child.skipUntilStepIndex = child.lastStepIndex;
      child.openedTools.clear();
    }
    child.file = file;

    const prevOffset = child.offset;
    try {
      if (prevOffset > 0 && statSync(file).size < prevOffset) {
        child.skipUntilStepIndex = child.lastStepIndex;
        child.openedTools.clear();
      }
    } catch {
      return;
    }
    const cwd = host.cwd();
    call.emittedDuringPoll = false;
    const { consumedOffset } = streamCompleteLines(file, prevOffset, (line) => {
      const step = parseAntigravityTranscriptStep(line);
      if (!step) return;
      if (step.stepIndex <= child.skipUntilStepIndex) return;
      child.skipUntilStepIndex = -1;
      child.lastStepIndex = Math.max(child.lastStepIndex, step.stepIndex);
      if (step.kind === 'planner' && step.model && !child.modelsUsed.includes(step.model)) {
        child.modelsUsed.push(step.model);
      }
      pushAntigravityStepToStream(child.stream, step, {
        cwd,
        ...(child.childTag !== undefined ? { childTag: child.childTag } : {}),
        openedTools: child.openedTools,
      });
    });

    child.offset = consumedOffset;
    if (!call.suppressEmit && !host.isDisposed()) {
      const modelMeta = collectCallModelMeta(call);
      const nextSig = modelMeta.modelsUsed?.join('\n') ?? modelMeta.model ?? '';
      if (nextSig && nextSig !== call.lastEmittedModelSig && !call.emittedDuringPoll) {
        call.lastEmittedModelSig = nextSig;
        host.onProgress(call.callId, { ...modelMeta });
      }
    }
  }

  private pollOnce(): void {
    if (this.getHost().isDisposed()) {
      this.dispose();
      return;
    }
    for (const call of [...this.calls.values()]) {
      for (const child of [...call.children.values()]) {
        if (!child.settled) this.pollChild(call, child);
      }
    }
  }

  private hasActiveChildren(): boolean {
    for (const call of this.calls.values()) {
      for (const child of call.children.values()) {
        if (!child.settled) return true;
      }
    }
    return false;
  }

  private ensureTimerIfActive(): void {
    if (this.timer || this.getHost().isDisposed() || !this.hasActiveChildren()) return;
    const pollMs = Math.max(5, this.getHost().pollMs());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pollOnce();
      this.ensureTimerIfActive();
    }, pollMs);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private cleanupCall(callId: string): void {
    const call = this.calls.get(callId);
    if (!call) return;
    for (const child of call.children.values()) {
      child.stream.cancel();
      this.childToCall.delete(child.childId);
    }
    this.calls.delete(callId);
    if (!this.hasActiveChildren()) this.stopTimer();
  }
}

/** 按槽位推导只读的 `acpArgs` / `env`（绝不触发 `accountPool` 建目录或改全局配置）。 */
export function antigravitySlotTranscriptContext(
  slot: AntigravityAccountSlotId | number | undefined,
  userDataDir: string | undefined,
): { acpArgs: string[]; env?: NodeJS.ProcessEnv } {
  if (!isAntigravityAccountSlot(slot) || slot === 1 || !userDataDir) {
    return { acpArgs: ['acp'] };
  }
  const home = join(userDataDir, 'antigravity', 'accounts', `slot-${slot}`, 'home');
  const geminiDir = join(home, '.gemini');
  const appDataDir = 'antigravity-cli';
  return {
    acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', appDataDir],
    env: { HOME: home, USERPROFILE: home, GEMINI_HOME: geminiDir },
  };
}

/** 枚举当前工作区及历史已初始化槽位的只读上下文（首选槽位优先，再按槽位号升序含默认槽 1）。 */
function collectAntigravityTranscriptContexts(
  preferredSlot: AntigravityAccountSlotId | number | undefined,
  userDataDir: string | undefined,
): Array<{ acpArgs: string[]; env?: NodeJS.ProcessEnv }> {
  return collectAntigravityReadOnlySlotContexts(preferredSlot, userDataDir);
}

/** 根据账号槽位定位子代理转录候选文件路径（不触碰磁盘；跨槽位交接后回查旧槽位已落盘文件）。 */
export function antigravitySubagentTranscriptPath(
  childId: string,
  slot: AntigravityAccountSlotId | number | undefined,
  userDataDir: string | undefined,
): string | undefined {
  if (!isValidAntigravitySessionId(childId)) return undefined;
  const contexts = collectAntigravityTranscriptContexts(slot, userDataDir);
  for (const ctx of contexts) {
    const found = resolveAntigravityTranscriptFile(childId, ctx.acpArgs, ctx.env);
    if (found) return found;
  }
  const primary = contexts[0]!;
  return antigravityTranscriptCandidates(childId, primary.acpArgs, primary.env)[0];
}

function isWithinDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function sameLexicalAndAnchored(candidate: string, allowed: string): boolean {
  const resolvedCandidate = resolve(candidate);
  const resolvedAllowed = resolve(allowed);
  if (resolvedCandidate !== resolvedAllowed) return false;
  try {
    const allowedDir = dirname(resolvedAllowed);
    if (existsSync(allowedDir) && existsSync(resolvedCandidate)) {
      if (!isWithinDir(realpathSync(allowedDir), realpathSync(resolvedCandidate))) return false;
      if (basename(allowedDir) === 'logs') {
        const brainRoot = resolve(allowedDir, '..', '..', '..');
        if (!realDescendantPath(brainRoot, resolvedCandidate)) return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

function resolveSiblingFallback(target: string, allowedFiles: readonly string[]): string | undefined {
  const targetDir = dirname(resolve(target));
  for (const allowed of allowedFiles) {
    if (!sameLexicalAndAnchored(target, allowed)) continue;
    if (existsSync(target)) return target;
    for (const candidate of allowedFiles) {
      if (
        dirname(resolve(candidate)) === targetDir &&
        existsSync(candidate) &&
        sameLexicalAndAnchored(candidate, candidate)
      ) {
        return candidate;
      }
    }
    return target;
  }
  return undefined;
}

const TRANSCRIPT_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function readBytesChunk(file: string, start: number, size: number): { chunk: Buffer; actualStart: number } | undefined {
  const fd = openSync(file, TRANSCRIPT_READ_FLAGS);
  try {
    const stat = fstatSync(fd);
    const total = Math.max(0, stat.size - start);
    const buf = Buffer.allocUnsafe(Math.min(size, Math.max(0, total)));
    let filled = 0;
    let cursor = start;
    while (filled < buf.length) {
      const n = readSync(fd, buf, filled, Math.min(FILE_READ_CHUNK_BYTES, buf.length - filled), cursor);
      if (n <= 0) break;
      filled += n;
      cursor += n;
    }
    return { chunk: filled === buf.length ? buf : buf.subarray(0, filled), actualStart: start };
  } catch (err) {
    log.debug('engine.antigravity', 'read subagent transcript chunk failed', {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export interface ReadAntigravitySubagentTranscriptOptions {
  allowedFiles: readonly string[];
  cwd?: string;
  fromByte?: number;
  seqBase?: number;
}

/**
 * 读取 Antigravity 子代理本地 `transcript_full.jsonl`（严格锚定在 `allowedFiles` 列表内）：
 *  - 锚外路径一律返回 `{ unavailable: true, source: 'file' }`，绝不读任意 `.jsonl`；
 *  - 支持 `fromByte` / `seqBase` 增量轮询、`fromByte > size` 重置与 4MB/20k 尾部保护；
 *  - 跳过 `system`（父派发 `SYSTEM_MESSAGE`），工具调用按 `toolCallId` 配对 `tool_result`。
 */
export async function readAntigravitySubagentTranscriptFile(
  filePath: string,
  options: ReadAntigravitySubagentTranscriptOptions,
): Promise<WorkflowAgentTranscript> {
  if (!filePath || options.allowedFiles.length === 0) {
    return { entries: [], unavailable: true, source: 'file' };
  }
  const anchored = resolveSiblingFallback(filePath, options.allowedFiles);
  if (!anchored) {
    return { entries: [], unavailable: true, source: 'file' };
  }
  if (!existsSync(anchored)) {
    return { entries: [], missing: true, source: 'file' };
  }

  let fileSize = 0;
  try {
    const fd = openSync(anchored, TRANSCRIPT_READ_FLAGS);
    try {
      fileSize = fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch {
    return { entries: [], unavailable: true, source: 'file' };
  }

  const requestedFrom = Math.max(0, options.fromByte ?? 0);
  const reset = requestedFrom > fileSize;
  const fromByte = reset ? 0 : requestedFrom;
  if (fileSize === fromByte) {
    return {
      entries: [],
      nextByte: fileSize,
      nextSeq: options.seqBase ?? 0,
      ...(reset ? { reset: true } : {}),
      source: 'file',
    };
  }

  let tooLarge = false;
  let readStart = fromByte;
  let skipFirstPartialLine = false;
  if (fileSize - fromByte > ANTIGRAVITY_SUBAGENT_FILE_MAX_BYTES) {
    tooLarge = true;
    readStart = Math.max(fromByte, fileSize - ANTIGRAVITY_SUBAGENT_FILE_MAX_BYTES);
    skipFirstPartialLine = readStart > 0;
  }

  const read = readBytesChunk(anchored, readStart, fileSize - readStart);
  if (!read) return { entries: [], unavailable: true, source: 'file' };

  const lastNewline = read.chunk.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    return {
      entries: [],
      nextByte: fromByte,
      nextSeq: options.seqBase ?? 0,
      ...(reset ? { reset: true } : {}),
      ...(tooLarge ? { tooLarge: true } : {}),
      source: 'file',
    };
  }

  const nextByte = readStart + lastNewline + 1;
  let text = read.chunk.subarray(0, lastNewline).toString('utf8');
  if (skipFirstPartialLine) {
    const firstNewline = text.indexOf('\n');
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
  }

  const entries: SubagentTranscriptEntry[] = [];
  let seq = reset ? 0 : (options.seqBase ?? 0);
  const now = Date.now();
  const cwd = options.cwd ?? '';

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const step = parseAntigravityTranscriptStep(trimmed);
    if (!step || step.kind === 'system' || step.kind === 'checkpoint') continue;

    if (step.kind === 'planner') {
      if (step.thinking) {
        entries.push({ seq: seq++, kind: 'think', text: step.thinking, ts: now });
      }
      for (const call of step.toolCalls) {
        const desc = describeAntigravityTranscriptToolCall(call, cwd);
        entries.push({
          seq: seq++,
          kind: 'tool_call',
          toolCallId: transcriptToolCallId(call.resultStepIndex),
          toolName: desc.toolName,
          toolKind: desc.toolKind,
          text: desc.text,
          ...(desc.input !== undefined ? { input: desc.input } : {}),
          ts: now,
        });
      }
      if (step.content) {
        entries.push({ seq: seq++, kind: 'text', text: step.content, ts: now });
      }
      continue;
    }

    if (step.status === 'RUNNING') continue;
    const ok = !(step.status === 'ERROR' || step.status === 'INVALID');
    const output = step.content ?? step.error;
    entries.push({
      seq: seq++,
      kind: 'tool_result',
      toolCallId: transcriptToolCallId(step.stepIndex),
      ok,
      ...(output !== undefined ? { output } : {}),
      ts: now,
    });
  }

  if (entries.length > ANTIGRAVITY_SUBAGENT_FILE_MAX_ENTRIES) {
    entries.splice(0, entries.length - ANTIGRAVITY_SUBAGENT_FILE_MAX_ENTRIES);
    tooLarge = true;
  }

  return {
    entries,
    nextByte,
    nextSeq: seq,
    ...(reset ? { reset: true } : {}),
    ...(tooLarge ? { tooLarge: true } : {}),
    source: 'file',
  };
}

/** 解析当前工作区下某一 Antigravity 会话子代理对应的本地转录（供 `SessionManager` 调用）。 */
export async function readAntigravitySubagentTranscriptForSession(params: {
  meta: Pick<SessionMeta, 'cwd' | 'antigravityAccountSlot'>;
  userDataDir: string;
  agentId: string | undefined;
  sessionFile: string | undefined;
  fromByte?: number;
  seqBase?: number;
}): Promise<WorkflowAgentTranscript> {
  if (!params.agentId || !isValidAntigravitySessionId(params.agentId)) {
    return { entries: [], unavailable: true, source: 'file' };
  }
  const contexts = collectAntigravityTranscriptContexts(params.meta.antigravityAccountSlot, params.userDataDir);
  const seenCandidates = new Set<string>();
  const candidates: string[] = [];
  let resolvedExisting: string | undefined;
  for (const ctx of contexts) {
    if (!resolvedExisting) {
      resolvedExisting = resolveAntigravityTranscriptFile(params.agentId, ctx.acpArgs, ctx.env);
    }
    for (const candidate of antigravityTranscriptCandidates(params.agentId, ctx.acpArgs, ctx.env)) {
      if (seenCandidates.has(candidate)) continue;
      seenCandidates.add(candidate);
      candidates.push(candidate);
    }
  }
  if (candidates.length === 0) {
    return { entries: [], unavailable: true, source: 'file' };
  }
  const fileToRead = params.sessionFile ?? resolvedExisting ?? candidates[0]!;
  return readAntigravitySubagentTranscriptFile(fileToRead, {
    allowedFiles: candidates,
    cwd: params.meta.cwd,
    ...(params.fromByte !== undefined ? { fromByte: params.fromByte } : {}),
    ...(params.seqBase !== undefined ? { seqBase: params.seqBase } : {}),
  });
}

/** 为子代理卡视图补挂首选 `sessionFile`（无 `transcriptIds` 或无效 id 时原样返回）。 */
export function attachAntigravitySubagentSessionFile(
  view: NonNullable<ToolCallContent['subagent']> | undefined,
  acpArgs: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
): NonNullable<ToolCallContent['subagent']> | undefined {
  if (!view) return undefined;
  const primaryId = view.transcriptIds?.[0];
  if (!primaryId || !isValidAntigravitySessionId(primaryId)) return view;
  const sessionFile =
    resolveAntigravityTranscriptFile(primaryId, acpArgs, env) ??
    antigravityTranscriptCandidates(primaryId, acpArgs, env)[0];
  return sessionFile ? { ...view, sessionFile } : view;
}

/** 适配器直调兜底读取（`source: 'rpc-fallback'`），与主尾随共享同一槽位锚定逻辑。 */
export async function readAntigravityAdapterSubagentTranscript(params: {
  ref: { subagentId?: string; sessionFile?: string };
  fromByte?: number;
  cwd: string;
  acpArgs: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}): Promise<WorkflowAgentTranscript> {
  const childId = params.ref.subagentId;
  if (!childId || !isValidAntigravitySessionId(childId)) {
    return { entries: [], unavailable: true, source: 'rpc-fallback' };
  }
  const candidates = antigravityTranscriptCandidates(childId, params.acpArgs, params.env);
  const target =
    params.ref.sessionFile ??
    resolveAntigravityTranscriptFile(childId, params.acpArgs, params.env) ??
    candidates[0] ??
    '';
  const read = await readAntigravitySubagentTranscriptFile(target, {
    allowedFiles: candidates,
    cwd: params.cwd,
    fromByte: params.fromByte ?? 0,
  });
  return { ...read, source: 'rpc-fallback' };
}

export { antigravityAppDataPath };
