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

import { planModeSupported, type AppSettings, type EngineEventEnvelope, type EngineId, type NotificationCenterItem, type PartialEngineMap, type SessionMeta } from '@shared/types';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { subagentCapability } from '@shared/subagentCapabilities';
import { hiddenModelSlugs } from '@shared/modelCatalog';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import {
  MainEnvelopeSequencer,
  advanceEnvelopeCursor,
  envelopeCursorKey,
  isSequenceStale,
  type EnvelopeCursor,
} from '@shared/envelopeSequence';
import {
  applyRuntimeFoldPatch,
  foldSessionRuntime,
  type SessionRuntimeFoldState,
} from '@shared/sessionRuntimeFold';
import {
  projectRemoteBackgroundTasks,
  selectRuntimeView,
  type EffortFallback,
} from '@shared/sessionRuntimeSelect';
import { SUBAGENT_APPLY_EVENT, normalizeSubagentApplyStatus } from '@shared/subagentApply';
import {
  REMOTE_PROTOCOL_VERSION,
  isRemoteEventVisible,
  isRemoteVisible,
  sanitizeDeviceTrustHours,
  type EngineInfo,
  type PendingApproval,
  type RelayEnvelope,
  type RemoteNotificationItem,
  type RemoteQueueConsumedItem,
  type RemoteQueuedItem,
  type RemoteScreencastFrame,
  type RemoteStatusView,
  type SessionRuntimeView,
  type WebPushPayload,
} from '@shared/remote';
import { encodeScreencastBinary, screencastHeaderFromFrame } from '@shared/screencastBinary';
import { IPC } from '@shared/ipc';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { RaceManager } from '../race/RaceManager';
import type { SkillService } from '../extension/skillService';
import { xagentRuntimeFields, type XAgentRemotePort } from './xagentRpc';
import { getDeviceMonitor } from '../system/deviceMonitor';

export { projectRemoteBackgroundTasks };
import { log } from '../log/logger';
import { decryptSecret, isSecretStorageAvailable } from './secretStore';
import { ingestIsolatedBatch, projectEnvelopeResync, projectSessionOrderingEvent } from './sessionOrderingProjection';
import { DeviceRegistry, RemoteError, tokenFingerprint } from './deviceRegistry';
import { DeviceTransferManager } from './deviceTransfer';
import { PairingManager } from './pairingManager';
import { RelayLeg, type RelayLegCallbacks } from './relayLeg';
import type { LanRelayService } from './lanRelay';
import { ApprovalTracker } from './approvalTracker';
import { toSessionSummary, pickQueueAttachmentFields, pickQueueSelectionFields } from './settingsProjection';
import { readRemoteBackgroundCounts, readRemoteRuntimeSnapshot } from './sessionRuntimeMirror';
import { applySettingsChangedProjection, sanitizeIncrementalWirePatch, wireClearField } from './RemoteProjectionSubscriber';
import { RpcHandler, MAX_SEND_TEXT_CHARS, REMOTE_TERMINAL_PREFIX, type RpcCtx } from './rpcHandler';
import { WebPushService } from './webPushService';
import type { DirectUsageRecorder } from '../usage/directUsage';
import type { TerminalService } from '../terminal/TerminalService';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import { InputUnlockManager } from './inputUnlock';
import { ScreencastHub } from './screencastHub';
import { TaskProgressCoalescer } from './taskProgressCoalescer';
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
/** 慢调用告警阈值（ms）：超过它就在 `rpc ok` 之外**再**打一条 `rpc slow`（warn），
 *  并带上 handler 经 ctx.diag 报的成因（阶段耗时/规模）。
 *  为什么需要：`rpc ok.ms` 只说「多慢」，不说「为什么慢」——线上排查时 7.8s 的
 *  worktree.pendingSummary 到底是几个 worktree、几个 git 进程、卡在哪一阶段，
 *  全靠人肉反推。1s 是「用户能感觉到卡」的量级，低于它的调用不刷屏。 */
const SLOW_RPC_WARN_MS = 1_000;
/** 流式快照节流：text.delta 攒批后以 append 增量推手机（实时回显）。
 *  300ms 一批（~3.3 帧/s，个人 relay 带宽仍无压力）——手机端有 drip 平滑层
 *  （mobile/src/hooks/useDripText.ts）按 40ms 节拍匀速释放，攒批越短批次间
 *  的空窗越小，观感越接近连续打字。 */
const STREAM_FLUSH_MS = 300;
/** 远程终端输出攒批：PTY 输出是高频小 chunk，逐条推会打穿 per-conn 限速；
 *  150ms 窗口合并成一条 terminal.data（人眼感知仍近实时）。 */
const TERMINAL_FLUSH_MS = 150;

/** 流式回显缓冲：turnId 换代清零；sawDivider = 自上次 text 增量后出现过
 *  段边界事件（thinking.delta / 新工具行 / 审批卡），下批 text 前补 \n\n。 */
interface StreamBuffer {
  turnId: number;
  chunks: string[];
  sawDivider: boolean;
  /** 本回合是否产出过正文：段边界只在该标记为真时才生效（回合开头的事件不预留分隔）。 */
  produced: boolean;
  /** 本回合已见 toolCallId：tool.upsert 就地刷新（同 id）不切段，新 id 才切。 */
  toolIds: Set<string>;
  timer?: NodeJS.Timeout;
}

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

  /** 多归腿表：key = relay URL；每条腿一条出站连接（生命周期/重连自理，relayLeg.ts）。 */
  private legs = new Map<string, RelayLeg>();
  private legSeq = 0;
  /** 内置局域网中继（initRemoteService 组装后注入；关停/IP 变化经 onStateChange 回调 syncLegs）。 */
  private lanRelay?: LanRelayService;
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

  /** 远程终端输出攒批（PTY key → 待冲刷 chunk 串 + 路由信息）。断线期入栈即丢
   *  （ingest 入口查 connected），重连后手机端重新 open/attach 拿 replay 兜底。 */
  private terminalBuffers = new Map<string, { sessionId: string; terminalId?: string; chunks: string[]; timer?: NodeJS.Timeout }>();
  /** 手机端附着的桌面终端（PTY key → sessionId）：附着期间的输出才转发手机，
   *  不附着零带宽零泄露。只读由 rpcHandler 结构性保证（input 只映射 remote: key）。 */
  private attachedTerminals = new Map<string, string>();
  /** CronService.onChanged 订阅的取消函数（dispose 摘除）。 */
  private cronChangedUnsubscribe: (() => void) | undefined;
  /** CronService.onRunsChanged 订阅的取消函数（dispose 摘除）。 */
  private cronRunsChangedUnsubscribe: (() => void) | undefined;
  /** SettingsStore.onChanged 订阅的取消函数（独立构造未挂 DomainEventBus 时使用，dispose 摘除）。 */
  private settingsChangedUnsubscribe: (() => void) | undefined;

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
    this.pairing = new PairingManager(this.registry, () => ({
      relayUrl: this.settings().relayUrl,
      hostId: this.settings().hostId,
      relays: this.advertisedRelayUrls(),
    }));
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
    this.syncLegs();
  }

  private enabled(): boolean {
    const r = this.deps.settings.get().remote;
    return !!r?.enabled && !!r.hostSecretEncrypted && isSecretStorageAvailable();
  }

  private settings(): NonNullable<ReturnType<SettingsStore['get']>['remote']> & { relayExtraUrls: string[] } {
    const r = this.deps.settings.get().remote;
    return {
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

  /** 生效中继列表（桌面腿）= 主地址 + 内置局域网中继（环回，运行中才有）+ 额外地址；
   *  去重、剔空；主地址永远第一。 */
  private effectiveRelayUrls(): string[] {
    const cfg = this.settings();
    const lanUrl = this.lanRelay?.activeUrl();
    return [...new Set([cfg.relayUrl, ...(lanUrl ? [lanUrl] : []), ...cfg.relayExtraUrls].filter((u) => !!u))];
  }

  /** 手机端候选列表（配对码 / auth 响应）：主地址 + 本机中继的全部 LAN 地址 + 额外地址。
   *  与桌面腿列表分开 —— 环回地址对手机无意义，手机要用 LAN IP。 */
  private advertisedRelayUrls(): string[] {
    const cfg = this.settings();
    const lanUrls = this.lanRelay?.phoneUrls() ?? [];
    return [...new Set([cfg.relayUrl, ...lanUrls, ...cfg.relayExtraUrls].filter((u) => !!u))];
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
    // 内置局域网中继的自签证书逐腿注入（其余腿走默认证书库）。
    resolveCa: (url) => this.lanRelay?.caFor(url),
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
   *  手机端不再被全场踢下线重认证。public：LanRelayService 状态变化时回调对齐。 */
  syncLegs(): void {
    const cfg = this.settings();
    const enabled = this.enabled();
    const fp = `${enabled}|${cfg.hostId}|${cfg.hostSecretEncrypted}`;
    const restartAll = fp !== this.credsFingerprint;
    this.credsFingerprint = fp;
    const urls = enabled ? this.effectiveRelayUrls() : [];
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

  /** 设置变更后调用：按新配置对账腿集合（syncLegs 内含增删/重建与 pushStatus）；
   *  无关设置变更保活既有连接，禁用时全腿拆除并清空全部状态。 */
  updateConfig(): void {
    // 通知中心全量对账：禁用期间积压的旧通知不补发系统通知。
    this.knownNotificationIds = new Set(this.deps.notifications.list?.().map((i) => i.id) ?? []);
    this.runtimeCache.clear();
    this.runtimeCacheEngine.clear();
    this.runtimePushedJson.clear();
    this.envelopeCursors.clear();
    this.runtimePushSequencer.bumpEpoch();
    for (const t of this.turnEndedTimers.values()) clearTimeout(t);
    this.turnEndedTimers.clear();
    this.taskProgress.resetTimers();
    if (!this.enabled()) this.tracker.reconcile([]);
    if (!this.enabled()) {
      // 远程停用 = 信任域整体关闭：观测流全停、全部口令放行即时作废。
      this.hub.stopAll();
      this.inputUnlock.clearAll('remote disabled');
    }
    this.lanRelay?.sync(); // 内置局域网中继按开关对账（异步就绪后 onStateChange → syncLegs）
    this.syncLegs();
  }

  /** initRemoteService 组装后注入内置局域网中继（可选）。 */
  setLanRelay(lanRelay: LanRelayService): void {
    this.lanRelay = lanRelay;
  }

  /** 导出内置局域网中继的手机端安装证书；未启用/未生成时抛错。 */
  exportLanCert(): string {
    if (!this.lanRelay) throw new Error('lan relay unavailable');
    return this.lanRelay.exportCertPem();
  }

  dispose(): void {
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
    this.offDeviceMetrics?.();
    this.offDeviceMetrics = undefined;
    this.attachedTerminals.clear();
    this.lanRelay?.dispose();
    for (const leg of this.legs.values()) leg.dispose();
    this.legs.clear();
    powerMonitor.off('resume', this.onPowerWake);
    powerMonitor.off('unlock-screen', this.onPowerWake);
    for (const buf of this.streamBuffers.values()) clearTimeout(buf.timer);
    this.streamBuffers.clear();
    this.taskProgress.dispose();
    this.clearConns();
    if (this.eventTimer) clearTimeout(this.eventTimer);
    if (this.updatedTimer) clearTimeout(this.updatedTimer);
    if (this.listChangedTimer) clearTimeout(this.listChangedTimer);
    for (const t of this.turnEndedTimers.values()) clearTimeout(t);
    this.turnEndedTimers.clear();
    this.eventQueue = [];
    log.info(SCOPE, 'disposed');
  }

  // ------------------------------------------------------------ conn state

  private clearConns(): void {
    for (const conn of this.conns.values()) {
      if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    }
    this.conns.clear();
    this.clearTerminalBuffers();
  }

  /** 清某条腿的全部 conn（腿断开/拆除时调用）；攒批终端输出一并丢弃（不积压）。 */
  private clearConnsForLeg(leg: RelayLeg): void {
    for (const [key, conn] of [...this.conns]) {
      if (conn.leg === leg) {
        if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
        this.conns.delete(key);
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
    void this.handleClientRpc(`${leg.tag}:${frame.conn}`, rpcFrame);
  }

  private handleRelayControl(leg: RelayLeg, method: string | undefined, params: unknown): void {
    const p = (params ?? {}) as { role?: string; conn?: string; clients?: unknown };
    if (method === 'relay.peerConnected') {
      if (p.role === 'client' && typeof p.conn === 'string') {
        this.ensureConn(leg, p.conn);
        log.info(SCOPE, 'client connected', { leg: leg.tag, conn: p.conn });
      }
      return;
    }
    if (method === 'relay.peerSnapshot') {
      // host 上线/重连后下发现存 client 列表：重建 conn 表与未认证定时器
      //（已存在且已 auth 的状态保留）。
      if (Array.isArray(p.clients)) {
        for (const c of p.clients) {
          if (typeof c === 'string') this.ensureConn(leg, c);
        }
        log.info(SCOPE, 'peer snapshot applied', { leg: leg.tag, count: p.clients.length });
      }
      return;
    }
    if (method === 'relay.peerGone') {
      if (p.role === 'client' && typeof p.conn === 'string') {
        const key = `${leg.tag}:${p.conn}`;
        const conn = this.conns.get(key);
        if (conn?.unauthTimer) clearTimeout(conn.unauthTimer);
        this.conns.delete(key);
        this.hub.detachConn(key);
        log.info(SCOPE, 'client gone', { leg: leg.tag, conn: p.conn });
      }
      return;
    }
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
    if (!this.consumeRate(conn)) {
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
    const ctx: RpcCtx = { connId, deviceId: conn.deviceId!, deviceName: conn.deviceName };
    try {
      const result = await this.rpc.handle(method, params, ctx);
      // null 是合法结果（如 session.undoPreview 无快照时返回 null），必须原样下发；
      // 仅 undefined（void 方法）补空对象，保证响应帧始终带 result 字段。
      // 历史 bug：result ?? {} 把 null 改成 {}，手机端 UndoSheet 读 preview.files.length 直接崩到错误边界。
      this.respond(connId, id, result === undefined ? {} : result);
      const ms = Date.now() - started;
      log.info(SCOPE, 'rpc ok', { method, ms, conn: connId });
      // 慢调用单独留痕（含成因）：`rpc ok` 的行结构与既有分析口径不变，这条是增量。
      if (ms >= SLOW_RPC_WARN_MS) {
        log.warn(SCOPE, 'rpc slow', { method, ms, conn: connId, ...(ctx.diag ?? {}) });
      }
    } catch (err) {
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
    });
    const latestMetrics = getDeviceMonitor().getLatestMetrics();
    if (latestMetrics) {
      this.pushTo(conn.connId, 'device.metrics', latestMetrics);
    }
  }

  // ------------------------------------------------------------- responses

  /** 应答/事件帧都经 conn 所属腿单播（frame.conn 用 relay 视角的原始 connId）。 */
  private respond(connId: string, id: number, result: unknown): void {
    const conn = this.conns.get(connId);
    if (!conn?.leg || conn.rawConnId === undefined) return;
    conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc: { jsonrpc: '2.0', id, result } });
  }

  private respondError(connId: string, id: number, code: number, message: string, data?: unknown): void {
    const conn = this.conns.get(connId);
    if (!conn?.leg || conn.rawConnId === undefined) return;
    conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc: { jsonrpc: '2.0', id, error: { code, message, data } } });
  }

  /** 广播事件：仅发 authed conn，逐 conn 经其所属腿单播 —— 不用 relay 的
   *  conn=undefined 广播（那会把业务事件漏给未认证 conn、且随在线 conn 数重复
   *  送达；多归下各腿 client 也需各自精确送达）。 */
  push(method: string, params: unknown): void {
    const payload = sanitizeIncrementalWirePatch(method, params);
    for (const conn of this.conns.values()) {
      if (!conn.authed || !conn.leg || conn.rawConnId === undefined) continue;
      conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc: { jsonrpc: '2.0', method, params: payload } });
    }
  }

  /** 单播事件：仅当目标 conn 已认证。 */
  pushTo(connId: string, method: string, params: unknown): void {
    const conn = this.conns.get(connId);
    if (!conn?.authed || !conn.leg || conn.rawConnId === undefined) return;
    const payload = sanitizeIncrementalWirePatch(method, params);
    conn.leg.sendRaw({ v: 1, conn: conn.rawConnId, rpc: { jsonrpc: '2.0', method, params: payload } });
  }

  /** 画面帧二进制单播（去 base64 税）：仅声明 binary 能力的订阅 conn 走此路
   *  （hub 按订阅协商分流）；header.conn 填 relay 视角原始 connId 供 relay 路由。 */
  private pushScreencastBinary(connId: string, frame: RemoteScreencastFrame, jpeg: Buffer): void {
    const conn = this.conns.get(connId);
    if (!conn?.authed || !conn.leg || conn.rawConnId === undefined) return;
    conn.leg.sendBinary(encodeScreencastBinary(screencastHeaderFromFrame(frame, conn.rawConnId), jpeg));
  }

  // -------------------------------------------------------- terminal tap

  /** TerminalService 输出 tap：转发「手机自己的远程终端（remote: 前缀 key）+
   *  已附着的桌面终端」两类源，150ms 攒批广播 terminal.data。事件载荷带
   *  sessionId（+ 桌面源带 terminalId），remote: 前缀是服务端内部约定不外泄。 */
  private ingestTerminalData(id: string, data: string): void {
    if (this.disposed || !this.enabled() || !this.anyConnected()) return;
    let sessionId: string;
    let terminalId: string | undefined;
    if (id.startsWith(REMOTE_TERMINAL_PREFIX)) {
      sessionId = id.slice(REMOTE_TERMINAL_PREFIX.length);
    } else {
      const attached = this.attachedTerminals.get(id);
      if (!attached) return; // 未附着的桌面 tab 不转发
      sessionId = attached;
      terminalId = id;
    }
    let buf = this.terminalBuffers.get(id);
    if (!buf) {
      buf = { sessionId, ...(terminalId ? { terminalId } : {}), chunks: [] };
      this.terminalBuffers.set(id, buf);
    }
    buf.chunks.push(data);
    if (buf.timer) return;
    buf.timer = setTimeout(() => {
      const cur = this.terminalBuffers.get(id);
      if (!cur) return;
      this.terminalBuffers.delete(id);
      if (cur.chunks.length > 0) {
        this.push('terminal.data', {
          sessionId: cur.sessionId,
          ...(cur.terminalId ? { terminalId: cur.terminalId } : {}),
          data: cur.chunks.join(''),
        });
      }
    }, TERMINAL_FLUSH_MS);
  }

  /** 清全部终端攒批（断线/禁用/销毁调用）：断线期输出直接丢，不积压。 */
  private clearTerminalBuffers(): void {
    for (const buf of this.terminalBuffers.values()) {
      if (buf.timer) clearTimeout(buf.timer);
    }
    this.terminalBuffers.clear();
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
    const cursorKey = envelopeCursorKey(env.sessionId, env.lane ?? 'session');
    if (isSequenceStale(this.envelopeCursors.get(cursorKey), env.producerEpoch, env.seq)) return;
    const ev = env.event;
    const meta = this.metaOf(env.sessionId);
    if (env.resync) {
      projectEnvelopeResync(meta, env, { invalidateRuntime: (id) => this.invalidateRuntime(id), markUpdated: (id) => this.markUpdated(id), invalidate: (id) => this.push('session.invalidate', { sessionId: id }) });
      advanceEnvelopeCursor(this.envelopeCursors, cursorKey, env.producerEpoch, env.seq);
      return;
    }
    if (meta) {
      if (ev.type === 'session.meta' && typeof ev.patch.engine === 'string') {
        this.invalidateRuntime(meta.id);
      } else if (env.runtimePatch) {
        const rt = this.runtimeFor(meta);
        this.runtimeCache.set(meta.id, applyRuntimeFoldPatch(rt, env.runtimePatch));
      } else {
        const cachedEngine = this.runtimeCacheEngine.get(meta.id);
        const cur = cachedEngine !== undefined && cachedEngine !== meta.engine
          ? {}
          : (this.runtimeCache.get(meta.id) ?? {});
        const folded = foldSessionRuntime(cur, ev, {
          planModeAllowed: planModeSupported(meta.engine, meta.agentPreset),
        });
        if (folded.changed) {
          this.runtimeCache.set(meta.id, folded.state);
          this.runtimeCacheEngine.set(meta.id, meta.engine);
        }
      }
    }
    switch (ev.type) {
      case 'models.update':
        if (meta) this.pushRuntime(meta);
        break;
      case 'thinking.update':
        if (meta) this.pushRuntime(meta);
        break;
      case 'modes.update':
        if (meta) {
          // opencode plan_exit 的 planDocument 卡随退出计划模式解除。
          if (ev.planMode === false) {
            const removed = this.tracker.clearPlanDocument(meta.id);
            if (removed) {
              this.deps.notifications.markReadForRequest(removed.sessionId, removed.requestId);
              this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
            }
          }
          this.pushRuntime(meta);
        }
        break;
      case 'background.status':
      case 'background.tasks':
      case 'session.shadowRefusal':
      case 'tower.snapshot':
      case 'tower.members':
        // 这些事件不写消息文件签名：需 markUpdated 驱动手机端摘要跟进 + pushRuntime 更新 runtime 投影。
        if (meta) {
          this.markUpdated(meta.id);
          this.pushRuntime(meta);
        }
        break;
      case 'goal.update':
      case 'tower.update':
        if (meta) this.pushRuntime(meta);
        break;
      case 'session.meta': {
        if (!meta) break;
        // **任何** meta 补丁都补一次会话投影：unread/interrupted/title/pinned/locked/cronRail 等。
        this.markUpdated(meta.id);
        const engineChanged = typeof ev.patch.engine === 'string';
        if (engineChanged) this.markUpdated(meta.id);
        const keys = ['modelId', 'effort', 'capabilities', 'kimiChannel'] as const;
        if (engineChanged || keys.some((k) => k in ev.patch)) {
          this.pushRuntime(meta);
        }
        break;
      }
      case 'turn.ended': {
        // 清掉本回合残留审批并补发 resolved（正常应答路径已移除的不会重复推）。
        for (const removed of this.tracker.clearSession(env.sessionId)) {
          this.deps.notifications.markReadForRequest(removed.sessionId, removed.requestId);
          this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
        }
        // 冲刷流式尾巴并结束该会话的实时回显（整页 refetch 收口最终态）。
        const sb = this.streamBuffers.get(env.sessionId);
        if (sb) {
          if (sb.chunks.length > 0) this.flushStream(env.sessionId, sb);
          clearTimeout(sb.timer);
          this.streamBuffers.delete(env.sessionId);
        }
        // 收口在途 activity invalidate：turnEnded 已带全量 refetch，不再叠加。
        this.taskProgress.onTurnEnded(env.sessionId);
        this.markUpdated(env.sessionId);
        // 本轮计时收表（SessionManager 在 turn.ended 已 clear）→ 重推 runtime，
        // 手机端胶囊即刻消失，不留「已收表但界面还在走表」的窗口。
        if (meta) this.pushRuntime(meta);
        this.scheduleTurnEnded(env.sessionId, ev.turnId);
        break;
      }
      case 'turn.started':
        this.markUpdated(env.sessionId);
        break;
      case 'session.status':
        // 计时开表/收表点（SessionManager 的同一对分支）→ 重推 runtime 让手机端
        // 立即拿到新的 turnElapsedMs（undefined 也推：undefined 本身就是「收表」）。
        if (meta) this.pushRuntime(meta);
        this.markUpdated(env.sessionId);
        break;
      case 'error':
        this.markUpdated(env.sessionId);
        break;
      case 'turn.retry.scheduled':
      case 'turn.retry.started':
      case 'turn.retry.exhausted':
      case 'turn.retry.recovered':
      case 'turn.retry.cancelled':
        if (!meta) break;
        this.pushRuntime(meta);
        this.markUpdated(env.sessionId);
        break;
      case 'permission.request': {
        // 审批/提问卡打断正文流：应答后的续写是新 text 段，先登记段边界。
        this.noteStreamDivider(env.sessionId, ev.turnId);
        const card = this.tracker.add(meta, env);
        if (card) {
          this.push('approval.new', card);
          void this.dispatchApprovalPush(card);
        }
        break;
      }
      case 'permission.resolved': {
        const optionId = Array.isArray(ev.optionId) ? undefined : ev.optionId;
        this.deps.notifications.markReadForRequest(env.sessionId, ev.requestId);
        const removed = this.tracker.remove(env.sessionId, ev.requestId);
        if (removed) this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId, optionId });
        break;
      }
      case 'plan.document': {
        // 仅 opencode plan_exit（携带挂起提问 requestId）需要移动审批卡；
        // codex 原生 Plan item 无 plan_exit 提问 —— 计划经消息投影的 planDoc
        // 卡到达手机端（卡内自带实施入口），跳过审批卡防挂出一张永不可答的评审卡。
        if (!ev.questionRequestId) break;
        const card = this.tracker.addPlanDocument(meta, ev.questionRequestId, ev.text);
        if (card) {
          this.push('approval.new', card);
          void this.dispatchApprovalPush(card);
        }
        break;
      }
      case 'session.dispatching':
        this.push('session.dispatching', { sessionId: env.sessionId, active: ev.active });
        // 本轮计时（手机端顶栏胶囊）随投递在途开表/收表 —— 与 session.status 同样
        // 必须重推 runtime，否则手机端要等下一次无关推送才看到时长开始走。
        if (meta) this.pushRuntime(meta);
        break;
      case 'text.delta':
        // 实时回显：仅可见会话、攒批节流推增量（规格 MVP 曾排除，应用户要求补充）。
        if (meta && isRemoteEventVisible(meta)) this.noteStreamDelta(env.sessionId, ev.turnId, ev.text);
        break;
      case 'thinking.delta':
        // 思考流不单独转发（与正文共用 session.stream 通道会互相污染）；
        // 但要触发一次节流 invalidate，让手机端 refetch 拉到思考卡，执行过程不再长时间静默。
        // 同时思考流是 text 段边界（桌面 foldMessage 同规则收尾上一段）。
        if (meta && isRemoteEventVisible(meta)) {
          this.noteStreamDivider(env.sessionId, ev.turnId);
          this.taskProgress.noteActivityInvalidate(env.sessionId);
        }
        break;
      case 'tool.upsert':
        // 执行过程可见性：工具行 → 节流 invalidate（手机端三段式 refetch 拉最新
        // 消息），并对 task/workflow 卡按 300ms 合并增量推 `session.taskProgress`。
        if (meta && isRemoteEventVisible(meta)) {
          this.noteToolDivider(env.sessionId, ev.turnId, ev.toolCallId);
          this.taskProgress.noteToolUpsert(env, ev.toolCallId);
          this.taskProgress.noteActivityInvalidate(env.sessionId);
        }
        break;
      case 'plan.update':
        if (meta && isRemoteEventVisible(meta)) this.taskProgress.noteActivityInvalidate(env.sessionId);
        break;
      case 'usage.update':
        // 上下文占用（手机端 ContextRing 数据源）：已在 foldSessionRuntime 更新 fold.usage，
        // 这里推送 runtime 视图及独立 usage.update 出口。
        if (meta) {
          this.pushRuntime(meta);
          // 手机端 case 'usage.update' 的独立出口（rpc-wire 门禁曾判「桌面从不 push」）。
          if (isRemoteEventVisible(meta)) {
            this.push('usage.update', { sessionId: meta.id, used: ev.used, size: ev.size, ...this.nextRuntimeSeq(meta.id) });
          }
        }
        break;
      case 'session.noteAppended':
        // 主进程直写磁盘的系统公告（自动切号/合流落账等）：
        // 触发手机端三段式 refetch 拉到新公告，不再只在桌面可见。
        if (meta && isRemoteEventVisible(meta)) this.push('session.invalidate', { sessionId: env.sessionId });
        break;
      case 'session.contextLost':
        // 不推给手机；只清审批残留。
        for (const removed of this.tracker.clearSession(env.sessionId)) {
          this.deps.notifications.markReadForRequest(removed.sessionId, removed.requestId);
          this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
        }
        break;
      default:
        projectSessionOrderingEvent(meta, env, {
          invalidate: (sessionId) => this.push('session.invalidate', { sessionId }),
          dispatchAborted: (params) => this.push('session.dispatchAborted', params),
        });
    }
    advanceEnvelopeCursor(this.envelopeCursors, cursorKey, env.producerEpoch, env.seq);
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
    const stream = this.streamBuffers.get(sessionId);
    if (stream) {
      clearTimeout(stream.timer);
      this.streamBuffers.delete(sessionId);
    }
    this.taskProgress.dropSession(sessionId);
    const turnEnded = this.turnEndedTimers.get(sessionId);
    if (turnEnded) {
      clearTimeout(turnEnded);
      this.turnEndedTimers.delete(sessionId);
    }
    this.updatedPending.delete(sessionId);
    this.markUpdated(sessionId);
  }

  /** 完整视图：统一委托给 `@shared/sessionRuntimeSelect.selectRuntimeView`。 */
  buildRuntimeView(meta: SessionMeta): SessionRuntimeView {
    const cachedEngine = this.runtimeCacheEngine.get(meta.id);
    const fold =
      cachedEngine !== undefined && cachedEngine !== meta.engine
        ? {}
        : (this.runtimeCache.get(meta.id) ?? {});
    return selectRuntimeView(fold, {
      meta,
      snap: readRemoteRuntimeSnapshot(this.deps.sessions, meta.id),
      bgTasksSnap: this.deps.sessions.backgroundTasksSnapshot?.(meta.id) ?? undefined,
      fallbackModels: this.modelFallbacks[meta.engine],
      hiddenSlugs: hiddenModelSlugs(this.deps.settings.get(), meta.engine),
      claudeAliasLabels: usesClaudeModelLabels(meta.engine) ? this.claudeAliasLabels() : undefined,
      catalogLabels: this.modelLabels[meta.engine],
      modelProviders: this.modelProviders[meta.engine],
      modelProviderNames: this.modelProviderNames[meta.engine],
      resolveThinkingFallback: (modelId) =>
        this.thinkingFallbacks.get(`${meta.engine}|${modelId}`) ??
        this.thinkingFallbacks.get(`${meta.engine}|${meta.modelId}`),
      usageFallback: this.deps.sessions.usageSnapshotFor(meta.id),
      subagents: this.buildRemoteSubagents(meta),
      bgCountsFallback: readRemoteBackgroundCounts(this.deps.sessions, meta.id),
      shadowRefusalFallback: this.deps.sessions.shadowRefusalFor(meta.id) ?? undefined,
      towerSnapshotFallback: this.deps.sessions.towerSnapshotFor?.(meta.id) ?? undefined,
      towerRunningFallback: this.deps.sessions.towerRunningFor?.(meta.id),
      turnClock: this.deps.sessions.turnElapsedFor?.(meta.id),
      xagentFields: xagentRuntimeFields(this.deps.xagent, this.deps.settings.get(), meta.id),
    });
  }

  /** 会话子代理投影。capability 从 shared 单点取：hotApply（claude 热下发）与
   *  global 作用域（opencode 只读、去设置页改）都由它派生，手机端不另立规则。
   *  per-role 引擎投影角色行；unified 引擎（kimi）没有逐角色语义，只投影统一
   *  模型的只读真值 —— 与桌面 Composer 的 kimi 卡同构（铺 N 行假角色只会误导）。 */
  private buildRemoteSubagents(meta: SessionMeta): SessionRuntimeView['subagents'] {
    const cap = subagentCapability(meta.engine);
    if (cap?.level === 'unified') {
      const cfg = this.deps.settings.get().kimiSubagentModel;
      return {
        rows: [],
        unified: { model: cfg?.model ?? 'inherit', force: cfg?.force === true },
        // kimi 的生效靠共享 server 换代（非会话挂起），且对话内只读 ——
        // 别让「需挂起后才换角色模型」的静态提示挂到它头上；真实进度走状态行。
        appliesOnSuspend: false,
      };
    }
    if (cap?.level !== 'per-role') return undefined;
    const isGlobal = cap.scope === 'global';
    const stored = this.deps.settings.get().subagentRoles?.[meta.engine] ?? [];
    const rows = mergedSubagentRoles(meta.engine, stored);
    if (rows.length === 0) return undefined;
    const overrides = isGlobal ? {} : (meta.subagentOverrides?.[meta.engine] ?? {});
    return {
      rows: rows.map((r) => {
        const model = overrides[r.slug] ?? r.model;
        return {
          slug: r.slug,
          displayName: r.displayName,
          ...(r.icon ? { icon: r.icon } : {}),
          ...(r.description ? { description: r.description } : {}),
          ...(model && model !== 'inherit' ? { model } : {}),
        };
      }),
      ...(isGlobal ? {} : { overrides }),
      appliesOnSuspend: !cap.hotApply,
    };
  }

  /** 远程发送与桌面 sendPromptTo 同口径的思考档：
   *  会话显式选档优先；未显选时，有可靠默认档（codex/kimi/claude/omp）下发
   *  buildRuntimeView 解析出的 current，opencode/dsh 无默认声明时 current=''
   *  不下发、跟随引擎当前档。 */
  promptEffort(meta: SessionMeta): string | undefined {
    const thinking = this.buildRuntimeView(meta).thinking;
    if (!thinking?.available.length) return undefined;
    const cur = meta.effort;
    if (cur && thinking.available.includes(cur)) return cur;
    const current = thinking.current;
    return current && thinking.available.includes(current) ? current : undefined;
  }

  /** claude 别名槽位 → 配置展示名（同步读 env，不缓存：改配置即时生效）。 */
  private claudeAliasLabels(): Record<string, string> {
    const labels: Record<string, string> = {};
    for (const [alias, mapping] of Object.entries(readClaudeAliasModelMap())) {
      if (mapping.label) labels[alias] = mapping.label;
    }
    return labels;
  }

  /** 引擎目录的模型展示名表（`engine → slug → displayName`）。目录型引擎
   *  （codex/omp/opencode/dsh）的展示名只有目录里有，手机端不持有目录 ——
   *  没有这份投影它只能显示原始 slug（provider 前缀剥掉后的技术 id）。
   *  rpcHandler 目录水合结果落位，buildRuntimeView 是唯一读取方。 */
  private readonly modelLabels: PartialEngineMap<Record<string, string>> = {};

  /** rpcHandler 目录水合结果落位（空表 = 目录确无展示名 → 清掉旧表，
   *  手机端回落原始 slug；拉取失败**不调本方法**，保留旧表防瞬态抖动）。 */
  setModelLabels(engine: EngineId, labels: Record<string, string>): void {
    if (Object.keys(labels).length === 0) delete this.modelLabels[engine];
    else this.modelLabels[engine] = labels;
  }

  /** 引擎目录的模型 provider 表（`engine → 模型 id → provider`）。kimi 的模型 id
   *  可能是 config.toml 的用户别名键（`GLM 5.3` 无 `/`），手机端按 id 前缀分组会
   *  把同一 provider 拆成无组头的中间块 —— 本表是分组的权威面（KAP 目录的
   *  `provider`）。与 labels 同源同生命周期：空表 = 引擎未提供 → 清掉旧表回落
   *  slug 前缀；拉取失败不调本方法，保留旧表防抖。 */
  private readonly modelProviders: PartialEngineMap<Record<string, string>> = {};

  setModelProviders(engine: EngineId, providers: Record<string, string>): void {
    if (Object.keys(providers).length === 0) delete this.modelProviders[engine];
    else this.modelProviders[engine] = providers;
  }

  /** `provider id → 友好名` 表（组头文案；opencode 的 providerName 唯一来源）。 */
  private readonly modelProviderNames: PartialEngineMap<Record<string, string>> = {};

  setModelProviderNames(engine: EngineId, names: Record<string, string>): void {
    if (Object.keys(names).length === 0) delete this.modelProviderNames[engine];
    else this.modelProviderNames[engine] = names;
  }

  /** 引擎模型目录的**暂定兜底**（契约 380：主进程投影，消费端不本地判定）。
   *  只在事件缓存/快照都没有真实 available 列表时启用；空数组 = 清掉旧表。 */
  private readonly modelFallbacks: PartialEngineMap<string[]> = {};

  setModelFallback(engine: EngineId, models: string[]): void {
    if (models.length === 0) delete this.modelFallbacks[engine];
    else this.modelFallbacks[engine] = models;
  }

  /** 引擎目录兜底的思考档位表（`${engine}|${modelId}` → 值域 + 默认档）。 */
  private readonly thinkingFallbacks = new Map<string, EffortFallback>();

  /** rpcHandler 目录水合结果落位（sync 读取方为 buildRuntimeView）。 */
  setThinkingFallback(engine: string, modelId: string, efforts: string[], defaultEffort?: string): void {
    const clean = [...new Set(efforts.filter((e) => e))];
    if (clean.length > 0) {
      this.thinkingFallbacks.set(`${engine}|${modelId}`, {
        efforts: clean,
        defaultEffort: defaultEffort && clean.includes(defaultEffort) ? defaultEffort : undefined,
      });
    }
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

  private noteStreamDelta(sessionId: string, turnId: number, text: string): void {
    if (!text) return;
    // 裸 ``` / ~~~ 碎片也必须进流：落盘侧 foldMessage 原样保留它们，流通道若
    // 丢弃会让手机端 mergeStreamEcho 的前缀对齐永久分叉（段序错位的源头）。
    // 渲染层的空代码块顾虑由 buildStream 围栏过滤 + MdFenceScope 未闭合检测兜底。
    let buf = this.streamBuffers.get(sessionId);
    if (!buf || buf.turnId !== turnId) {
      // 新回合：冲刷上一回合尾巴后换新缓冲（边界状态随缓冲换代清零）。
      if (buf && buf.chunks.length > 0) this.flushStream(sessionId, buf);
      if (buf?.timer) clearTimeout(buf.timer);
      buf = { turnId, chunks: [], sawDivider: false, produced: false, toolIds: new Set(), timer: undefined };
      this.streamBuffers.set(sessionId, buf);
    }
    // 段边界落成 markdown 段落分隔：手机端流式气泡按 \n\n 分段渲染，
    // 同回合多个 text 碎段不再缝成一整块（桌面端 foldMessage 天然分段，无此问题）。
    if (buf.sawDivider) buf.chunks.push('\n\n');
    buf.sawDivider = false;
    buf.chunks.push(text);
    buf.produced = true;
    buf.timer ??= setTimeout(() => {
      const cur = this.streamBuffers.get(sessionId);
      if (cur === buf && cur.chunks.length > 0) this.flushStream(sessionId, cur);
    }, STREAM_FLUSH_MS);
    if (buf.timer.unref) buf.timer.unref();
  }

  /** 段边界登记：text.delta 之间出现过思考流 / 审批卡时，下一批正文前补段落分隔。
   *  判据用 produced（本回合是否产出过正文）而非 chunks 非空 —— 缓冲每 600ms
   *  冲刷一次，思考/工具事件几乎总落在冲刷后的空窗里。缓冲不存在或已换代
   *  （新回合未产出正文）时为无害 no-op。 */
  private noteStreamDivider(sessionId: string, turnId: number): void {
    const buf = this.streamBuffers.get(sessionId);
    if (buf && buf.turnId === turnId && buf.produced) buf.sawDivider = true;
  }

  /** 工具行边界：仅新 toolCallId 切段 —— kimi 等引擎会在正文流式途中对仍在跑的
   *  工具高频推同 id 就地刷新（桌面 foldMessage 同规则不收尾流式段），误切会把
   *  一段正文劈成多段。 */
  private noteToolDivider(sessionId: string, turnId: number, toolCallId: string): void {
    const buf = this.streamBuffers.get(sessionId);
    if (!buf || buf.turnId !== turnId || buf.toolIds.has(toolCallId)) return;
    buf.toolIds.add(toolCallId);
    if (buf.produced) buf.sawDivider = true;
  }

  private flushStream(sessionId: string, buf: StreamBuffer): void {
    const append = buf.chunks.join('');
    buf.chunks = [];
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = undefined;
    if (!append) return;
    this.push('session.stream', { sessionId, turnId: buf.turnId, append });
  }

  // ------------------------------------------------- activity invalidate
  // 执行过程可见性（tool.upsert / plan.update / thinking.delta）：按会话节流推
  // session.invalidate，手机端收到后走既有三段式 refetch 拉最新消息（工具行、
  // 计划卡、思考卡）。间隔取 2.5s：一次 refetch ≈ 1–2 个 RPC，稳态 < 1 req/s，
  // 远低于 per-conn 限速；同时保证执行中的界面最多滞后 ~3s。

  /** 同会话两次 invalidate 的最小间隔与子代理增量合批（实现见 taskProgressCoalescer.ts）。 */
  private readonly taskProgress = new TaskProgressCoalescer({
    pushInvalidate: (sessionId) => this.push('session.invalidate', { sessionId }),
    pushTaskProgress: (p) => this.push('session.taskProgress', p),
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
        if (meta && isRemoteEventVisible(meta)) this.push('session.turnEnded', { sessionId, turnId });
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
      title: card.isQuestion ? 'CyberSlots 需要你的回答' : 'CyberSlots 需要审批',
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
    if (this.disposed || !this.enabled()) return;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!entry || typeof entry.sessionId !== 'string' || !Array.isArray(entry.items)) continue;
      const items = entry.items
        .filter((it) => !!it && typeof it.id === 'string' && typeof it.text === 'string')
        .slice(0, 200)
        .map((it) => ({
          id: it.id,
          text: it.text,
          ...pickQueueAttachmentFields(it),
          ...pickQueueSelectionFields(it),
          steering: it.steering === true ? true : undefined,
          steerAcked: it.steerAcked === false ? false : undefined,
          goal: it.goal === true ? true : undefined,
        }));
      this.queueMirror.set(entry.sessionId, items);
      this.push('session.queued', { sessionId: entry.sessionId, items });
    }
  }

  /** session.getQueued 拉取：最近一次推送的快照（渲染层启动恢复后全量推过一次）。 */
  getQueuedSnapshot(sessionId: string): RemoteQueuedItem[] {
    return this.queueMirror.get(sessionId) ?? [];
  }

  /** 渲染层队列项派发消费通知（remote:queue-consumed IPC）：广播 session.queueConsumed
   *  —— 仅 dispatchNextQueued 消费时发出（手动删除/编辑出队不发），手机端据此把消失
   *  的队列行桥接成消息流 pending 气泡。disabled 时既不推也不缓存（手机本就收不到）。 */
  handleQueueConsumed(entry: { sessionId: string; item: RemoteQueueConsumedItem }): void {
    if (this.disposed || !this.enabled()) return;
    if (!entry || typeof entry.sessionId !== 'string' || !entry.item) return;
    const it = entry.item;
    if (typeof it.id !== 'string' || typeof it.text !== 'string') return;
    this.push('session.queueConsumed', {
      sessionId: entry.sessionId,
      item: {
        id: it.id,
        // 与 sessionSend 的入参闸同口径：该文本正是手机端投递进来的那条，
        // 用同一个上限兜底即「凡被接收的就一定完整回传」，绝不在投影里再砍一刀
        // （旧口径 200_000 会把已收下的长消息截成半截回显）。
        text: it.text.slice(0, MAX_SEND_TEXT_CHARS),
        ...pickQueueAttachmentFields(it),
        ...pickQueueSelectionFields(it),
        goal: it.goal === true ? true : undefined,
      },
    });
  }

  /** onMetasChanged 订阅入口：防抖后推 listChanged 并对账 tracker/缓存。 */
  scheduleListChanged(): void {
    if (this.disposed || !this.enabled()) return;
    if (this.listChangedTimer) return;
    this.listChangedTimer = setTimeout(() => {
      this.listChangedTimer = undefined;
      // 对账：删除不存在/不可见会话的审批残留与 runtime 缓存。
      const metas = this.deps.sessions.list();
      for (const removed of this.tracker.reconcile(metas)) {
        this.deps.notifications.markReadForRequest(removed.sessionId, removed.requestId);
        this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
      }
      const alive = new Set(metas.map((m) => m.id));
      for (const id of [...this.runtimeCache.keys()]) {
        if (!alive.has(id)) {
          this.invalidateRuntime(id);
          this.forgetSessionCursors(id);
        }
      }
      for (const id of [...this.queueMirror.keys()]) {
        if (!alive.has(id)) this.queueMirror.delete(id);
      }
      // 远程终端 PTY 对账：会话删除后回收 remote:<sessionId> 残留（桌面 tab 的
      //  uuid key 不受影响）。删除动作也可能来自桌面 — 统一在此兜底。
      if (this.deps.terminal) {
        const reclaimed = this.deps.terminal.disposeWhere(
          (key) => key.startsWith(REMOTE_TERMINAL_PREFIX) && !alive.has(key.slice(REMOTE_TERMINAL_PREFIX.length)),
        );
        if (reclaimed.length > 0) log.info(SCOPE, 'remote terminals reclaimed', { count: reclaimed.length });
      }
      // 桌面终端附着对账：会话删除或 PTY 已死（shell 退出/桌面关 tab）的附着摘除。
      for (const [ptyId, sid] of [...this.attachedTerminals]) {
        if (!alive.has(sid) || !this.deps.terminal?.has(ptyId)) this.attachedTerminals.delete(ptyId);
      }
      // 列表签名：只在**列表结构**真的变了时才推 listChanged。onMetasChanged 在任何
      // meta 变动都会触发（活跃会话几乎每几秒一次），而手机端把它当作「整轮刷新」信号
      // ——无差别推送 = 活跃期间持续刷新风暴（2026-09-25 线上实测：单条 33s 连接里 446 次
      // RPC、每 2~3 秒整轮重刷，主机与手机一起被拖进「高延迟 → 强制重连 → 再刷新」）。
      // 逐会话字段（状态/摘要/模型/用量）由 session.updated 单播覆盖（toSessionSummary
      // 全量）；这里兜的是列表自身那一类：增删、归档进出、重命名、置顶/锁定分组。
      // 签名口径（评审 M2）：① 只算手机端看得到的会话 —— sidechat / 赛马角色不进手机
      // 列表，而它们的活动会翻转全量数组的相对位置，顺序一变签名就变（赛马期间又是
      // ≤500ms 一拍的风暴）；② 按 id 排序后拼接，**顺序本身不参与签名**（各会话先后由
      // session.updated 单播与手机端本地按 updatedAt 排序维持）。
      // ③ sidechat 虽不进手机列表，但其**增删**必须触发 listChanged：手机
      // SideChatOverlay 靠 session.listChanged → getMeta 4004 感知桌面关分支。
      // 只拼 id，不拼活动字段，避免分支活动造成列表风暴。
      const sidechatIds = metas
        .filter((m) => m.sidechat)
        .map((m) => m.id)
        .sort()
        .join(',');
      const visible = metas
        .filter((m) => !m.sidechat && !m.raceId && m.derivedKind !== 'xagent')
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const signature = `${sidechatIds}#${visible
        .map((m) => `${m.id}${m.title}${m.archived ? 1 : 0}${m.archivedAt ?? 0}${m.pinned ? 1 : 0}${m.locked ? 1 : 0}`)
        .join('')}`;
      if (signature === this.lastListSignature) return;
      this.lastListSignature = signature;
      this.push('session.listChanged', { reason: 'metas' });
    }, LIST_CHANGED_DEBOUNCE_MS);
  }

  // ---------------------------------------------------------------- status

  statusView(): RemoteStatusView {
    const cfg = this.settings();
    const legs = [...this.legs.values()];
    const connected = legs.some((l) => l.connected);
    return {
      enabled: cfg.enabled,
      connected,
      relayUrl: cfg.relayUrl,
      relayExtraUrls: cfg.relayExtraUrls,
      relays: legs.map((l) => ({
        url: l.url,
        connected: l.connected,
        reconnectAttempt: l.connected ? 0 : l.reconnectAttempt,
        ...(l.lastError ? { lastError: l.lastError } : {}),
      })),
      hostId: cfg.hostId,
      hostSecretPresent: !!cfg.hostSecretEncrypted,
      lanRelay: this.lanRelay?.view() ?? { enabled: false, running: false, url: null },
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
