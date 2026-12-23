/**
 * RemoteService — 到 relay 的出站 WSS 连接 + 信封解析 + per-conn 认证状态机
 * （docs/远程控制实施规格.md §4.3）。
 *
 * 使用仓库现有依赖 ws@8.21.1（不新增依赖）。桌面支持多归（multi-homing）：
 * 每个中继地址一条出站连接（RelayLeg，见 relayLeg.ts，生命周期/重连自理）；
 * 多台手机在各 relay 侧汇聚，conn 表以「腿 tag + connId」命名空间区分逻辑
 * 通道（跨腿同 id 不互通，防慢 relay 注入帧冒名其他腿的已认证 conn）。
 *
 * 硬规则（v3）：
 *  - push/pushTo 只遍历 authed conn；未认证 conn 只能收到自己的 auth 响应/错误
 *    与 relay 控制帧（防匿名连接监听会话/审批元数据）。
 *  - 未 auth conn 15s 内必须完成 auth，否则经 relay.closeClient 关闭。
 *  - 同一 deviceId 可同时保持多条 auth conn（同一设备多个页签）；设备撤销时全部关闭。
 *  - 每个 conn 令牌桶限速：60 次/分钟持续、突发 30；超限回 4029，连续超限关连接。
 *  - 日志 scope remote / remote.rpc：只记连接/auth 结果/method 名/耗时/成败；
 *    禁止 token、invite、RPC params、消息正文。
 */

import { hostname } from 'node:os';

import { app, BrowserWindow, powerMonitor } from 'electron';
import type WebSocket from 'ws';

import { channelPerfPolicyFor, PerfBudgetViolationError } from '@shared/channelPerfPolicy';
import type { AppSettings, EngineEventEnvelope, EngineId, NotificationCenterItem, PartialEngineMap, SessionMeta, UnifiedMessage } from '@shared/types';
import { hiddenModelSlugs } from '@shared/modelCatalog';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import {
  MainEnvelopeSequencer,
  type EnvelopeCursor,
} from '@shared/envelopeSequence';
import {
  type SessionRuntimeFoldState,
} from '@shared/sessionRuntimeFold';
import {
  projectRemoteBackgroundTasks,
  selectRuntimeView,
} from '@shared/sessionRuntimeSelect';
import {
  antigravityAccountPoolSupported,
  clampAntigravityEffort,
} from '@shared/antigravity';
import { clearRemoteAntigravityRuntimeModels, scheduleRemoteAntigravitySlotHydrate } from './antigravityAccounts';
import {
  RemoteCatalogFallbacks,
  applyModelProvidersPatch,
  resolveRemoteCatalogScope,
  type RemoteCatalogScope,
  type RemoteCatalogSlotScope,
} from './remoteCatalogFallbacks';
import { SUBAGENT_APPLY_EVENT, normalizeSubagentApplyStatus } from '@shared/subagentApply';
import { sliceInheritedHistory } from '@shared/raceContext';
import type { RemoteEventMap, RemoteEventMethod } from '@shared/remoteEventContracts';
import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import { resolveRuntimeUsageFallback, resolveStreamSnapshotMsgs } from './sessionMessageReads';
import { RemoteSyncVersionTracker } from './remoteSyncVersions';
import { guardRemotePushFrequency, guardRpcResponsePayload } from './remotePerfGuard';
export { resetRemotePerfGuardsForTest } from './remotePerfGuard';
import {
  REMOTE_PROTOCOL_VERSION,
  isRemoteEventVisible,
  isRemoteProviderEnabled,
  isRemoteVisible,
  isValidRemoteProviderId,
  sanitizeDeviceTrustHours,
  type EngineInfo,
  type LanRelayView,
  type PendingApproval,
  type RelayEnvelope,
  type RemoteNotificationItem,
  type RemoteQueueConsumedItem,
  type RemoteQueuedItem,
  type RemoteRelayProviderView,
  type RemoteScreencastFrame,
  type RemoteStatusView,
  type RemoteStreamSnapshot,
  type SessionRuntimeView,
  type TailscaleRelayView,
  type WebPushPayload,
} from '@shared/remote';
import { encodeScreencastBinary, screencastHeaderFromFrame } from '@shared/screencastBinary';
import { IPC } from '@shared/ipc';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { RaceManager } from '../race/RaceManager';
import type { SkillService } from '../extension/skillService';
import { xagentRuntimeFields, type XAgentRemotePort } from './xagentRpc';
import { getDeviceMonitor } from '../system/deviceMonitor';

export { projectRemoteBackgroundTasks };
import { harnessRemoteAllowed } from '../devHarness/isolationPolicy';
import { log } from '../log/logger';
import { L } from '../i18n';
import { decryptSecret, isSecretStorageAvailable } from './secretStore';
import { ingestIsolatedBatch } from './sessionOrderingProjection';
import { DeviceRegistry, RemoteError, tokenFingerprint } from './deviceRegistry';
import { DeviceTransferManager } from './deviceTransfer';
import { PairingManager } from './pairingManager';
import { RelayLeg, type RelayLegCallbacks } from './relayLeg';
import { ConfiguredExtraRelayProvider, ConfiguredPrimaryRelayProvider } from './configuredRelayProvider';
import {
  collectOrderedAdvertisedUrls,
  collectOrderedLegSpecs,
  sortRelayProviders,
  type RelayLegSpec,
  type RelayTransportProvider,
} from './relayProvider';
import { ApprovalTracker } from './approvalTracker';
import { toSessionSummary } from './settingsProjection';
import { readRemoteBackgroundCounts, readRemoteRuntimeSnapshot } from './sessionRuntimeMirror';
import { applySettingsChangedProjection, sanitizeIncrementalWirePatch, wireClearField } from './RemoteProjectionSubscriber';
import { RpcHandler, type RpcCtx } from './rpcHandler';
import {
  clearRemoteTerminalBuffers,
  handleRemoteSessionDeleted,
  ingestRemoteTerminalData,
  type RemoteTerminalBuffer,
  type RemoteTerminalLifecycleHost,
} from './remoteTerminalLifecycle';
import {
  buildRemoteSubagentsImpl,
  claudeRuntimeDisplayImpl,
  handleQueueConsumedImpl,
  handleQueuesSyncImpl,
  handleRelayControlImpl,
  ingestRemoteEnvelopeImpl,
  reconcileAndPushListChangedImpl,
  resolveScreencastHostSession,
  type StreamBuffer,
} from './remoteProjectionHelpers';
import { WebPushService } from './webPushService';
import type { DirectUsageRecorder } from '../usage/directUsage';
import type { TerminalService } from '../terminal/TerminalService';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import { InputUnlockManager } from './inputUnlock';
import { ScreencastHub } from './screencastHub';
import { TaskProgressCoalescer } from './taskProgressCoalescer';
import { RemoteSessionResume } from './remoteSessionResume';
import {
  LaneStreamTracker,
  MAX_STREAM_ACCUMULATED_CHARS,
  buildTurnStreamBaseline,
  buildTurnThinkingBaseline,
  collectOpenTurnToolIds,
  findTrailingThinkingMessageId,
  type ThinkingBuffer,
} from './laneStreamTracker';
const SCOPE = 'remote';

/**
 * 硬件指标推送门（纯函数，便于测试锚定 —— 契约 203）。
 *
 * 超载期间每拍都推（手机端要看到实时读数与持续时长）；恢复正常时补推一帧
 * 收口（否则手机端会停在告警态直到断连）；正常期间不推（2s 一拍全量外发
 * 是无谓的流量与耗电）。
 */
export function shouldPushDeviceMetrics(
  isOverloaded: boolean,
  lastOverloadPushed: boolean,
): { push: boolean; nextOverloadPushed: boolean } {
  if (isOverloaded) return { push: true, nextOverloadPushed: true };
  return { push: lastOverloadPushed, nextOverloadPushed: false };
}

/** 未认证 conn 的 auth 完成期限。 */
const UNAUTH_TIMEOUT_MS = 15_000;
/** 连续未认证失败上限（达到即关连接）。 */
const MAX_AUTH_FAILURES = 5;
/** 每 conn 限速：突发容量与持续回填按「自家手机 UI 的真实突发」放宽 ——
 *  打开一个会话页 ≈ 12 个请求，快速切换会话极易短时打满；限流只防滥用，
 *  不应误杀正常使用（此前 30/60min 配置实测误关连接）。 */
const RATE_BURST = 90;
const RATE_REFILL_PER_SEC = 3;
const RATE_OVER_LIMIT_CLOSE = 50;
/** 限流观测窗：被限流满这个时长且期间一条都没上报过，就落一条 warn 汇总
 *  （含方法分布）。目的是消除「手机在悄悄重试被限流的请求」这个盲区。 */
const RATE_LIMIT_WARN_MS = 60_000;
/** 重连退避/被顶替/健康会话/keepalive 常量已随连接生命周期移入 relayLeg.ts（每腿一份）。 */
/** session.updated 合批窗口。 */
const UPDATED_FLUSH_MS = 16;
/** turnEnded 下发延迟（给渲染层落盘留时间）。 */
const TURN_ENDED_DELAY_MS = 250;
/** session.listChanged 防抖。 */
const LIST_CHANGED_DEBOUNCE_MS = 500;
/** 慢 RPC 阈值由共享通道预算决定：默认 1000ms 保留跨中继/多 worktree 聚合的体感档位。 */
/** 流式快照节流：text.delta / thinking.delta 攒批后以 append 增量推手机（实时回显）。
 *  150ms 一批（~6.7 帧/s，与终端流同频）——手机端有 drip 平滑层
 *  （mobile/src/hooks/useDripText.ts）按 40ms 节拍匀速释放，缩短首字延迟与批次空窗。 */
const STREAM_FLUSH_MS = 150;
interface ConnState {
  /** 内部键 = `${leg.tag}:${rawConnId}` —— 跨腿命名空间隔离，同名 id 不互通。 */
  connId: string;
  /** 该 conn 所属的 relay 腿（测试构造的裸 conn 可为空 → 发送静默丢弃）。 */
  leg?: RelayLeg;
  /** relay 视角的原始 connId（回包 / relay.closeClient 帧使用）。 */
  rawConnId?: string;
  authed: boolean;
  deviceId?: string;
  deviceName?: string;
  authFailures: number;
  lastSeenAt: number;
  unauthTimer?: NodeJS.Timeout;
  rate: {
    tokens: number;
    lastAt: number;
    overLimitStreak: number;
    /** 本轮节流窗内被限流的次数与按方法的分布（观测用）。
     *  限流响应**不落 rpc 日志**，只在 streak 达 RATE_OVER_LIMIT_CLOSE 时记一条 ——
     *  于是「手机在悄悄重试被限流的请求」这件事在日志里完全不可见，
     *  排查延迟时会把它误判成链路问题。这里累计并在窗口结束时落一条 warn。 */
    limited: number;
    limitedByMethod: Map<string, number>;
    limitedSince: number;
  };
}

export interface RemoteServiceDeps {
  settings: SettingsStore;
  sessions: SessionManager;
  notifications: NotificationCenter;
  cron: CronService;
  /** 可选：透传给 RpcHandler，手机首条消息 AI 生成标题的用量记账用。 */
  directUsage?: DirectUsageRecorder;
  /** 可选：透传给 RpcHandler，session.setArchived 的赛马 busy 拦截用。 */
  race?: RaceManager;
    /** 可选：引擎设置页模型目录（opencode / dsh 需要）。 */
    opencodeHost?: OpencodeServerHost;
    dshCatalog?: DshCatalogService;
    /** 可选：远程终端 PTY 后端（缺省 = terminal.* RPC 回 terminal_unavailable）。 */
    terminal?: TerminalService;
    /** 可选：画面观测 browser 源（缺省 = screencast browser 源不可用降级）。 */
    browser?: BrowserService;
    /** 可选：画面观测 computer 源（缺省 = computer 源不可用降级）。 */
    computer?: ComputerService;
    /** 可选：手机端修改公开设置后的通知（桌面渲染层 settings 跟手，防旧快照整表写回）。 */
    onSettingsChanged?: (settings: AppSettings) => void;
    /** 可选：技能管理器单例（skill.proposalSave/status 与桌面 IPC 共用同一入口；
     *  缺省时 RpcHandler 回落到 getSharedSkillService(settings) 的同一实例）。 */
    skillService?: SkillService;
    application?: import('../composition/application').ApplicationServices;
    /** 可选：跨引擎子代理协调服务端口（xagent.* RPC 与 runtime ask 计数用）。 */
    xagent?: XAgentRemotePort;
    /** 若主进程已挂载 DomainEventBus + RemoteProjectionSubscriber，则跳过构造期重复 cron 订阅。 */
    domainBusAttached?: boolean;
}

export class RemoteService {
  readonly registry: DeviceRegistry;
  readonly transfer: DeviceTransferManager;
  readonly pairing: PairingManager;
  readonly tracker = new ApprovalTracker();
  readonly rpc: RpcHandler;
  /** Web Push 系统通知发送器（手机 PWA）。 */
  readonly webPush: WebPushService;
  /** 触控接管口令放行管理（桌面设置页 IPC 与 RPC unlockInput 共用）。 */
  readonly inputUnlock: InputUnlockManager;
  /** 画面观测/接管枢纽（screencast.* RPC 委托；acting 投影源）。 */
  readonly hub: ScreencastHub;
  /** 1-RTT 游标增量恢复 + 后台连接流式抑制（独立叶子模块）。 */
  readonly resume = new RemoteSessionResume();
  /** 跨通道单调宿主版本号签发器（`(producerEpoch, revision)` 按 syncLane 跟踪）。 */
  readonly syncVersions = new RemoteSyncVersionTracker(() => this.resume.currentCursor().hostEpoch);

  /** 多归腿表：key = relay URL；每条腿一条出站连接（生命周期/重连自理，relayLeg.ts）。 */
  private legs = new Map<string, RelayLeg>();
  private legSeq = 0;
  /** 通道提供方注册表（VPS 主/额外地址、Tailscale、LAN 及未来新通道统一注册，零具体类耦合）。 */
  private readonly providers = new Map<string, RelayTransportProvider>();
  /** 当前对账生效腿的元数据快照（key = leg URL；用于 CA 注入与状态视图下发来源 kind/label）。 */
  private legMeta = new Map<string, RelayLegSpec>();
  /** 凭据/开关指纹（enabled|hostId|hostSecretEncrypted）：变化 → syncLegs 全腿重建
   *  （hostSecret 轮换必须用新 Authorization 重握手；无关设置变更保活既有连接）。 */
  private credsFingerprint = '';
  private disposed = false;
  private startedOnce = false;
  /** 已见过的通知中心条目 id：handleNotificationsChanged 据此识别新记录并补发
   *  系统通知（构造时用存量 id 种子，重启/回调接管不会把历史通知当新事件推）。 */
  private knownNotificationIds = new Set<string>();

  /** 断线重连时整体清空；host 重连后手机会因 relay.peerConnected 重新 auth。 */
  private conns = new Map<string, ConnState>();
  private runtimeCache = new Map<string, SessionRuntimeFoldState>();
  private runtimeCacheEngine = new Map<string, string>();
  private runtimePushedJson = new Map<string, string>();
  private readonly envelopeCursors = new Map<string, EnvelopeCursor>();
  private readonly runtimePushSequencer = new MainEnvelopeSequencer();
  /** 渲染层推送的排队队列镜像（sessionId → 投影）：session.getQueued 拉取用。 */
  private offDeviceMetrics?: () => void;
  private queueMirror = new Map<string, RemoteQueuedItem[]>();

  private eventQueue: EngineEventEnvelope[] = [];
  private eventTimer?: NodeJS.Timeout;
  private updatedPending = new Set<string>();
  private updatedTimer?: NodeJS.Timeout;
  private turnEndedTimers = new Map<string, NodeJS.Timeout>();
  private listChangedTimer?: NodeJS.Timeout;
  /** 上次推 listChanged 时的列表结构签名（成员/归档/重命名/置顶/锁定）——
   *  逐会话字段走 session.updated，见 scheduleListChanged 的「列表签名」注释。 */
  private lastListSignature = '';

  /** powerMonitor 唤醒/解锁即时重连（dispose 时摘除）。 */
  private readonly onPowerWake = (): void => this.handlePowerWake();

  /** 流式回显缓冲（sessionId → 回合增量批）：text.delta 攒批节流推送。
   *  sawDivider/toolIds 服务段边界：同回合多个 text 碎段（工具/思考分隔）
   *  在手机端共用一条流式气泡，边界处补 \n\n 让碎段落成独立段落而非
   *  缝成一整块（桌面渲染层 foldMessage 按「尾部流式段」自然分段，手机
   *  流通道只有 turnId + append，边界信号必须在这里重建）。 */
  private streamBuffers = new Map<string, StreamBuffer>();
  /** 活跃回合思考流缓冲（sessionId → 单段思考增量批）：独立于正文流，避免互相污染。 */
  private thinkingBuffers = new Map<string, ThinkingBuffer>();
  /** 本回合已见 toolCallId（独立于 streamBuffers，避免正文尚未开始时的工具就地刷新误切段/误关思考）。 */
  private seenToolIds = new Map<string, { turnId: number; ids: Set<string> }>();
  /** 赛马泳道按需流订阅表（connId ↔ sessionId）：仅单播给正在查看该泳道的连接。 */
  private readonly laneStreams = new LaneStreamTracker();

  /** 远程终端输出攒批（PTY key → 待冲刷 chunk 串 + 路由信息）。断线期入栈即丢
   *  （ingest 入口查 connected），重连后手机端重新 open/attach 拿 replay 兜底。 */
  private terminalBuffers = new Map<string, RemoteTerminalBuffer>();
  /** 手机端附着的桌面终端（PTY key → sessionId）：附着期间的输出才转发手机，
   *  不附着零带宽零泄露。只读由 rpcHandler 结构性保证（input 只映射 remote: key）。 */
  private attachedTerminals = new Map<string, string>();
  private readonly terminalLifecycle: RemoteTerminalLifecycleHost = {
    attachedTerminals: this.attachedTerminals,
    terminalBuffers: this.terminalBuffers,
    isDisposed: () => this.disposed,
    isEnabled: () => this.enabled(),
    anyConnected: () => this.anyConnected(),
    sessionExists: (sessionId) => this.sessionExists(sessionId),
    disposeTerminal: (terminalId) => this.deps.terminal?.dispose(terminalId),
    pushTerminalData: (payload) => this.push('terminal.data', payload),
  };
  /** CronService.onChanged 订阅的取消函数（dispose 摘除）。 */
  private cronChangedUnsubscribe: (() => void) | undefined;
  /** CronService.onRunsChanged 订阅的取消函数（dispose 摘除）。 */
  private cronRunsChangedUnsubscribe: (() => void) | undefined;
  /** SettingsStore.onChanged 订阅的取消函数（独立构造未挂 DomainEventBus 时使用，dispose 摘除）。 */
  private settingsChangedUnsubscribe: (() => void) | undefined;
  /** 归档批量删除宿主执行器的投影订阅取消函数（dispose 摘除）。 */
  private archiveDeleteFlowUnsubscribe: (() => void) | undefined;

  /** terminal.attach RPC 登记附着（幂等）。 */
  attachTerminal(sessionId: string, terminalId: string): void {
    this.attachedTerminals.set(terminalId, sessionId);
  }

  /** terminal.detach RPC 解除附着（幂等）。 */
  detachTerminal(terminalId: string): void {
    this.attachedTerminals.delete(terminalId);
  }

  constructor(
    private readonly deps: RemoteServiceDeps,
    private readonly getMainWindow: () => BrowserWindow | undefined,
  ) {
    this.registry = new DeviceRegistry(deps.settings);
    this.transfer = new DeviceTransferManager(this.registry);
    // 将基于设置手填的 VPS 主/额外中继也注册为标准通道，与 Tailscale/LAN 共用同一套对账/排序契约。
    this.registerProvider(new ConfiguredPrimaryRelayProvider(() => this.settings()));
    this.registerProvider(new ConfiguredExtraRelayProvider(() => this.settings()));
    this.pairing = new PairingManager(this.registry, () => {
      const relays = this.advertisedRelayUrls();
      return {
        relayUrl: this.settings().relayUrl || relays[0] || '',
        hostId: this.settings().hostId,
        relays,
      };
    });
    this.webPush = new WebPushService();
    this.inputUnlock = new InputUnlockManager(deps.settings);
    this.hub = new ScreencastHub({
      settings: deps.settings,
      unlock: this.inputUnlock,
      ...(deps.browser ? { browser: deps.browser } : {}),
      ...(deps.computer ? { computer: deps.computer } : {}),
      pushTo: (connId, method, params) => this.pushTo(connId, method, params),
      pushAll: (method, params) => this.push(method, params),
      pushBinaryTo: (connId, frame, jpeg) => this.pushScreencastBinary(connId, frame, jpeg),
      isSessionVisible: (sessionId) => {
        const meta = this.metaOf(sessionId);
        return !!meta && isRemoteEventVisible(meta);
      },
      resolveHostSession: (sessionId) => resolveScreencastHostSession((id) => this.metaOf(id), sessionId),
    });
    for (const item of deps.notifications.list?.() ?? []) this.knownNotificationIds.add(item.id);
    this.webPush.pruneToDevices(new Set(this.registry.list().map((d) => d.deviceId)));
    const managedSettingsBroadcast = Boolean(deps.domainBusAttached || typeof deps.settings.onChanged === 'function');
    this.rpc = new RpcHandler({
      settings: deps.settings,
      sessions: deps.sessions,
      notifications: deps.notifications,
      cron: deps.cron,
      registry: this.registry,
      tracker: this.tracker,
      service: this,
      webPush: this.webPush,
      directUsage: deps.directUsage,
      race: deps.race,
      terminal: deps.terminal,
      opencodeHost: deps.opencodeHost,
      dshCatalog: deps.dshCatalog,
      onSettingsChanged: deps.onSettingsChanged,
      skillService: deps.skillService,
      application: deps.application,
      xagent: deps.xagent,
      hub: this.hub,
      managedSettingsBroadcast,
    });
    if (!deps.domainBusAttached && typeof deps.settings.onChanged === 'function') {
      this.settingsChangedUnsubscribe = deps.settings.onChanged((next, before) => {
        deps.onSettingsChanged?.(next);
        applySettingsChangedProjection(this, before, next);
      });
    }
    // 远程终端输出 tap：TerminalService 旁路所有 PTY（含桌面 tab），这里按
    // remote: 前缀过滤后攒批推手机；dispose 时摘除。
    deps.terminal?.setRemoteTap((id, data) => this.ingestTerminalData(id, data));
    // cron 任务任何来源的变更（桌面 IPC 编辑、任务触发消耗：一次性任务自动停用/
    // 删除、执行结果回写、RPC 编辑）都经 persist → onChanged 单点推出，手机端
    // 任务列表与主进程实时对账；dispose 时摘除。若已挂 DomainEventBus 则由订阅器推送，避免双推。
    if (!deps.domainBusAttached) {
      this.cronChangedUnsubscribe = deps.cron.onChanged(() => this.rpc.pushCronUpdated());
      // 多目标批量任务的运行台账变更（run/item 每次状态迁移）→ 全量推手机端，
      // 与桌面 cron:runs-changed 同源；dispose 时摘除。
      this.cronRunsChangedUnsubscribe = deps.cron.onRunsChanged(() => this.rpc.pushCronRunsUpdated());
    }
    // 硬件指标推送门（纯函数，见 shouldPushDeviceMetrics）：超载期间每拍都推
    // （手机端要看到实时读数），恢复正常时补推一帧收口，正常期间不推（省流量）。
    let lastOverloadPushed = false;
    this.offDeviceMetrics = getDeviceMonitor().onMetrics((metrics) => {
      const decision = shouldPushDeviceMetrics(metrics.isOverloaded, lastOverloadPushed);
      lastOverloadPushed = decision.nextOverloadPushed;
      if (decision.push) this.push('device.metrics', metrics);
    });
    // 归档批量删除由宿主单飞执行（手机端只发起/中止）：进度、收尾与中止请求一律
    // 经这条订阅投影给所有已认证连接 —— PWA 被杀掉、换端或重连后，手机端靠推送 +
    // archive.deleteFlowStatus 拉取恢复进度横幅与停止钮，不再依赖本机循环存活。
    // 只在真的注入了应用服务层时订阅（测试里的部分 application 桩没有该服务）；
    // 订阅对象与 `archive.deleteFlow*` RPC 解析到的是同一实例（applications() 同一真源）。
    const archiveDeleteFlow = deps.application?.archiveDeleteFlow;
    if (archiveDeleteFlow) {
      this.archiveDeleteFlowUnsubscribe = archiveDeleteFlow.onChange((status) =>
        this.push('archive.deleteFlow', status),
      );
    }
    // 系统唤醒/解锁：半开 TCP 不会自动触发 close，按 keepalive 活性立即判死重连。
    powerMonitor.on('resume', this.onPowerWake);
    powerMonitor.on('unlock-screen', this.onPowerWake);
  }

  onSettingsApplied(before: AppSettings | undefined, next: AppSettings): void {
    this.rpc.applyHiddenModelsSideEffects(before, next);
  }

  private handlePowerWake(): void {
    if (this.disposed || !this.enabled()) return;
    log.info(SCOPE, 'system wake — checking relay connections');
    for (const leg of this.legs.values()) leg.checkWake();
  }

  // ------------------------------------------------------------- lifecycle

  /** createWindow 后调用（did-finish-load）：enabled 且 secret 可解密才建腿连接。 */
  start(): void {
    if (this.disposed || this.startedOnce) return;
    this.startedOnce = true;
    if (!this.enabled()) return;
    this.primeActiveVisibleSessions();
    this.syncLegs();
  }

  private harnessRemoteBlocked(): boolean {
    return !harnessRemoteAllowed();
  }

  private enabled(): boolean {
    if (this.harnessRemoteBlocked()) return false;
    const r = this.deps.settings.get().remote;
    return !this.disposed && !!r?.enabled && !!r.hostSecretEncrypted && isSecretStorageAvailable();
  }

  private settings(): NonNullable<ReturnType<SettingsStore['get']>['remote']> & { relayExtraUrls: string[] } {
    const r = this.deps.settings.get().remote;
    return {
      ...(r ?? {}),
      enabled: r?.enabled ?? false,
      relayUrl: r?.relayUrl ?? '',
      hostId: r?.hostId ?? '',
      hostSecretEncrypted: r?.hostSecretEncrypted ?? '',
      devices: Array.isArray(r?.devices) ? r.devices : [],
      deviceTrustHours: sanitizeDeviceTrustHours(r?.deviceTrustHours),
      relayExtraUrls: Array.isArray(r?.relayExtraUrls) ? r.relayExtraUrls.filter((u): u is string => typeof u === 'string' && !!u) : [],
      ...(r?.mobileTheme ? { mobileTheme: r.mobileTheme } : {}),
      ...(r?.mobileLanguage ? { mobileLanguage: r.mobileLanguage } : {}),
    };
  }

  private orderedProviders(): RelayTransportProvider[] {
    return sortRelayProviders(this.providers.values());
  }

  private reportProviderError(provider: RelayTransportProvider, error: unknown): void {
    log.warn(SCOPE, 'relay provider operation failed', { providerId: provider.id }, error);
  }

  /** 手机端候选列表（配对码 / auth 响应）：按已注册通道优先级聚合全部对外可接入 wss 地址。 */
  private advertisedRelayUrls(): string[] {
    return collectOrderedAdvertisedUrls(this.providers.values(), (provider, err) => this.reportProviderError(provider, err));
  }

  /** 是否存在可用于生成配对码的有效中继（任一已注册通道提供了对外候选地址）。 */
  hasPairingRelay(): boolean {
    return this.enabled() && this.advertisedRelayUrls().length > 0;
  }

  /** 任一腿连通即在线（聚合状态）。 */
  private anyConnected(): boolean {
    for (const leg of this.legs.values()) if (leg.connected) return true;
    return false;
  }

  /** RelayLeg 事件回调（全腿共享一份；腿经 leg 参数区分来源）。 */
  private readonly legCallbacks: RelayLegCallbacks = {
    resolveAuth: () => {
      const cfg = this.settings();
      try {
        return { hostId: cfg.hostId, secret: decryptSecret(cfg.hostSecretEncrypted) };
      } catch (err) {
        // fail closed：secret 解不开绝不回退明文/明文存储。
        log.warn(SCOPE, 'host secret decrypt failed; remote stays offline', undefined, err);
        return undefined;
      }
    },
    alive: () => !this.disposed && this.enabled(),
    // 通道腿自带自定义 CA（如局域网自签证书）；其余走系统默认证书库。
    resolveCa: (url) => this.legMeta.get(url)?.ca,
    onMessage: (leg, data) => this.onLegMessage(leg, data),
    // 重连后该腿所有旧 conn 状态失效；手机收到 relay.peerConnected 会重新 auth。
    onOpen: (leg) => {
      this.clearConnsForLeg(leg);
      this.pushStatus();
    },
    onClose: (leg) => {
      this.clearConnsForLeg(leg);
      this.pushStatus();
    },
    onState: () => this.pushStatus(),
  };

  /** 以当前设置为准对账腿集合：凭据/开关指纹变化 → 全腿重建（新 secret 重握手）；
   *  地址列表变化 → 增删对应腿；无关设置变更（主题/信任时长等）保活既有连接，
   *  手机端不再被全场踢下线重认证。public：通道提供方状态变化时回调对齐。 */
  syncLegs(): void {
    if (this.disposed) return;
    const cfg = this.settings();
    const enabled = this.enabled();
    const fp = `${enabled}|${cfg.hostId}|${cfg.hostSecretEncrypted}`;
    const restartAll = fp !== this.credsFingerprint;
    this.credsFingerprint = fp;
    const specs = enabled
      ? collectOrderedLegSpecs(this.providers.values(), (provider, err) => this.reportProviderError(provider, err))
      : [];
    this.legMeta = new Map(specs.map((s) => [s.url, s]));
    const urls = specs.map((s) => s.url);
    const keep = new Set(urls);
    for (const [url, leg] of [...this.legs]) {
      if (restartAll || !keep.has(url)) {
        leg.dispose();
        this.clearConnsForLeg(leg);
        this.legs.delete(url);
      }
    }
    for (const url of urls) {
      let leg = this.legs.get(url);
      if (!leg) {
        leg = new RelayLeg(url, `r${this.legSeq++}`, this.legCallbacks);
        this.legs.set(url, leg);
      }
      leg.connect();
    }
    this.pushStatus();
  }

  /** 设置变更后调用：按新配置对账各通道与腿集合（syncLegs 内含增删/重建与 pushStatus）；
   *  无关设置变更保活既有连接，禁用时全腿拆除并清空全部状态。 */
  updateConfig(opts?: { forceProviderId?: string }): void {
    if (this.disposed) return;
    // 通知中心全量对账：禁用期间积压的旧通知不补发系统通知。
    this.knownNotificationIds = new Set(this.deps.notifications.list?.().map((i) => i.id) ?? []);
    this.runtimeCache.clear();
    this.runtimeCacheEngine.clear();
    this.runtimePushedJson.clear();
    this.envelopeCursors.clear();
    this.runtimePushSequencer.bumpEpoch();
    this.resume.resetEpoch();
    this.syncVersions.reset();
    for (const t of this.turnEndedTimers.values()) clearTimeout(t);
    this.turnEndedTimers.clear();
    this.taskProgress.resetTimers();
    if (!this.enabled()) this.tracker.reconcile([]);
    if (!this.enabled()) {
      // 远程停用 = 信任域整体关闭：观测流全停、全部口令放行即时作废。
      this.hub.stopAll();
      this.inputUnlock.clearAll('remote disabled');
      this.laneStreams.clearAllConns();
      for (const buf of this.streamBuffers.values()) clearTimeout(buf.timer);
      this.streamBuffers.clear();
      for (const buf of this.thinkingBuffers.values()) clearTimeout(buf.timer);
      this.thinkingBuffers.clear();
      this.seenToolIds.clear();
      this.attachedTerminals.clear();
      this.clearTerminalBuffers();
    } else {
      this.primeActiveVisibleSessions();
      this.scheduleListChanged();
    }
    if (!this.harnessRemoteBlocked()) {
      for (const provider of this.orderedProviders()) {
        try {
          provider.sync(opts?.forceProviderId === provider.id ? { force: true } : undefined);
        } catch (err) {
          this.reportProviderError(provider, err);
        }
      }
    }
    this.syncLegs();
  }

  /** 注册或替换远程传输通道提供方；替换时先换表再销毁旧实例，回调不会复活旧通道。 */
  registerProvider(provider: RelayTransportProvider): void {
    if (this.disposed) throw new Error('remote service disposed');
    if (!isValidRemoteProviderId(provider.id)) throw new Error('invalid provider id');
    const previous = this.providers.get(provider.id);
    if (previous === provider) return;
    this.providers.set(provider.id, provider);
    if (previous) {
      try {
        void Promise.resolve(previous.dispose()).catch((err) => this.reportProviderError(previous, err));
      } catch (err) {
        this.reportProviderError(previous, err);
      }
      this.syncLegs();
    }
  }

  /** 导出指定通道的手机安装证书（如 lan）；未启用/未支持时抛错。 */
  exportProviderCert(providerId: string): string {
    const provider = this.providers.get(providerId);
    if (!provider?.exportCertificatePem) throw new Error(`${providerId} relay cert unavailable`);
    return provider.exportCertificatePem();
  }

  dispose(): void {
    void this.disposeAsync();
  }

  async disposeAsync(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.hub.dispose();
    this.inputUnlock.clearAll('dispose');
    this.deps.terminal?.setRemoteTap(undefined);
    this.cronChangedUnsubscribe?.();
    this.cronChangedUnsubscribe = undefined;
    this.cronRunsChangedUnsubscribe?.();
    this.cronRunsChangedUnsubscribe = undefined;
    this.settingsChangedUnsubscribe?.();
    this.settingsChangedUnsubscribe = undefined;
    this.archiveDeleteFlowUnsubscribe?.();
    this.archiveDeleteFlowUnsubscribe = undefined;
    this.offDeviceMetrics?.();
    this.offDeviceMetrics = undefined;
    this.attachedTerminals.clear();
    const providerDisposals = this.orderedProviders().map(async (provider) => {
      try {
        if (typeof provider.disposeAsync === 'function') await provider.disposeAsync();
        else await provider.dispose();
      } catch (err) {
        this.reportProviderError(provider, err);
      }
    });
    for (const leg of this.legs.values()) leg.dispose();
    this.legs.clear();
    powerMonitor.off('resume', this.onPowerWake);
    powerMonitor.off('unlock-screen', this.onPowerWake);
    for (const buf of this.streamBuffers.values()) clearTimeout(buf.timer);
    this.streamBuffers.clear();
    for (const buf of this.thinkingBuffers.values()) clearTimeout(buf.timer);
    this.thinkingBuffers.clear();
    this.seenToolIds.clear();
    this.laneStreams.clearAllConns();
    this.taskProgress.dispose();
    this.clearConns();
    if (this.eventTimer) clearTimeout(this.eventTimer);
    if (this.updatedTimer) clearTimeout(this.updatedTimer);
    if (this.listChangedTimer) clearTimeout(this.listChangedTimer);
    for (const t of this.turnEndedTimers.values()) clearTimeout(t);
    this.turnEndedTimers.clear();
    this.eventQueue = [];
    log.info(SCOPE, 'disposed');
    await Promise.allSettled(providerDisposals);
  }

  // ------------------------------------------------------------ conn state

  private clearConns(): void {
    for (const conn of this.conns.values()) {
      if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    }
    this.conns.clear();
    this.resume.clearAllConns();
    this.pruneOrphanedLaneBuffers(this.laneStreams.clearAllConns());
    this.clearTerminalBuffers();
  }

  /** 清某条腿的全部 conn（腿断开/拆除时调用）；攒批终端输出一并丢弃（不积压）。 */
  private clearConnsForLeg(leg: RelayLeg): void {
    for (const [key, conn] of [...this.conns]) {
      if (conn.leg === leg) {
        if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
        this.conns.delete(key);
        this.resume.clearConn(key);
        this.pruneOrphanedLaneBuffers(this.laneStreams.clearConn(key));
        this.hub.detachConn(key);
      }
    }
    this.clearTerminalBuffers();
  }

  private ensureConn(leg: RelayLeg, rawConnId: string): ConnState {
    const key = `${leg.tag}:${rawConnId}`;
    let conn = this.conns.get(key);
    if (!conn) {
      conn = {
        connId: key,
        rawConnId,
        leg,
        authed: false,
        authFailures: 0,
        lastSeenAt: Date.now(),
        rate: {
          tokens: RATE_BURST,
          lastAt: Date.now(),
          overLimitStreak: 0,
          limited: 0,
          limitedByMethod: new Map(),
          limitedSince: Date.now(),
        },
      };
      this.conns.set(key, conn);
      this.startUnauthTimer(conn);
    }
    return conn;
  }

  private startUnauthTimer(conn: ConnState): void {
    if (conn.authed) return;
    if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    conn.unauthTimer = setTimeout(() => {
      if (this.conns.get(conn.connId) === conn && !conn.authed) {
        log.info(SCOPE, 'unauth conn timeout, closing', { conn: conn.connId });
        this.closeClient(conn.connId);
      }
    }, UNAUTH_TIMEOUT_MS);
  }

  /** 经 relay 管理帧让 relay 关闭指定 client（host 唯一管理帧）：走该 conn 所属腿。 */
  private closeClient(connId: string): void {
    const conn = this.conns.get(connId);
    if (conn?.unauthTimer) clearTimeout(conn.unauthTimer);
    this.conns.delete(connId);
    this.resume.clearConn(connId);
    this.pruneOrphanedLaneBuffers(this.laneStreams.clearConn(connId));
    this.hub.detachConn(connId);
    if (conn?.leg && conn.rawConnId !== undefined) {
      conn.leg.sendRaw({
        v: 1,
        relay: true,
        rpc: { jsonrpc: '2.0', method: 'relay.closeClient', params: { conn: conn.rawConnId } },
      });
    }
  }

  // -------------------------------------------------------------- messages

  /** 腿入站帧入口（pong 活性已在腿内刷新）。 */
  private onLegMessage(leg: RelayLeg, data: WebSocket.RawData): void {
    let frame: RelayEnvelope;
    try {
      frame = JSON.parse(String(data)) as RelayEnvelope;
    } catch {
      return;
    }
    if (!frame || frame.v !== 1 || !frame.rpc || typeof frame.rpc !== 'object') return;
    const rpcFrame = frame.rpc as { jsonrpc?: string; method?: unknown; id?: unknown; params?: unknown };

    if (frame.relay === true) {
      this.handleRelayControl(leg, rpcFrame.method as string, rpcFrame.params);
      return;
    }
    // 命名空间键查找：跨腿同 connId 不命中（防串腿冒名）；未知 conn 丢弃。
    if (typeof frame.conn !== 'string' || !this.conns.has(`${leg.tag}:${frame.conn}`)) return;
    void this.handleClientRpc(`${leg.tag}:${frame.conn}`, rpcFrame).catch((err) => {
      if (err instanceof PerfBudgetViolationError) return;
      log.error(SCOPE, 'rpc dispatch failed', { conn: `${leg.tag}:${frame.conn}` }, err instanceof Error ? err : undefined);
    });
  }

  private handleRelayControl(leg: RelayLeg, method: string | undefined, params: unknown): void {
    handleRelayControlImpl(
      {
        ensureConn: (l, c) => this.ensureConn(l, c),
        removeConn: (key) => {
          const conn = this.conns.get(key);
          if (conn?.unauthTimer) clearTimeout(conn.unauthTimer);
          this.conns.delete(key);
          this.resume.clearConn(key);
          this.pruneOrphanedLaneBuffers(this.laneStreams.clearConn(key));
          this.hub.detachConn(key);
        },
      },
      leg,
      method,
      params,
    );
  }

  private consumeRate(conn: ConnState): boolean {
    const now = Date.now();
    const refill = ((now - conn.rate.lastAt) / 1000) * RATE_REFILL_PER_SEC;
    conn.rate.tokens = Math.min(RATE_BURST, conn.rate.tokens + refill);
    conn.rate.lastAt = now;
    if (conn.rate.tokens < 1) {
      conn.rate.overLimitStreak += 1;
      return false;
    }
    conn.rate.tokens -= 1;
    conn.rate.overLimitStreak = Math.max(0, conn.rate.overLimitStreak - 1);
    return true;
  }

  private async handleClientRpc(
    connId: string,
    rpc: { jsonrpc?: string; method?: unknown; id?: unknown; params?: unknown },
  ): Promise<void> {
    const conn = this.conns.get(connId);
    if (!conn) return;
    const id = typeof rpc.id === 'number' ? rpc.id : undefined;
    const method = typeof rpc.method === 'string' ? rpc.method : '';
    const params = (rpc.params ?? {}) as Record<string, unknown>;
    const started = Date.now();

    if (id === undefined) return; // 手机端不发事件帧；无法应答的帧直接忽略

    if (method === 'auth') {
      this.handleAuth(conn, id, params);
      return;
    }
    if (!conn.authed) {
      conn.authFailures += 1;
      log.info(SCOPE, 'unauth request rejected', { conn: connId, method });
      this.respondError(connId, id, 4001, 'unauthorized');
      if (conn.authFailures >= MAX_AUTH_FAILURES) {
        log.warn(SCOPE, 'too many auth failures, closing conn', { conn: connId });
        this.closeClient(connId);
      }
      return;
    }
    if (method !== 'screencast.stat' && !this.consumeRate(conn)) {
      // 观测：累计被限流的次数与方法分布（见 ConnState.rate 的注释）。
      // 每 RATE_LIMIT_WARN_MS 落一条 warn —— 既不让日志被刷屏，也不留盲区。
      const r = conn.rate;
      r.limited += 1;
      r.limitedByMethod.set(method, (r.limitedByMethod.get(method) ?? 0) + 1);
      if (Date.now() - r.limitedSince >= RATE_LIMIT_WARN_MS) {
        const top = [...r.limitedByMethod]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([m, n]) => `${m}:${n}`);
        log.warn(SCOPE, 'rate limited (window summary)', {
          conn: connId,
          windowMs: Date.now() - r.limitedSince,
          limited: r.limited,
          topMethods: top,
        });
        // 滚动窗：告警即开新窗。**判据只看时间**，不看 overLimitStreak ——
        // 后者是「连续被限」的计数、由成功请求递减，持续高负载下长期 >0，
        // 拿它当窗口结束条件会让这条连接余生只报一条（与「每 60s 一条」不符）。
        r.limited = 0;
        r.limitedByMethod.clear();
        r.limitedSince = Date.now();
      }
      this.respondError(connId, id, 4029, 'rate_limited');
      if (conn.rate.overLimitStreak >= RATE_OVER_LIMIT_CLOSE) {
        log.warn(SCOPE, 'rate limit streak exceeded, closing conn', { conn: connId });
        this.closeClient(connId);
      }
      return;
    }
    const ctx: RpcCtx = {
      connId,
      deviceId: conn.deviceId!,
      deviceName: conn.deviceName,
      stampSync: (lane, key = '*', authoritative = true) => {
        const meta = this.syncVersions.stampAuthoritative(lane, key, authoritative);
        ctx.sync = meta;
        return meta;
      },
    };
    try {
      const result = await this.rpc.handle(method, params, ctx);
      // null 是合法结果（如 session.undoPreview 无快照时返回 null），必须原样下发；
      // 仅 undefined（void 方法）补空对象，保证响应帧始终带 result 字段。
      // 历史 bug：result ?? {} 把 null 改成 {}，手机端 UndoSheet 读 preview.files.length 直接崩到错误边界。
      guardRpcResponsePayload(method, result);
      this.respond(connId, id, result === undefined ? {} : result, ctx.sync);
      const ms = Date.now() - started;
      log.info(SCOPE, 'rpc ok', { method, ms, conn: connId });
      // 慢调用单独留痕（含成因）：`rpc ok` 的行结构与既有分析口径不变，这条是增量。
      if (ms >= channelPerfPolicyFor('rpc', method).warnMs) {
        log.warn(SCOPE, 'rpc slow', { method, ms, conn: connId, ...(ctx.diag ?? {}) });
      }
    } catch (err) {
      if (err instanceof PerfBudgetViolationError) {
        log.warn('perf.remote', 'perf.strict', {
          method,
          detail: err.detail,
          estimatedBytes: err.estimatedBytes,
          limitBytes: err.limitBytes,
        });
        this.respondError(connId, id, -32603, 'perf_budget_exceeded', { detail: err.detail });
        throw err;
      }
      if (err instanceof RemoteError) {
        this.respondError(connId, id, err.code, err.message, err.data);
        log.info(SCOPE, 'rpc error', { method, code: err.code, ms: Date.now() - started, conn: connId });
      } else {
        log.error(SCOPE, 'rpc internal error', { method, ms: Date.now() - started, conn: connId }, err instanceof Error ? err : undefined);
        this.respondError(connId, id, -32603, 'internal_error');
      }
    }
  }

  private handleAuth(conn: ConnState, id: number, params: Record<string, unknown>): void {
    const fail = (code: number, message: string): void => {
      conn.authFailures += 1;
      this.respondError(conn.connId, id, code, message);
      log.info(SCOPE, 'auth failed', { conn: conn.connId, code });
      if (conn.authFailures >= MAX_AUTH_FAILURES) this.closeClient(conn.connId);
    };
    if (conn.authed) {
      this.respondError(conn.connId, id, -32600, 'already_authed');
      return;
    }
    const token = typeof params.token === 'string' ? params.token : '';
    const type = params.type === 'invite' ? 'invite' : params.type === 'device' ? 'device' : params.type === 'transfer' ? 'transfer' : '';
    const deviceName = typeof params.deviceName === 'string' ? params.deviceName.slice(0, 64) : '';
    const protocolVersion = typeof params.protocolVersion === 'number' ? params.protocolVersion : NaN;
    if (!token || !type) {
      fail(4001, 'invalid_token');
      return;
    }
    if (protocolVersion !== REMOTE_PROTOCOL_VERSION) {
      this.respondError(conn.connId, id, -32001, 'version_mismatch');
      return;
    }
    let deviceId: string;
    let effectiveName: string;
    let deviceToken: string | undefined;
    if (type === 'invite') {
      try {
        const consumed = this.pairing.consumeInvite(token, deviceName || 'device');
        deviceId = consumed.deviceId;
        effectiveName = consumed.deviceName;
        deviceToken = consumed.token;
      } catch (err) {
        if (err instanceof RemoteError) {
          this.respondError(conn.connId, id, err.code, err.message);
          return;
        }
        fail(4001, err instanceof Error && err.message === 'invalid_invite' ? 'invalid_invite' : 'invalid_invite');
        return;
      }
    } else if (type === 'transfer') {
      try {
        const consumed = this.transfer.consume(token, deviceName || 'device');
        deviceId = consumed.deviceId;
        effectiveName = consumed.deviceName;
        deviceToken = consumed.token;
      } catch (err) {
        fail(4001, err instanceof Error && err.message === 'invalid_transfer' ? 'invalid_transfer' : 'invalid_transfer');
        return;
      }
    } else {
      const dev = this.registry.authenticate(token);
      if (!dev) {
        // 指纹 = sha256(token) 前 8 位（不可逆）：用于核对手机端持有令牌与台账是否同源。
        log.info(SCOPE, 'auth failed', {
          conn: conn.connId,
          code: 4001,
          kind: 'device',
          tokenFp: tokenFingerprint(token),
          knownDevices: this.registry.list().length,
        });
        fail(4001, 'invalid_token');
        return;
      }
      deviceId = dev.deviceId;
      effectiveName = dev.deviceName;
    }
    conn.authed = true;
    conn.deviceId = deviceId;
    conn.deviceName = effectiveName;
    conn.authFailures = 0;
    conn.lastSeenAt = Date.now();
    if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    conn.unauthTimer = undefined;
    this.resume.clearConn(conn.connId);
    this.pruneOrphanedLaneBuffers(this.laneStreams.clearConn(conn.connId));
    this.registry.touchLastSeen(deviceId);
    // 同一设备允许并存的多个页签/连接（按 deviceId 信任，不再互踢）。
    log.info(SCOPE, 'auth ok', { conn: conn.connId, deviceId, invite: type === 'invite', tokenFp: tokenFingerprint(token) });
    this.respond(conn.connId, id, {
      ok: true,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      deviceId,
      deviceName: effectiveName,
      hostName: hostname(),
      appVersion: app.getVersion(),
      ...(deviceToken ? { deviceToken } : {}),
      // 多归候选列表：手机端每次认证成功即刷新地址切换列表（含主地址与 LAN 地址）。
      relays: this.advertisedRelayUrls(),
      resume: this.resume.negotiate(params.resume),
    });
    const latestMetrics = getDeviceMonitor().getLatestMetrics();
    if (latestMetrics) {
      this.pushTo(conn.connId, 'device.metrics', latestMetrics);
    }
    if (type === 'invite' || type === 'transfer') {
      // 新设备入列：立即推送状态快照，确保桌面配对向导与设备列表实时收到更新。
      this.pushStatus();
    }
  }

  // ------------------------------------------------------------- responses

  /** 应答/事件帧都经 conn 所属腿单播（frame.conn 用 relay 视角的原始 connId）。 */
  private respond(connId: string, id: number, result: unknown, sync?: RemoteSyncEnvelopeMeta): void {
    const conn = this.conns.get(connId);
    if (!conn?.leg || conn.rawConnId === undefined) return;
    conn.leg.sendRaw({
      v: 1,
      conn: conn.rawConnId,
      rpc: sync ? { jsonrpc: '2.0', id, result, sync } : { jsonrpc: '2.0', id, result },
    });
  }

  private respondError(connId: string, id: number, code: number, message: string, data?: unknown): void {
    const conn = this.conns.get(connId);
    if (!conn?.leg || conn.rawConnId === undefined) return;
    conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc: { jsonrpc: '2.0', id, error: { code, message, data } } });
  }

  /** 广播事件：仅发 authed conn，逐 conn 经其所属腿单播 —— 不用 relay 的
   *  conn=undefined 广播（那会把业务事件漏给未认证 conn、且随在线 conn 数重复
   *  送达；多归下各腿 client 也需各自精确送达）。 */
  push<M extends RemoteEventMethod>(method: M, params: RemoteEventMap[M]): void {
    const payload = sanitizeIncrementalWirePatch(method, params) as RemoteEventMap[M];
    const sync = this.syncVersions.stampEvent(method, payload);
    this.resume.recordBroadcast(method, payload, sync);
    const rpc = sync ? { jsonrpc: '2.0' as const, method, params: payload, sync } : { jsonrpc: '2.0' as const, method, params: payload };
    guardRemotePushFrequency(method);
    for (const conn of this.conns.values()) {
      if (!conn.authed || !conn.leg || conn.rawConnId === undefined) continue;
      if (this.resume.shouldSuppressForHiddenConn(conn.connId, method, payload)) continue;
      conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc });
    }
  }

  /** 单播事件：仅当目标 conn 已认证。 */
  pushTo<M extends RemoteEventMethod>(connId: string, method: M, params: RemoteEventMap[M]): void {
    const conn = this.conns.get(connId);
    if (!conn?.authed || !conn.leg || conn.rawConnId === undefined) return;
    const payload = sanitizeIncrementalWirePatch(method, params) as RemoteEventMap[M];
    const sync = this.syncVersions.stampEvent(method, payload);
    const rpc = sync ? { jsonrpc: '2.0' as const, method, params: payload, sync } : { jsonrpc: '2.0' as const, method, params: payload };
    guardRemotePushFrequency(method);
    conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc });
  }

  /** 画面帧二进制单播（去 base64 税）：仅声明 binary 能力的订阅 conn 走此路
   *  （hub 按订阅协商分流）；header.conn 填 relay 视角原始 connId 供 relay 路由。
   *  返回 false 表示连接未就绪或出站队列过载被背压丢弃。 */
  private pushScreencastBinary(connId: string, frame: RemoteScreencastFrame, jpeg: Buffer): boolean {
    const conn = this.conns.get(connId);
    if (!conn?.authed || !conn.leg || conn.rawConnId === undefined) return false;
    return conn.leg.sendBinary(encodeScreencastBinary(screencastHeaderFromFrame(frame, conn.rawConnId), jpeg));
  }

  // -------------------------------------------------------- terminal tap

  handleSessionDeleted(sessionId: string): void {
    handleRemoteSessionDeleted(this.terminalLifecycle, sessionId);
  }

  private sessionExists(sessionId: string): boolean {
    const sessions = this.deps.sessions as unknown as {
      metaOf?: (id: string) => SessionMeta | undefined;
    };
    if (typeof sessions.metaOf === 'function') return sessions.metaOf(sessionId) !== undefined;
    return this.metaOf(sessionId) !== undefined;
  }

  private ingestTerminalData(id: string, data: string): void {
    ingestRemoteTerminalData(this.terminalLifecycle, id, data);
  }

  private clearTerminalBuffers(): void {
    clearRemoteTerminalBuffers(this.terminalLifecycle);
  }

  // ------------------------------------------------------- engine event tap

  /** 子代理配置生效进度旁路（SessionManager.onSubagentApplyStatus 直呼，不是
   *  EngineEvent）：手机端设置页与工具栏据此显示「N 个对话执行结束后自动生效」
   *  /「外部实例未应用」。断线期丢的事件由 subagent.getApplyStatus 快照补齐。 */
  ingestSubagentApplyStatus(raw: unknown): void {
    if (this.disposed || !this.enabled() || !this.anyConnected()) return;
    const status = normalizeSubagentApplyStatus(raw);
    if (!status) return; // 载荷非法：不把脏数据推给手机端
    this.push(SUBAGENT_APPLY_EVENT, status);
  }

  ingestEngineEvents(batch: EngineEventEnvelope[]): void {
    if (this.disposed || !this.enabled()) return;
    ingestIsolatedBatch(batch, (env) => this.ingestEnvelope(env));
  }

  private metaOf(sessionId: string): SessionMeta | undefined {
    return this.deps.sessions.list().find((m) => m.id === sessionId);
  }

  private ingestEnvelope(env: EngineEventEnvelope): void {
    ingestRemoteEnvelopeImpl(
      {
        envelopeCursors: this.envelopeCursors,
        runtimeCache: this.runtimeCache,
        runtimeCacheEngine: this.runtimeCacheEngine,
        streamBuffers: this.streamBuffers,
        thinkingBuffers: this.thinkingBuffers,
        tracker: this.tracker,
        notifications: this.deps.notifications,
        taskProgress: this.taskProgress,
        metaOf: (id) => this.metaOf(id),
        hasStreamConsumer: (id, meta) => this.hasStreamConsumer(id, meta),
        runtimeFor: (m) => this.runtimeFor(m),
        invalidateRuntime: (id) => this.invalidateRuntime(id),
        markUpdated: (id) => this.markUpdated(id),
        pushRuntime: (m) => this.pushRuntime(m),
        hydrateAntigravitySlotRuntime: (m) => this.hydrateAntigravitySlotRuntime(m),
        push: (method, params) => this.push(method, params),
        pushSessionInvalidate: (id) => this.pushSessionInvalidate(id),
        nextRuntimeSeq: (id) => this.nextRuntimeSeq(id),
        flushStream: (id, sb) => this.flushStream(id, sb),
        flushThinking: (id, tb, ended) => this.flushThinking(id, tb, ended),
        clearSessionStreamState: (id) => this.clearSessionStreamState(id),
        scheduleTurnEnded: (id, tid) => this.scheduleTurnEnded(id, tid),
        noteStreamDivider: (id, tid) => this.noteStreamDivider(id, tid),
        noteStreamDelta: (id, tid, t, mid) => this.noteStreamDelta(id, tid, t, mid),
        noteThinkingDelta: (id, tid, t, mid) => this.noteThinkingDelta(id, tid, t, mid),
        closeThinkingSegment: (id, tid) => this.closeThinkingSegment(id, tid),
        handleThinkingPromote: (id, tid) => this.handleThinkingPromote(id, tid),
        noteToolDivider: (id, tid, tcid) => this.noteToolDivider(id, tid, tcid),
        dispatchApprovalPush: (card) => { void this.dispatchApprovalPush(card); },
      },
      env,
    );
  }

  /** runtime 视图折叠缓存句柄：miss 时建空态（models/modes 在 selectRuntimeView 由 meta 兜底）。 */
  runtimeFor(meta: SessionMeta): SessionRuntimeFoldState {
    let cached = this.runtimeCache.get(meta.id);
    // 缓存里如果记的是另一个引擎（例如切引擎时事件在断线窗口丢失），旧值作废。
    const cachedEngine = this.runtimeCacheEngine.get(meta.id);
    if (cached && cachedEngine !== undefined && cachedEngine !== meta.engine) {
      this.runtimeCache.delete(meta.id);
      this.runtimePushedJson.delete(meta.id);
      cached = undefined;
    }
    if (!cached) {
      cached = {};
      this.runtimeCache.set(meta.id, cached);
      this.runtimeCacheEngine.set(meta.id, meta.engine);
    } else if (cachedEngine === undefined) {
      this.runtimeCacheEngine.set(meta.id, meta.engine);
    }
    return cached;
  }

  /** 清空某会话的 runtime 缓存与去重记录（原地换引擎 / fork 后旧引擎数据失效）。 */
  invalidateRuntime(sessionId: string): void {
    this.runtimeCache.delete(sessionId);
    this.runtimeCacheEngine.delete(sessionId);
    this.runtimePushedJson.delete(sessionId);
    this.observedRuntimeSessions.delete(sessionId);
  }

  private readonly lastRuntimeCursor = new Map<string, { producerEpoch: number; runtimeSeq: number }>();

  private forgetSessionCursors(sessionId: string): void {
    this.runtimePushSequencer.forgetSession(sessionId);
    this.lastRuntimeCursor.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of [...this.envelopeCursors.keys()]) {
      if (key.startsWith(prefix)) this.envelopeCursors.delete(key);
    }
  }

  private nextRuntimeSeq(sessionId: string): { producerEpoch: number; runtimeSeq: number } {
    const { producerEpoch, seq } = this.runtimePushSequencer.next(sessionId, 'session');
    this.lastRuntimeCursor.set(sessionId, { producerEpoch, runtimeSeq: seq });
    return { producerEpoch, runtimeSeq: seq };
  }

  getRuntimeCursor(sessionId: string): { producerEpoch: number; runtimeSeq: number } | undefined {
    return this.lastRuntimeCursor.get(sessionId);
  }

  /** 会话销毁（close/delete）的远程侧清账：清待审批卡并补发 resolved、清 runtime
   *  投影与流/计时缓存，再走既有 `session.updated` 单播通道让手机端立刻刷新会话头。 */
  dropSession(sessionId: string, opts?: { deleted?: boolean }): void {
    for (const removed of this.tracker.clearSession(sessionId)) {
      this.deps.notifications.markReadForRequest(removed.sessionId, removed.requestId);
      this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
    }
    this.invalidateRuntime(sessionId);
    const meta = this.metaOf(sessionId);
    if (meta && isRemoteVisible(meta)) {
      this.push('session.runtime', {
        sessionId,
        runtime: wireClearField('retry'),
        partial: true,
        ...this.nextRuntimeSeq(sessionId),
      });
    }
    if (opts?.deleted || !meta) {
      this.queueMirror.delete(sessionId);
    }
    this.clearSessionStreamState(sessionId);
    this.laneStreams.dropSession(sessionId);
    this.taskProgress.dropSession(sessionId);
    this.hub.dropSession(sessionId, opts);
    const turnEnded = this.turnEndedTimers.get(sessionId);
    if (turnEnded) {
      clearTimeout(turnEnded);
      this.turnEndedTimers.delete(sessionId);
    }
    this.updatedPending.delete(sessionId);
    this.markUpdated(sessionId);
  }

  /** 完整视图：统一委托给 `@shared/sessionRuntimeSelect.selectRuntimeView`。 */
  buildRuntimeView(
    meta: SessionMeta,
    opts?: { preloadedUsageFallback?: { used: number; size: number } | null },
  ): SessionRuntimeView {
    const cachedEngine = this.runtimeCacheEngine.get(meta.id);
    const fold =
      cachedEngine !== undefined && cachedEngine !== meta.engine
        ? {}
        : (this.runtimeCache.get(meta.id) ?? {});
    const catalogScope = resolveRemoteCatalogScope(meta);
    const claudeDisplay = usesClaudeModelLabels(meta.engine) ? claudeRuntimeDisplayImpl() : undefined;
    return selectRuntimeView(fold, {
      meta,
      snap: readRemoteRuntimeSnapshot(this.deps.sessions, meta.id),
      bgTasksSnap: this.deps.sessions.backgroundTasksSnapshot?.(meta.id) ?? undefined,
      fallbackModels: this.catalogFallbacks.getModels(meta.engine, catalogScope),
      hiddenSlugs: hiddenModelSlugs(this.deps.settings.get(), meta.engine),
      claudeAliasLabels: claudeDisplay?.labels,
      catalogLabels: this.catalogFallbacks.getLabels(meta.engine, catalogScope),
      modelProviders: this.modelProviders[meta.engine],
      modelProviderNames: this.modelProviderNames[meta.engine],
      modelProviderBaseUrls: this.modelProviderBaseUrls[meta.engine],
      modelBaseUrls: this.modelBaseUrls[meta.engine],
      endpointBaseUrl: claudeDisplay?.endpointBaseUrl,
      providerScope: this.catalogFallbacks.codexProviderScopeFor(meta),
      resolveThinkingFallback: (modelId) =>
        this.catalogFallbacks.getThinking(meta.engine, modelId, meta.modelId, catalogScope),
      usageFallback: resolveRuntimeUsageFallback(this.deps.sessions, meta.id, opts),
      subagents: this.buildRemoteSubagents(meta),
      bgCountsFallback: readRemoteBackgroundCounts(this.deps.sessions, meta.id),
      shadowRefusalFallback: this.deps.sessions.shadowRefusalFor(meta.id) ?? undefined,
      towerSnapshotFallback: this.deps.sessions.towerSnapshotFor?.(meta.id) ?? undefined,
      towerRunningFallback: this.deps.sessions.towerRunningFor?.(meta.id),
      swarmSnapshotFallback: this.deps.sessions.swarmSnapshotFor?.(meta.id) ?? undefined,
      turnClock: this.deps.sessions.turnElapsedFor?.(meta.id),
      xagentFields: xagentRuntimeFields(this.deps.xagent, this.deps.settings.get(), meta.id),
      readOnlyToolMode: this.deps.sessions.readOnlyToolModeFor?.(meta.id),
    });
  }

  /** 会话子代理投影。capability 从 shared 单点取：hotApply（claude 热下发）与
   *  global 作用域（opencode 只读、去设置页改）都由它派生，手机端不另立规则。
   *  per-role 引擎投影角色行；unified 引擎（kimi）没有逐角色语义，只投影统一
   *  模型的只读真值 —— 与桌面 Composer 的 kimi 卡同构（铺 N 行假角色只会误导）。 */
  private buildRemoteSubagents(meta: SessionMeta): SessionRuntimeView['subagents'] {
    return buildRemoteSubagentsImpl(this.deps.settings.get(), meta);
  }

  /** 远程发送与桌面 sendPromptTo 同口径的思考档：
   *  会话显式选档优先；未显选时，有可靠默认档（codex/kimi/omp）下发
   *  buildRuntimeView 解析出的 current，claude/opencode/dsh 无默认声明时 current=''
   *  不下发、跟随引擎当前档（避免 Claude 触发 `/effort` 改写用户 settings.json）。 */
  promptEffort(meta: SessionMeta): string | undefined {
    const thinking = this.buildRuntimeView(meta).thinking;
    if (!thinking?.available.length) return undefined;
    const cur = meta.effort;
    if (cur && thinking.available.includes(cur)) return cur;
    if (cur && antigravityAccountPoolSupported(meta.engine)) {
      return clampAntigravityEffort(cur, thinking.available, thinking.current);
    }
    const current = thinking.current;
    return current && thinking.available.includes(current) ? current : undefined;
  }

  /** 引擎目录的模型展示名 / 暂定兜底 / 思考档表（Antigravity 按账号槽分桶隔离，防双槽冷会话互相污染）。 */
  private readonly catalogFallbacks = new RemoteCatalogFallbacks();

  setCodexConfigSnapshot(snap: import('@shared/types').CodexConfigSnapshot | undefined): void {
    this.catalogFallbacks.setCodexSnapshot(snap);
  }

  setModelLabels(engine: EngineId, labels: Record<string, string>, slot?: RemoteCatalogScope): void {
    this.catalogFallbacks.setLabels(engine, labels, slot);
  }

  private readonly modelProviders: PartialEngineMap<Record<string, string>> = {};

  setModelProviders(engine: EngineId, providers: Record<string, string>, fillOnly = false): void {
    applyModelProvidersPatch(this.modelProviders, engine, providers, fillOnly);
  }

  private setEngineRecord(
    target: PartialEngineMap<Record<string, string>>,
    engine: EngineId,
    values: Record<string, string>,
  ): void {
    if (Object.keys(values).length === 0) delete target[engine];
    else target[engine] = values;
  }

  private readonly modelProviderNames: PartialEngineMap<Record<string, string>> = {};

  setModelProviderNames(engine: EngineId, names: Record<string, string>): void {
    this.setEngineRecord(this.modelProviderNames, engine, names);
  }

  private readonly modelProviderBaseUrls: PartialEngineMap<Record<string, string>> = {};

  setModelProviderBaseUrls(engine: EngineId, urls: Record<string, string>): void {
    this.setEngineRecord(this.modelProviderBaseUrls, engine, urls);
  }

  private readonly modelBaseUrls: PartialEngineMap<Record<string, string>> = {};

  setModelBaseUrls(engine: EngineId, urls: Record<string, string>): void {
    this.setEngineRecord(this.modelBaseUrls, engine, urls);
  }

  private readonly modelBaseUrlRev: PartialEngineMap<number> = {};

  markModelBaseUrlsHydrated(engine: EngineId, configRevision: number): void {
    this.modelBaseUrlRev[engine] = configRevision;
  }

  needsModelBaseUrlRefresh(engine: EngineId, currentRevision: number): boolean {
    return this.modelBaseUrlRev[engine] !== undefined && this.modelBaseUrlRev[engine] !== currentRevision;
  }

  setModelFallback(engine: EngineId, models: string[], slot?: RemoteCatalogScope): void {
    this.catalogFallbacks.setModels(engine, models, slot);
  }

  hasCatalogFallback(engine: EngineId, slot?: RemoteCatalogScope): boolean {
    return this.catalogFallbacks.hasCatalog(engine, slot);
  }

  setThinkingFallback(
    engine: string,
    modelId: string,
    efforts: string[],
    defaultEffort?: string,
    slot?: RemoteCatalogScope,
  ): void {
    this.catalogFallbacks.setThinking(engine, modelId, efforts, defaultEffort, slot);
  }

  private readonly observedRuntimeSessions = new Set<string>();

  antigravityCatalogEpoch(scope?: RemoteCatalogSlotScope): number {
    return this.catalogFallbacks.antigravityEpoch(scope);
  }

  codexCatalogEpoch(scope?: RemoteCatalogScope): number {
    return this.catalogFallbacks.codexEpoch(scope);
  }

  noteRuntimeObserved(sessionId: string): void {
    this.observedRuntimeSessions.add(sessionId);
  }

  clearAntigravityCatalogCache(slot?: RemoteCatalogSlotScope): void {
    this.catalogFallbacks.clearAntigravity(slot);
    this.deps.sessions.clearAntigravityRuntimeModels?.(slot);
    const sessions = this.deps.sessions.list();
    clearRemoteAntigravityRuntimeModels(this.runtimeCache, sessions, slot);
    // 仅对手机端已打开/观测过的受影响 Antigravity 会话重推 runtime（清旧兜底）并按需水合，不唤醒无关历史冷会话
    const hydratedScopes = new Set<RemoteCatalogSlotScope>();
    for (const meta of sessions) {
      if (!antigravityAccountPoolSupported(meta.engine) || !isRemoteEventVisible(meta)) continue;
      if (!this.observedRuntimeSessions.has(meta.id) && !this.runtimePushedJson.has(meta.id)) continue;
      const scope: RemoteCatalogSlotScope = meta.antigravityAccountSlot ?? 'active';
      if (slot === 'active' ? scope !== 'active' : slot !== undefined && scope !== slot && scope !== 'active') {
        continue;
      }
      this.pushRuntime(meta);
      if (!hydratedScopes.has(scope)) {
        hydratedScopes.add(scope);
        this.hydrateAntigravitySlotRuntime(meta);
      }
    }
  }

  private readonly hydratingAgySlots = new Set<string>();

  /** 桌面端切槽/容灾换槽或账号池失效后，若新槽冷且已有手机连接，异步水合该单槽目录并补推同作用域全部受观测会话的 runtime。 */
  private hydrateAntigravitySlotRuntime(meta: SessionMeta): void {
    scheduleRemoteAntigravitySlotHydrate(
      {
        hasAuthedClient: () => [...this.conns.values()].some((c) => c.authed),
        hasCatalog: (engine, scope) => this.catalogFallbacks.hasCatalog(engine, scope),
        catalogEpoch: (scope) => this.catalogFallbacks.antigravityEpoch(scope),
        cliPath: () => this.deps.settings.get().antigravityCliPath,
        engineEffortsFor: (engine, modelId, catalogKey) =>
          this.deps.sessions.engineEffortsFor(engine, modelId, catalogKey),
        metaOf: (id) => this.metaOf(id),
        setThinkingFallback: (engine, modelId, efforts, defaultEffort, scope) =>
          this.setThinkingFallback(engine, modelId, efforts, defaultEffort, scope),
        setModelLabels: (engine, labels, scope) => this.setModelLabels(engine, labels, scope),
        setModelFallback: (engine, models, scope) => this.setModelFallback(engine, models, scope),
        pushRuntime: (latest) => this.pushRuntime(latest),
        pushRuntimeForScope: (engine, scope, fallbackSessionId) => {
          for (const m of this.deps.sessions.list()) {
            if (m.engine !== engine || !isRemoteEventVisible(m)) continue;
            if ((m.antigravityAccountSlot ?? 'active') !== scope) continue;
            if (!this.observedRuntimeSessions.has(m.id) && !this.runtimePushedJson.has(m.id) && m.id !== fallbackSessionId) continue;
            this.pushRuntime(m);
          }
        },
        hydrating: this.hydratingAgySlots,
      },
      meta,
    );
  }

  private pushRuntime(meta: SessionMeta): void {
    const view = this.buildRuntimeView(meta);
    const json = JSON.stringify(view);
    if (this.runtimePushedJson.get(meta.id) === json) return;
    this.runtimePushedJson.set(meta.id, json);
    this.push('session.runtime', { sessionId: meta.id, runtime: view, ...this.nextRuntimeSeq(meta.id) });
  }

  /** RPC 配置类写动作（setModel/setEffort/setMode/setPlanMode）后刷新推送。 */
  pushRuntimeFor(sessionId: string): void {
    const meta = this.metaOf(sessionId);
    if (meta && isRemoteEventVisible(meta)) this.pushRuntime(meta);
  }

  /** 设备撤销：在线 conn 立即单播 device.revoked 并经 relay 关闭。 */
  notifyRevoked(deviceId: string): void {
    this.webPush.unregister(deviceId);
    for (const conn of [...this.conns.values()]) {
      if (conn.authed && conn.deviceId === deviceId) {
        this.pushTo(conn.connId, 'device.revoked', {});
        log.info(SCOPE, 'revoked device conn closed', { conn: conn.connId });
        this.closeClient(conn.connId);
      }
    }
  }

  // ------------------------------------------------------- stream snapshot

  private isActiveStreamSession(meta: SessionMeta | undefined): boolean {
    return !!meta && !meta.archived && (meta.status === 'running' || meta.status === 'awaiting');
  }

  private scopedSessionMessages(sessionId: string, meta?: SessionMeta) {
    const raw = this.deps.sessions.getMessages?.(sessionId) ?? [];
    return sliceInheritedHistory(raw, meta?.forkSeedCount);
  }

  private clearSessionStreamState(sessionId: string): void {
    const sb = this.streamBuffers.get(sessionId);
    if (sb) {
      clearTimeout(sb.timer);
      this.streamBuffers.delete(sessionId);
    }
    const tb = this.thinkingBuffers.get(sessionId);
    if (tb) {
      clearTimeout(tb.timer);
      this.thinkingBuffers.delete(sessionId);
    }
    this.seenToolIds.delete(sessionId);
  }

  private pruneOrphanedLaneBuffers(sessionIds: readonly string[]): void {
    for (const sid of sessionIds) {
      if (this.laneStreams.hasSubscribers(sid)) continue;
      const meta = this.metaOf(sid);
      if (meta && isRemoteEventVisible(meta)) continue;
      this.clearSessionStreamState(sid);
    }
  }

  private primeActiveVisibleSessions(): void {
    this.deps.sessions.flushBatchNow?.();
    for (const meta of this.deps.sessions.list?.() ?? []) {
      if (isRemoteEventVisible(meta) && this.isActiveStreamSession(meta)) {
        this.primeActiveStreamBuffers(meta.id);
      }
    }
  }

  private hasStreamConsumer(sessionId: string, meta?: SessionMeta): boolean {
    const resolved = meta ?? this.metaOf(sessionId);
    if (!resolved) return false;
    return isRemoteEventVisible(resolved) || this.laneStreams.hasSubscribers(sessionId);
  }

  /** 向订阅指定赛马泳道的连接按需单播事件（遵守后台隐藏连接流式抑制，绝不污染全局回放环）。 */
  private pushToLaneSubscribers<M extends RemoteEventMethod>(
    sessionId: string,
    method: M,
    params: RemoteEventMap[M],
  ): void {
    for (const connId of this.laneStreams.subscribersFor(sessionId)) {
      if (this.resume.shouldSuppressForHiddenConn(connId, method, params)) continue;
      this.pushTo(connId, method, params);
    }
  }

  private pushSessionInvalidate(sessionId: string): void {
    const meta = this.metaOf(sessionId);
    if (meta && isRemoteEventVisible(meta)) {
      this.push('session.invalidate', { sessionId });
    } else if (this.laneStreams.hasSubscribers(sessionId)) {
      this.pushToLaneSubscribers(sessionId, 'session.invalidate', { sessionId });
    }
  }

  /** 赛马泳道按需流式订阅（race.subscribeLane）：先冲刷 16ms 合批防重放，再登记连接并预热基线。 */
  subscribeLane(
    connId: string,
    sessionId: string,
  ): { stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot } {
    this.deps.sessions.flushBatchNow?.();
    this.pruneOrphanedLaneBuffers(this.laneStreams.subscribe(connId, sessionId));
    return this.primeActiveStreamBuffers(sessionId);
  }

  /** 赛马泳道取消订阅（race.unsubscribeLane）：无剩余订阅者时回收赛马角色缓冲。 */
  unsubscribeLane(connId: string, sessionId?: string): void {
    this.pruneOrphanedLaneBuffers(this.laneStreams.unsubscribe(connId, sessionId));
  }

  /** 获取活跃会话当前回合的正文/思考累积基线（仅 running/awaiting 且已剥离 forkSeedCount 继承历史）。 */
  getActiveStreamSnapshots(
    sessionId: string,
    preloadedMsgs?: readonly UnifiedMessage[],
  ): { stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot } {
    const meta = this.metaOf(sessionId);
    if (!this.isActiveStreamSession(meta)) return {};
    const sb = this.streamBuffers.get(sessionId);
    const tb = this.thinkingBuffers.get(sessionId);
    const msgs = !sb || !tb ? resolveStreamSnapshotMsgs(this.deps.sessions, sessionId, meta, preloadedMsgs) : [];
    const stream = sb
      ? (!sb.overflowed && sb.accumulated ? { turnId: sb.turnId, text: sb.accumulated } : undefined)
      : (() => {
          const base = buildTurnStreamBaseline(msgs);
          return base ? { turnId: base.turnId, text: base.text } : undefined;
        })();
    const thinking = tb
      ? (tb.active && !tb.overflowed && tb.accumulated
          ? { turnId: tb.turnId, text: tb.accumulated, ...(tb.messageId ? { messageId: tb.messageId } : {}) }
          : undefined)
      : (() => {
          const base = buildTurnThinkingBaseline(msgs);
          return base ? { turnId: base.turnId, text: base.text, ...(base.messageId ? { messageId: base.messageId } : {}) } : undefined;
        })();
    return {
      ...(stream ? { stream } : {}),
      ...(thinking ? { thinking } : {}),
    };
  }

  /** 中途订阅/启服时，若内存缓冲尚空则从已切片的当前回合消息预热，保证后续 offset 与工具去重严格衔接。 */
  private primeActiveStreamBuffers(
    sessionId: string,
  ): { stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot } {
    const meta = this.metaOf(sessionId);
    if (!this.isActiveStreamSession(meta)) return {};
    const msgs = this.scopedSessionMessages(sessionId, meta);
    if (!this.seenToolIds.has(sessionId)) {
      const openTools = collectOpenTurnToolIds(msgs);
      if (openTools && openTools.toolIds.size > 0) {
        this.seenToolIds.set(sessionId, { turnId: openTools.turnId, ids: openTools.toolIds });
      }
    }
    if (!this.streamBuffers.has(sessionId)) {
      const base = buildTurnStreamBaseline(msgs);
      if (base) {
        this.streamBuffers.set(sessionId, {
          turnId: base.turnId,
          chunks: [],
          accumulated: base.text,
          emittedLen: base.text.length,
          sawDivider: base.sawDivider,
          produced: base.text.length > 0,
          toolIds: base.toolIds,
          ...(base.lastMessageId ? { lastMessageId: base.lastMessageId } : {}),
          timer: undefined,
        });
      }
    }
    if (!this.thinkingBuffers.has(sessionId)) {
      const thinkBase = buildTurnThinkingBaseline(msgs);
      if (thinkBase) {
        this.thinkingBuffers.set(sessionId, {
          turnId: thinkBase.turnId,
          chunks: [],
          accumulated: thinkBase.text,
          emittedLen: thinkBase.text.length,
          pendingReset: false,
          active: true,
          ...(thinkBase.messageId ? { messageId: thinkBase.messageId } : {}),
          ...(thinkBase.lastMessageId ? { lastMessageId: thinkBase.lastMessageId } : {}),
          timer: undefined,
        });
      }
    }
    return this.getActiveStreamSnapshots(sessionId);
  }

  private noteStreamDelta(sessionId: string, turnId: number, text: string, messageId?: string): void {
    if (!text) return;
    // 裸 ``` / ~~~ 碎片也必须进流：落盘侧 foldMessage 原样保留它们，流通道若
    // 丢弃会让手机端 mergeStreamEcho 的前缀对齐永久分叉（段序错位的源头）。
    // 渲染层的空代码块顾虑由 buildStream 围栏过滤 + MdFenceScope 未闭合检测兜底。
    let buf = this.streamBuffers.get(sessionId);
    if (!buf || buf.turnId !== turnId) {
      // 新回合：冲刷上一回合尾巴后换新缓冲（边界状态随缓冲换代清零）。
      if (buf && buf.chunks.length > 0) this.flushStream(sessionId, buf);
      if (buf?.timer) clearTimeout(buf.timer);
      buf = {
        turnId,
        chunks: [],
        accumulated: '',
        emittedLen: 0,
        sawDivider: false,
        produced: false,
        toolIds: new Set(),
        timer: undefined,
      };
      this.streamBuffers.set(sessionId, buf);
    }
    if (messageId && buf.lastMessageId && buf.lastMessageId !== messageId && buf.produced) {
      buf.sawDivider = true;
    }
    if (messageId) buf.lastMessageId = messageId;
    // 段边界落成 markdown 段落分隔：手机端流式气泡按 \n\n 分段渲染，
    // 同回合多个 text 碎段不再缝成一整块（桌面端 foldMessage 天然分段，无此问题）。
    const added = buf.sawDivider ? `\n\n${text}` : text;
    buf.sawDivider = false;
    buf.chunks.push(added);
    if (!buf.overflowed) {
      if (buf.accumulated.length + added.length <= MAX_STREAM_ACCUMULATED_CHARS) buf.accumulated += added;
      else buf.overflowed = true;
    }
    buf.produced = true;
    buf.timer ??= setTimeout(() => {
      const cur = this.streamBuffers.get(sessionId);
      if (cur === buf && cur.chunks.length > 0) this.flushStream(sessionId, cur);
    }, STREAM_FLUSH_MS);
    if (buf.timer.unref) buf.timer.unref();
  }

  /** 段边界登记：text.delta 之间出现过思考流 / 审批卡 / 计划卡 / 插话时，下一批正文前补段落分隔。 */
  private noteStreamDivider(sessionId: string, turnId: number): void {
    const buf = this.streamBuffers.get(sessionId);
    if (buf && buf.turnId === turnId && buf.produced) buf.sawDivider = true;
  }

  /** 工具行边界（独立于 streamBuffers 追踪）：仅新 toolCallId 返回 true 并切正文/思考段，
   *  同 id 就地刷新（kimi / 后台子代理进度）返回 false，不劈开正文或误关思考流。 */
  private noteToolDivider(sessionId: string, turnId: number, toolCallId: string): boolean {
    let seen = this.seenToolIds.get(sessionId);
    if (!seen || seen.turnId !== turnId) {
      seen = { turnId, ids: new Set() };
      this.seenToolIds.set(sessionId, seen);
    }
    if (seen.ids.has(toolCallId)) return false;
    seen.ids.add(toolCallId);
    const buf = this.streamBuffers.get(sessionId);
    if (buf && buf.turnId === turnId) {
      buf.toolIds.add(toolCallId);
      if (buf.produced) buf.sawDivider = true;
    }
    return true;
  }

  private flushStream(sessionId: string, buf: StreamBuffer): void {
    const append = buf.chunks.join('');
    buf.chunks = [];
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = undefined;
    if (!append) return;
    if (buf.overflowed) {
      // 超 200k 上限后不再发无法与快照缝合的高位 offset 帧，回退常规节流 invalidate。
      this.taskProgress.noteActivityInvalidate(sessionId);
      return;
    }
    const offset = buf.emittedLen;
    buf.emittedLen += append.length;
    const payload = { sessionId, turnId: buf.turnId, append, offset };
    const meta = this.metaOf(sessionId);
    if (meta && isRemoteEventVisible(meta)) {
      this.push('session.stream', payload);
    } else if (this.laneStreams.hasSubscribers(sessionId)) {
      this.pushToLaneSubscribers(sessionId, 'session.stream', payload);
    }
  }

  private noteThinkingDelta(sessionId: string, turnId: number, text: string, messageId?: string): void {
    if (!text) return;
    let buf = this.thinkingBuffers.get(sessionId);
    const msgIdChanged = Boolean(messageId && buf?.lastMessageId && buf.lastMessageId !== messageId);
    if (!buf || buf.turnId !== turnId || !buf.active || msgIdChanged) {
      if (buf && buf.chunks.length > 0) this.flushThinking(sessionId, buf, true);
      if (buf?.timer) clearTimeout(buf.timer);
      buf = {
        turnId,
        chunks: [],
        accumulated: '',
        emittedLen: 0,
        pendingReset: true,
        active: true,
        ...(messageId ? { lastMessageId: messageId } : {}),
        timer: undefined,
      };
      this.thinkingBuffers.set(sessionId, buf);
    } else if (messageId) {
      buf.lastMessageId = messageId;
    }
    buf.chunks.push(text);
    if (!buf.overflowed) {
      if (buf.accumulated.length + text.length <= MAX_STREAM_ACCUMULATED_CHARS) buf.accumulated += text;
      else buf.overflowed = true;
    }
    buf.timer ??= setTimeout(() => {
      const cur = this.thinkingBuffers.get(sessionId);
      if (cur === buf && cur.chunks.length > 0) this.flushThinking(sessionId, cur);
    }, STREAM_FLUSH_MS);
    if (buf.timer.unref) buf.timer.unref();
  }

  private closeThinkingSegment(sessionId: string, turnId: number): void {
    const buf = this.thinkingBuffers.get(sessionId);
    if (!buf || buf.turnId > turnId || !buf.active) return;
    if (buf.chunks.length > 0) {
      this.flushThinking(sessionId, buf, true);
    } else if (buf.emittedLen > 0 && !buf.overflowed) {
      // 显式发空尾收口帧（ended=true），防止工具行先于正文到达时手机端合成幽灵思考块。
      this.emitThinkingFrame(sessionId, {
        sessionId,
        turnId: buf.turnId,
        append: '',
        offset: buf.emittedLen,
        ended: true,
        ...(buf.messageId ? { messageId: buf.messageId } : {}),
      });
    }
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = undefined;
    buf.active = false;
  }

  private handleThinkingPromote(sessionId: string, turnId: number): void {
    this.closeThinkingSegment(sessionId, turnId);
    // thinking.promote 不经 text.delta 直接改写落盘消息：清掉旧正文流缓冲，由 invalidate 拉取权威基线。
    const sb = this.streamBuffers.get(sessionId);
    if (sb && sb.turnId <= turnId) {
      clearTimeout(sb.timer);
      this.streamBuffers.delete(sessionId);
    }
    this.pushSessionInvalidate(sessionId);
  }

  private emitThinkingFrame(sessionId: string, payload: RemoteEventMap['session.thinking']): void {
    const meta = this.metaOf(sessionId);
    if (meta && isRemoteEventVisible(meta)) {
      this.push('session.thinking', payload);
    } else if (this.laneStreams.hasSubscribers(sessionId)) {
      this.pushToLaneSubscribers(sessionId, 'session.thinking', payload);
    }
  }

  private flushThinking(sessionId: string, buf: ThinkingBuffer, ended = false): void {
    const append = buf.chunks.join('');
    buf.chunks = [];
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = undefined;
    if (!append) return;
    if (buf.overflowed) {
      this.taskProgress.noteActivityInvalidate(sessionId);
      return;
    }
    const meta = this.metaOf(sessionId);
    buf.messageId ??= findTrailingThinkingMessageId(this.scopedSessionMessages(sessionId, meta), buf.turnId);
    const offset = buf.emittedLen;
    const reset = buf.pendingReset;
    buf.pendingReset = false;
    buf.emittedLen += append.length;
    this.emitThinkingFrame(sessionId, {
      sessionId,
      turnId: buf.turnId,
      append,
      offset,
      ...(reset ? { reset: true } : {}),
      ...(ended ? { ended: true } : {}),
      ...(buf.messageId ? { messageId: buf.messageId } : {}),
    });
  }

  // ------------------------------------------------- activity invalidate
  // 执行过程可见性（tool.upsert / plan.update / thinking.delta）：按会话节流推
  // session.invalidate，手机端收到后拉最新消息（工具行、计划卡、思考卡）。

  /** 同会话两次 invalidate 的最小间隔与子代理增量合批（实现见 taskProgressCoalescer.ts）。 */
  private readonly taskProgress = new TaskProgressCoalescer({
    pushInvalidate: (sessionId) => this.pushSessionInvalidate(sessionId),
    pushTaskProgress: (p) => {
      const meta = this.metaOf(p.sessionId);
      if (meta && isRemoteEventVisible(meta)) {
        this.push('session.taskProgress', p);
      } else if (this.laneStreams.hasSubscribers(p.sessionId)) {
        this.pushToLaneSubscribers(p.sessionId, 'session.taskProgress', p);
      }
    },
    getSessionMessages: (sessionId) => this.deps.sessions.getMessages?.(sessionId),
  });

  /** 通知移动端对应会话的投影/摘要已变更（XAgent 状态/进度变化触发）。 */
  markSessionUpdated(sessionId: string): void {
    this.markUpdated(sessionId);
  }

  private markUpdated(sessionId: string): void {
    this.updatedPending.add(sessionId);
    if (!this.updatedTimer) {
      this.updatedTimer = setTimeout(() => {
        this.updatedTimer = undefined;
        const ids = [...this.updatedPending];
        this.updatedPending.clear();
        for (const id of ids) {
          const meta = this.metaOf(id);
          if (meta && isRemoteVisible(meta)) this.push('session.updated', toSessionSummary(meta));
        }
      }, UPDATED_FLUSH_MS);
    }
  }

  private scheduleTurnEnded(sessionId: string, turnId: number): void {
    const prev = this.turnEndedTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    this.turnEndedTimers.set(
      sessionId,
      setTimeout(() => {
        this.turnEndedTimers.delete(sessionId);
        const meta = this.metaOf(sessionId);
        if (meta && isRemoteEventVisible(meta)) {
          this.push('session.turnEnded', { sessionId, turnId });
        } else if (this.laneStreams.hasSubscribers(sessionId)) {
          this.pushToLaneSubscribers(sessionId, 'session.turnEnded', { sessionId, turnId });
        }
      }, TURN_ENDED_DELAY_MS),
    );
  }

  // ------------------------------------------------- notifications & metas

  /** NotificationCenter.push 回调：全量列表推送 + 新条目补发手机系统通知
   *  （disabled 零副作用）。question 类系统通知由 approval.new 路径发送，
   *  这里跳过避免同一次「需要确认」收到两条系统通知。 */
  handleNotificationsChanged(items: NotificationCenterItem[]): void {
    if (this.disposed || !this.enabled()) return;
    const nextIds = new Set<string>();
    const fresh: NotificationCenterItem[] = [];
    for (const item of items) {
      nextIds.add(item.id);
      if (!this.knownNotificationIds.has(item.id)) fresh.push(item);
    }
    this.knownNotificationIds = nextIds;
    this.push('notification.updated', { items: items.map(toRemoteNotification) });
    for (const item of fresh) {
      if (item.kind === 'question') continue; // approval.new 已推系统通知
      void this.dispatchNotificationPush(item);
    }
  }

  /** 新通知中心条目 → 手机系统通知（sendToAll 失败只落日志）。 */
  private async dispatchNotificationPush(item: NotificationCenterItem): Promise<void> {
    const payload: WebPushPayload = {
      title: item.title,
      body: item.body,
      url: item.sessionId ? `#session/${item.sessionId}` : '#home',
      tag: item.sessionId ? `notif:${item.kind}:${item.sessionId}` : `notif:${item.kind}`,
    };
    await this.sendWebPushToKnownDevices(payload);
  }

  /** 审批/提问卡 → 手机系统通知（点击进会话，可立即作答/审批）。 */
  private async dispatchApprovalPush(card: PendingApproval): Promise<void> {
    const body = card.body ? `${card.title} — ${card.body}`.slice(0, 180) : card.title;
    const payload: WebPushPayload = {
      title: card.isQuestion
        ? L('CyberSlots 需要你的回答', 'CyberSlots needs your response')
        : L('CyberSlots 需要审批', 'CyberSlots requires approval'),
      body,
      url: `#session/${card.sessionId}`,
      tag: `approval:${card.requestId}`,
    };
    await this.sendWebPushToKnownDevices(payload);
  }

  /** Web Push 与 relay 连接状态解耦：relay 暂时掉线时手机系统通知仍可送达。 */
  private async sendWebPushToKnownDevices(payload: WebPushPayload): Promise<void> {
    if (this.disposed || !this.enabled()) return;
    if (!this.webPush.hasSubscriptions()) return;
    const devices = new Set(this.registry.list().map((d) => d.deviceId));
    this.webPush.pruneToDevices(devices);
    await this.webPush.sendToAll(payload, devices);
  }

  /** 渲染层队列快照推送（remote:queue-sync IPC）：更新镜像并广播 session.queued
   *  —— 桌面派发/删除/编辑/拖拽/steer 确认全部实时到达手机。disabled 时既不推
   *  也不缓存（手机本就收不到）。 */
  handleQueuesSync(entries: Array<{ sessionId: string; items: RemoteQueuedItem[] }>): void {
    handleQueuesSyncImpl(
      {
        isInactive: () => this.disposed || !this.enabled(),
        queueMirror: this.queueMirror,
        push: (method, params) => this.push(method, params),
      },
      entries,
    );
  }

  /** session.getQueued 拉取：最近一次推送的快照（渲染层启动恢复后全量推过一次）。 */
  getQueuedSnapshot(sessionId: string): RemoteQueuedItem[] {
    return this.queueMirror.get(sessionId) ?? [];
  }

  /** 渲染层队列项派发消费通知（remote:queue-consumed IPC）：广播 session.queueConsumed
   *  —— 仅 dispatchNextQueued 消费时发出（手动删除/编辑出队不发），手机端据此把消失
   *  的队列行桥接成消息流 pending 气泡。disabled 时既不推也不缓存（手机本就收不到）。 */
  handleQueueConsumed(entry: { sessionId: string; item: RemoteQueueConsumedItem }): void {
    handleQueueConsumedImpl(
      {
        isInactive: () => this.disposed || !this.enabled(),
        queueMirror: this.queueMirror,
        push: (method, params) => this.push(method, params),
      },
      entry,
    );
  }

  /** onMetasChanged 订阅入口：防抖后推 listChanged 并对账 tracker/缓存。 */
  scheduleListChanged(): void {
    if (this.disposed || !this.enabled()) return;
    if (this.listChangedTimer) return;
    this.listChangedTimer = setTimeout(() => {
      this.listChangedTimer = undefined;
      reconcileAndPushListChangedImpl({
        sessions: this.deps.sessions,
        notifications: this.deps.notifications,
        tracker: this.tracker,
        runtimeCache: this.runtimeCache,
        queueMirror: this.queueMirror,
        terminal: this.deps.terminal,
        attachedTerminals: this.attachedTerminals,
        getLastListSignature: () => this.lastListSignature,
        setLastListSignature: (sig) => { this.lastListSignature = sig; },
        invalidateRuntime: (id) => this.invalidateRuntime(id),
        forgetSessionCursors: (id) => this.forgetSessionCursors(id),
        reconcileScreencast: () => this.hub.reconcileSessions(),
        push: (method, params) => this.push(method, params),
      });
    }, LIST_CHANGED_DEBOUNCE_MS);
  }

  // ---------------------------------------------------------------- status

  statusView(): RemoteStatusView {
    const cfg = this.settings();
    const legs = [...this.legs.values()];
    const connected = legs.some((l) => l.connected);
    const defaultLan: LanRelayView = { enabled: false, running: false, url: null };
    const defaultTailscale: TailscaleRelayView = { enabled: false, running: false, state: 'disabled', url: null, pwaUrl: null };
    const lanRelay = (this.providers.get('lan')?.statusView?.() as LanRelayView | undefined) ?? defaultLan;
    const tailscaleRelay =
      (this.providers.get('tailscale')?.statusView?.() as TailscaleRelayView | undefined) ?? defaultTailscale;
    const relayProviders: RemoteRelayProviderView[] = [];
    for (const provider of this.orderedProviders()) {
      try {
        const summary = provider.statusSummary?.();
        if (summary) relayProviders.push({ ...summary, id: provider.id, kind: provider.kind });
      } catch (err) {
        this.reportProviderError(provider, err);
        relayProviders.push({
          id: provider.id,
          kind: provider.kind,
          enabled: isRemoteProviderEnabled(this.deps.settings.get().remote, provider.id),
          running: false,
          state: 'error',
          url: null,
          error: err instanceof Error ? err.message : String(err),
          capabilities: { retry: true },
        });
      }
    }
    return {
      enabled: cfg.enabled,
      connected,
      relayUrl: cfg.relayUrl,
      relayExtraUrls: cfg.relayExtraUrls,
      relays: legs.map((l) => {
        const meta = this.legMeta.get(l.url);
        return {
          url: l.url,
          ...(meta ? { kind: meta.kind } : {}),
          ...(meta?.label ? { label: meta.label } : {}),
          connected: l.connected,
          reconnectAttempt: l.connected ? 0 : l.reconnectAttempt,
          ...(l.lastError ? { lastError: l.lastError } : {}),
        };
      }),
      hostId: cfg.hostId,
      hostSecretPresent: !!cfg.hostSecretEncrypted,
      lanRelay,
      tailscaleRelay,
      relayProviders,
      canGeneratePairing: this.hasPairingRelay(),
      devices: this.registry.list(),
      deviceTrustHours: cfg.deviceTrustHours,
      mobileTheme: cfg.mobileTheme ?? 'dark',
      mobileLanguage: cfg.mobileLanguage ?? 'zh',
      lastError: legs.map((l) => l.lastError).find((e) => !!e),
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      reconnectAttempt: connected ? 0 : legs.reduce((m, l) => Math.max(m, l.reconnectAttempt), 0),
      safeStorageAvailable: isSecretStorageAvailable(),
      screencastInput: this.inputUnlock.view(),
    };
  }

  /** renderer 状态推送（remote:status-changed）。 */
  pushStatus(): void {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
    win.webContents.send(IPC.remoteStatusChanged, this.statusView());
  }

  /** 引擎可用性查询（engine.listAvailable 数据源；10s 本地缓存）。 */
  async listEngines(force: boolean): Promise<EngineInfo[]> {
    return this.rpc.engineList(force);
  }
}

// ------------------------------------------------------------------ helpers

function toRemoteNotification(n: NotificationCenterItem): RemoteNotificationItem {
  return {
    id: n.id,
    sessionId: n.sessionId,
    kind: n.kind,
    title: n.title,
    body: n.body,
    createdAt: n.createdAt,
    read: n.read,
    requestId: n.requestId,
  };
}
