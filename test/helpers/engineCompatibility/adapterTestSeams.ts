/**
 * Zero-bypass typed adapter & SessionManager test seams.
 *
 * Rules enforced by `scripts/engine-compatibility-guard.mjs`:
 * - ZERO `as unknown as`, `as any`, `as never`, `@ts-ignore`, `@ts-expect-error`, or `["private"]` casts.
 * - All adapter fakes implement or subclass the real public constructor/transport/host contracts.
 */
import type { ChildProcessWithoutNullStreams, Serializable } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  AgentSideConnection,
  ClientSideConnection,
  ndJsonStream,
  type Agent,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
} from '@agentclientprotocol/sdk';

import type {
  AppSettings,
  DshCatalog,
  EngineConfigsSnapshot,
  EngineEvent,
  EngineId,
  GoalInfo,
  KimiCatalogModel,
  OpencodeCatalog,
  PermissionMode,
  ResolvedSubagentDef,
  SessionMeta,
  SessionUsageCost,
  ShadowRefusal,
  SlashCommandInfo,
  UsageInfo,
} from '@shared/types';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { WebContents } from 'electron';
import { SettingsStore } from '../../../src/main/config/settings';
import type { CronService } from '../../../src/main/cron/CronService';
import { NotificationCenter } from '../../../src/main/notify/NotificationCenter';
import { RemoteService, type RemoteServiceDeps } from '../../../src/main/remote/remoteService';
import { DirectUsageRecorder, type CompletionUsage, type DirectUsageSource } from '../../../src/main/usage/directUsage';
import type { LedgerEngineId, UsageLedger, UsageLedgerEntry, UsageRow } from '../../../src/main/usage/usageLedger';
import type { FacetedEngineAdapter } from '../../../src/main/engine/EngineAdapter';
import { SessionManager } from '../../../src/main/engine/SessionManager';
import type { BackgroundLedger } from '../../../src/main/engine/backgroundLedger';
import type { BackgroundTaskRegistry } from '../../../src/main/engine/backgroundTaskRegistry';
import type { AntigravityAdapter } from '../../../src/main/engine/antigravity/AntigravityAdapter';
import type { AntigravityAccountPool } from '../../../src/main/providers/antigravity/accountPool';
import type { ChangeTracker } from '../../../src/main/engine/changeTracker';
import type {
  InFlightTurnStart,
  PendingTurn,
  SessionState as ChangeSessionState,
  WriteIntent,
} from '../../../src/main/engine/changeTrackerTypes';
import type { ShadowGit } from '../../../src/main/engine/shadowGit';
import type { TurnSettlementController } from '../../../src/main/engine/ir';
import type { RetryCancelReason, RetryChain } from '../../../src/main/engine/lifecycle/retryChain';
import type { MessageStartupFacts, MessageStore } from '../../../src/main/engine/messageStore';
import type { SeedStats } from '../../../src/main/engine/historySeed';
import type { EngineHandoverReceipt, LiveSession, TurnErrorEntry } from '../../../src/main/engine/session/sessionTypes';
import type { SteerEchoTracker } from '../../../src/main/engine/session/steerEchoTracker';
import type { TurnClock } from '../../../src/main/engine/session/turnClock';
import type { TurnOrdering } from '../../../src/main/engine/session/turnOrdering';
import { rowSegments, type UsageRowCacheEntry } from '../../../src/main/engine/session/sessionUsageLedgerCoordinator';
import type { UsageRuntimeHost } from '../../../src/main/engine/session/sessionUsageRuntimeCoordinator';
import type { TurnUsageAccumulator } from '../../../src/main/engine/turnUsage';
import type { RuntimeLifecycleHost } from '../../../src/main/engine/session/sessionRuntimeLifecycle';
import type { InFlightTurnStore } from '../../../src/main/engine/session/inFlightTurnTracker';
import type { TurnInvariantMonitor } from '../../../src/main/engine/turnInvariantMonitor';
import type { AntigravityAcpClientHandlers, AntigravityAcpProcess } from '../../../src/main/engine/antigravity/AntigravityAcpProcess';
import { ClaudeAdapter, type ClaudeAdapterOptions } from '../../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter, type CodexAdapterOptions } from '../../../src/main/engine/codex/CodexAdapter';
import { DshAdapter, type DshAdapterOptions } from '../../../src/main/engine/dsh/DshAdapter';
import { DshCatalogService } from '../../../src/main/engine/dsh/DshCatalog';
import { DshServerHost, type DshMuxListener, type DshServerInfo } from '../../../src/main/engine/dsh/DshServerHost';
import { normalizeFollowItem, type DshConnection, type DshNormalizedEvent, type DshSubagentAddressMode } from '../../../src/main/engine/dsh/protocol';
import { KapServerHost, type KapServerInfo, type KapServerMeta } from '../../../src/main/engine/kimi/KapServerHost';
import { KimiKapAdapter, type KapServerHostLike, type KimiKapAdapterOptions } from '../../../src/main/engine/kimi/KimiKapAdapter';
import type {
  ConversationItem,
  ConversationTurn,
  ConversationTurnHeader,
  ConversationWsFrame,
  KapFeedFrame,
} from '../../../src/main/engine/kimi/kapTranscriptTypes';
import type { KimiWireSocket } from '../../../src/main/engine/kimi/wireSocket';
import { OmpAdapter, type OmpAdapterOptions } from '../../../src/main/engine/omp/OmpAdapter';
import type { OmpExit, OmpFrame, OmpTransportLike, OmpTransportOptions } from '../../../src/main/engine/omp/rpcTransport';
import { OpencodeAdapter, type OpencodeAdapterOptions, type OpencodeEventHubLike, type OpencodeServerHostLike } from '../../../src/main/engine/opencode/OpencodeAdapter';
import type { OpencodeSseEvent } from '../../../src/main/engine/opencode/OpencodeEventHub';
import { OpencodeEventHub } from '../../../src/main/engine/opencode/OpencodeEventHub';
import { OpencodeServerHost } from '../../../src/main/engine/opencode/OpencodeServerHost';

export type Json = Record<string, unknown>;

const EXISTING_ENTRY_PATH = fileURLToPath(import.meta.url);

// ------------------------------------------------------------------ MemoryChildProcess

export class MemoryChildProcess extends EventEmitter implements ChildProcessWithoutNullStreams {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdio: [Writable, Readable, Readable, Readable | Writable | null | undefined, Readable | Writable | null | undefined];
  readonly channel = null;
  killed = false;
  connected = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined = undefined;
  spawnargs: string[];
  spawnfile: string;
  readonly stdinChunks: string[] = [];
  private exited = false;
  private readonly autoExitOnKill: boolean;

  constructor(spawnfile = 'fake-cli', spawnargs: string[] = [], options?: { autoExitOnKill?: boolean; pid?: number }) {
    super();
    this.spawnfile = spawnfile;
    this.spawnargs = spawnargs;
    this.pid = options?.pid;
    this.autoExitOnKill = options?.autoExitOnKill !== false;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdio = [this.stdin, this.stdout, this.stderr, undefined, undefined];
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      this.stdinChunks.push(chunk);
    });
  }

  /** Complete parsed JSONL lines written by the adapter to stdin. */
  stdinLines(): string[] {
    return this.stdinChunks
      .join('')
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
  }

  stdinJson<T = Json>(): T[] {
    return this.stdinLines().map((line) => JSON.parse(line) as T);
  }

  pushStdoutLine(line: string): void {
    this.stdout.push(`${line}\n`);
  }

  pushStdoutJson(frame: unknown): void {
    this.pushStdoutLine(JSON.stringify(frame));
  }

  pushStderr(text: string): void {
    this.stderr.push(text);
  }

  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    this.killed = true;
    const sig = typeof signal === 'string' ? signal : null;
    if (this.autoExitOnKill && !this.exited) {
      queueMicrotask(() => this.emitExit(null, sig ?? 'SIGTERM'));
    } else {
      this.signalCode = sig;
    }
    return true;
  }

  send(_message: Serializable, ..._rest: unknown[]): boolean {
    return false;
  }

  disconnect(): void {
    this.connected = false;
  }

  unref(): void {
    /* in-memory process */
  }

  ref(): void {
    /* in-memory process */
  }

  [Symbol.dispose](): void {
    this.kill('SIGTERM');
  }
}

// ------------------------------------------------------------------ SessionManager seams

export class FakeSettingsStore extends SettingsStore {
  private current: AppSettings;
  private dynamicPatch?: () => Partial<AppSettings>;

  constructor(dir: string, patch?: Partial<AppSettings> | (() => Partial<AppSettings>)) {
    super(join(dir, '__fake_settings__'));
    if (typeof patch === 'function') {
      this.current = { ...super.get() };
      this.dynamicPatch = patch;
    } else {
      this.current = { ...super.get(), ...patch };
    }
  }

  override get(): AppSettings {
    return this.dynamicPatch ? { ...this.current, ...this.dynamicPatch() } : this.current;
  }

  override set(patch: Partial<AppSettings>): AppSettings {
    this.current = { ...this.current, ...patch };
    return this.current;
  }
}

export class FakeOpencodeHost extends OpencodeServerHost {
  private readonly fakeExitListeners = new Set<() => void>();
  private fakeRunning = false;
  private fakeGen = 1;
  private fakeCatalog: OpencodeCatalog = { models: [], defaults: {}, settled: true };
  private fakeUrl = 'http://127.0.0.1:9';
  fakeSubagentConfigProvider: (() => { content: string; key: string } | undefined) | undefined;

  setCatalog(catalog: OpencodeCatalog): void {
    this.fakeCatalog = catalog;
  }

  override get running(): boolean {
    return this.fakeRunning;
  }

  override get gen(): number {
    return this.fakeGen;
  }

  override get url(): string {
    return this.fakeUrl;
  }

  override headers(_directory?: string): Record<string, string> {
    return {};
  }

  override setSubagentConfigProvider(fn: () => { content: string; key: string } | undefined): void {
    this.fakeSubagentConfigProvider = fn;
  }

  override onExit(fn: () => void): () => void {
    this.fakeExitListeners.add(fn);
    return () => this.fakeExitListeners.delete(fn);
  }

  override async ensure(_subagentConfig?: { content: string; key: string }, _directory?: string): Promise<string> {
    this.fakeRunning = true;
    return this.fakeUrl;
  }

  override async getCatalog(_force?: boolean): Promise<OpencodeCatalog> {
    return this.fakeCatalog;
  }

  override stop(): void {
    this.fakeRunning = false;
  }

  triggerExit(): void {
    this.fakeRunning = false;
    this.fakeGen += 1;
    for (const fn of [...this.fakeExitListeners]) fn();
  }
}

export class FakeKapHost extends KapServerHost {
  fakeSecondaryModelProvider: (() => { key: string; payload: Record<string, unknown> } | undefined) | undefined;
  fakeResidualSecondary = false;
  fakeAdoptedExternal = false;
  stopCalls = 0;
  private readonly fakeInfo: KapServerInfo = { origin: 'http://127.0.0.1:1', token: 'fake-token', gen: 1 };
  private fakeMeta: KapServerMeta = { serverVersion: '2.7.2', capabilities: {}, fetchedAt: Date.now() };
  private fakeCatalog: KimiCatalogModel[] = [
    { model: 'kimi-fake-1', provider: 'fake', displayName: 'Kimi Fake 1', maxContextSize: 200_000 },
  ];

  override get running(): boolean {
    return true;
  }

  override get hasResidualSecondary(): boolean {
    return this.fakeResidualSecondary;
  }

  override get adoptedExternal(): boolean {
    return this.fakeAdoptedExternal;
  }

  override setSecondaryModelProvider(fn: () => { key: string; payload: Record<string, unknown> } | undefined): void {
    this.fakeSecondaryModelProvider = fn;
  }

  override async ensure(): Promise<KapServerInfo> {
    return this.fakeInfo;
  }

  override async fetchServerMeta(): Promise<KapServerMeta> {
    return this.fakeMeta;
  }

  override async fetchModelCatalog(): Promise<KimiCatalogModel[]> {
    return this.fakeCatalog;
  }

  override stop(): void {
    this.stopCalls += 1;
  }
}

export class FakeDshHost extends DshServerHost {
  private readonly sessionListeners = new Map<string, Set<DshMuxListener>>();
  private readonly subagentListeners = new Map<string, Set<DshMuxListener>>();
  private readonly exitListenersSet = new Set<() => void>();
  private readonly catalogSignalSet = new Set<(event: string) => void>();
  private readonly commandSignalSet = new Set<() => void>();
  private readonly pluginSignalSet = new Set<(reason: string) => void>();
  private fakeConn: DshConnection | undefined = { origin: 'http://127.0.0.1:1', cookie: 'fake-cookie' };
  private connError: Error | undefined;
  private fakeGen = 1;
  private fakeRunning = false;
  readonly responded: Array<{ eventId: string; outcome: Json }> = [];

  constructor() {
    super({}, undefined, { warmProbe: false });
  }

  setConnection(conn: DshConnection | undefined): void {
    this.fakeConn = conn;
  }

  setConnError(err?: Error): void {
    this.connError = err;
  }

  setGen(gen: number): void {
    this.fakeGen = gen;
  }

  setRunning(running: boolean): void {
    this.fakeRunning = running;
  }

  override get running(): boolean {
    return this.fakeRunning;
  }

  override get gen(): number {
    return this.fakeGen;
  }

  override get origin(): string {
    return this.fakeConn?.origin ?? '';
  }

  override conn(): DshConnection | undefined {
    if (this.connError) throw this.connError;
    return this.fakeConn;
  }

  override async ensure(): Promise<DshServerInfo> {
    this.fakeRunning = true;
    return { origin: this.origin || 'http://127.0.0.1:1', gen: this.fakeGen };
  }

  override onExit(fn: () => void): () => void {
    this.exitListenersSet.add(fn);
    return () => this.exitListenersSet.delete(fn);
  }

  override onCatalogSignal(fn: (event: string) => void): () => void {
    this.catalogSignalSet.add(fn);
    return () => this.catalogSignalSet.delete(fn);
  }

  override onCommandsChanged(fn: () => void): () => void {
    this.commandSignalSet.add(fn);
    return () => this.commandSignalSet.delete(fn);
  }

  override onPluginsChanged(fn: (reason: string) => void): () => void {
    this.pluginSignalSet.add(fn);
    return () => this.pluginSignalSet.delete(fn);
  }

  override subscribeSession(sessionId: string, listener: DshMuxListener): () => void {
    const set = this.sessionListeners.get(sessionId) ?? new Set<DshMuxListener>();
    set.add(listener);
    this.sessionListeners.set(sessionId, set);
    return () => set.delete(listener);
  }

  override subscribeSubagent(
    _parentSessionId: string,
    childSessionId: string,
    _mode: DshSubagentAddressMode,
    listener: DshMuxListener,
    _maxMessages?: number,
  ): () => void {
    const set = this.subagentListeners.get(childSessionId) ?? new Set<DshMuxListener>();
    set.add(listener);
    this.subagentListeners.set(childSessionId, set);
    return () => set.delete(listener);
  }

  emitSessionEvent(sessionId: string, evt: DshNormalizedEvent): void {
    const set = this.sessionListeners.get(sessionId);
    if (!set) return;
    for (const fn of [...set]) fn(evt);
  }

  emitSubagentEvent(childSessionId: string, evt: DshNormalizedEvent): void {
    const set = this.subagentListeners.get(childSessionId);
    if (!set) return;
    for (const fn of [...set]) fn(evt);
  }

  emitExit(): void {
    for (const fn of [...this.exitListenersSet]) fn();
  }

  emitCatalogSignal(event: string): void {
    for (const fn of [...this.catalogSignalSet]) fn(event);
  }

  emitCommandsChanged(): void {
    for (const fn of [...this.commandSignalSet]) fn();
  }

  emitPluginsChanged(reason: string): void {
    for (const fn of [...this.pluginSignalSet]) fn(reason);
  }

  hasCommandListener(): boolean {
    return this.commandSignalSet.size > 0;
  }
  hasPluginListener(): boolean {
    return this.pluginSignalSet.size > 0;
  }

  override async respondEvent(eventId: string, outcome: Json): Promise<{ ok: boolean; reason?: string }> {
    this.responded.push({ eventId, outcome });
    return { ok: true };
  }

  override stop(): void {
    this.fakeRunning = false;
  }

  override async reclaimOrphanedServers(_strict?: boolean): Promise<number> {
    return 0;
  }
}

export class FakeDshCatalogService extends DshCatalogService {
  private fakeCatalog: DshCatalog = { models: [], presets: [{ id: 'standard' }, { id: 'minimal' }] };

  constructor(host: DshServerHost) {
    super(host);
  }

  override async get(_force?: boolean): Promise<DshCatalog> {
    return this.fakeCatalog;
  }
}

export class FakeDirectUsageRecorder extends DirectUsageRecorder {
  constructor(dir: string) {
    super(join(dir, 'direct-usage.jsonl'));
  }

  override async record(_source: DirectUsageSource, _model: string, _usage?: CompletionUsage): Promise<void> {
    /* in-memory test stub */
  }

  override entries(): UsageLedgerEntry[] {
    return [];
  }
}

export interface TestSessionManagerBundle {
  sm: SessionManager;
  settings: FakeSettingsStore;
  opencodeHost: FakeOpencodeHost;
  opencodeHub: OpencodeEventHub;
  kapHost: FakeKapHost;
  dshHost: FakeDshHost;
  dshCatalog: FakeDshCatalogService;
  directUsage: FakeDirectUsageRecorder;
}

export function createTestSessionManager(
  dir: string,
  settingsPatch?: Partial<AppSettings> | (() => Partial<AppSettings>),
): TestSessionManagerBundle {
  const baseSettings: Partial<AppSettings> = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [],
    notifications: { taskComplete: false, question: false, error: false },
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
  };
  const settings = new FakeSettingsStore(
    dir,
    typeof settingsPatch === 'function'
      ? () => ({ ...baseSettings, ...settingsPatch() })
      : { ...baseSettings, ...settingsPatch },
  );
  const opencodeHost = new FakeOpencodeHost();
  const opencodeHub = new OpencodeEventHub(opencodeHost);
  const kapHost = new FakeKapHost();
  const dshHost = new FakeDshHost();
  const dshCatalog = new FakeDshCatalogService(dshHost);
  const directUsage = new FakeDirectUsageRecorder(dir);
  const sm = new SessionManager(settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage);
  return { sm, settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage };
}

export function makeFakeEngineAdapter(overrides: Partial<FacetedEngineAdapter> = {}): FacetedEngineAdapter {
  return {
    start: async () => ({ engineSessionId: 'fake-session-1' }),
    prompt: async () => undefined,
    cancel: async () => undefined,
    setModel: async () => undefined,
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    answerPermission: () => undefined,
    dispose: async () => undefined,
    ...overrides,
  };
}

export function makeTestSessionMeta(
  id: string,
  engine: EngineId,
  overrides: Partial<SessionMeta> = {},
): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...overrides,
  };
}

export function createTestLiveSession(
  meta: SessionMeta,
  overrides: Partial<LiveSession> = {},
): LiveSession {
  return {
    meta,
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
    ...overrides,
  };
}

export interface SessionManagerTestSeam {
  readonly sessions: Map<string, LiveSession>;
  readonly messageStore: MessageStore;
  readonly changes: ChangeTracker;
  readonly settings: SettingsStore;
  readonly opencodeHost: OpencodeServerHost;
  readonly kapHost: KapServerHost;
  readonly directUsage: DirectUsageRecorder;
  readonly usageLedger: UsageLedger;
  readonly usageCheckpointLedger: UsageLedger;
  readonly usageRollbackLedger: UsageLedger;
  readonly usageRowCache: Map<string, UsageRowCacheEntry>;
  readonly usageSeedCache: Map<string, { stamp: string; used: number | undefined }>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly turnOrdering: TurnOrdering;
  readonly turnInvariants: TurnInvariantMonitor;
  readonly turnClock: TurnClock;
  readonly turnOpen: Set<string>;
  readonly turnText: Map<string, string>;
  readonly turnFallback: Map<string, string>;
  readonly turnError: Map<string, TurnErrorEntry>;
  readonly liveSnippets: Map<string, string>;
  readonly userStopPending: Set<string>;
  readonly inFlightTurn: InFlightTurnStore;
  readonly closingSessions: Set<string>;
  readonly closingInFlight: Map<string, Promise<void>>;
  readonly undoingSessions: Set<string>;
  readonly seedInflight: Map<string, Promise<unknown>>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly goalStatus: Map<string, GoalInfo['status']>;
  readonly subagentApplyPending: Map<EngineId, Set<string>>;
  readonly batchQueue: Array<{ sessionId: string; event: EngineEvent }>;
  readonly turnIdBase: Map<string, number>;
  readonly steerEcho: SteerEchoTracker;
  readonly retryChains: Map<string, RetryChain>;
  readonly seedPreserve: Set<string>;
  readonly seedErroredTurns: Set<string>;
  readonly runtimeSnaps: Map<
    string,
    {
      models?: { current: string; available: string[] };
      thinking?: { current: string; available: string[]; model?: string };
      modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
      commands?: SlashCommandInfo[];
    }
  >;
  readonly metaWriteChain: Promise<void>;
  readonly persistUsageCacheChain: Promise<void>;
  persistMetasTimer: ReturnType<typeof setTimeout> | null;
  persistUsageCacheTimer: ReturnType<typeof setTimeout> | null;
  warmupUsageRowCacheTimer: ReturnType<typeof setTimeout> | null;
  idleAdapterSweep: ReturnType<typeof setInterval> | null;
  usageCheckpointSweep: ReturnType<typeof setInterval> | null;
  batchTimer: ReturnType<typeof setTimeout> | null;
  readonly adapterEpochDrops: number;
  shuttingDown: boolean;
  onEngineEvent(sessionId: string, event: EngineEvent, adapterEpoch?: number): void;
  adapterEventSink(sessionId: string, epoch: number): (event: EngineEvent) => void;
  forward(sessionId: string, event: EngineEvent): void;
  startRuntime(s: LiveSession): Promise<void>;
  setStartRuntime(fn: (s: LiveSession) => Promise<void>): void;
  startRuntimeInner(s: LiveSession, healBudget?: number): Promise<void>;
  ensureRuntime(s: LiveSession): Promise<void>;
  rehomeRuntime(s: LiveSession, adapter: FacetedEngineAdapter | undefined): Promise<void>;
  suspendAdapter(s: LiveSession, reason: string): void;
  trackStarting(s: LiveSession, p: Promise<void>): Promise<void>;
  awaitAdapterDisposal(sessionId: string): Promise<void>;
  prepareCwdRehome(s: LiveSession, trailingNote: string | undefined, mergeNote?: { id: string; text: string }): Promise<void>;
  sweepIdleAdapters(): void;
  pinEngineSessionCwd(s: LiveSession): void;
  replaySeedBudgetForSync(sessionId: string): number;
  replaySeedBudgetFor(sessionId: string): Promise<number>;
  seedUsageOnStart(s: LiveSession, startupFacts?: MessageStartupFacts): Promise<void>;
  seedHistoryFor(sessionId: string, opts?: { branchSeed?: 'replace' | 'add'; replayOriginal?: boolean }): Promise<{ wrote: boolean; stats?: SeedStats; budget?: number }>;
  setBuildAdapter(
    fn: (
      meta: SessionMeta,
      resumeSessionId?: string,
      startupFacts?: MessageStartupFacts,
      adapterEpoch?: number,
    ) => Promise<FacetedEngineAdapter>,
  ): void;
  buildAdapter(
    meta: SessionMeta,
    resumeSessionId?: string,
    startupFacts?: MessageStartupFacts,
    adapterEpoch?: number,
  ): Promise<FacetedEngineAdapter>;
  trackUsageCheckpoint(sessionId: string, event: EngineEvent): void;
  sweepUsageCheckpoints(): void;
  flushBackgroundUsage(sessionId: string, adapterOverride?: FacetedEngineAdapter): void;
  usageRows(sessionId: string, fallbackModel?: string, fallbackEngine?: LedgerEngineId, sessionCreatedAt?: number): UsageRow[];
  syncContextWindowForModel(sessionId: string, modelId: string): void;
  markSubagentApplyPending(engine: EngineId, onlySessionId?: string): void;
  flushSubagentApplyPending(engine: EngineId): void;
  flushEngineSubagentApply(engine: EngineId): void;
  notifySubagentApply(engine: EngineId): void;
  kimiSecondaryModelConfig(settings: AppSettings): { key: string; payload: Record<string, unknown> } | undefined;
  resolveSubagentDefs(meta: SessionMeta): ResolvedSubagentDef[];
  codexSubagentOverrideArgs(meta: SessionMeta): string[];
  persistMetas(): void;
  persistMetasNow(): Promise<void>;
  persistUsageRowCacheNow(): Promise<void>;
  flushBatch(): void;
  flushBatchNow(): void;
  trackTurnText(sessionId: string, event: EngineEvent): void;
  handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void;
  fireTurnRetry(sessionId: string): Promise<void>;
  cancelTurnRetry(sessionId: string, reason: RetryCancelReason, emit?: boolean): void;
  ensureRetryChain(sessionId: string): RetryChain;
  bgTasksFor(sessionId: string): BackgroundTaskRegistry | undefined;
  sessionMaxTurnId(sessionId: string, startupFacts: MessageStartupFacts): number;
  dispatchingBegin(sessionId: string): void;
  dispatchingEnd(sessionId: string): void;
  markPromptBestEffort(
    sessionId: string,
    root: string,
    messageId: string,
    signal: AbortSignal,
    shareRunningTurn?: boolean,
  ): Promise<void>;
  raceRoleSessionsOf(parentSessionId: string): string[];
  ownUsageCost(sessionId: string): {
    cost: SessionUsageCost;
    rows: { calls: number; input: number; output: number; cached: number };
    genMs: number;
    rateMs: number;
    rateOutput: number;
  } | null;
  attachFakeWebContents(send?: (channel: string, ...args: unknown[]) => void, isDestroyed?: () => boolean): void;
  clearPersistTimers(): void;
  pendingAgyRecovery(sessionId: string): Promise<void> | undefined;
  readonly agyRecovery: {
    notePrompt(sessionId: string, input: { text: string; unattendedAuto?: boolean }): void;
    pending(sessionId: string): Promise<void> | undefined;
  };
  bumpAdapterEpoch(s: LiveSession): number;
  readonly runtimeLifecycle: {
    reconcileInvalidatedAntigravitySlot(slot: number, reason: 'removed' | 'logged-out'): Promise<void>;
  };
  /** `runtimeLifecycle` 的宿主端口（可临时替换 `seedHistoryFor`，在槽位失效迁移途中插入并发方）。 */
  readonly runtimeLifecycleHost: Pick<RuntimeLifecycleHost, 'seedHistoryFor'>;
}

export function sessionManagerSeam(sm: SessionManager): SessionManagerTestSeam {
  const call = <R>(name: string, ...args: unknown[]): R => {
    const fn = Reflect.get(sm, name) as (...a: unknown[]) => R;
    return Reflect.apply(fn, sm, args);
  };
  return {
    get sessions() {
      return Reflect.get(sm, 'sessions') as Map<string, LiveSession>;
    },
    get messageStore() {
      return Reflect.get(sm, 'messageStore') as MessageStore;
    },
    get changes() {
      return Reflect.get(sm, 'changes') as ChangeTracker;
    },
    get settings() {
      return Reflect.get(sm, 'settings') as SettingsStore;
    },
    get opencodeHost() {
      return Reflect.get(sm, 'opencodeHost') as OpencodeServerHost;
    },
    get kapHost() {
      return Reflect.get(sm, 'kapHost') as KapServerHost;
    },
    get directUsage() {
      return Reflect.get(sm, 'directUsage') as DirectUsageRecorder;
    },
    get usageLedger() {
      return Reflect.get(sm, 'usageLedger') as UsageLedger;
    },
    get usageCheckpointLedger() {
      return Reflect.get(sm, 'usageCheckpointLedger') as UsageLedger;
    },
    get usageRollbackLedger() {
      return Reflect.get(sm, 'usageRollbackLedger') as UsageLedger;
    },
    get usageRowCache() {
      return Reflect.get(sm, 'usageRowCache') as Map<string, UsageRowCacheEntry>;
    },
    get usageSeedCache() {
      return Reflect.get(sm, 'usageSeedCache') as Map<string, { stamp: string; used: number | undefined }>;
    },
    get lastUsageSnapshot() {
      return Reflect.get(sm, 'lastUsageSnapshot') as Map<string, { used: number; size: number }>;
    },
    get turnOrdering() {
      return Reflect.get(sm, 'turnOrdering') as TurnOrdering;
    },
    get turnInvariants() {
      return Reflect.get(sm, 'turnInvariants') as TurnInvariantMonitor;
    },
    get turnClock() {
      return Reflect.get(sm, 'turnClock') as TurnClock;
    },
    get turnText() {
      return Reflect.get(sm, 'turnText') as Map<string, string>;
    },
    get turnFallback() {
      return Reflect.get(sm, 'turnFallback') as Map<string, string>;
    },
    get turnError() {
      return Reflect.get(sm, 'turnError') as Map<string, TurnErrorEntry>;
    },
    get userStopPending() {
      return Reflect.get(sm, 'userStopPending') as Set<string>;
    },
    get inFlightTurn() {
      return Reflect.get(sm, 'inFlightTurn') as InFlightTurnStore;
    },
    get closingSessions() {
      return Reflect.get(sm, 'closingSessions') as Set<string>;
    },
    get closingInFlight() {
      return Reflect.get(sm, 'closingInFlight') as Map<string, Promise<void>>;
    },
    get undoingSessions() {
      return Reflect.get(sm, 'undoingSessions') as Set<string>;
    },
    get seedInflight() {
      return Reflect.get(sm, 'seedInflight') as Map<string, Promise<unknown>>;
    },
    get turnOpen() {
      return Reflect.get(sm, 'turnOpen') as Set<string>;
    },
    get liveSnippets() {
      return Reflect.get(sm, 'liveSnippets') as Map<string, string>;
    },
    get handoverReceipts() {
      return Reflect.get(sm, 'handoverReceipts') as Map<string, EngineHandoverReceipt>;
    },
    get goalStatus() {
      return Reflect.get(sm, 'goalStatus') as Map<string, GoalInfo['status']>;
    },
    get subagentApplyPending() {
      return Reflect.get(sm, 'subagentApplyPending') as Map<EngineId, Set<string>>;
    },
    get batchQueue() {
      return Reflect.get(sm, 'batchQueue') as Array<{ sessionId: string; event: EngineEvent }>;
    },
    get turnIdBase() {
      return Reflect.get(sm, 'turnIdBase') as Map<string, number>;
    },
    get steerEcho() {
      return Reflect.get(sm, 'steerEcho') as SteerEchoTracker;
    },
    get retryChains() {
      return Reflect.get(sm, 'retryChains') as Map<string, RetryChain>;
    },
    get seedPreserve() {
      return Reflect.get(sm, 'seedPreserve') as Set<string>;
    },
    get seedErroredTurns() {
      return Reflect.get(sm, 'seedErroredTurns') as Set<string>;
    },
    get runtimeSnaps() {
      return Reflect.get(sm, 'runtimeSnaps') as SessionManagerTestSeam['runtimeSnaps'];
    },
    get metaWriteChain() {
      return Reflect.get(sm, 'metaWriteChain') as Promise<void>;
    },
    get persistUsageCacheChain() {
      return Reflect.get(sm, 'persistUsageCacheChain') as Promise<void>;
    },
    get persistMetasTimer() {
      return Reflect.get(sm, 'persistMetasTimer') as ReturnType<typeof setTimeout> | null;
    },
    set persistMetasTimer(v: ReturnType<typeof setTimeout> | null) {
      Reflect.set(sm, 'persistMetasTimer', v);
    },
    get persistUsageCacheTimer() {
      return Reflect.get(sm, 'persistUsageCacheTimer') as ReturnType<typeof setTimeout> | null;
    },
    set persistUsageCacheTimer(v: ReturnType<typeof setTimeout> | null) {
      Reflect.set(sm, 'persistUsageCacheTimer', v);
    },
    get warmupUsageRowCacheTimer() {
      return Reflect.get(sm, 'warmupUsageRowCacheTimer') as ReturnType<typeof setTimeout> | null;
    },
    set warmupUsageRowCacheTimer(v: ReturnType<typeof setTimeout> | null) {
      Reflect.set(sm, 'warmupUsageRowCacheTimer', v);
    },
    get idleAdapterSweep() {
      return Reflect.get(sm, 'idleAdapterSweep') as ReturnType<typeof setInterval> | null;
    },
    set idleAdapterSweep(v: ReturnType<typeof setInterval> | null) {
      Reflect.set(sm, 'idleAdapterSweep', v);
    },
    get usageCheckpointSweep() {
      return Reflect.get(sm, 'usageCheckpointSweep') as ReturnType<typeof setInterval> | null;
    },
    set usageCheckpointSweep(v: ReturnType<typeof setInterval> | null) {
      Reflect.set(sm, 'usageCheckpointSweep', v);
    },
    get batchTimer() {
      return Reflect.get(sm, 'batchTimer') as ReturnType<typeof setTimeout> | null;
    },
    set batchTimer(v: ReturnType<typeof setTimeout> | null) {
      Reflect.set(sm, 'batchTimer', v);
    },
    get adapterEpochDrops() {
      return Reflect.get(sm, 'adapterEpochDrops') as number;
    },
    get shuttingDown() {
      return Reflect.get(sm, 'shuttingDown') as boolean;
    },
    set shuttingDown(v: boolean) {
      Reflect.set(sm, 'shuttingDown', v);
    },
    onEngineEvent: (sessionId, event, adapterEpoch) => call('onEngineEvent', sessionId, event, adapterEpoch),
    adapterEventSink: (sessionId, epoch) => call('adapterEventSink', sessionId, epoch),
    forward: (sessionId, event) => call('forward', sessionId, event),
    startRuntime: (s) => call('startRuntime', s),
    setStartRuntime: (fn) => {
      Reflect.set(sm, 'startRuntime', fn);
    },
    startRuntimeInner: (s, healBudget) => call('startRuntimeInner', s, healBudget),
    ensureRuntime: (s) => call('ensureRuntime', s),
    rehomeRuntime: (s, adapter) => call('rehomeRuntime', s, adapter),
    suspendAdapter: (s, reason) => call('suspendAdapter', s, reason),
    trackStarting: (s, p) => call('trackStarting', s, p),
    awaitAdapterDisposal: (sessionId) => call('awaitAdapterDisposal', sessionId),
    prepareCwdRehome: (s, trailingNote, mergeNote) => call('prepareCwdRehome', s, trailingNote, mergeNote),
    sweepIdleAdapters: () => call('sweepIdleAdapters'),
    pinEngineSessionCwd: (s) => call('pinEngineSessionCwd', s),
    replaySeedBudgetForSync: (sessionId) => call('replaySeedBudgetForSync', sessionId),
    replaySeedBudgetFor: (sessionId) => call('replaySeedBudgetFor', sessionId),
    seedUsageOnStart: (s, startupFacts) => call('seedUsageOnStart', s, startupFacts),
    seedHistoryFor: (sessionId, opts) => call('seedHistoryFor', sessionId, opts),
    setBuildAdapter: (fn) => {
      Reflect.set(sm, 'buildAdapter', fn);
    },
    buildAdapter: (meta, resumeSessionId, startupFacts, adapterEpoch) =>
      call('buildAdapter', meta, resumeSessionId, startupFacts, adapterEpoch),
    trackUsageCheckpoint: (sessionId, event) => call('trackUsageCheckpoint', sessionId, event),
    sweepUsageCheckpoints: () => call('sweepUsageCheckpoints'),
    flushBackgroundUsage: (sessionId, adapterOverride) => call('flushBackgroundUsage', sessionId, adapterOverride),
    usageRows: (sessionId, fallbackModel, fallbackEngine, sessionCreatedAt) =>
      call('usageRows', sessionId, fallbackModel, fallbackEngine, sessionCreatedAt),
    syncContextWindowForModel: (sessionId, modelId) => call('syncContextWindowForModel', sessionId, modelId),
    markSubagentApplyPending: (engine, onlySessionId) => call('markSubagentApplyPending', engine, onlySessionId),
    flushSubagentApplyPending: (engine) => call('flushSubagentApplyPending', engine),
    flushEngineSubagentApply: (engine) => call('flushEngineSubagentApply', engine),
    notifySubagentApply: (engine) => call('notifySubagentApply', engine),
    kimiSecondaryModelConfig: (settings) => call('kimiSecondaryModelConfig', settings),
    resolveSubagentDefs: (meta) => call('resolveSubagentDefs', meta),
    codexSubagentOverrideArgs: (meta) => call('codexSubagentOverrideArgs', meta),
    persistMetas: () => call('persistMetas'),
    persistMetasNow: () => call('persistMetasNow'),
    persistUsageRowCacheNow: () => call('persistUsageRowCacheNow'),
    flushBatch: () => call('flushBatch'),
    flushBatchNow: () => call('flushBatchNow'),
    trackTurnText: (sessionId, event) => call('trackTurnText', sessionId, event),
    handleTurnEndedRetry: (sessionId, event) => call('handleTurnEndedRetry', sessionId, event),
    fireTurnRetry: (sessionId) => call('fireTurnRetry', sessionId),
    cancelTurnRetry: (sessionId, reason, emit) => call('cancelTurnRetry', sessionId, reason, emit),
    ensureRetryChain: (sessionId) => call('ensureRetryChain', sessionId),
    bgTasksFor: (sessionId) => call('bgTasksFor', sessionId),
    sessionMaxTurnId: (sessionId, startupFacts) => call('sessionMaxTurnId', sessionId, startupFacts),
    dispatchingBegin: (sessionId) => call('dispatchingBegin', sessionId),
    dispatchingEnd: (sessionId) => call('dispatchingEnd', sessionId),
    markPromptBestEffort: (sessionId, root, messageId, signal, shareRunningTurn) =>
      call('markPromptBestEffort', sessionId, root, messageId, signal, shareRunningTurn),
    raceRoleSessionsOf: (parentSessionId) => call('raceRoleSessionsOf', parentSessionId),
    ownUsageCost: (sessionId) => call('ownUsageCost', sessionId),
    attachFakeWebContents: (send = () => undefined, isDestroyed = () => false) => {
      const target = { isDestroyed, send } satisfies Partial<WebContents>;
      Reflect.apply(sm.attach, sm, [target]);
    },
    clearPersistTimers: () => {
      for (const name of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer']) {
        const timer = Reflect.get(sm, name) as NodeJS.Timeout | null | undefined;
        if (timer) {
          clearTimeout(timer);
          Reflect.set(sm, name, null);
        }
      }
    },
    pendingAgyRecovery: (sessionId) =>
      (Reflect.get(sm, 'agyRecovery') as { pending(id: string): Promise<void> | undefined }).pending(sessionId),
    get agyRecovery() {
      return Reflect.get(sm, 'agyRecovery') as SessionManagerTestSeam['agyRecovery'];
    },
    bumpAdapterEpoch: (s) => call('bumpAdapterEpoch', s),
    get runtimeLifecycle() {
      return Reflect.get(sm, 'runtimeLifecycle') as SessionManagerTestSeam['runtimeLifecycle'];
    },
    get runtimeLifecycleHost() {
      const lifecycle = Reflect.get(sm, 'runtimeLifecycle') as object;
      return Reflect.get(lifecycle, 'host') as SessionManagerTestSeam['runtimeLifecycleHost'];
    },
  };
}

export interface AntigravityAdapterTestSeam {
  setNeedsTranscriptCursorSync(value: boolean): void;
  finishTurn(stopReason: string, opts?: { emitIdle?: boolean; skipTranscriptSync?: boolean }): void;
  readonly background: BackgroundLedger;
}

export function antigravityAdapterSeam(adapter: AntigravityAdapter): AntigravityAdapterTestSeam {
  return {
    setNeedsTranscriptCursorSync: (value) => {
      Reflect.set(adapter, 'needsTranscriptCursorSync', value);
    },
    finishTurn: (stopReason, opts) => {
      const fn = Reflect.get(adapter, 'finishTurn') as (
        reason: string,
        options?: { emitIdle?: boolean; skipTranscriptSync?: boolean },
      ) => void;
      Reflect.apply(fn, adapter, [stopReason, opts]);
    },
    get background() {
      return Reflect.get(adapter, 'background') as BackgroundLedger;
    },
  };
}

export function antigravityPoolViews(pool: AntigravityAccountPool): Map<number, unknown> {
  return Reflect.get(pool, 'views') as Map<number, unknown>;
}

export interface FakeClaudeSession {
  adapter: ClaudeAdapter;
  events: EngineEvent[];
  process(): MemoryChildProcess | undefined;
  spawnCalls: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; shell: boolean }>;
  start(): Promise<{ engineSessionId: string }>;
  push(frame: Json): Promise<void>;
  pushSync(frame: Json): void;
  requests(): Json[];
  dispose(): Promise<void>;
}

export interface FakeClaudeSessionOptions extends Partial<ClaudeAdapterOptions> {
  autoAckControl?: boolean;
  onStdinMessage?: (msg: Json, proc: MemoryChildProcess) => void;
}

export function createFakeClaudeSession(options: FakeClaudeSessionOptions = {}): FakeClaudeSession {
  const { autoAckControl = true, onStdinMessage, ...adapterOptions } = options;
  const events: EngineEvent[] = [];
  const spawnCalls: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; shell: boolean }> = [];
  let child: MemoryChildProcess | undefined;

  const adapter = new ClaudeAdapter(
    {
      cwd: '.',
      cliEntry: 'fake-claude',
      turnTimeoutMin: 0,
      ...adapterOptions,
      createProcess: (opts) => {
        spawnCalls.push(opts);
        const proc = new MemoryChildProcess(opts.command, opts.args);
        child = proc;
        proc.stdin.on('data', (chunk: string) => {
          for (const line of chunk.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line) as Json;
              onStdinMessage?.(msg, proc);
              if (autoAckControl && msg.type === 'control_request' && typeof msg.request_id === 'string') {
                proc.pushStdoutJson({
                  type: 'control_response',
                  response: { subtype: 'success', request_id: msg.request_id, response: {} },
                });
              }
            } catch {
              /* ignore non-json test data */
            }
          }
        });
        return proc;
      },
    },
    (e) => events.push(e),
  );

  return {
    adapter,
    events,
    process: () => child,
    spawnCalls,
    start: () => adapter.start(),
    push: async (frame) => {
      if (!child) await adapter.start();
      child!.pushStdoutJson(frame);
      await new Promise<void>((r) => setImmediate(r));
    },
    pushSync: (frame) => {
      if (!child) throw new Error('Claude fake process not started');
      child.pushStdoutJson(frame);
    },
    requests: () => child?.stdinJson<Json>() ?? [],
    dispose: () => adapter.dispose(),
  };
}

// ------------------------------------------------------------------ Codex in-memory seam

export interface CodexServerResponse {
  id: number | string;
  result?: unknown;
  error?: Json;
}

export interface FakeCodexSession {
  adapter: CodexAdapter;
  events: EngineEvent[];
  process(): MemoryChildProcess | undefined;
  calls: Array<{ id?: number | string; method: string; params?: Json }>;
  serverResponses: CodexServerResponse[];
  start(): Promise<{ engineSessionId: string }>;
  startTurn(text?: string, attachments?: string[], effort?: string): Promise<{ done: Promise<void> }>;
  pushNotification(method: string, params?: Json): Promise<void>;
  pushServerRequest(id: number | string, method: string, params?: Json): Promise<void>;
  waitForResponse(id: number | string): Promise<CodexServerResponse>;
  requests(): Json[];
  dispose(): Promise<void>;
}

export function createFakeCodexSession(
  options: Partial<CodexAdapterOptions> & {
    threadId?: string;
    onRpcRequest?: (method: string, params: Json | undefined) => unknown;
    autoCompleteTurn?: boolean;
  } = {},
): FakeCodexSession {
  const events: EngineEvent[] = [];
  const calls: Array<{ id?: number | string; method: string; params?: Json }> = [];
  const serverResponses: CodexServerResponse[] = [];
  const pendingResp = new Map<number | string, (resp: CodexServerResponse) => void>();
  const defaultThreadId = options.threadId ?? 'thread-1';
  let child: MemoryChildProcess | undefined;
  let turnSeq = 0;

  const { onRpcRequest, autoCompleteTurn, threadId: _tid, ...adapterOpts } = options;
  const adapter = new CodexAdapter(
    {
      cwd: '.',
      cliEntry: EXISTING_ENTRY_PATH,
      turnTimeoutMin: 0,
      ...adapterOpts,
      createProcess: (opts) => {
        const proc = new MemoryChildProcess(opts.command, opts.args);
        child = proc;
        let buf = '';
        proc.stdin.on('data', (chunk: string) => {
          buf += chunk;
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Json; result?: unknown; error?: Json };
            if (!msg.method) {
              if (msg.id !== undefined) {
                const resp: CodexServerResponse = { id: msg.id, result: msg.result, error: msg.error };
                serverResponses.push(resp);
                const waiter = pendingResp.get(msg.id);
                if (waiter) {
                  pendingResp.delete(msg.id);
                  waiter(resp);
                }
              }
              continue;
            }
            calls.push({ id: msg.id, method: msg.method, params: msg.params });
            if (msg.id === undefined) continue;
            const reqId = msg.id;
            const sendDefault = () => {
              switch (msg.method) {
                case 'initialize':
                  return { userAgent: 'fake-codex' };
                case 'thread/start':
                case 'thread/resume':
                case 'thread/fork': {
                  const params = (msg.params ?? {}) as Json;
                  const sandboxRaw = typeof params.sandbox === 'string' ? params.sandbox : undefined;
                  const sandboxEcho = sandboxRaw === 'read-only' ? 'readOnly' : sandboxRaw === 'workspace-write' ? 'workspaceWrite' : sandboxRaw === 'danger-full-access' ? 'dangerFullAccess' : undefined;
                  return {
                    thread: { id: defaultThreadId },
                    ...(typeof params.approvalPolicy === 'string' ? { approvalPolicy: params.approvalPolicy } : {}),
                    ...(sandboxEcho ? { sandbox: { type: sandboxEcho, networkAccess: false } } : {}),
                  };
                }
                case 'turn/start': {
                  const tid = `turn-${++turnSeq}`;
                  if (autoCompleteTurn) {
                    queueMicrotask(() => {
                      proc.pushStdoutJson({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: defaultThreadId, turn: { id: tid } } });
                      proc.pushStdoutJson({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: defaultThreadId, turn: { id: tid, status: 'completed' } } });
                    });
                  }
                  return { turn: { id: tid, status: 'inProgress' } };
                }
                case 'thread/turns/list':
                  return { data: [{ id: 'turn-live', status: 'inProgress' }, { id: 'turn-done', status: 'completed' }] };
                case 'thread/goal/set':
                  return { goal: { objective: String(msg.params?.objective ?? 'x'), status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } };
                default:
                  return {};
              }
            };
            try {
              const custom = onRpcRequest?.(msg.method, msg.params);
              if (custom instanceof Promise) {
                void custom.then(
                  (val) => proc.pushStdoutJson({ jsonrpc: '2.0', id: reqId, result: val === undefined ? sendDefault() : val }),
                  (err: unknown) =>
                    proc.pushStdoutJson({
                      jsonrpc: '2.0',
                      id: reqId,
                      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
                    }),
                );
              } else {
                const result = custom === undefined ? sendDefault() : custom;
                proc.pushStdoutJson({ jsonrpc: '2.0', id: reqId, result });
              }
            } catch (err) {
              proc.pushStdoutJson({
                jsonrpc: '2.0',
                id: reqId,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              });
            }
          }
        });
        return proc;
      },
    },
    (e) => events.push(e),
  );

  return {
    adapter,
    events,
    process: () => child,
    calls,
    serverResponses,
    start: () => adapter.start(),
    startTurn: async (text = 'hi', attachments, effort) => {
      const before = calls.filter((c) => c.method === 'turn/start').length;
      const done = adapter.prompt(text, attachments, effort);
      for (let i = 0; i < 40; i++) {
        if (calls.filter((c) => c.method === 'turn/start').length > before) break;
        await new Promise<void>((r) => setImmediate(r));
      }
      await new Promise<void>((r) => setImmediate(r));
      return { done };
    },
    pushNotification: async (method, params = {}) => {
      child!.pushStdoutJson({ jsonrpc: '2.0', method, params });
      await new Promise<void>((r) => setImmediate(r));
    },
    pushServerRequest: async (id, method, params = {}) => {
      child!.pushStdoutJson({ jsonrpc: '2.0', id, method, params });
      await new Promise<void>((r) => setImmediate(r));
    },
    waitForResponse: async (id) => {
      const hit = serverResponses.find((r) => r.id === id);
      if (hit) return hit;
      const { promise, resolve } = Promise.withResolvers<CodexServerResponse>();
      pendingResp.set(id, resolve);
      return promise;
    },
    requests: () => child?.stdinJson<Json>() ?? [],
    dispose: () => adapter.dispose(),
  };
}

// ------------------------------------------------------------------ Kimi KAP in-memory seam

class InMemoryKimiSocket extends EventEmitter implements KimiWireSocket {
  readyState = 1; // WebSocket.OPEN
  readonly sentFrames: Json[] = [];

  send(data: string): void {
    try {
      const parsed = JSON.parse(data) as Json;
      this.sentFrames.push(parsed);
      if (parsed.type === 'subscribe') {
        queueMicrotask(() => {
          this.pushJson({ type: 'response', request_id: String(parsed.request_id ?? ''), code: 0, msg: 'ok' });
        });
      }
    } catch {
      /* ignore non-json */
    }
  }

  close(): void {
    this.readyState = 3; // WebSocket.CLOSED
    this.emit('close');
  }

  pushJson(frame: unknown): void {
    this.emit('message', JSON.stringify(frame));
  }
}

export interface FakeKimiSession {
  adapter: KimiKapAdapter;
  events: EngineEvent[];
  calls: Array<{ method: string; path: string; body?: Json }>;
  outboundWsFrames(): Json[];
  start(): Promise<{ engineSessionId: string }>;
  pushWsFrame(frame: unknown): Promise<void>;
  pushConv(frame: ConversationWsFrame): Promise<void>;
  pushFeed(frame: KapFeedFrame): Promise<void>;
  pushTurns(turns?: ConversationTurn[], agentId?: string): Promise<void>;
  pushTurnStarted(turn: ConversationTurnHeader, agentId?: string): Promise<void>;
  pushTurnEnded(turn: ConversationTurnHeader, agentId?: string): Promise<void>;
  pushItemStarted(turnId: string, item: ConversationItem, agentId?: string): Promise<void>;
  pushItemEnded(turnId: string, item: ConversationItem, agentId?: string): Promise<void>;
  pushAgentFeed(over?: Json, agentId?: string): Promise<void>;
  pushUsageFeed(contextTokens: number, maxContextTokens?: number, agentId?: string): Promise<void>;
  pushGoalFeed(goal?: Json, agentId?: string): Promise<void>;
  pushTask(frame: Json, agentId?: string): Promise<void>;
  pushInteraction(input: {
    interactionId: string;
    kind: 'approval' | 'question';
    request: Json;
    status?: 'pending' | 'ended';
    agentId?: string;
  }): Promise<void>;
  dispose(): Promise<void>;
}

export function createFakeKimiSession(
  options: Partial<Omit<KimiKapAdapterOptions, 'host' | 'fetchImpl' | 'createWebSocket'>> & {
    onRest?: (method: string, path: string, body?: Json) => unknown | Promise<unknown>;
    sessionId?: string;
  } = {},
): FakeKimiSession {
  const events: EngineEvent[] = [];
  const calls: Array<{ method: string; path: string; body?: Json }> = [];
  const sessionId = options.sessionId ?? 'sess-1';
  let socket: InMemoryKimiSocket | undefined;
  let goalCreated = false;
  let promptCounter = 0;

  const host: KapServerHostLike = {
    ensure: async () => ({ origin: 'http://127.0.0.1:1', token: 'fake-token', gen: 1 }),
    fetchServerMeta: async () => ({ serverVersion: '2.7.2', capabilities: {}, fetchedAt: Date.now() }),
    fetchModelCatalog: async () => [{ model: 'kimi-fake-1', provider: 'fake', displayName: 'Kimi Fake 1', maxContextSize: 200_000 }],
    stop: () => undefined,
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : undefined;
    calls.push({ method, path, body });

    let data: unknown = await options.onRest?.(method, path, body);
    if (data === undefined) {
      if (method === 'POST' && path === '/sessions') {
        data = { id: sessionId };
      } else if (method === 'GET' && path === `/sessions/${sessionId}`) {
        data = {
          id: sessionId,
          agent_config: { model: options.modelId ?? 'kimi-fake-1', permission_mode: 'manual', plan_mode: options.planMode ?? false },
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, context_tokens: 0, context_limit: 0 },
        };
      } else if (method === 'POST' && path === `/sessions/${sessionId}:fork`) {
        data = { id: 'forked-1' };
      } else if (method === 'POST' && path === `/sessions/${sessionId}/profile`) {
        const cfg = (body?.agent_config as Json | undefined) ?? {};
        goalCreated = Boolean(cfg.goal_objective) || goalCreated;
        const hasReadOnlyProfile = cfg.permission_mode === 'manual' && cfg.plan_mode === false;
        data = hasReadOnlyProfile
          ? { session: { id: sessionId }, agent: { permission_mode: 'manual', plan_mode: false } }
          : {};
      } else if (method === 'GET' && path === `/sessions/${sessionId}/goal`) {
        data = goalCreated ? { objective: '修好登录', status: 'active', tokensUsed: 0, wallClockMs: 0 } : null;
      } else if (method === 'GET' && path === `/sessions/${sessionId}/skills`) {
        data = { skills: [] };
      } else if (method === 'GET' && path.startsWith(`/sessions/${sessionId}/agents/`) && path.endsWith('/turns')) {
        data = { turns: [], has_more: false };
      } else if (method === 'PUT' && path.startsWith(`/sessions/${sessionId}/prompts/`)) {
        // 默认模拟 KAP 2.7.2 旧服务端无 PUT /prompts/{id} 路由（Fastify 原生 404 形状）。
        return new Response(
          JSON.stringify({ statusCode: 404, error: 'Not Found', message: `Route PUT:/api/v1${path} not found` }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      } else if (method === 'POST' && path === `/sessions/${sessionId}/prompts`) {
        data = { prompt_id: `prompt-${++promptCounter}` };
      } else {
        data = {};
      }
    }
    const payload = JSON.stringify({ code: 0, msg: 'ok', data });
    return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const { onRest: _onRest, sessionId: _sid, ...restOpts } = options;
  const adapter = new KimiKapAdapter(
    {
      cwd: '.',
      turnTimeoutMin: 0,
      ...restOpts,
      host,
      fetchImpl,
      createWebSocket: () => {
        const ws = new InMemoryKimiSocket();
        socket = ws;
        queueMicrotask(() => {
          ws.emit('open');
        });
        return ws;
      },
    },
    (e) => events.push(e),
  );

  const push = async (frame: unknown): Promise<void> => {
    socket!.pushJson(frame);
    await new Promise<void>((r) => setImmediate(r));
  };

  return {
    adapter,
    events,
    calls,
    outboundWsFrames: () => socket?.sentFrames ?? [],
    start: () => adapter.start(),
    pushWsFrame: push,
    pushConv: (frame) => push(frame),
    pushFeed: (frame) => push(frame),
    pushTurns: (turns = [], agentId = 'main') =>
      push({
        type: 'turns',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        turns,
        has_more: false,
      }),
    pushTurnStarted: (turn, agentId = 'main') =>
      push({
        type: 'turn.started',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        turn,
      }),
    pushTurnEnded: (turn, agentId = 'main') =>
      push({
        type: 'turn.ended',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        turn,
      }),
    pushItemStarted: (turnId, item, agentId = 'main') =>
      push({
        type: 'item.started',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        turn_id: turnId,
        item,
      }),
    pushItemEnded: (turnId, item, agentId = 'main') =>
      push({
        type: 'item.ended',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        turn_id: turnId,
        item,
      }),
    pushAgentFeed: (over = {}, agentId = 'main') =>
      push({
        type: 'agent',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        status: 'idle',
        compacting: false,
        plan_mode: false,
        swarm_mode: false,
        tower_mode: false,
        ...over,
      }),
    pushUsageFeed: (contextTokens, maxContextTokens = 200_000, agentId = 'main') =>
      push({
        type: 'context',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        context_tokens: contextTokens,
        max_context_tokens: maxContextTokens,
      }),
    pushGoalFeed: (goal, agentId = 'main') =>
      push({
        type: 'goal',
        session_id: sessionId,
        agent_id: agentId,
        event_created_at: new Date().toISOString(),
        ...(goal === undefined ? {} : { goal }),
      }),
    pushTask: (frame, agentId = 'main') =>
      push({
        type: 'task',
        session_id: sessionId,
        agent_id: agentId,
        status: 'running',
        ...frame,
      }),
    pushInteraction: async (input) => {
      socket!.pushJson({
        type: 'interaction',
        session_id: sessionId,
        agent_id: input.agentId ?? 'main',
        event_created_at: new Date().toISOString(),
        interaction_id: input.interactionId,
        status: input.status ?? 'pending',
        kind: input.kind,
        request: input.request,
      });
      await new Promise<void>((r) => setImmediate(r));
    },
    dispose: () => adapter.dispose(),
  };
}

// ------------------------------------------------------------------ Opencode in-memory seam

export interface FakeOpencodeSession {
  adapter: OpencodeAdapter;
  host: OpencodeServerHostLike;
  hub: OpencodeEventHubLike;
  events: EngineEvent[];
  calls: Array<{ path: string; method: string; body?: string }>;
  headerDirs: Array<string | undefined>;
  ensureDirs: Array<string | undefined>;
  setGen(gen: number): void;
  setSessionPermissions(permissions: Json[] | undefined): void;
  hasListener(sid: string): boolean;
  start(): Promise<{ engineSessionId: string }>;
  pushSse(type: string, data?: Json, sessionID?: string): void;
  pushDirSse(type: string, data?: Json): void;
  triggerHostExit(): void;
  dispose(): Promise<void>;
}

export function createFakeOpencodeSession(
  options: Partial<OpencodeAdapterOptions> & {
    sessionID?: string;
    catalog?: OpencodeCatalog;
    respond?: (
      path: string,
      body?: Json,
    ) =>
      | { ok?: boolean; status?: number; body?: string }
      | Promise<{ ok?: boolean; status?: number; body?: string } | undefined>
      | undefined;
    onFetch?: (path: string, init?: RequestInit) => Promise<Response> | undefined;
  } = {},
): FakeOpencodeSession {
  const events: EngineEvent[] = [];
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  const headerDirs: Array<string | undefined> = [];
  const ensureDirs: Array<string | undefined> = [];
  const sessionID = options.sessionID ?? 's1';
  const sessionListeners = new Map<string, Set<(evt: OpencodeSseEvent) => void>>();
  const dirListeners = new Set<(evt: OpencodeSseEvent) => void>();
  const exitListeners = new Set<() => void>();
  let sessionPermissions: Json[] | undefined;

  const host: OpencodeServerHostLike & { gen: number } = {
    url: 'http://127.0.0.1:9',
    gen: 1,
    headers: (dir?: string) => {
      headerDirs.push(dir);
      return {};
    },
    onExit: (fn) => {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    ensure: async (_cfg, dir) => {
      ensureDirs.push(dir);
      return 'http://127.0.0.1:9';
    },
    getCatalog: async () => options.catalog ?? { models: [], defaults: {}, settled: true },
    stop: () => undefined,
  };

  const hub: OpencodeEventHubLike = {
    subscribe: (_dir, sid, fn) => {
      const set = sessionListeners.get(sid) ?? new Set<(evt: OpencodeSseEvent) => void>();
      set.add(fn);
      sessionListeners.set(sid, set);
      return () => set.delete(fn);
    },
    subscribeDirectory: (_dir, fn) => {
      dirListeners.add(fn);
      return () => dirListeners.delete(fn);
    },
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1:9');
    const path = `${parsedUrl.pathname}${parsedUrl.search}`;
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ path, method: init?.method ?? 'GET', body: bodyText });
    if (options.onFetch) {
      const handled = options.onFetch(path, init);
      if (handled) return handled;
    }
    let parsedBody: Json | undefined;
    try {
      if (bodyText) parsedBody = JSON.parse(bodyText) as Json;
    } catch {
      /* non-json body */
    }
    const custom = await options.respond?.(path, parsedBody);
    if (custom) {
      const text = custom.body ?? '{}';
      return new Response(text, { status: custom.status ?? (custom.ok === false ? 500 : 200) });
    }
    let responseData: unknown = {};
    if (parsedUrl.pathname === '/api/session' && (init?.method ?? 'GET') === 'POST') {
      if (Array.isArray(parsedBody?.permissions)) {
        sessionPermissions = parsedBody.permissions as Json[];
      }
      responseData = { data: { id: sessionID } };
    } else if (parsedUrl.pathname === `/api/session/${sessionID}` && (init?.method ?? 'GET') === 'GET') {
      responseData = {
        data: {
          id: sessionID,
          ...(sessionPermissions === undefined ? {} : { permissions: sessionPermissions }),
        },
      };
    } else if (parsedUrl.pathname === `/api/session/${sessionID}` && init?.method === 'PATCH') {
      if (parsedBody && 'permissions' in parsedBody) {
        sessionPermissions = Array.isArray(parsedBody.permissions)
          ? (parsedBody.permissions as Json[])
          : undefined;
      }
      responseData = { data: { id: sessionID } };
    } else if (parsedUrl.pathname === `/api/session/${sessionID}/fork`) {
      responseData = { data: { id: 'forked-1' } };
    } else if (parsedUrl.pathname === `/api/session/${sessionID}/prompt`) {
      const echoed = typeof parsedBody?.id === 'string' ? parsedBody.id : 'msg-1';
      responseData = { data: { id: echoed, delivery: 'steer' } };
    } else if (parsedUrl.pathname === '/api/command') {
      responseData = { data: [] };
    }
    return new Response(JSON.stringify(responseData), { status: 200 });
  }) as typeof fetch;

  const { sessionID: _sid, catalog: _cat, respond: _res, onFetch: _onFetch, ...adapterOpts } = options;
  const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'zen/gpt-5', turnTimeoutMin: 0, ...adapterOpts }, host, hub, (e) => events.push(e));

  return {
    adapter,
    host,
    hub,
    events,
    calls,
    headerDirs,
    ensureDirs,
    setGen: (gen) => {
      host.gen = gen;
    },
    setSessionPermissions: (permissions) => {
      sessionPermissions = permissions;
    },
    hasListener: (sid) => (sessionListeners.get(sid)?.size ?? 0) > 0,
    start: () => adapter.start(),
    pushSse: (type, data = {}, sid = sessionID) => {
      const evt: OpencodeSseEvent = {
        id: 'evt_x',
        created: Date.now(),
        type,
        data: { sessionID: sid, ...data },
      };
      const set = sessionListeners.get(sid);
      if (!set) return;
      for (const fn of [...set]) fn(evt);
    },
    pushDirSse: (type, data = {}) => {
      const evt: OpencodeSseEvent = {
        id: 'evt_dir',
        created: Date.now(),
        type,
        data,
      };
      for (const fn of [...dirListeners]) fn(evt);
    },
    triggerHostExit: () => {
      for (const fn of [...exitListeners]) fn();
    },
    dispose: () => adapter.dispose(),
  };
}

// ------------------------------------------------------------------ Dsh in-memory seam

export interface FakeDshSession {
  adapter: DshAdapter;
  host: FakeDshHost;
  events: EngineEvent[];
  rpcCalls: Array<{ endpoint: string; payload: Json }>;
  start(): Promise<{ engineSessionId: string }>;
  setReadOnlyProjection(projection: { preset?: string; planActive?: boolean }): void;
  setGen(gen: number): void;
  pushNormalized(evt: DshNormalizedEvent): void;
  pushFollowWire(frame: Json, streamSessionId?: string): void;
  pushSubagentWire(childId: string, frame: Json): void;
  dispose(): Promise<void>;
}

export function createFakeDshSession(
  options: Partial<DshAdapterOptions> & {
    onRpc?: (endpoint: string, payload: Json) => unknown;
    sessionId?: string;
    skipInitialStubFetch?: boolean;
    initialReadOnlyPlanActive?: boolean;
  } = {},
): FakeDshSession {
  const events: EngineEvent[] = [];
  const rpcCalls: Array<{ endpoint: string; payload: Json }> = [];
  const sessionId = options.sessionId ?? 'app-ses1';
  const host = new FakeDshHost();
  let readOnlyPreset = 'workspace-write';
  let readOnlyPlanActive = options.initialReadOnlyPlanActive === true;

  if (!options.skipInitialStubFetch) {
    globalThis.fetch = createFakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === 'string' ? init.body : '{}';
      const req = JSON.parse(bodyText) as { rpcId?: string; payload?: Json };
      const endpoint = rawUrl.includes('/api/rpc/')
        ? (rawUrl.split('/api/rpc/').at(-1) ?? rawUrl)
        : (rawUrl.split('/api/').at(-1) ?? rawUrl);
      const payload = req.payload ?? {};
      rpcCalls.push({ endpoint, payload });
      let result: unknown = options.onRpc?.(endpoint, payload);
      if (result === undefined) {
        if (endpoint.includes('session/create')) {
          result = { ok: true, value: { sessionId, agentPreset: options.agentPreset ?? 'standard' } };
        } else if (endpoint.includes('session/projections')) {
          result = {
            ok: true,
            value: {
              kind: 'sequenced',
              asOfSeq: 1,
              values: options.readOnly
                ? {
                    permissions: { currentValue: readOnlyPreset },
                    plan: { active: readOnlyPlanActive },
                  }
                : {},
            },
          };
        } else if (endpoint.includes('commands/list')) {
          result = { ok: true, value: [] };
        } else if (endpoint.includes('commands/execute')) {
          const args = (payload.args ?? {}) as Json;
          const line = typeof args.line === 'string' ? args.line : '';
          if (line.startsWith('/permission ')) readOnlyPreset = line.slice('/permission '.length).trim();
          if (line === '/plan off') readOnlyPlanActive = false;
          else if (line === '/plan') readOnlyPlanActive = true;
          result = { ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'ok' } } };
        } else if (endpoint.includes('session/fork')) {
          result = { ok: true, value: { sessionId: 'dsh-forked-1' } };
        } else {
          result = { ok: true, value: {} };
        }
      }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId ?? 'x', result }), { status: 200 });
    });
  }

  const { onRpc: _onRpc, skipInitialStubFetch: _skip, initialReadOnlyPlanActive: _initPlan, ...adapterOpts } = options;
  const adapter = new DshAdapter(
    { sessionId, cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default', turnTimeoutMin: 0, ...adapterOpts },
    host,
    (e) => events.push(e),
  );

  return {
    adapter,
    host,
    events,
    rpcCalls,
    start: () => adapter.start(),
    setReadOnlyProjection: (projection) => {
      if (projection.preset !== undefined) readOnlyPreset = projection.preset;
      if (projection.planActive !== undefined) readOnlyPlanActive = projection.planActive;
    },
    setGen: (gen) => host.setGen(gen),
    pushNormalized: (evt) => {
      host.emitSessionEvent(sessionId, evt);
    },
    pushFollowWire: (frame, streamSessionId = sessionId) => {
      const evt = normalizeFollowItem(streamSessionId, frame);
      if (evt) host.emitSessionEvent(sessionId, evt);
    },
    pushSubagentWire: (childId, frame) => {
      const evt = normalizeFollowItem(childId, frame);
      if (evt) host.emitSubagentEvent(childId, evt);
    },
    dispose: () => adapter.dispose(),
  };
}

// ------------------------------------------------------------------ Omp in-memory seam

export interface FakeOmpSession {
  adapter: OmpAdapter;
  events: EngineEvent[];
  requests: Json[];
  sent: Json[];
  start(): Promise<{ engineSessionId: string }>;
  emitFrame(frame: OmpFrame): void;
  emitExit(exit: OmpExit): void;
  dispose(): Promise<void>;
}

export function createFakeOmpSession(
  options: Partial<OmpAdapterOptions> & {
    onRequest?: (command: Json) => Json;
  } = {},
): FakeOmpSession {
  const events: EngineEvent[] = [];
  const requests: Json[] = [];
  const sent: Json[] = [];
  let transportOpts: OmpTransportOptions | undefined;
  let seq = 0;

  const { onRequest, ...adapterOpts } = options;
  const adapter = new OmpAdapter(
    {
      cwd: '.',
      turnTimeoutMin: 0,
      ...adapterOpts,
      createTransport: (opts) => {
        transportOpts = opts;
        const transport: OmpTransportLike = {
          maxOutboundBytes: 1024 * 1024,
          pid: 424242,
          stderrTail: '',
          isExited: false,
          start: async () => undefined,
          send: (frame) => {
            sent.push(frame as Json);
          },
          request: async (command) => {
            const cmd = command as Json;
            requests.push(cmd);
            if (onRequest) return onRequest(cmd);
            if (cmd.type === 'get_state') {
              return { success: true, data: { sessionId: 'omp-ses-1', sessionFile: '/tmp/omp-ses-1.jsonl', thinkingLevel: 'medium', steeringMode: 'one-at-a-time' } };
            }
            if (cmd.type === 'get_available_models') {
              return { success: true, data: { models: [{ provider: 'wb', id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash', contextWindow: 128_000 }] } };
            }
            if (cmd.type === 'get_commands') {
              return { success: true, data: { commands: [] } };
            }
            return { success: true, data: {} };
          },
          newId: () => `omp-req-${++seq}`,
          dispose: async () => undefined,
        };
        return transport;
      },
    },
    (e) => events.push(e),
  );

  return {
    adapter,
    events,
    requests,
    sent,
    start: () => adapter.start(),
    emitFrame: (frame) => transportOpts?.onFrame(frame),
    emitExit: (exit) => transportOpts?.onExit(exit),
    dispose: () => adapter.dispose(),
  };
}

// ------------------------------------------------------------------ Helpers

export interface FakeAntigravityAcpOptions {
  pid?: number;
  handlers?: AntigravityAcpClientHandlers;
  initialize?: (params: InitializeRequest) => Promise<InitializeResponse>;
  newSession?: (params: NewSessionRequest) => Promise<NewSessionResponse>;
  loadSession?: (params: LoadSessionRequest) => Promise<LoadSessionResponse>;
  unstable_setSessionModel?: (params: SetSessionModelRequest) => Promise<SetSessionModelResponse>;
  setSessionConfigOption?: (params: SetSessionConfigOptionRequest) => Promise<SetSessionConfigOptionResponse>;
  prompt?: (params: PromptRequest) => Promise<PromptResponse>;
  cancel?: (params: CancelNotification) => Promise<void>;
  closeSession?: (params: CloseSessionRequest) => Promise<CloseSessionResponse>;
  onDispose?: () => Promise<void> | void;
}

export function createFakeAntigravityAcpProcess(options: FakeAntigravityAcpOptions = {}): AntigravityAcpProcess {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();

  const agentImpl: Agent = {
    initialize: (params) =>
      options.initialize?.(params) ?? Promise.resolve({ protocolVersion: 1, authMethods: [] }),
    newSession: (params) =>
      options.newSession?.(params) ?? Promise.resolve({ sessionId: 'session-new' }),
    authenticate: async () => ({}),
    prompt: (params) =>
      options.prompt?.(params) ?? Promise.resolve({ stopReason: 'end_turn' }),
    cancel: (params) => options.cancel?.(params) ?? Promise.resolve(),
    ...(options.loadSession ? { loadSession: (params) => options.loadSession!(params) } : {}),
    ...(options.unstable_setSessionModel
      ? { unstable_setSessionModel: (params) => options.unstable_setSessionModel!(params) }
      : {}),
    ...(options.setSessionConfigOption
      ? { setSessionConfigOption: (params) => options.setSessionConfigOption!(params) }
      : {}),
    ...(options.closeSession ? { closeSession: (params) => options.closeSession!(params) } : {}),
  };

  new AgentSideConnection(() => agentImpl, ndJsonStream(agentToClient.writable, clientToAgent.readable));

  const handlers = options.handlers;
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: (params) => handlers?.sessionUpdate(params) ?? Promise.resolve(),
      requestPermission: (params) =>
        handlers?.requestPermission(params) ?? Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      ...(handlers?.createElicitation
        ? { unstable_createElicitation: (params) => handlers.createElicitation!(params) }
        : {}),
    }),
    ndJsonStream(clientToAgent.writable, agentToClient.readable),
  );

  return {
    connection,
    pid: options.pid ?? 1,
    stderrTail: [],
    dispose: async () => {
      await options.onDispose?.();
      await clientToAgent.writable.close().catch(() => undefined);
      await agentToClient.writable.close().catch(() => undefined);
    },
  };
}

export function buildDshWireFrame(type: string, seq: number, data: Json): Json {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

export function makeTestAppSettings(patch?: Partial<AppSettings>): AppSettings {
  return new FakeSettingsStore(join(tmpdir(), 'cyberslots-nonexistent-settings-dir'), patch).get();
}

export function createFakeSettingsStore(patch?: Partial<AppSettings>): FakeSettingsStore {
  return new FakeSettingsStore(join(tmpdir(), 'cyberslots-nonexistent-settings-dir'), patch);
}
export function createFakeDshCatalogService(host: DshServerHost = new FakeDshHost()): FakeDshCatalogService {
  return new FakeDshCatalogService(host);
}
export function createFakeFetch(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  const preconnect: (url: string | URL) => void =
    (Reflect.get(fetch, 'preconnect') as ((url: string | URL) => void) | undefined) ?? (() => undefined);
  return Object.assign(handler, { preconnect });
}

export function createFakeEngineConfigsSnapshot(
  overrides: Partial<EngineConfigsSnapshot> = {},
): EngineConfigsSnapshot {
  return {
    kimi: { home: '', configPath: '', exists: false, providers: [] },
    codex: { home: '', configPath: '', exists: false, authMode: 'none', providers: [] },
    opencode: { installed: true },
    omp: { installed: true },
    antigravity: { installed: false },
    claude: { installed: true, hasCustomConfig: false } as EngineConfigsSnapshot['claude'],
    dsh: { installed: true },
    pi: { installed: true },
    ...overrides,
  };
}

export interface DshAdapterTestSeam {
  onEvent(evt: DshNormalizedEvent): void;
  ensureLive(): Promise<void>;
  createFreshSession(id: string, preset: boolean): Promise<string>;
  sessionExists(id: string): Promise<boolean>;
  createReplacementSession(preset: boolean): Promise<string>;
  setSessionID(id: string): void;
  setTurnId(turnId: number): void;
  setTurnDone(fn: (() => void) | undefined): void;
  setCancelRequested(v: boolean): void;
  readonly turnWatchdog: { inFlightCount(): number };
  readonly modelId: string;
  readonly routed: { provider: string; model: string } | undefined;
  readonly lastSeq: number;
  stopReasonOf(evt: Extract<DshNormalizedEvent, { kind: 'turnEnd' }>): string;
  readonly workflowChildIds: Set<string>;
  bookChildUsage(childId: string, detail: unknown, lane: string): void;
  readonly workflowTerminalErrors: Map<string, unknown>;
  addSubagentTurnUsage(
    raw: { input: number; cacheRead: number; cacheWrite: number; output: number },
    opts?: { calls?: number; model?: string; toolCalls?: number },
  ): void;
  finishTurnUsage(): UsageInfo | undefined;
}

export function dshAdapterSeam(adapter: DshAdapter): DshAdapterTestSeam {
  const call = <R>(name: string, ...args: unknown[]): R => {
    const fn = Reflect.get(adapter, name) as (...a: unknown[]) => R;
    return Reflect.apply(fn, adapter, args);
  };
  return {
    onEvent: (evt) => call('onEvent', evt),
    ensureLive: () => call('ensureLive'),
    createFreshSession: (id, preset) => call('createFreshSession', id, preset),
    sessionExists: (id) => call('sessionExists', id),
    createReplacementSession: (preset) => call('createReplacementSession', preset),
    setSessionID: (id) => {
      Reflect.set(adapter, 'sessionID', id);
    },
    setTurnId: (turnId) => {
      const ctrl = Reflect.get(adapter, 'turnSettlement') as TurnSettlementController | undefined;
      if (ctrl) ctrl.syncNextTurnId(turnId);
      else Reflect.set(adapter, 'turnId', turnId);
    },
    setTurnDone: (fn) => {
      const ctrl = Reflect.get(adapter, 'turnSettlement') as TurnSettlementController | undefined;
      if (ctrl) {
        if (fn && !ctrl.isTurnActive()) {
          ctrl.submit({
            kind: 'turn.settlement',
            op: 'prompt-dispatched',
            turnId: Math.max(1, ctrl.turnId),
            exactTurnId: true,
            emitFrames: false,
          });
        }
      } else {
        Reflect.set(adapter, 'turnDone', fn);
      }
    },
    setCancelRequested: (v) => {
      const ctrl = Reflect.get(adapter, 'turnSettlement') as TurnSettlementController | undefined;
      if (ctrl) {
        ctrl.submit({ kind: 'turn.settlement', op: v ? 'cancel-requested' : 'cancel-cleared' });
      } else {
        Reflect.set(adapter, 'cancelRequested', v);
      }
    },
    get turnWatchdog() {
      return Reflect.get(adapter, 'turnWatchdog') as { inFlightCount(): number };
    },
    get modelId() {
      return Reflect.get(adapter, 'modelId') as string;
    },
    get routed() {
      return Reflect.get(adapter, 'routed') as { provider: string; model: string } | undefined;
    },
    get lastSeq() {
      return Reflect.get(adapter, 'lastSeq') as number;
    },
    stopReasonOf: (evt) => call('stopReasonOf', evt),
    get workflowChildIds() {
      return Reflect.get(adapter, 'workflowChildIds') as Set<string>;
    },
    bookChildUsage: (childId, detail, lane) => call('bookChildUsage', childId, detail, lane),
    get workflowTerminalErrors() {
      return Reflect.get(adapter, 'workflowTerminalErrors') as Map<string, unknown>;
    },
    addSubagentTurnUsage: (raw, opts) => {
      const runtime = Reflect.get(adapter, 'subagentRuntime') as {
        host: {
          addTurnUsage: (
            r: { input: number; cacheRead: number; cacheWrite: number; output: number },
            o?: { calls?: number; model?: string; toolCalls?: number },
          ) => void;
        };
      };
      runtime.host.addTurnUsage(raw, opts);
    },
    finishTurnUsage: () => {
      const acc = Reflect.get(adapter, 'turnUsage') as TurnUsageAccumulator;
      return acc.finish();
    },
  };
}

export function makeUsageRuntimeHostStub(overrides: Partial<UsageRuntimeHost> = {}): UsageRuntimeHost {
  return {
    sessions: new Map(),
    settings: {
      get: () => ({
        cnyRate: 7.2,
        usageGrouping: { enabled: false },
        notifications: { taskComplete: false, question: false, error: false },
      }),
    },
    usageRollbackLedger: { entries: () => [] },
    usageCheckpointLedger: {
      entries: () => [],
      append: async () => undefined,
      removeTurns: async () => undefined,
    },
    resolveModelContextWindow: async () => undefined,
    turnOpen: new Set(),
    turnOutputDuration: new Map(),
    turnIdBase: new Map(),
    maxSessionTurnId: new Map(),
    bgFlushTs: new Map(),
    deferredCompletion: new Set(),
    deferredRealizeTimers: new Map(),
    lastUsageSnapshot: new Map(),
    usageSeedCache: new Map(),
    inFlightTurn: new Map(),
    policyOf: (meta) => sessionPolicyFor(meta),
    messageRevisionStamp: () => undefined,
    getMessages: () => [],
    knownContextWindowFor: () => undefined,
    persistMetas: () => undefined,
    forward: () => undefined,
    raceRoleSessionsOf: () => [],
    usageRows: () => [],
    repairLedgerRows: (_id, _eng, rows) => [...rows],
    authoritativeRowsFor: () => [],
    notifyTaskComplete: () => undefined,
    flushBackgroundUsage: () => undefined,
    tagsUsageRepairedOnWrite: () => false,
    ownUsageCost: () => null,
    ...overrides,
  };
}

export function hookMethod<Args extends unknown[], R>(
  target: object,
  name: string,
  wrap?: (orig: (...args: Args) => R) => (...args: Args) => R,
): { calls: Args[]; mockRestore(): void } {
  const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
  const prev = Reflect.get(target, name);
  if (typeof prev !== 'function') {
    throw new Error(`hookMethod: ${name} is not a function`);
  }
  const bound = (prev as (...args: Args) => R).bind(target);
  const calls: Args[] = [];
  const wrapped = wrap ? wrap(bound) : bound;
  const next = (...args: Args): R => {
    calls.push(args);
    return wrapped(...args);
  };
  Reflect.set(target, name, next);
  return {
    calls,
    mockRestore: () => {
      if (hadOwn) Reflect.set(target, name, prev);
      else Reflect.deleteProperty(target, name);
    },
  };
}

export { rowSegments as sessionUsageRowSegments };

export function installMethodSpy<
  Args extends unknown[],
  R,
  S extends ((...args: Args) => R) & { mockRestore?: () => unknown },
>(
  target: object,
  name: string,
  makeSpy: (orig: (...args: Args) => R) => S,
): S {
  const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
  const prev = Reflect.get(target, name);
  if (typeof prev !== 'function') {
    throw new Error(`installMethodSpy: ${name} is not a function`);
  }
  const orig = (...args: Args): R => Reflect.apply(prev as (...a: Args) => R, target, args);
  const spy = makeSpy(orig);
  if (typeof spy.mockRestore === 'function') {
    const origRestore = spy.mockRestore.bind(spy);
    spy.mockRestore = () => {
      origRestore();
      if (hadOwn) Reflect.set(target, name, prev);
      else Reflect.deleteProperty(target, name);
      return spy;
    };
  }
  Reflect.set(target, name, spy);
  return spy;
}

export interface CronTestSeam {
  waitForSessionIdle(
    sessionId: string,
    timeoutMs: number,
    isCanceled: () => boolean,
  ): Promise<'idle' | 'timeout' | 'gone' | 'archived' | 'canceled'>;
  awaitQueuedTurn(sessionId: string, timeoutMs: number, commandId?: string): Promise<{ ok: boolean; error?: string }>;
}

export function cronSeam(cron: CronService): CronTestSeam {
  return {
    waitForSessionIdle: (sessionId, timeoutMs, isCanceled) =>
      Reflect.apply(Reflect.get(cron, 'waitForSessionIdle') as CronTestSeam['waitForSessionIdle'], cron, [
        sessionId,
        timeoutMs,
        isCanceled,
      ]),
    awaitQueuedTurn: (sessionId, timeoutMs, commandId) =>
      Reflect.apply(Reflect.get(cron, 'awaitQueuedTurn') as CronTestSeam['awaitQueuedTurn'], cron, [
        sessionId,
        timeoutMs,
        commandId,
      ]),
  };
}

export interface RemoteServiceTestSeam {
  readonly runtimeCache: Map<string, unknown>;
  setEnabled(fn: () => boolean): void;
  setPush(fn: (method: string, params: unknown) => void): void;
}

export function remoteServiceSeam(svc: RemoteService): RemoteServiceTestSeam {
  return {
    get runtimeCache() {
      return Reflect.get(svc, 'runtimeCache') as Map<string, unknown>;
    },
    setEnabled: (fn) => {
      Reflect.set(svc, 'enabled', fn);
    },
    setPush: (fn) => {
      Reflect.set(svc, 'push', fn);
    },
  };
}

export function createTestRemoteServiceDeps(
  settings: SettingsStore,
  sessions: SessionManager,
  cron: CronService,
): RemoteServiceDeps {
  return {
    settings,
    sessions,
    notifications: new NotificationCenter(settings),
    cron,
  };
}

export type ShadowGitTestInstance = Omit<ShadowGit, 'git' | 'gitBuffer' | 'refusals' | 'diffFailedRoots'> & {
  git(
    gitdir: string,
    root: string,
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;
  gitBuffer(
    gitdir: string,
    root: string,
    args: string[],
  ): Promise<{ code: number; stdout: Buffer; stderr: string }>;
  refusals: Map<string, ShadowRefusal>;
  diffFailedRoots: Set<string>;
};

export interface ChangeTrackerTestSeam {
  readonly shadow: ShadowGitTestInstance;
  readonly sessions: Map<string, ChangeSessionState>;
  readonly loaded: Set<string>;
  readonly pendingTurns: Map<string, PendingTurn>;
  readonly closedPendings: Map<string, PendingTurn[]>;
  readonly scanningPendings: Map<string, PendingTurn[]>;
  readonly inFlightTurnStarts: Map<string, InFlightTurnStart>;
  readonly closedInFlightStarts: Map<string, InFlightTurnStart[]>;
  readonly writeIntents: Map<string, WriteIntent>;
  persist(sessionId: string): void;
}

export function changeTrackerSeam(tracker: ChangeTracker): ChangeTrackerTestSeam {
  return {
    get shadow() {
      return Reflect.get(tracker, 'shadow') as ShadowGitTestInstance;
    },
    get sessions() {
      return Reflect.get(tracker, 'sessions') as Map<string, ChangeSessionState>;
    },
    get loaded() {
      return Reflect.get(tracker, 'loaded') as Set<string>;
    },
    get pendingTurns() {
      return Reflect.get(tracker, 'pendingTurns') as Map<string, PendingTurn>;
    },
    get closedPendings() {
      return Reflect.get(tracker, 'closedPendings') as Map<string, PendingTurn[]>;
    },
    get scanningPendings() {
      return Reflect.get(tracker, 'scanningPendings') as Map<string, PendingTurn[]>;
    },
    get inFlightTurnStarts() {
      return Reflect.get(tracker, 'inFlightTurnStarts') as Map<string, InFlightTurnStart>;
    },
    get closedInFlightStarts() {
      return Reflect.get(tracker, 'closedInFlightStarts') as Map<string, InFlightTurnStart[]>;
    },
    get writeIntents() {
      return Reflect.get(tracker, 'writeIntents') as Map<string, WriteIntent>;
    },
    persist: (sessionId) => {
      const fn = Reflect.get(tracker, 'persist') as (id: string) => void;
      Reflect.apply(fn, tracker, [sessionId]);
    },
  };
}
