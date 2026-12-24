import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type {
  AppSettings,
  ChatSelection,
  EngineEvent,
  EngineId,
  SessionMeta,
  ToolCallContent,
  TowerSnapshot,
  UnifiedMessage,
  WebDebugCard,
  WorkflowAgentTranscript,
} from '@shared/types';
import {
  isKnownEngineId,
  LEGACY_ENGINE_ID_OMP_RPC,
  planModeSupported,
} from '@shared/types';
import { IPC, type SearchHit, type SessionRaceResultPatchRequest, type SessionSearchRequest } from '@shared/ipc';
import { normalizePermissionMode } from '@shared/permissionModes';
import { hoistLateQuestionPreamble } from '@shared/messageOrder';
import { isKimiDuplicateEmptyTurnEnd } from '@shared/messageFoldHelpers';
import { isEngineBookkeepingText, isFenceOnlyText } from '@shared/mdFence';
import { stripSelectionEnvelope } from '@shared/selectionChips';
import { LEGACY_SIDECHAT_GUARD } from '@shared/sidechat';
import { isLegacyShadowRefusalNote } from '@shared/shadowGitNotice';
import { raceOutcome, type RaceGroup, type RaceOutcome } from '@shared/race';
import { rewriteRaceResultReportDelivery, type RaceResultReportInput } from '@shared/raceResultReport';
import { isImplausibleContextUsed } from '@shared/usageSeed';
import { stripEchoedCommand } from '@shared/shellCommand';
import { isLegacyContextOverflowNote } from '@shared/contextWindowNotice';
import { isLegacyStrippedNote } from '@shared/legacyNotes';
import { isCompactionFailureText } from '@shared/compaction';
import { sliceInheritedHistory } from '@shared/raceContext';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { BoundedLruCache } from '@shared/boundedCache';
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { inspectSwarmMemberAccess } from '../../swarm/swarmSnapshot';
import { workspacePathKey } from '../../workspace/workspacePaths';
import { asSubagentInspectable } from '../EngineAdapter';
import { removeUnsharedSidechatTranscript } from '../compactionHistory';
import { repairUsageInputNormalization } from '../usageInputNormalization';
import { recoverInterruptedMessages } from '../historyRecovery';
import type { MessageStore } from '../messageStore';
import {
  readTaskSubagentTranscriptFile,
  resolveDerivedSubagentSessionFile,
  SUBAGENT_TRANSCRIPT_FILE_MAX_ENTRIES,
} from '../subagentTranscriptFile';
import { ContextSeedStore } from './contextSeedStore';
import {
  SUBAGENT_TRANSCRIPT_CACHE_MAX,
  type LiveSession,
  type RenderTarget,
  type SubagentTranscriptCacheEntry,
} from './sessionTypes';
import type { SessionDomainEventPort } from './domainEventPort';

export interface ReconcileLoadedHooks {
  repairCumulativeClaudeUsage?: (messages: UnifiedMessage[], sessionCreatedAt?: number) => UnifiedMessage[];
  reconcileOmpToolPlaceholders?: (messages: UnifiedMessage[]) => UnifiedMessage[];
  reconcileToolHistory?: (engine: EngineId, messages: UnifiedMessage[], sessionId?: string) => UnifiedMessage[];
  stripsImplausibleContextUsed?: (engine: EngineId) => boolean;
}

/** 搜索让位间隔：每解析 N 个会话 yield 一次事件循环，防止冷启全库检索冻住主进程。 */
const SEARCH_YIELD_EVERY = 8;
/** 搜索索引预算（双闸）：按会话数 + 总字节数限制派生缓存。 */
const SEARCH_INDEX_MAX_SESSIONS = 512;
const SEARCH_INDEX_MAX_BYTES = 64 * 1024 * 1024;

interface SearchIndexEntry {
  mtimeMs: number;
  at: number;
  bytes: number;
  entries: Array<{ messageId: string; kind: string; text: string; lowerText: string }>;
}

export interface PersistenceHost {
  readonly sessions: Map<string, LiveSession>;
  readonly messageStore: Pick<
    MessageStore,
    'append' | 'patch' | 'flush' | 'snapshot' | 'remove' | 'replaceAll' | 'whenIdle' | 'flushAll' | 'isResident' | 'revOf' | 'get'
  >;
  readonly settings: { get: () => Pick<AppSettings, 'workspaces'> };
  readonly userDataDir: string;
  readonly turnText: Map<string, string>;
  readonly turnTextChunks?: Map<string, string[]>;
  readonly turnFallback: Map<string, string>;
  readonly turnPlanDoc: Map<string, string>;
  readonly liveSnippets: Map<string, string>;
  getTarget: () => RenderTarget | undefined;
  persistMetas: () => void;
  isScratchChatDir: (meta: SessionMeta) => boolean;
  onMessagesReplaced: (sessionId: string, messages: UnifiedMessage[]) => void;
  messagesFile: (sessionId: string) => string;
  diskMtimeMs: (sessionId: string) => number;
  derivedFamilyTimestamps?: (metas: readonly SessionMeta[]) => Map<string, number>;
  readHostSubagentTranscript: (
    engine: EngineId,
    parentEngineId: string,
    agentId: string,
  ) => Promise<WorkflowAgentTranscript | undefined>;
  readWorkflowAgentTranscript: (dir: string, agentId: string) => Promise<WorkflowAgentTranscript>;
  stripLegacyStaleCapabilities: (meta: SessionMeta) => boolean | undefined;
  readonly domainEvents?: Pick<SessionDomainEventPort, 'emitPlanImplemented'>;
}

export interface PersistenceSearchIo {
  stat: (path: Parameters<typeof stat>[0]) => Promise<{ mtimeMs: number }>;
  readFile: (path: Parameters<typeof readFile>[0], encoding: 'utf8') => Promise<string>;
}

/** 持久化、历史整理、全文检索、子代理转录与计划/赛马卡落盘协调器。 */
export class SessionPersistenceCoordinator {
  private readonly subagentTranscriptCache = new Map<string, SubagentTranscriptCacheEntry>();
  private readonly subagentTranscriptChain = new Map<string, Promise<unknown>>();
  private readonly searchIndexCache = new BoundedLruCache<string, SearchIndexEntry>({
    maxEntries: SEARCH_INDEX_MAX_SESSIONS,
    maxBytes: SEARCH_INDEX_MAX_BYTES,
    sizeOf: (_key, entry) => entry.bytes,
  });
  private readonly liveActivityListeners = new Set<(sessionId: string, snippet: string) => void>();
  private lastLiveSnippetEmit = 0;
  readonly contextSeedStore: ContextSeedStore;

  constructor(
    private readonly host: PersistenceHost,
    private readonly searchIo: PersistenceSearchIo = { stat, readFile },
  ) {
    this.contextSeedStore = new ContextSeedStore(host.userDataDir);
  }

  /** 内存压力主动释放（契约 448 的运行期轻档）：清理纯只读搜索索引缓存与子代理转录缓存。 */
  reclaimMemory(severe = false): { searchEntriesCleared: number; transcriptsCleared: number } {
    let transcriptsCleared = 0;
    if (severe) {
      transcriptsCleared = this.subagentTranscriptCache.size;
      this.subagentTranscriptCache.clear();
    } else if (this.subagentTranscriptCache.size > 2) {
      const drop = this.subagentTranscriptCache.size - 2;
      for (const key of [...this.subagentTranscriptCache.keys()].slice(0, drop)) {
        this.subagentTranscriptCache.delete(key);
        transcriptsCleared += 1;
      }
    }
    const searchEntriesCleared = severe ? this.searchIndexCache.stats().entries : 0;
    if (severe) this.searchIndexCache.clear();
    return { searchEntriesCleared, transcriptsCleared };
  }

  /** 应用退出（disposeAll，契约 448）：清空子代理转录缓存、串行链、搜索索引及活跃片段订阅。 */
  clearAll(): void {
    this.subagentTranscriptCache.clear();
    this.subagentTranscriptChain.clear();
    this.searchIndexCache.clear();
    this.liveActivityListeners.clear();
    this.lastLiveSnippetEmit = 0;
    // contextSeedStore 刻意不在此清空：退出期仍可能有一次并行落盘依赖其已落盘索引（见 ContextSeedStore.clearCache）。
  }

  appendUserMessageFromPrompt(
    sessionId: string,
    opts: {
      userMessageId?: string;
      text: string;
      attachments?: string[];
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      sentAsGoal?: boolean;
      xagentDispatch?: XAgentDispatchSpec;
      sessionLinks?: SessionLinkDraftItem[];
      sessionLink?: SessionLinkPromptMeta;
    },
  ): void {
    if (!opts.userMessageId) return;
    try {
      const persistedSessionLink = opts.sessionLink
        ? (() => {
            const { dispatchReadBudget: _drop, ...rest } = opts.sessionLink;
            return rest;
          })()
        : undefined;
      this.host.messageStore.append(sessionId, {
        kind: 'user',
        id: opts.userMessageId,
        turnId: -1,
        text: opts.text,
        attachments: opts.attachments,
        selections: opts.selections,
        webDebugCard: opts.webDebugCard,
        raceResult: opts.raceResult,
        sentAsGoal: opts.sentAsGoal || undefined,
        xagentDispatch: opts.xagentDispatch,
        ...(opts.sessionLinks?.length ? { sessionLinks: opts.sessionLinks } : {}),
        ...(persistedSessionLink ? { sessionLink: persistedSessionLink } : {}),
        createdAt: Date.now(),
      });
      log.debug('session', 'user message persisted', {
        sessionId,
        userMessageId: opts.userMessageId,
        via: opts.sentAsGoal ? 'goal' : 'prompt',
      });
    } catch (err) {
      log.error('session', 'append user message failed', { sessionId }, err);
    }
  }

  async workflowAgentTranscript(
    sessionId: string,
    messageId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript> {
    const card = this.host.messageStore
      .get(sessionId)
      .find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.id === messageId);
    const dir = card?.content?.workflow?.transcriptDir;
    if (dir) return this.host.readWorkflowAgentTranscript(dir, agentId);
    const sub = card?.content?.subagent;
    if (card && sub) {
      return this.taskSubagentTranscript(sessionId, messageId, card, agentId, sub);
    }
    const workflow = card?.content?.workflow;
    if (
      card &&
      workflow &&
      subagentTranscriptFileLayoutOf(this.host.sessions.get(sessionId)?.meta.engine) === 'antigravity-brain'
    ) {
      // AGY run_workflow 卡既没有 Claude 的 transcriptDir，也不是 task 卡的批量成员形态：
      // 成员就是 brain/<childId> 下的官方子会话，复用 task 卡的统一读盘与 live 兜底。
      // 读盘条目会跳过派发用的 USER_INPUT，故任务书取该成员自己的快照（同源解析结果）。
      const phases = Array.isArray(workflow.phases) ? workflow.phases : [];
      const member = phases
        .flatMap((phase) => Array.isArray(phase.agents) ? phase.agents : [])
        .find((agent) => agent.id === agentId);
      if (!member) return { entries: [], unavailable: true, source: 'file' };
      const prompt = member.promptPreview;
      const readCard =
        prompt !== undefined && card.content?.taskPrompt === undefined
          ? { ...card, content: { ...card.content, taskPrompt: prompt } }
          : card;
      return this.taskSubagentTranscript(sessionId, messageId, readCard, agentId, {
        transcriptIds: [agentId],
      });
    }
    if (!card && messageId === 'swarm-board' && agentId) {
      const swarmTranscript = await this.swarmMemberTranscript(sessionId, agentId);
      if (swarmTranscript) return swarmTranscript;
    }
    return this.dshWorkflowAgentTranscript(sessionId, agentId);
  }

  /** Swarm 看板成员详情转录（无对应工具消息卡时按 `members.json` 归属鉴权后读取 brain 转录，并补齐派发任务书）。 */
  private async swarmMemberTranscript(
    sessionId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript | undefined> {
    const s = this.host.sessions.get(sessionId);
    if (!s || subagentTranscriptFileLayoutOf(s.meta.engine) !== 'antigravity-brain') {
      return undefined;
    }
    const startEngineSid = s.meta.engineSessionId || undefined;
    const startSlot = s.meta.antigravityAccountSlot ?? 1;
    const stillValid = (): boolean => {
      const current = this.host.sessions.get(sessionId);
      return Boolean(
        current &&
          subagentTranscriptFileLayoutOf(current.meta.engine) === 'antigravity-brain' &&
          (current.meta.engineSessionId || undefined) === startEngineSid &&
          (current.meta.antigravityAccountSlot ?? 1) === startSlot,
      );
    };
    const access = await inspectSwarmMemberAccess({
      engineSessionId: startEngineSid,
      accountSlot: s.meta.antigravityAccountSlot,
      userDataDir: this.host.userDataDir,
      memberConversationId: agentId,
    });
    if (!stillValid() || !access.allowed) {
      return { entries: [], unavailable: true, source: 'file' };
    }
    const matchedCardPrompt = this.host.messageStore
      .get(sessionId)
      .find(
        (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
          m.kind === 'tool_call' && Boolean(m.content?.subagent?.transcriptIds?.includes(agentId)),
      )?.content?.taskPrompt;
    const fallbackPrompt = matchedCardPrompt ?? access.brief;
    const key = `${sessionId}|swarm-member|${startSlot}|${startEngineSid ?? ''}|${agentId}`;
    const prev = this.subagentTranscriptChain.get(key) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(async (): Promise<WorkflowAgentTranscript> => {
        if (!stillValid()) {
          return { entries: [], unavailable: true, source: 'file' };
        }
        const outcome = await this.readCachedSubagentTranscriptFile(
          key,
          sessionId,
          agentId,
          access.sessionFile,
          (filePrompt, cachedPrompt) => fallbackPrompt ?? filePrompt ?? cachedPrompt,
          stillValid,
        );
        return outcome ?? { entries: [], unavailable: true, source: 'file' };
      });
    this.subagentTranscriptChain.set(key, task);
    try {
      return await task;
    } finally {
      if (this.subagentTranscriptChain.get(key) === task) this.subagentTranscriptChain.delete(key);
    }
  }

  private async readCachedSubagentTranscriptFile(
    key: string,
    sessionId: string,
    agentId: string | undefined,
    sessionFile: string | undefined,
    resolvePrompt: (filePrompt: string | undefined, cachedPrompt: string | undefined) => string | undefined,
    canCache?: () => boolean,
  ): Promise<WorkflowAgentTranscript | undefined> {
    const s = this.host.sessions.get(sessionId);
    const cached = this.subagentTranscriptCache.get(key);
    const fileToRead = sessionFile ?? cached?.sessionFile;
    const isAntigravity = subagentTranscriptFileLayoutOf(s?.meta?.engine) === 'antigravity-brain';
    const needsAntigravityCursorReset =
      isAntigravity && cached?.source === 'file' && cached.fromByte > 0 && cached.cursor === undefined;
    const fromByte = cached?.source === 'file' && !needsAntigravityCursorReset ? cached.fromByte : 0;
    const seqBase = cached?.source === 'file' && !needsAntigravityCursorReset ? cached.nextSeq : 0;
    const prevCursor = !needsAntigravityCursorReset && cached?.source === 'file' ? cached.cursor : undefined;
    const fileOutcome = await readTaskSubagentTranscriptFile({
      meta: s?.meta,
      userDataDir: this.host.userDataDir,
      agentId,
      fileToRead,
      fromByte,
      seqBase,
      ...(prevCursor !== undefined ? { cursor: prevCursor } : {}),
      ...(cached?.source === 'file' && cached.sessionFile ? { cachedFile: cached.sessionFile } : {}),
    });
    if (canCache && !canCache()) {
      return { entries: [], unavailable: true, source: 'file' };
    }
    if (!fileOutcome) return undefined;
    const { result: fileRead, sessionFile: resolvedSessionFile } = fileOutcome;
    if (!fileRead.unavailable && !fileRead.missing) {
      const base =
        fileRead.reset || cached?.source !== 'file' || needsAntigravityCursorReset ? [] : cached.entries;
      const merged = base.concat(fileRead.entries);
      const entries =
        merged.length > SUBAGENT_TRANSCRIPT_FILE_MAX_ENTRIES
          ? merged.slice(merged.length - SUBAGENT_TRANSCRIPT_FILE_MAX_ENTRIES)
          : merged;
      const nextSeq =
        fileRead.nextSeq ?? (fileRead.entries.at(-1)?.seq ?? (cached?.nextSeq ?? 0) - 1) + 1;
      const taskPrompt = resolvePrompt(fileRead.taskPrompt, cached?.taskPrompt);
      this.cacheSubagentTranscript(key, {
        fromByte: fileRead.nextByte ?? fromByte,
        nextSeq,
        entries,
        ...(taskPrompt !== undefined ? { taskPrompt } : {}),
        ...(fileRead.nextByte !== undefined ? { nextByte: fileRead.nextByte } : {}),
        source: 'file',
        sessionFile: resolvedSessionFile,
        ...(fileRead.cursor !== undefined ? { cursor: fileRead.cursor } : {}),
      });
      return {
        entries,
        ...(taskPrompt !== undefined ? { taskPrompt } : {}),
        ...(fileRead.nextByte !== undefined ? { nextByte: fileRead.nextByte } : {}),
        ...(fileRead.reset ? { reset: true } : {}),
        ...(fileRead.tooLarge || entries.length < merged.length ? { tooLarge: true } : {}),
        source: 'file',
      };
    }
    if (fileRead.missing) {
      const taskPrompt = resolvePrompt(undefined, cached?.taskPrompt);
      if (cached?.source === 'file') {
        return {
          entries: cached.entries,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          missing: true,
          source: cached.source,
        };
      }
      return taskPrompt !== undefined ? { ...fileRead, taskPrompt } : fileRead;
    }
    return fileRead;
  }

  private async taskSubagentTranscript(
    sessionId: string,
    messageId: string,
    card: Extract<UnifiedMessage, { kind: 'tool_call' }>,
    requestedAgentId: string,
    sub: NonNullable<ToolCallContent['subagent']>,
  ): Promise<WorkflowAgentTranscript> {
    const ids = sub.transcriptIds ?? [];
    const primaryId = ids[0];
    let agentId: string | undefined = ids.includes(requestedAgentId) ? requestedAgentId : primaryId;
    const meta = this.host.sessions.get(sessionId)?.meta;
    let sessionFile: string | undefined = agentId !== undefined && agentId === primaryId ? sub.sessionFile : undefined;
    if (sessionFile === undefined && agentId !== undefined) {
      sessionFile = resolveDerivedSubagentSessionFile({
        meta,
        userDataDir: this.host.userDataDir,
        primarySessionFile: sub.sessionFile,
        agentId,
      });
    }
    if (agentId === undefined && sessionFile === undefined) {
      const s = this.host.sessions.get(sessionId);
      const subInspectable = asSubagentInspectable(s?.adapter);
      if (subInspectable?.listSubagents) {
        const list = await subInspectable.listSubagents().catch(() => []);
        const match = list.find((item) => item.parentToolCallId === card.toolCallId);
        if (match) {
          agentId = match.id;
          sessionFile = match.sessionFile;
        }
      }
    }
    if (agentId === undefined && sessionFile === undefined) {
      return { entries: [], unavailable: true, source: 'file' };
    }
    const runEpoch = sub.runEpoch ?? 0;
    const key = `${sessionId}|${messageId}|${agentId ?? 'session-file'}|${runEpoch}`;
    const prev = this.subagentTranscriptChain.get(key) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.readTaskSubagentTranscriptInner(sessionId, card, key, agentId, sessionFile));
    this.subagentTranscriptChain.set(key, task);
    try {
      return await task;
    } finally {
      if (this.subagentTranscriptChain.get(key) === task) this.subagentTranscriptChain.delete(key);
    }
  }

  private async readTaskSubagentTranscriptInner(
    sessionId: string,
    card: Extract<UnifiedMessage, { kind: 'tool_call' }>,
    key: string,
    agentId: string | undefined,
    sessionFile: string | undefined,
  ): Promise<WorkflowAgentTranscript> {
    const s = this.host.sessions.get(sessionId);
    const cached = this.subagentTranscriptCache.get(key);
    const fileToRead = sessionFile ?? cached?.sessionFile;
    const legacyIds = card.content?.subagent?.transcriptIds ?? [];
    const legacyNonPrimary = legacyIds.length > 1 && agentId !== legacyIds[0];

    const fileTranscript = await this.readCachedSubagentTranscriptFile(
      key,
      sessionId,
      agentId,
      sessionFile,
      (filePrompt, cachedPrompt) =>
        legacyNonPrimary ? (filePrompt ?? cachedPrompt) : (card.content?.taskPrompt ?? filePrompt ?? cachedPrompt),
    );
    if (
      fileTranscript &&
      !fileTranscript.unavailable &&
      (!fileTranscript.missing || cached?.source === 'file')
    ) {
      return fileTranscript;
    }

    const cardWave = card.content?.subagent?.wave ?? 1;
    const cardActive =
      card.status !== 'completed' && card.status !== 'failed' && card.status !== 'canceled';
    if (cached?.source === 'rpc-fallback' && !cardActive && (cached.wave ?? 1) === cardWave) {
      return {
        entries: cached.entries,
        ...(cached.taskPrompt !== undefined ? { taskPrompt: cached.taskPrompt } : {}),
        ...(cached.nextByte !== undefined ? { nextByte: cached.nextByte } : {}),
        source: 'rpc-fallback',
      };
    }
    const subInspectable = asSubagentInspectable(s?.adapter);
    if (subInspectable?.readSubagentTranscript) {
      const rpc = await subInspectable
        .readSubagentTranscript({
          ...(agentId !== undefined ? { subagentId: agentId } : {}),
          ...(fileToRead !== undefined ? { sessionFile: fileToRead } : {}),
        })
        .catch(() => undefined);
      if (rpc && !rpc.unavailable) {
        const nextSeq = rpc.nextSeq ?? (rpc.entries.at(-1)?.seq ?? -1) + 1;
        const taskPrompt = legacyNonPrimary
          ? (rpc.taskPrompt ?? cached?.taskPrompt)
          : (card.content?.taskPrompt ?? rpc.taskPrompt);
        this.cacheSubagentTranscript(key, {
          fromByte: 0,
          nextSeq,
          entries: rpc.entries,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          ...(rpc.nextByte !== undefined ? { nextByte: rpc.nextByte } : {}),
          source: 'rpc-fallback',
          sessionFile: fileToRead,
          wave: cardWave,
        });
        return {
          ...rpc,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          source: 'rpc-fallback',
        };
      }
    }
    if (fileTranscript?.missing) return fileTranscript;
    if (cached) {
      return {
        entries: cached.entries,
        ...(cached.taskPrompt !== undefined ? { taskPrompt: cached.taskPrompt } : {}),
        unavailable: true,
        source: cached.source,
      };
    }
    // 单成员 task 卡且该引擎既无本地转写文件布局、卡上无 sessionFile、适配器也未提供
    // readSubagentTranscript（如 kimi KAP：过程流随卡内 2000 条 live 窗口直达）：
    // 并非完整历史通道故障，而是仅卡内实时流 —— 返回 live-only（不置 unavailable），
    // 双端据此不弹误导降级提示并在首探后立即停表。
    // 具备文件布局（omp / antigravity）却缺失/失败，或旧批量卡（legacyIds > 1）仍如实报 unavailable。
    const hasExternalChannel =
      subagentTranscriptFileLayoutOf(s?.meta.engine) !== undefined ||
      fileToRead !== undefined ||
      Boolean(subInspectable?.readSubagentTranscript);
    if (s && !hasExternalChannel && legacyIds.length <= 1) {
      return { entries: [], source: 'live-only' };
    }
    return { entries: [], unavailable: true, source: 'file' };
  }

  cacheSubagentTranscript(key: string, entry: SubagentTranscriptCacheEntry): void {
    this.subagentTranscriptCache.delete(key);
    this.subagentTranscriptCache.set(key, entry);
    while (this.subagentTranscriptCache.size > SUBAGENT_TRANSCRIPT_CACHE_MAX) {
      const oldest = this.subagentTranscriptCache.keys().next();
      if (oldest.done) break;
      this.subagentTranscriptCache.delete(oldest.value);
    }
  }

  clearSubagentTranscriptCache(sessionId: string): void {
    const prefix = `${sessionId}|`;
    for (const key of [...this.subagentTranscriptCache.keys()]) {
      if (key.startsWith(prefix)) this.subagentTranscriptCache.delete(key);
    }
    for (const key of [...this.subagentTranscriptChain.keys()]) {
      if (key.startsWith(prefix)) this.subagentTranscriptChain.delete(key);
    }
  }

  private async dshWorkflowAgentTranscript(
    sessionId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript> {
    const s = this.host.sessions.get(sessionId);
    if (!s || !isKnownEngineId(s.meta.engine)) return { entries: [], unavailable: true };
    const parentEngineId = s.meta.engineSessionId;
    if (!parentEngineId) return { entries: [], unavailable: true };
    const fromHost = await this.host.readHostSubagentTranscript(
      s.meta.engine,
      parentEngineId,
      agentId,
    );
    return fromHost ?? { entries: [], unavailable: true };
  }

  async markPlanImplemented(sessionId: string, messageId: string): Promise<boolean> {
    const changed = this.host.messageStore.patch(sessionId, messageId, (m) =>
      m.kind === 'text' && !m.planImplemented ? { ...m, planImplemented: true } : m,
    );
    if (!changed) return false;
    this.host.messageStore.flush(sessionId);
    await this.host.messageStore.snapshot(sessionId, { awaitFresh: true });
    const target = this.host.getTarget();
    if (target && !target.isDestroyed()) {
      try {
        target.send(IPC.sessionPlanImplemented, { sessionId, messageId });
      } catch {
        /* 渲染帧失效：磁盘已是新值，下次水合读到的就是新内容 */
      }
    }
    this.host.domainEvents?.emitPlanImplemented(sessionId, messageId);
    return true;
  }

  async patchRaceResultCard(req: SessionRaceResultPatchRequest): Promise<boolean> {
    const { sessionId, raceId, delivery } = req;
    const report: RaceResultReportInput = {
      prompt: '',
      finalPlan: delivery.finalPlan,
      version: delivery.version,
      delivered: delivery.delivered,
      overridden: delivery.overridden,
      reopened: delivery.reopened,
      auditPassed: delivery.auditPassed,
      repairRound: delivery.repairRound,
    };
    const cards = this.host.messageStore
      .get(sessionId)
      .map((m, index) => ({ m, index }))
      .filter((x) => x.m.kind === 'user' && x.m.raceResult?.raceId === raceId);
    if (cards.length === 0) return false;
    const consistent = cards.filter((x) => sameDelivery(x.m, delivery));
    const keep = (consistent.length > 0 ? consistent[consistent.length - 1] : cards[cards.length - 1])!;
    const removedIds: string[] = [];
    for (const c of cards) {
      if (c.m.id === keep.m.id) continue;
      if (this.host.messageStore.remove(sessionId, c.m.id)) removedIds.push(c.m.id);
    }
    const prev = keep.m as Extract<UnifiedMessage, { kind: 'user' }>;
    const mergedRaceResult = { ...prev.raceResult!, ...delivery };
    if (delivery.reopened) mergedRaceResult.reopened = true;
    else delete mergedRaceResult.reopened;
    const next: Extract<UnifiedMessage, { kind: 'user' }> = {
      ...prev,
      text: rewriteRaceResultReportDelivery(prev.text, report, req.lang ?? 'zh'),
      raceResult: mergedRaceResult,
    };
    this.host.messageStore.patch(sessionId, prev.id, () => next);
    this.host.messageStore.flush(sessionId);
    await this.host.messageStore.snapshot(sessionId, { awaitFresh: true });
    const target = this.host.getTarget();
    if (target && !target.isDestroyed()) {
      try {
        target.send(IPC.sessionRaceResultPatched, { sessionId, message: next, removedIds });
      } catch {
        /* 渲染帧失效 */
      }
    }
    log.info('session', 'race result card patched', { sessionId, raceId, removed: removedIds.length });
    return true;
  }

  saveMessages(
    sessionId: string,
    messages: UnifiedMessage[],
    opts?: { copyTranscriptsFrom?: string; skipUsageCache?: boolean },
  ): Promise<void> {
    this.host.messageStore.replaceAll(sessionId, messages, opts);
    if (!opts?.skipUsageCache) {
      this.host.onMessagesReplaced(sessionId, messages);
    }
    this.dropSearchIndex(sessionId);
    return this.host.messageStore.whenIdle(sessionId);
  }

  async flushMessageWrites(sessionId?: string): Promise<void> {
    if (sessionId) {
      this.host.messageStore.flush(sessionId);
      await this.host.messageStore.whenIdle(sessionId);
    } else {
      await this.host.messageStore.flushAll();
    }
  }

  dropSearchIndex(sessionId: string): void {
    this.searchIndexCache.delete(sessionId);
  }

  /** 内存压力分级裁剪搜索索引（warn 留 50%，critical 清空）。 */
  reclaimSearchIndex(level: 'warn' | 'critical'): { evictedEntries: number; evictedBytes: number } {
    return this.searchIndexCache.trimTo({ ratio: level === 'critical' ? 0 : 0.5 });
  }

  async search(req: SessionSearchRequest): Promise<SearchHit[]> {
    const q = req.query.trim().toLowerCase();
    if (!q) return [];
    const limit = req.limit ?? 50;
    const hits: SearchHit[] = [];
    const scope = req.sessionIds ? new Set(req.sessionIds) : undefined;
    const allMetas = [...this.host.sessions.values()].map((s) => s.meta);
    const familyTimes = this.host.derivedFamilyTimestamps
      ? this.host.derivedFamilyTimestamps(allMetas)
      : computeFamilyTimestamps(allMetas);
    const sorted = (scope ? allMetas.filter((meta) => scope.has(meta.id)) : allMetas).sort(
      (a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt),
    );
    for (const meta of sorted) {
      if (hits.length >= limit) break;
      if (meta.title && meta.title.toLowerCase().includes(q)) {
        hits.push({ sessionId: meta.id, kind: 'title', snippet: meta.title });
      }
    }
    let parsedSinceYield = 0;
    for (const meta of sorted) {
      if (hits.length >= limit) break;
      const resident = this.host.messageStore.isResident(meta.id);
      const file = this.host.messagesFile(meta.id);
      let stamp = 0;
      let source: UnifiedMessage[] | undefined;
      if (resident) {
        stamp = this.host.messageStore.revOf(meta.id);
        source = this.host.messageStore.get(meta.id);
      } else {
        try {
          stamp = (await this.searchIo.stat(file)).mtimeMs;
        } catch {
          continue;
        }
      }
      const operationAt = Date.now();
      let entries: Array<{ messageId: string; kind: string; text: string; lowerText: string }>;
      const cached = this.searchIndexCache.get(meta.id);
      if (cached && cached.mtimeMs === stamp) {
        entries = cached.entries;
        this.searchIndexCache.delete(meta.id);
        cached.at = Date.now();
        this.searchIndexCache.set(meta.id, cached);
      } else {
        try {
          const disk = source ?? (JSON.parse(await this.searchIo.readFile(file, 'utf8')) as UnifiedMessage[]);
          if (!source && !this.host.sessions.has(meta.id)) continue;
          const concurrent = this.searchIndexCache.get(meta.id);
          if (concurrent && (concurrent !== cached || concurrent.at > operationAt)) {
            entries = concurrent.entries;
          } else {
            if (!source && (await this.searchIo.stat(file)).mtimeMs !== stamp) continue;
            const unscoped = source ? disk : disk.filter((m) => !(m.kind === 'system' && isLegacyStrippedNote(m.text)));
            const messages = meta.raceId ? sliceInheritedHistory(unscoped, meta.forkSeedCount) : unscoped;
            entries = [];
            let bytes = 0;
            for (const msg of messages) {
              const text = extractSearchText(msg);
              if (!text) continue;
              const lowerText = text.toLowerCase();
              bytes += (text.length + lowerText.length) * 2;
              entries.push({ messageId: msg.id, kind: msg.kind, text, lowerText });
            }
            this.searchIndexCache.delete(meta.id);
            this.searchIndexCache.set(meta.id, { mtimeMs: stamp, at: Date.now(), bytes, entries });
          }
          parsedSinceYield += 1;
          if (parsedSinceYield >= SEARCH_YIELD_EVERY) {
            parsedSinceYield = 0;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } catch {
          continue;
        }
      }
      for (const entry of entries) {
        if (hits.length >= limit) break;
        const idx = entry.lowerText.indexOf(q);
        if (idx < 0) continue;
        const start = Math.max(0, idx - 45);
        const end = Math.min(entry.text.length, idx + q.length + 45);
        let snippet = '';
        if (start > 0) snippet += '…';
        snippet += entry.text.slice(start, end);
        if (end < entry.text.length) snippet += '…';
        hits.push({ sessionId: meta.id, messageId: entry.messageId, kind: 'content', snippet, msgKind: entry.kind });
      }
    }
    return hits;
  }

  transcript(sessionId: string): string {
    const final = materializeTurnText(this.host, sessionId).trim();
    const fallback = (this.host.turnFallback.get(sessionId) ?? '').trim();
    const planDoc = (this.host.turnPlanDoc.get(sessionId) ?? '').trim();
    const usable = (s: string): string =>
      s && !isEngineBookkeepingText(s) && !isFenceOnlyText(s) ? s : '';
    const p = usable(planDoc);
    if (p) return p;
    const f = usable(final);
    const b = usable(fallback);
    if (!f) return b;
    if (!b) return f;
    if (b.length > f.length * 3) return b;
    return f;
  }

  getLiveSnippet(sessionId: string): string | undefined {
    const live = this.host.liveSnippets.get(sessionId);
    if (live) return live;
    try {
      const meta = this.host.sessions.get(sessionId)?.meta;
      const all = this.host.messageStore.get(sessionId);
      const msgs = meta?.raceId ? sliceInheritedHistory(all, meta.forkSeedCount) : all;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.kind === 'text' && m.text.trim() && !isEngineBookkeepingText(m.text) && !isFenceOnlyText(m.text)) {
          const snip = formatLiveTextSnippet(m.text);
          if (snip) return snip;
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  onLiveActivity(listener: (sessionId: string, snippet: string) => void): () => void {
    this.liveActivityListeners.add(listener);
    return () => this.liveActivityListeners.delete(listener);
  }

  emitLiveSnippet(sessionId: string, snippet: string): void {
    const now = Date.now();
    if (now - this.lastLiveSnippetEmit < 150) return;
    this.lastLiveSnippetEmit = now;
    for (const listener of this.liveActivityListeners) {
      try {
        listener(sessionId, snippet);
      } catch {
        // ignore
      }
    }
  }

  removeSessionArtifacts(meta: SessionMeta): void {
    const cwd = meta.cwd;
    if (
      cwd &&
      this.host.isScratchChatDir(meta) &&
      ![...this.host.sessions.values()].some((x) => x.meta.cwd && workspacePathKey(x.meta.cwd) === workspacePathKey(cwd))
    ) {
      try {
        rmSync(cwd, { recursive: true, force: true });
        log.info('session', 'scratch dir removed (last session of cwd deleted)', { sessionId: meta.id, cwd });
      } catch (err) {
        log.warn('session', 'scratch dir removal failed', { sessionId: meta.id, cwd }, err instanceof Error ? err : undefined);
      }
    }
    try {
      const dir = join(this.host.userDataDir, 'browser-payloads', meta.id.replace(/[^A-Za-z0-9_-]/g, '_') || 'anon');
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log.warn('session', 'browser payload dir removal failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    }
    void removeUnsharedSidechatTranscript(meta, this.host.sessions.values()).then((removedOmp) => {
      if (removedOmp.status === 'removed') {
        log.debug('session', 'sidechat omp transcript removed', { sessionId: meta.id });
      } else if (removedOmp.status === 'failed') {
        log.warn('session', 'sidechat omp transcript removal failed', { sessionId: meta.id }, removedOmp.error instanceof Error ? removedOmp.error : undefined);
      }
    });
    this.contextSeedStore.removeSeedFile(meta.id);
  }

  loadPersistedMetas(metaFile: string): void {
    try {
      // perf-hygiene-allow[P1]: startup-only one-time session metadata read
      if (!existsSync(metaFile)) return;
      const metas = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
      let engineMigrated = false;
      let permissionModeMigrated = false;
      const liveMetas: SessionMeta[] = [];
      for (const meta of metas) {
        if ((meta.engine as string) === LEGACY_ENGINE_ID_OMP_RPC) {
          meta.engine = 'omp';
          const overrides = meta.subagentOverrides as unknown as
            | Record<string, Record<string, string> | undefined>
            | undefined;
          const legacyOverrides = overrides?.[LEGACY_ENGINE_ID_OMP_RPC];
          if (overrides && legacyOverrides && typeof legacyOverrides === 'object') {
            const targetOverrides = overrides.omp;
            overrides.omp = {
              ...(targetOverrides && typeof targetOverrides === 'object' ? targetOverrides : {}),
              ...legacyOverrides,
            };
            delete overrides[LEGACY_ENGINE_ID_OMP_RPC];
          }
          engineMigrated = true;
        }
        if (isKnownEngineId(meta.engine) && this.host.stripLegacyStaleCapabilities?.(meta)) {
          engineMigrated = true;
        }
        if ((meta.permissionMode as string) === 'plan') {
          meta.permissionMode = 'default';
          meta.planMode = true;
        }
        const normalizedPermissionMode = normalizePermissionMode(meta.engine, meta.permissionMode);
        if (normalizedPermissionMode !== meta.permissionMode) {
          meta.permissionMode = normalizedPermissionMode;
          permissionModeMigrated = true;
        }
        meta.planMode = meta.planMode === true && planModeSupported(meta.engine, meta.agentPreset);
        meta.locked = meta.locked === true;
        if (meta.chatMode === 'work' && !meta.workspaceRoots?.length) {
          const ws = meta.workspaceId
            ? this.host.settings.get().workspaces.find((w) => w.id === meta.workspaceId)
            : undefined;
          meta.workspaceRoots = ws?.folders.length
            ? [...ws.folders]
            : meta.cwd
              ? [meta.cwd]
              : undefined;
        }
        const wasActive =
          meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting';
        const alreadyRead = meta.unread === false;
        const liveMeta: SessionMeta = {
          ...meta,
          status: 'closed',
          unread: meta.sidechat ? false : meta.unread || wasActive,
          interrupted: meta.sidechat
            ? undefined
            : wasActive
              ? { at: meta.updatedAt || Date.now() }
              : alreadyRead
                ? undefined
                : meta.interrupted,
        };
        liveMetas.push(liveMeta);
        this.host.sessions.set(meta.id, {
          meta: liveMeta,
          adapter: undefined,
          adapterEpoch: 0,
          adapterLastUsedAt: 0,
          bgAlive: 0,
          bgPending: 0,
        });
      }
      const seedHydrate = this.contextSeedStore.startHydrate(liveMetas);
      if (engineMigrated || permissionModeMigrated || seedHydrate.migratedInline) this.host.persistMetas();
      log.info('session', 'persisted sessions restored', { count: this.host.sessions.size });
    } catch (err) {
      log.error('session', 'load sessions.json failed', undefined, err);
    }
  }
}

export function extractSearchText(msg: UnifiedMessage): string | undefined {
  switch (msg.kind) {
    case 'user': return formatSessionLinkPlainText(msg.text, msg.sessionLinks);
    case 'text': return msg.text;
    case 'thinking': return msg.text;
    case 'error': return msg.message;
    case 'system': return msg.text;
    case 'tool_call': return msg.title;
    case 'ask_user': return msg.question;
    default: return undefined;
  }
}

/** 加载期整理的**唯一入口**：把各格历史收敛按固定次序串起来。 */
export function reconcileLoadedMessages(
  messages: UnifiedMessage[],
  sessionCreatedAt?: number,
  raceById?: (raceId: string) => RaceGroup | undefined,
  engine?: EngineId,
  sessionId?: string,
  hooks?: ReconcileLoadedHooks,
): UnifiedMessage[] {
  const repaired = hooks?.repairCumulativeClaudeUsage
    ? hooks.repairCumulativeClaudeUsage(messages, sessionCreatedAt)
    : messages;
  const normalized = repairUsageInputNormalization(repaired);
  const withToolHistory =
    engine && isKnownEngineId(engine) && hooks?.reconcileToolHistory
      ? hooks.reconcileToolHistory(engine, normalized, sessionId)
      : normalized;
  const withPlaceholders = hooks?.reconcileOmpToolPlaceholders
    ? hooks.reconcileOmpToolPlaceholders(withToolHistory)
    : withToolHistory;
  const reconciled = reconcilePersistedMessages(withPlaceholders, hooks?.stripsImplausibleContextUsed);
  return raceById ? healRaceResultCards(reconciled, raceById) : reconciled;
}

/** 卡片现有交付字段是否已与目标一致（去重与改写判定共用）。 */
export function sameDelivery(
  m: UnifiedMessage,
  d: { delivered: boolean; overridden?: boolean; reopened?: boolean; auditPassed: boolean; repairRound: number; version: number },
): boolean {
  const r = m.kind === 'user' ? m.raceResult : undefined;
  if (!r) return false;
  return (
    !!r.delivered === d.delivered &&
    !!r.overridden === !!d.overridden &&
    !!r.reopened === !!d.reopened &&
    !!r.auditPassed === d.auditPassed &&
    r.repairRound === d.repairRound &&
    r.version === d.version
  );
}

function raceDeliveryFromAuthority(
  g: RaceGroup,
  outcome: RaceOutcome,
  fallback: { auditPassed: boolean; repairRound: number; version: number; finalPlan: string },
): { delivered: boolean; overridden?: boolean; auditPassed: boolean; repairRound: number; version: number; finalPlan: string } {
  return {
    delivered: outcome === 'delivered' || outcome === 'overridden',
    overridden: outcome === 'overridden' ? true : undefined,
    auditPassed: g.audit ? g.audit.passed : fallback.auditPassed,
    repairRound: typeof g.repairRound === 'number' ? g.repairRound : fallback.repairRound,
    version: g.finalPlanVersion || fallback.version,
    finalPlan: g.finalPlan || fallback.finalPlan,
  };
}

export function healRaceResultCards(
  messages: UnifiedMessage[],
  raceById: (raceId: string) => RaceGroup | undefined,
): UnifiedMessage[] {
  const byRace = new Map<string, number[]>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const raceId = m.kind === 'user' ? m.raceResult?.raceId : undefined;
    if (!raceId) continue;
    const arr = byRace.get(raceId);
    if (arr) arr.push(i);
    else byRace.set(raceId, [i]);
  }
  if (byRace.size === 0) return messages;

  const drop = new Set<number>();
  const replace = new Map<number, UnifiedMessage>();
  for (const [raceId, idxs] of byRace) {
    const g = raceById(raceId);
    if (!g) continue;
    const outcome = raceOutcome(g);
    if (!outcome) continue;
    const lastIdx = idxs[idxs.length - 1]!;
    const last = messages[lastIdx]! as Extract<UnifiedMessage, { kind: 'user' }>;
    const target = raceDeliveryFromAuthority(g, outcome, {
      auditPassed: last.raceResult!.auditPassed,
      repairRound: last.raceResult!.repairRound,
      version: last.raceResult!.version,
      finalPlan: last.raceResult!.finalPlan,
    });
    const consistent = idxs.filter((i) => sameDelivery(messages[i]!, target));
    const keep = consistent.length > 0 ? consistent[consistent.length - 1]! : lastIdx;
    for (const i of idxs) if (i !== keep) drop.add(i);
    const card = messages[keep]! as Extract<UnifiedMessage, { kind: 'user' }>;
    const text = rewriteRaceResultReportDelivery(card.text, { prompt: '', ...target });
    if (!sameDelivery(card, target) || text !== card.text) {
      const nextRaceResult = { ...card.raceResult!, ...target };
      delete nextRaceResult.reopened;
      replace.set(keep, { ...card, raceResult: nextRaceResult, text });
    }
  }
  if (drop.size === 0 && replace.size === 0) return messages;
  const out: UnifiedMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (drop.has(i)) continue;
    out.push(replace.get(i) ?? messages[i]!);
  }
  return out;
}

export function reconcilePersistedMessages(
  messages: UnifiedMessage[],
  stripsImplausibleContextUsed?: (engine: EngineId) => boolean,
): UnifiedMessage[] {
  let changed = false;
  const out: UnifiedMessage[] = [];
  for (const [index, m] of messages.entries()) {
    if (isKimiDuplicateEmptyTurnEnd(messages, index)) {
      changed = true;
      continue;
    }
    if (m.kind === 'system' && isLegacyShadowRefusalNote(m.text)) {
      changed = true;
      continue;
    }
    if (m.kind === 'system' && isLegacyContextOverflowNote(m.text)) {
      changed = true;
      continue;
    }
    if (m.kind === 'system' && isLegacyStrippedNote(m.text)) {
      changed = true;
      continue;
    }
    out.push(m);
  }
  const recovered = recoverInterruptedMessages(out);
  if (recovered !== out) changed = true;
  const healed = recovered.map((m, i) => {
    if (m !== out[i]) return m;
    if (
      m.kind === 'turn_end' &&
      m.engine &&
      isKnownEngineId(m.engine) &&
      stripsImplausibleContextUsed?.(m.engine) &&
      isImplausibleContextUsed(m.usage?.contextUsed, m.usage?.contextMax)
    ) {
      changed = true;
      return { ...m, usage: { ...m.usage, contextUsed: undefined, contextMax: undefined } };
    }
    if (m.kind === 'user') {
      const stripped = stripUserDisplayPrefix(m.text, m.selections);
      if (stripped !== m.text) {
        changed = true;
        return { ...m, text: stripped };
      }
    }
    if (m.kind === 'tool_call' && m.toolKind === 'execute') {
      const cmdHealed = healLegacyCommandEcho(m);
      if (cmdHealed) {
        changed = true;
        return cmdHealed;
      }
    }
    if (m.kind === 'tool_call' && m.toolKind === 'compact' && m.status === 'completed' && isCompactionFailureText(m.title)) {
      changed = true;
      return { ...m, status: 'failed' as const };
    }
    return m;
  });
  const hoisted = hoistLateQuestionPreamble(healed);
  const merged = mergeSplitSegments(hoisted);
  return changed || hoisted !== healed || merged.length !== hoisted.length ? merged : messages;
}

function stripUserDisplayPrefix(text: string, selections?: ChatSelection[]): string {
  let out = text;
  const guardPrefix = `${LEGACY_SIDECHAT_GUARD}\n\n`;
  if (out.startsWith(guardPrefix)) out = out.slice(guardPrefix.length);
  return stripSelectionEnvelope(out, selections);
}

function healLegacyCommandEcho(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): UnifiedMessage | undefined {
  // 幂等自证：一旦剥过一次命令回显就带标记跳过，避免输出正文首行恰好与命令同名时
  // 每次冷加载继续吃掉一行（静默丢数据 + 永久标脏触发百 MB 快照反复淘汰重写）。
  if (m.content?.commandEchoHealed) return undefined;
  const text = m.content?.text;
  if (!text) return undefined;
  const candidates = [m.content?.command, m.title].filter((c): c is string => !!c);
  if (candidates.length === 0) return undefined;
  for (const command of candidates) {
    const stripped = stripEchoedCommand(text, command);
    if (stripped !== text) {
      return { ...m, content: { ...m.content, text: stripped, commandEchoHealed: true as const } };
    }
  }
  return undefined;
}

function mergeSplitSegments(messages: UnifiedMessage[]): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (
      last?.kind === 'text' &&
      m.kind === 'text' &&
      last.turnId === m.turnId &&
      !last.streaming &&
      !m.streaming &&
      !!last.planDoc === !!m.planDoc
    ) {
      out[out.length - 1] = { ...last, text: last.text + m.text };
    } else if (
      last?.kind === 'thinking' &&
      m.kind === 'thinking' &&
      last.turnId === m.turnId &&
      !last.streaming &&
      !m.streaming
    ) {
      out[out.length - 1] = { ...last, text: last.text + m.text, durationMs: m.durationMs ?? last.durationMs };
    } else {
      out.push(m);
    }
  }
  return out;
}

/** fork / 切引擎复制历史前，给缺模型快照的旧 turn_end 行冻结复制时刻的模型。 */
export function freezeTurnModelSnapshots(history: UnifiedMessage[], fallbackModel: string): UnifiedMessage[] {
  if (!fallbackModel) return history;
  return history.map((m) =>
    m.kind === 'turn_end' && !m.resolvedModel && !m.modelId ? { ...m, modelId: fallbackModel } : m,
  );
}

export function formatToolUpsert(event: Extract<EngineEvent, { type: 'tool.upsert' }>): string {
  if (event.title?.trim()) {
    const t = event.title.trim();
    return t.length > 36 ? `${t.slice(0, 36)}…` : t;
  }
  const name = event.toolName || event.toolKind;
  if (name) {
    if (name === 'bash') return L('正在执行终端命令…', 'Running terminal command...');
    if (name === 'edit' || name === 'write') return L('正在编辑文件…', 'Editing file...');
    if (name === 'read') return L('正在读取代码文件…', 'Reading code file...');
    if (name.includes('browser')) return L('正在操作浏览器…', 'Using browser...');
    if (name.includes('computer')) return L('正在操作桌面界面…', 'Using desktop control...');
    return L(`正在调用工具: ${name}`, `Calling tool: ${name}`);
  }
  return L('正在执行工具调度…', 'Running tool...');
}

export function materializeTurnText(
  host: { readonly turnText: Map<string, string>; readonly turnTextChunks?: Map<string, string[]> },
  sessionId: string,
): string {
  const base = host.turnText.get(sessionId) ?? '';
  const chunks = host.turnTextChunks?.get(sessionId);
  if (!chunks || chunks.length === 0) return base;
  const full = base ? base + chunks.join('') : chunks.join('');
  host.turnText.set(sessionId, full);
  chunks.length = 0;
  return full;
}

export function formatLiveTextSnippet(raw: string, maxLen = 60): string {
  if (!raw) return '';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('```') && !l.startsWith('---'));
  if (lines.length === 0) return '';
  const tail = lines[lines.length - 1] ?? '';
  const cleaned = tail.replace(/^#+\s*/, '').replace(/[*_`~>]/g, '').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/** 开塔前置校验 —— 防止引擎静默改写用户主检出。 */
export async function assertTowerBaseSafe(cwd: string, base: string | undefined): Promise<void> {
  const want = (base ?? '').trim();
  const run = async (args: string[]): Promise<{ ok: boolean; out: string }> => {
    try {
      const { stdout } = await promisify(execFile)('git', ['-C', cwd, ...args], {
        timeout: 8000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
      return { ok: true, out: String(stdout).trim() };
    } catch (err) {
      return { ok: false, out: err instanceof Error ? err.message : String(err) };
    }
  };

  const inside = await run(['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out !== 'true') {
    throw new Error(
      L(
        '此目录不是 git 仓库：塔需要 git 工作树（每个任务一个独立检出）。引擎会在非仓库目录上自动 git init 并提交全部文件，本程序拒绝这样做 —— 请先在此目录执行 git init 并提交，或改用已有的 git 仓库。',
        'This directory is not a git repository: the tower needs a git work tree (one checkout per mission). The engine would git init it and commit everything, which this app refuses to trigger — run git init and commit first, or use an existing repo.',
      ),
    );
  }

  if (!want) return;

  const exists = await run(['show-ref', '--verify', '--quiet', `refs/heads/${want}`]);
  if (!exists.ok) {
    const shown = want.length > 60 ? `${want.slice(0, 60)}…` : want;
    throw new Error(
      L(
        `基准分支「${shown}」在本地不存在。塔不会自动建它 —— 引擎会切换你的主检出到新分支、并把当前所有未提交改动提交进去（本程序拒绝触发这种改写）。请先创建该分支（git branch <名字>），或在开塔弹层里改选一个已存在的分支。`,
        `Base branch "${shown}" does not exist locally. The tower will not create it — the engine would switch your main checkout to a new branch and commit all your uncommitted changes into it (this app refuses to trigger that rewrite). Create the branch first (git branch <name>), or pick an existing one in the tower dialog.`,
      ),
    );
  }
}

export function towerSnapshotChanged(a: TowerSnapshot, b: TowerSnapshot): boolean {
  const strip = (s: TowerSnapshot): string => {
    const { readAt: _ignored, ...rest } = s;
    return JSON.stringify(rest);
  };
  return strip(a) !== strip(b);
}

export function isTowerToolEvent(event: EngineEvent): boolean {
  if (event.type !== 'tool.upsert') return false;
  const name = event.toolName ?? '';
  return /^Tower[A-Z]/.test(name);
}
