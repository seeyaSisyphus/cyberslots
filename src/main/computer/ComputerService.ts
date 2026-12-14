/**
 * ComputerService —— computer use 工具服务层（Windows / Linux X11 桌面，照 BrowserService 平移）。
 *
 * 职责：
 * 1. 经 ComputerHost 托管桌面侧车（Windows = DesktopSidecar.cs 编译产物，
 *    Linux/X11 = DesktopSidecar.py 直跑 python3；同一 stdio JSON Lines 协议）；
 * 2. 十三个工具原语（policy.COMPUTER_TOOLS）的执行 + 上下文预算硬约束；
 *    launch 支持 cdp:true（Electron 应用 DOM 级接管）：node:net 取空闲端口 →
 *    追加 --remote-debugging-port 启动 → 委托 attachCdpApp（由 index.ts 接线
 *    BrowserService 侧，未接线则降级提示不影响启动）；写动作成功后自动
 *    screen diff 验证（[verify] 屏幕像素变化百分比，见 screenDiff.ts）；
 * 3. 客户端出口统一钩子：所有工具调用（含 MCP 转发来的）必经本类的分级
 *    闸口 —— read 放行 / write 强制审批 / 锁屏下 write 直接拒绝（锁屏状态
 *    由 setLockResolver 注入的解析器判定），不依赖引擎主动发起审批；审批
 *    频次精简：审批卡两档「本会话允许」记忆 —— 按工具粒度（默认最小权限）与
 *    域级「本会话允许全部」（用户显式升级，覆盖全部 write 工具）—— 以及
 *    auto/yolo 免审批档直通可跳过审批，锁屏硬拒不吃记忆与直通（安全底线）；
 *    write 会话独占（桌面唯一，多会话互斥）：首个过闸 write 的会话获取占用
 *    （ownerSessionId 内存态），非 owner 的 write 连闸口都过不了（直接报错
 *    含占用会话标识与预计释放时间）；read（tree/screenshot）任何会话可用不
 *    抢占；释放四路 —— 空闲 10 分钟惰性 TTL / releaseSession 会话关闭回收 /
 *    releaseOwnerForSession 回合结束回收 / stop 强制释放；
 * 4. 审批建模为 permission.request（origin:'computer'）复用 PermissionSheet
 *    通道，应答由 SessionManager 按 requestId 前缀 `computer:` 路由回本类；
 *    审批卡动作回放截图优先 Electron desktopCapturer（主屏、toJPEG(75)、
 *    ≤1568px），无源时经运行中的侧车 capture_screen 兜底；
 * 5. 以 stdio MCP server（零依赖脚本物化到 userData）形式向引擎暴露能力，
 *    工具调用经 loopback HTTP（Bearer token）回本类执行；
 * 6. 审计：只记摘要（动作类型/坐标或元素 id/耗时/成功否）到 scope `computer`，
 *    截图、控件树正文、输入文本内容绝不落盘；
 *
 * 平台门禁：win32 / linux（X11 会话）ensure() 可用，其余平台直接抛友好
 * 错误（Wayland 会话由 ComputerHost 预检拒绝并给可操作提示）。回滚：全部代码集中在
 * src/main/computer/ + resources/computer-sidecar/，settings.computerUse=false
 * 时 ensure() 直接抛错、引擎侧不注册 MCP —— 零侵入。
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { app, desktopCapturer, nativeImage, screen, systemPreferences, type NativeImage, type WebContents } from 'electron';
import type { McpServerStdio } from '@agentclientprotocol/sdk';

import { IPC } from '@shared/ipc';
import type {
  ComputerActionPreview,
  ComputerActionRecord,
  ComputerPanelState,
  ComputerServiceStatus,
  ComputerToolTier,
  EngineEventEnvelope,
  EngineId,
  PermissionMode,
  RemoteInputAction,
} from '@shared/types';

import type { SettingsStore } from '../config/settings';
import { L, truncateMain } from '../i18n';
import { log } from '../log/logger';
import { sleep } from '../util/async';
import { findFreePort } from '../util/net';
import { ActingLedger, InFlightSummaryTracker } from '../actingLedger';
import { ALLOW_SESSION_ALL_OPTION_ID, ApprovalBroker, ApprovalEnvelopeRouter } from '../infra/approvalBroker';
import { MCP_CALL_BODY_MAX, McpLoopback } from '../infra/mcpLoopback';
import { COMPUTER_MCP as MCP_SERVER } from '../infra/mcpServerScript';
import { ComputerHost } from './ComputerHost';
import { assertSupportedComputerPlatform } from './platform';
import { diffPercent, hasVisualChange, isBlankSample, sampleBitmap } from './screenDiff';
import {
  BUDGET,
  GrantMemory,
  OWNER_IDLE_TTL_MS,
  checkImagePoint,
  decideGate,
  decideOwner,
  decideRemoteInputOwner,
  grantKey,
  isAutoApproveMode,
  summarizeArgs,
  toolDef,
  toolsForMode,
  writeAllGrantKey,
  type ComputerToolDef,
} from './policy';

const APPROVAL_TIMEOUT_MS = 120_000;
/** tree 结果短缓存窗口：同状态连续 tree 免重复遍历（write 动作前立即失效）。 */
const TREE_CACHE_TTL_MS = 150;
/** 审批卡复用最近截屏的窗口。 */
const PREVIEW_SCREENSHOT_REUSE_MS = 1_500;
const ACTION_HISTORY_MAX = 100;
/** CDP 接管轮询参数：启动后首等 500ms 首试，失败每 500ms 重试，总预算 10s。 */
const CDP_FIRST_DELAY_MS = 500;
const CDP_RETRY_INTERVAL_MS = 500;

/** capture_window 专用超时（JPEG 编码大窗口可超 3s 动作预算）。 */
const WINDOW_CAPTURE_TIMEOUT_MS = 10_000;
const CDP_ATTACH_BUDGET_MS = 10_000;
/** 取帧空帧重试间隔：锁屏/桌面切换瞬间 desktopCapturer 会返回空帧，稍候重试一次。 */
const EMPTY_FRAME_RETRY_DELAY_MS = 250;
/** 截图超预算降档：先降质量重编（同帧），仍超再按此最长边重抓重编，全超才丢弃。 */
const SCREENSHOT_FALLBACK_QUALITY = 60;
const SCREENSHOT_FALLBACK_MAX_DIM = 1024;
/** 截图字节去重：同会话同目标连续逐字节相同至多省图 2 次，第 3 次相同强制回图
 *  （封顶陈旧度：模型最多隔着 2 帧没看到新图）。 */
const SHOT_DEDUP_MAX_STREAK = 2;
/** Chromium 系浏览器主程序名（basename 去 .exe 小写，含 Linux 包名变体）。launch cdp 时识别浏览器
 *  目标 —— 只有浏览器才追加独立 --user-data-dir（Electron 应用有自己的 userData
 *  语义，改写其目录会导致应用数据丢失，代价远大于撞单实例锁）。 */
const BROWSER_LAUNCH_BASENAMES = new Set([
  'chrome',
  'msedge',
  'brave',
  'vivaldi',
  'chromium',
  'opera',
  'arc',
  // Linux / macOS 发行版与 .app 包名变体。
  'google-chrome',
  'google-chrome-stable',
  'google chrome',
  'google chrome beta',
  'google chrome canary',
  'chromium-browser',
  'brave-browser',
  'brave browser',
  'microsoft-edge',
  'microsoft-edge-stable',
  'microsoft edge',
]);
/** 轮询等待（实现下沉 util/async，全仓唯一；测试仍可用假定时器接管避免真等）。 */
const cdpSleep = sleep;

/** 需要 macOS 辅助功能（Accessibility）权限的工具集（screenshot/list_windows/wait/wait_for_window/launch 不需要）。 */
const AX_REQUIRED_TOOLS = new Set(['tree', 'activate', 'click', 'double_click', 'right_click', 'type', 'scroll', 'hotkey']);

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
interface ToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

/** 桌面推流画质档位（ScreencastHub 按网络反馈逐档降级/回升）。 */
export interface ComputerStreamProfile {
  intervalMs: number;
  quality: number;
  /** 帧最长边像素上限（等比缩放）。 */
  maxDim: number;
}

/** 桌面推流帧：优先携带 jpeg Buffer 供二进制通道零拷贝直发，data 留给老 JSON 订阅惰性回退；
 *  screenWidth/Height = 侧车坐标空间尺寸（Windows 96-DPI 逻辑坐标 / Linux X11 物理像素）。 */
export interface ComputerStreamFrame {
  data: string;
  jpeg?: Buffer;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
}

export interface ComputerStreamState {
  paused: boolean;
  reason?: 'locked' | 'error';
  message?: string;
}

/** 审批卡外发知悉与免审批档判定所需的会话信息（由 SessionManager 侧注入解析器）。 */
type SessionInfoResolver = (sessionId: string) => { engine: EngineId; permissionMode?: PermissionMode; planMode?: boolean; hostSessionId?: string; hostLabel?: string } | undefined;

interface ShotScale {
  screenW: number;
  screenH: number;
  shotW: number;
  shotH: number;
  displayKey?: string;
}

/** 坐标空间尺寸唯一真源（流 frame 与 space:"shot" 共用）：Linux X11 xdotool 用物理像素，Win/macOS 用逻辑点/96DPI。 */
export function pointerSpaceSize(primary: { size: { width: number; height: number }; scaleFactor?: number }): {
  width: number;
  height: number;
} {
  const coordScale = process.platform === 'linux' ? (primary.scaleFactor || 1) : 1;
  return {
    width: Math.round(primary.size.width * coordScale),
    height: Math.round(primary.size.height * coordScale),
  };
}

export class ComputerService {
  private readonly host = new ComputerHost();
  private target: WebContents | undefined;
  private status: ComputerServiceStatus = 'off';
  private error: string | undefined;
  private ensureInFlight: Promise<ComputerPanelState> | undefined;
  private lifecycleGen = 0;
  private darwinAxPrompted = false;

  private screenshot: string | undefined;
  /** 最近一次 AI 工具截图写入时间（审批卡复用判定；预览与手动拉帧不写入）。 */
  private screenshotAt = 0;
  private screenshotSessionId: string | undefined;
  private screenshotTarget: { kind: 'screen' } | { kind: 'window'; handle: number } = { kind: 'screen' };
  /** 各会话最近一次主屏截图的坐标映射：真实主屏坐标空间 → 发给模型的压缩图尺寸。 */
  private readonly lastShotScaleBySession = new Map<string, ShotScale>();
  /** 手动拉帧 (`captureNow`) 最近尺寸，不向任何 AI 会话开放 `space:"shot"` 映射。 */
  private lastManualShotScale: ShotScale | undefined;
  private displayListenerAttached = false;
  private readonly onDisplayMetricsChanged = (): void => {
    this.lastShotScaleBySession.clear();
    this.lastManualShotScale = undefined;
    this.lastWinShot = undefined;
    this.lastVerifySample = undefined;
    this.lastVerifyTarget = undefined;
  };
  private remoteInputQueue: Promise<void> = Promise.resolve();
  private actions: ComputerActionRecord[] = [];
  private seq = 0;
  private readonly inFlightSummaries = new InFlightSummaryTracker();
  /** 进行中工具执行账本（跨会话并发 + 回合结束可强制作废僵尸执行；非全局边沿按会话补推）。 */
  private readonly acting = new ActingLedger(
    () => this.pushState(),
    ({ key, active, globalEdge }) => {
      if (!active) this.inFlightSummaries.clearKey(key);
      if (!globalEdge) this.pushState();
    },
  );

  /** MCP loopback 出口与注册面（token/端口/endpoint.json/脚本物化状态唯一持有者）。 */
  private readonly mcp = new McpLoopback({
    dir: join(app.getPath('userData'), 'computer-mcp'),
    scope: 'computer',
    manifestJson: () => this.manifestJson(),
    onCall: (sessionId, name, args) => this.execute(sessionId, name, args),
    serverName: MCP_SERVER.name,
    serverScript: () => MCP_SERVER.script,
    // computer 工具参数远小于 64KB：沿用 64KB 的 /call 上限。
    maxBodyBytes: MCP_CALL_BODY_MAX,
  });
  /** 「本会话允许」授权记忆（内存态，stop 清空；键见 policy.grantKey）。 */
  private readonly grants = new GrantMemory();
  /** 审批挂起通道（发送/挂起/超时/应答/回收收尾的唯一持有者）。 */
  private readonly broker = new ApprovalBroker({
    timeoutMs: APPROVAL_TIMEOUT_MS,
    scope: 'computer',
    send: (envelope) => this.envelopeRouter.emit(this.target, IPC.engineEvent, envelope),
    grants: this.grants,
  });
  /** write 会话独占：当前占用会话（无 = 空闲）。桌面唯一，多会话写动作互斥。 */
  private ownerSessionId: string | undefined;
  /** 最后一次 owner 写动作时间戳（ms）——空闲 TTL 惰性判定的基准。 */
  private ownerLastActionAt = 0;
  private sessionInfo: SessionInfoResolver | undefined;
  private lockResolver: (() => boolean) | undefined;

  /** 远程控制事件旁路（docs/远程控制实施规格.md §4.6 #3）：审批直发点在既有
   *  target 路径上同步旁路 tap；!target 的 fail-closed 拒绝逻辑原样保留。 */
  private readonly envelopeRouter = new ApprovalEnvelopeRouter();

  /** 注册远程控制旁路回调（RemoteService；undefined = 取消）。 */
  setActionTap(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.envelopeRouter.setActionTap(cb);
  }

  /** 注册主进程统一事件出口，替代服务内裸发 `IPC.engineEvent`。 */
  setExternalEmitter(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.envelopeRouter.setExternalEmitter(cb);
  }

  /** 写后自动验证：上一次写动作后的屏幕/窗口亮度采样及其目标键（仅存内存最后一帧，stop 清空）。 */
  private lastVerifySample: Uint8Array | undefined;
  private lastVerifyTarget: string | undefined;
  /** UIA 树短 TTL 缓存：模型常在同一状态连续调用 tree，避免重复全桌面遍历。 */
  private lastTreeText: string | undefined;
  private lastTreeIncludeShell: boolean | undefined;
  private lastTreeAt = 0;
  /** 最近一次窗口截图的坐标映射（后台模式 handle 坐标动作换算用）。 */
  private lastWinShot: { handle: number; winW: number; winH: number; imgW: number; imgH: number } | undefined;
  /** 截图字节去重（键 `${sessionId}|${target}`）：值 = 上一帧 JPEG base64 的
   *  sha256 + 连续省图次数。只省回传不省抓帧（lastShot/lastWinShot/审批卡
   *  复用照常吃新帧）；sessionId 为空（外部 MCP 调用方无会话）不参与。 */
  private readonly shotDedup = new Map<string, { hash: string; streak: number }>();

  /** CDP 接管委托（launch cdp:true 时调用，返回注入 browser 工具集的成败；
   *  由 index.ts 启动时接线 BrowserService 侧；未接线则降级提示，不影响启动）。 */
  attachCdpApp?: (req: {
    port: number;
    label: string;
    pid: number;
    sessionId: string;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;

  constructor(private readonly settings: SettingsStore) {
    // 侧车意外退出（非 stop() 主动关停）→ 状态归 error、释放桌面占用；
    // 下一次 execute() 会走 ensure() 自动重拉。
    this.host.setExitHook?.(() => this.onHostGone());
  }

  /** 侧车意外退出钩子：与 BrowserService.onChromeGone 同语义。 */
  private onHostGone(): void {
    if (this.status === 'off') return;
    log.warn('computer', 'desktop sidecar exited; will auto-relaunch on next call', {});
    this.releaseOwner(L('侧车退出', 'Sidecar exited'));
    this.inFlightSummaries.clear();
    this.acting.clear();
    this.lastVerifySample = undefined;
    this.lastVerifyTarget = undefined;
    this.lastWinShot = undefined;
    this.lastShotScaleBySession.clear();
    this.lastManualShotScale = undefined;
    if (this.displayListenerAttached && typeof screen?.off === 'function') {
      screen.off('display-metrics-changed', this.onDisplayMetricsChanged);
      this.displayListenerAttached = false;
    }
    this.shotDedup.clear();
    if (this.status === 'running') this.status = 'error';
    this.error = L('桌面侧车已退出，下一次调用将自动重启', 'Desktop sidecar exited; it will automatically restart on the next call');
    this.pushState();
  }

  attach(target: WebContents): void {
    this.target = target;
  }

  /** 注入会话信息解析器（审批卡「发往哪个模型端点」知悉）。 */
  bindSessionResolver(fn: SessionInfoResolver): void {
    this.sessionInfo = fn;
  }

  /** 注入锁屏状态解析器（由主进程接线侧提供，如 powerMonitor 判定）。 */
  setLockResolver(fn: () => boolean): void {
    this.lockResolver = fn;
  }

  private isLocked(): boolean {
    try {
      return this.lockResolver?.() ?? false;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------ 状态面板

  getState(): ComputerPanelState {
    // 占用惰性 TTL 在 getState 时计算（不挂定时器）：超空闲期的占用视为已释放。
    const owner = this.effectiveOwner();
    let ownerExpiresAt: number | undefined;
    let hostFields: Pick<ComputerPanelState, 'ownerHostSessionId' | 'ownerHostLabel'> | undefined;
    if (owner) {
      ownerExpiresAt = owner.lastActionAt + OWNER_IDLE_TTL_MS;
      const info = this.sessionInfo?.(owner.sessionId);
      if (info?.hostSessionId && info.hostSessionId !== owner.sessionId) {
        hostFields = {
          ownerHostSessionId: info.hostSessionId,
          ownerHostLabel: info.hostLabel,
        };
      }
    }
    return {
      ownerSessionId: owner?.sessionId,
      ...hostFields,
      ownerExpiresAt,
      status: this.status,
      locked: this.isLocked(),
      screenshot: this.screenshot,
      actions: [...this.actions].reverse(),
      acting: this.acting.active,
      ...(this.remoteObservers > 0 ? { remoteObservers: this.remoteObservers } : {}),
      error: this.error,
    };
  }

  // ------------------------------------------------------------ write 会话独占

  /** 当前有效占用者（惰性 TTL 判定：超空闲期即顺手释放并记日志）。 */
  private effectiveOwner(): { sessionId: string; lastActionAt: number } | undefined {
    if (!this.ownerSessionId) return undefined;
    if (Date.now() - this.ownerLastActionAt >= OWNER_IDLE_TTL_MS) {
      this.releaseOwner(L('空闲超时自动释放', 'Released automatically after idle timeout'));
      return undefined;
    }
    return { sessionId: this.ownerSessionId, lastActionAt: this.ownerLastActionAt };
  }

  /** 获取/续租 write 占用：首个过闸 write 获取，owner 每次写动作刷新空闲计时。 */
  private acquireOwner(sessionId: string): void {
    if (this.ownerSessionId !== sessionId) {
      log.info('computer', '电脑控制占用获取', { sessionId });
    }
    this.ownerSessionId = sessionId;
    this.ownerLastActionAt = Date.now();
  }

  /**
   * 后台模式坐标/目标路由：id 直接透传（侧车 UIA 模式级联）；
   * handle 坐标动作要求先对该窗口 screenshot(handle) 取图（lastWinShot 命中），
   * 再把「模型图像素坐标」按比例换算成侧车窗口矩形坐标 wx/wy。换算前先做
   * 图像坐标越界校验（见同类 `_point`）：越界直接报错，不再静默
   * 走偏后由侧车/OS 钳到客户区边缘并回假成功回执。
   * 裸 x/y（无 id/handle）在后台模式拒绝——会被解析到遮挡在顶层的用户窗口。
   */
  private routeBgTarget(
    args: Record<string, unknown>,
    target: Record<string, unknown>,
  ): { params: Record<string, unknown>; error?: string } {
    if (target.id !== undefined) return { params: { id: target.id, bg: true } };
    const handle = target.handle;
    if (handle === undefined)
      return {
        params: {},
        error: L(
          '后台模式：坐标动作需要元素 id 或窗口 handle（先 tree 或 screenshot(handle) 取图）',
          'Background mode: coordinate actions require an element id or window handle (call tree or screenshot(handle) first)',
        ),
      };
    if (this.lastWinShot?.handle !== handle)
      return {
        params: {},
        error: L(
          '后台模式：使用 handle 坐标前需先对该窗口 screenshot(handle) 取图',
          'Background mode: take a screenshot(handle) of this window before using handle coordinates',
        ),
      };
    if (typeof args.x !== 'number' || typeof args.y !== 'number')
      return {
        params: {},
        error: L(
          'handle 动作需要 x/y（取自该窗口截图）',
          'Action with handle requires x/y (from that window screenshot)',
        ),
      };
    const s = this.lastWinShot;
    const oob = checkImagePoint(args, { w: s.imgW, h: s.imgH }, L('窗口截图', 'window screenshot'));
    if (oob) return { params: {}, error: oob };
    return {
      params: {
        bg: true,
        handle,
        wx: Math.round((args.x * s.winW) / s.imgW),
        wy: Math.round((args.y * s.winH) / s.imgH),
      },
    };
  }
  private isBg(): boolean {
    return this.settings.get().computerUseMode === 'background';
  }

  /** 失效 UIA 树短 TTL 缓存（任何 write 动作前调用）。 */
  private invalidateTreeCache(): void {
    this.lastTreeText = undefined;
    this.lastTreeIncludeShell = undefined;
    this.lastTreeAt = 0;
  }

  /** 截图字节去重判定：与该会话该目标上一帧逐字节相同且未达连省上限 → 记一次
   *  省图并返回当前连省次数；否则记新帧基准并返回 undefined（正常回图）。
   *  data 是 base64（对 base64 串做哈希等价于对字节做哈希）。 */
  private dedupShot(sessionId: string, target: string, data: string): number | undefined {
    if (!sessionId) return undefined;
    const key = `${sessionId}|${target}`;
    const hash = createHash('sha256').update(data).digest('hex');
    const prev = this.shotDedup.get(key);
    if (prev && prev.hash === hash && prev.streak < SHOT_DEDUP_MAX_STREAK) {
      prev.streak += 1;
      return prev.streak;
    }
    this.shotDedup.set(key, { hash, streak: 0 });
    return undefined;
  }

  private releaseOwner(reason: string): void {
    if (!this.ownerSessionId) return;
    log.info('computer', '电脑控制占用释放', { sessionId: this.ownerSessionId, reason });
    this.ownerSessionId = undefined;
    this.ownerLastActionAt = 0;
    // 占用释放即丢弃上一帧采样：跨会话/长时间间隔后的首帧只存不比对，
    // 避免拿旧屏幕对比产生「变化 N%」的误导。
    this.lastVerifySample = undefined;
    this.lastVerifyTarget = undefined;
    this.lastWinShot = undefined;
    // lastShotScale 有意不随占用释放清除：仅作为 shot 空间换算与越界校验的
    // 基准沿用，无安全面（越界坐标仍按该基准拒绝；基准过期最多致换算偏移）。
    // shotDedup / grants 按 sessionId 归键，也不在此清（releaseSession 负责）。
  }

  /**
   * 会话关闭回收（由 SessionManager 会话销毁路径接线调用）：占用者是它 →
   * 立即释放 write 独占；挂起审批按拒绝收尾（卡片不再悬置）；同时清该会话的
   * 「本会话允许」记忆键。幂等，不触碰其它会话的占用与记忆。
   */
  async releaseSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    this.turnEnded(sessionId);
    this.broker.rejectSession(sessionId);
    if (this.ownerSessionId === sessionId) this.releaseOwner(L('会话关闭', 'Session closed'));
    this.grants.deleteSession(sessionId);
    for (const k of this.shotDedup.keys()) {
      if (k.startsWith(`${sessionId}|`)) this.shotDedup.delete(k);
    }
    this.lastShotScaleBySession.delete(sessionId);
    if (this.screenshotSessionId === sessionId) {
      this.screenshot = undefined;
      this.screenshotAt = 0;
      this.screenshotSessionId = undefined;
    }
    this.mcp.forgetSession(sessionId);
    this.pushState();
  }

  /**
   * 回合结束回收（由 SessionManager turn.ended 接线调用）：占用者是它 → 立即
   * 释放 write 独占与防干扰穿透 —— 穿透不跨回合悬挂（用户可立即回本窗），
   * 其它会话也不必等空闲 TTL。不触碰「本会话允许」记忆；幂等。
   */
  releaseOwnerForSession(sessionId: string): void {
    if (sessionId && this.ownerSessionId === sessionId) this.releaseOwner(L('回合结束', 'Turn ended'));
  }

  private pushState(): void {
    if (this.target && !this.target.isDestroyed()) {
      this.target.send(IPC.computerEvent, this.getState());
    }
    if (this.stateListeners.size > 0) {
      const state = this.getState();
      const actingSessions = this.acting.activeByKey;
      const summaries = this.inFlightSummaries.summaries;
      for (const cb of this.stateListeners) cb(state, actingSessions, summaries);
    }
  }

  /** 标记一次工具执行开始；返回 generation 供结束/回合作废配对。 */
  private beginActing(sessionId: string): number {
    return this.acting.begin(sessionId);
  }

  /** 标记一次工具执行结束；generation 不匹配的迟到结束会被忽略。 */
  private endActing(sessionId: string, generation: number): void {
    this.acting.end(sessionId, generation);
  }

  /** 回合结束（SessionManager 接线）：强制清掉该会话仍悬挂的执行计数。 */
  turnEnded(sessionId: string): void {
    if (!sessionId) return;
    const hadActing = (this.acting.activeByKey.get(sessionId) ?? 0) > 0;
    this.acting.reset(sessionId);
    this.inFlightSummaries.clearKey(sessionId);
    // reset 只在仍有在途计数时触发 onEdge/onChange → 无在途时显式补推保语义不变。
    if (!hadActing) this.pushState();
  }

  // ------------------------------------------------------------ 远程画面观测（手机端 screencast 源）

  /** 远程 acting 投影订阅（ScreencastHub）：状态快照 + 各会话进行中计数表 + 在途摘要表。 */
  private readonly stateListeners = new Set<
    (state: ComputerPanelState, acting: ReadonlyMap<string, number>, inFlightSummaries?: ReadonlyMap<string, string>) => void
  >();
  /** 正在观测画面流的手机设备数（面板知悉徽标）。 */
  private remoteObservers = 0;
  /** 桌面推流订阅者（全局单流多路扇出：屏幕只有一块，所有观测会话共享同一抓帧循环）。 */
  private readonly streamSubs = new Set<{ onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void }>();
  private streamTimer: NodeJS.Timeout | undefined;
  private streamNudgeTimer: NodeJS.Timeout | undefined;
  private streamInFlight = false;
  private streamSample: Uint8Array | undefined;
  private streamLastSentAt = 0;
  private streamPaused = false;
  private streamFailCount = 0;
  private streamBlankStreak = 0;
  private streamForceNext = false;
  /** 启停代次：防止停止/重启前已发出的异步抓帧完成后写串到新流。 */
  private streamGen = 0;
  /** 推流失败日志节流：true = 连续失败期已记首条 warn，恢复成功前不再重复刷。 */
  private streamFailing = false;
  private streamProfile: ComputerStreamProfile = { intervalMs: 700, quality: 60, maxDim: 1280 };

  onStateChange(
    cb: (state: ComputerPanelState, acting: ReadonlyMap<string, number>, inFlightSummaries?: ReadonlyMap<string, string>) => void,
  ): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  setRemoteObservers(n: number): void {
    if (this.remoteObservers === n) return;
    this.remoteObservers = n;
    this.pushState();
  }

  /** 触控输入或前台恢复后即时补帧（90ms 防抖，绕过帧差跳帧阈值）。 */
  nudgeScreenStream(): void {
    if (this.streamSubs.size === 0 || !this.streamTimer) return;
    this.streamForceNext = true;
    if (this.streamNudgeTimer) clearTimeout(this.streamNudgeTimer);
    this.streamNudgeTimer = setTimeout(() => {
      this.streamNudgeTimer = undefined;
      void this.streamTick();
    }, 90);
  }

  /**
   * 订阅桌面主屏推流（desktopCapturer 现抓 + 局部帧差跳帧，不经侧车）。锁屏期间
   * 停止抓帧并报 paused/locked（隐私底线：锁屏画面不出主机）。多订阅共享同一
   * 循环，全部退订即停。首帧立即发（不等首个间隔）。
   */
  startScreenStream(
    profile: ComputerStreamProfile,
    cbs: { onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void },
  ): { stop: () => void } {
    this.streamProfile = profile;
    this.streamSubs.add(cbs);
    if (!this.streamTimer) {
      this.streamGen += 1;
      this.streamPaused = false;
      this.streamFailCount = 0;
      this.streamBlankStreak = 0;
      this.streamForceNext = true;
      this.streamTimer = setInterval(() => void this.streamTick(), profile.intervalMs);
      void this.streamTick();
      log.info('computer', 'screen stream started', { intervalMs: profile.intervalMs, maxDim: profile.maxDim });
    }
    let stopped = false;
    return {
      stop: () => {
        if (stopped) return;
        stopped = true;
        this.streamSubs.delete(cbs);
        if (this.streamSubs.size === 0) {
          this.streamGen += 1;
          if (this.streamTimer) {
            clearInterval(this.streamTimer);
            this.streamTimer = undefined;
          }
          if (this.streamNudgeTimer) {
            clearTimeout(this.streamNudgeTimer);
            this.streamNudgeTimer = undefined;
          }
          this.streamSample = undefined;
          this.streamPaused = false;
          this.streamFailCount = 0;
          this.streamBlankStreak = 0;
          this.streamForceNext = false;
          this.streamFailing = false;
          log.info('computer', 'screen stream stopped', {});
        }
      },
    };
  }

  private async streamTick(): Promise<void> {
    if (this.streamInFlight || this.streamSubs.size === 0) return;
    this.streamInFlight = true;
    const myGen = this.streamGen;
    try {
      if (this.isLocked()) {
        if (!this.streamPaused) {
          this.streamPaused = true;
          for (const s of this.streamSubs) s.onState({ paused: true, reason: 'locked' });
        }
        return;
      }
      const thumbnail = await this.capturePrimaryThumbnail(this.streamProfile.maxDim);
      if (myGen !== this.streamGen || this.streamSubs.size === 0) return;
      this.streamFailCount = 0;
      if (this.streamFailing) {
        this.streamFailing = false;
        log.info('computer', 'screen stream capture recovered', {});
      }
      // 先清除暂停态再做帧差判等：避免捕获恢复后画面恰好未变时被早退挡住，卡死在全屏模糊错误遮罩上。
      if (this.streamPaused) {
        this.streamPaused = false;
        for (const s of this.streamSubs) s.onState({ paused: false });
      }
      const size = thumbnail.getSize();
      if (size.width <= 0 || size.height <= 0) return;
      // 缩到 64×64 后再 toBitmap（~16KB 替代 1080p 8.3MB 原始位图拷贝），局部+全局帧差跳帧。
      const small = typeof thumbnail.resize === 'function' ? thumbnail.resize({ width: 64, height: 64, quality: 'good' }) : thumbnail;
      const smallSize = small.getSize();
      const bmp = small.toBitmap();
      const channels = smallSize.width > 0 && smallSize.height > 0 ? bmp.length / (smallSize.width * smallSize.height) : 0;
      const now = Date.now();
      let nextSample: Uint8Array | undefined;
      const force = this.streamForceNext;
      this.streamForceNext = false;
      if (Number.isInteger(channels) && channels >= 3) {
        const sample = sampleBitmap(bmp, smallSize.width, smallSize.height, channels);
        // 瞬态全黑帧毛刺过滤（DXGI/WGC 桌面切换偶发全 0 帧）：跳过单拍黑帧，连续 2 拍真黑屏照常送出。
        if (this.streamSample && isBlankSample(sample)) {
          this.streamBlankStreak += 1;
          if (this.streamBlankStreak < 2) return;
        } else {
          this.streamBlankStreak = 0;
        }
        const prev = this.streamSample;
        if (!force && prev && !hasVisualChange(prev, sample) && now - this.streamLastSentAt < 15_000) {
          return;
        }
        nextSample = sample;
      }
      // 仅在真正发出帧时刷新基线（防缓慢打字期间每拍覆写基线导致误差永不累积）。
      if (nextSample) this.streamSample = nextSample;
      this.streamLastSentAt = now;
      const primary = screen.getPrimaryDisplay();
      const pointerSize = pointerSpaceSize(primary);
      const jpeg = thumbnail.toJPEG(this.streamProfile.quality);
      const frame: ComputerStreamFrame = {
        data: '',
        jpeg,
        width: size.width,
        height: size.height,
        screenWidth: pointerSize.width,
        screenHeight: pointerSize.height,
      };
      for (const s of this.streamSubs) s.onFrame(frame);
    } catch (err) {
      if (myGen !== this.streamGen || this.streamSubs.size === 0) return;
      this.streamFailCount += 1;
      // 连续失败期只记首条（锁屏/显卡瞬断会按 intervalMs 逐帧刷屏），恢复记一条 info。
      if (!this.streamFailing) {
        this.streamFailing = true;
        log.warn('computer', 'screen stream capture failed', { error: err instanceof Error ? err.message : String(err) });
      }
      // 连续 2 次失败才置 paused（防单次瞬态抓取抖动让手机端闪出全屏毛玻璃遮罩）。
      if (this.streamFailCount >= 2 && !this.streamPaused) {
        this.streamPaused = true;
        for (const s of this.streamSubs) s.onState({ paused: true, reason: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      this.streamInFlight = false;
    }
  }

  /** 手动高质量单帧（手机端下拉刷新兜底）：保留锁屏隐私红线，复用审批截图同一取帧路径。 */
  async captureNow(): Promise<{ data: string; width: number; height: number } | undefined> {
    if (this.isLocked()) return undefined;
    const data = await this.captureScreenJpeg({ recordManual: true });
    if (!data) return undefined;
    const sc = this.lastManualShotScale;
    return { data, width: sc?.shotW ?? 0, height: sc?.shotH ?? 0 };
  }

  /**
   * 远程用户触控注入（用户亲自操作通道，已口令放行）：不产生审批，但保留
   * 锁屏硬拒（安全底线）与 write 独占互斥（注入即获取/续租本会话占用，防
   * 与 AI 会话同时写桌面）。坐标为桌面物理像素（hub 已从帧坐标反算）。
   * 文字经侧车剪贴板粘贴路径（中文 IME 安全），内容不落日志只记长度。
   */
  async remoteInput(sessionId: string, action: RemoteInputAction): Promise<void> {
    assertSupportedComputerPlatform();
    this.assertDarwinAccessibility();
    if (!this.settings.get().computerUse) throw new Error(L('computer use 未开启', 'computer use is disabled'));
    if (this.isLocked()) throw new Error('locked');
    await this.ensure();
    const ownership = decideRemoteInputOwner(this.effectiveOwner(), sessionId, this.sessionInfo, Date.now());
    if (ownership.decision === 'deny') {
      throw new Error(ownership.reason);
    }
    const enqueuedGen = this.lifecycleGen;

    const runTask = this.remoteInputQueue.then(async () => {
      if (this.lifecycleGen !== enqueuedGen || !this.settings.get().computerUse || this.status !== 'running' || !this.host.running) {
        throw new Error(L('桌面控制已停止或重新启动，请重试', 'Desktop control has stopped or restarted; please retry'));
      }
      if (this.isLocked()) throw new Error('locked');
      const recheck = decideRemoteInputOwner(this.effectiveOwner(), sessionId, this.sessionInfo, Date.now());
      if (recheck.decision === 'deny') {
        throw new Error(recheck.reason);
      }
      const targetSessionId = recheck.targetSessionId;
      this.acquireOwner(targetSessionId);
      const gen = this.beginActing(targetSessionId);
      const t0 = Date.now();
      try {
        switch (action.kind) {
          case 'click':
            await this.host.call('click', { x: Math.round(action.x), y: Math.round(action.y) });
            break;
          case 'rightClick':
            await this.host.call('right_click', { x: Math.round(action.x), y: Math.round(action.y) });
            break;
          case 'wheel':
            await this.host.call('scroll', { x: Math.round(action.x), y: Math.round(action.y), delta: Math.round(action.deltaY) });
            break;
          case 'key':
            await this.host.call('hotkey', { keys: action.key });
            break;
          case 'text':
            await this.host.call('type', { focused: true, text: action.text });
            break;
        }
        this.invalidateTreeCache();
        this.nudgeScreenStream();
        log.info('computer', 'remote input injected', {
          kind: action.kind,
          sessionId: targetSessionId,
          durationMs: Date.now() - t0,
          ok: true,
          ...(action.kind === 'text' ? { textLength: action.text.length } : {}),
        });
      } catch (err) {
        log.warn('computer', 'remote input failed', { kind: action.kind, sessionId: targetSessionId, error: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        this.endActing(targetSessionId, gen);
      }
    });
    this.remoteInputQueue = runTask.then(
      () => undefined,
      () => undefined,
    );
    await runTask;
  }

  // ------------------------------------------------------------ 生命周期

  /** 懒启动：侧车编译/拉起 + loopback HTTP 出口 + MCP 脚本物化（幂等）。 */
  async ensure(): Promise<ComputerPanelState> {
    assertSupportedComputerPlatform();
    if (!this.settings.get().computerUse) {
      throw new Error(
        L(
          'computer use 未开启（settings.computerUse=false）。请在设置中打开后重试。',
          'computer use is disabled (settings.computerUse=false). Enable it in Settings and try again.',
        ),
      );
    }
    if (this.status === 'running' && this.host.running) return this.getState();
    if (this.ensureInFlight) return this.ensureInFlight;

    const gen = ++this.lifecycleGen;
    this.ensureInFlight = (async () => {
      this.status = 'starting';
      this.error = undefined;
      this.pushState();
      try {
        await this.host.ensure();
        if (this.lifecycleGen !== gen) {
          this.host.stop();
          return this.getState();
        }
        await this.mcp.ensure();
        if (this.lifecycleGen !== gen) {
          await this.mcp.close();
          this.host.stop();
          return this.getState();
        }
        this.status = 'running';
        if (!this.displayListenerAttached && typeof screen?.on === 'function') {
          screen.on('display-metrics-changed', this.onDisplayMetricsChanged);
          this.displayListenerAttached = true;
        }
        log.info('computer', 'service ready', { httpPort: this.mcp.port });
      } catch (err) {
        if (this.lifecycleGen === gen) {
          this.status = 'error';
          this.error = err instanceof Error ? err.message : String(err);
          log.error('computer', 'service start failed', {}, err);
        }
      }
      if (this.lifecycleGen === gen) this.pushState();
      return this.getState();
    })().finally(() => {
      if (this.lifecycleGen === gen) this.ensureInFlight = undefined;
    });
    return this.ensureInFlight;
  }

  /** 关停（幂等）：拒掉挂起审批 → 停桌面推流 → 关 HTTP → 树杀侧车。 */
  async stop(): Promise<void> {
    this.lifecycleGen += 1;
    this.ensureInFlight = undefined;
    this.darwinAxPrompted = false;
    this.error = undefined;
    this.status = 'off';
    this.broker.rejectAll();
    this.grants.clear();
    this.releaseOwner(L('服务停止', 'Service stopped'));
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = undefined;
    }
    this.streamSubs.clear();
    this.streamSample = undefined;
    this.lastVerifySample = undefined;
    this.lastVerifyTarget = undefined;
    this.lastWinShot = undefined;
    this.screenshot = undefined;
    this.screenshotAt = 0;
    this.screenshotSessionId = undefined;
    this.screenshotTarget = { kind: 'screen' };
    this.lastShotScaleBySession.clear();
    this.lastManualShotScale = undefined;
    if (this.displayListenerAttached && typeof screen?.off === 'function') {
      screen.off('display-metrics-changed', this.onDisplayMetricsChanged);
      this.displayListenerAttached = false;
    }
    this.shotDedup.clear();
    this.invalidateTreeCache();
    await this.mcp.close();
    this.host.stop();
    this.inFlightSummaries.clear();
    this.acting.clear();
    log.info('computer', 'service stopped');
    this.pushState();
  }

  // ------------------------------------------------------------ MCP 注册面

  /** ACP（kimi/omp）newSession 的 mcpServers 规格（stdio，每会话携带 sessionId）。 */
  acpMcpServers(sessionId: string): McpServerStdio[] {
    return [this.mcp.acpServer(sessionId)];
  }

  /** OMP host tools 进程内直调规格（免派生 CyberSlots 子进程与 loopback 回环）。 */
  ompHostMcpServers(sessionId: string): ReturnType<McpLoopback['inProcessHostServer']>[] {
    return [this.mcp.inProcessHostServer(sessionId)];
  }

  /** claude --mcp-config 配置文件路径：与用户 claudeMcpConfig 合并后按会话物化
   *  （per-session 文件：sessionId env 随会话不同，共享文件会互相覆写）。 */
  claudeMcpConfigPath(sessionId: string): string {
    return this.mcp.claudeConfigPath(sessionId, this.settings.get().claudeMcpConfig);
  }

  /** codex `-c mcp_servers.*` 配置覆盖参数（值一律 smol-toml 序列化，见
   *  mcpProjection；spawn 走 argv 无 shell 转义）。 */
  codexConfigArgs(sessionId: string): string[] {
    return this.mcp.codexArgs(sessionId);
  }

  /** 未接线的引擎面（opencode 共享 server / kimi-KAP）—— 降级记录。 */
  logDegraded(engine: EngineId): void {
    log.info('computer', 'engine MCP surface not wired, computer tools degraded off for this engine', { engine });
  }

  private manifestJson(): string {
    return JSON.stringify(
      toolsForMode(this.settings.get().computerUseMode ?? 'foreground').map(
        (t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }),
      ),
    );
  }

  // ------------------------------------------------------------ 工具执行（出口统一钩子）

  /**
   * 所有动作执行的必经路径（MCP 转发 / 未来面板直调都走这里）：
   * 分级闸口（含锁屏拒绝）→ 审批（如需要）→ 侧车/截图执行 → 摘要审计 +
   * 历史 + 状态推送。
   */
  async execute(sessionId: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const def = toolDef(name);
    if (!def) return textResult(L(`未知工具：${name}`, `Unknown tool: ${name}`), true);
    if (!this.settings.get().computerUse) return textResult(L('computer use 未开启', 'computer use is disabled'), true);

    const startedAt = Date.now();
    const summary = summarizeArgs(name, args);
    let ok = false;
    let error: string | undefined;
    let actingGeneration: number | undefined;
    let inFlightToken: number | undefined;
    try {
      // 双保险（同 BrowserService.execute 的 CDP 活性检查）：status 还挂着
      // running 但侧车进程已死（钩子竞态/漏投）时，这里也能当场自愈。
      if (this.status === 'running' && !this.host.running) this.onHostGone();
      if (this.status !== 'running') await this.ensure();
      if (this.status !== 'running') {
        error = L(`受管桌面未就绪：${this.error ?? this.status}`, `Managed desktop is not ready: ${this.error ?? this.status}`);
        return textResult(error, true);
      }

      const gate = decideGate(def, this.isLocked());
      if (gate.decision === 'deny') {
        error = gate.reason;
        return textResult(gate.reason, true);
      }
      const bgReason = this.bgUnsupportedReason(def, args);
      if (bgReason) {
        error = bgReason;
        return textResult(bgReason, true);
      }
      if (AX_REQUIRED_TOOLS.has(def.name)) {
        this.assertDarwinAccessibility();
      }
      const hadKeyActive = (this.acting.activeByKey.get(sessionId) ?? 0) > 0;
      inFlightToken = this.inFlightSummaries.begin(sessionId, summary);
      actingGeneration = this.beginActing(sessionId);
      if (hadKeyActive) this.pushState();
      if (gate.decision === 'approve') {
        // 会话独占：占用属于其它会话且未过期 → 连闸口都过不了（不占位、不弹
        // 卡；yolo/「本会话允许」记忆直通也只对 owner 生效）。锁屏硬拒在
        // decideGate 层先生效，不占占用位。
        const ownership = decideOwner(this.effectiveOwner(), sessionId, Date.now());
        if (ownership.decision === 'deny') {
          error = ownership.reason;
          return textResult(ownership.reason, true);
        }
        const memKey = grantKey(sessionId, def);
        const allKey = writeAllGrantKey(sessionId);
        const sessInfo = this.sessionInfo?.(sessionId);
        const autoMode = isAutoApproveMode(sessInfo?.permissionMode, sessInfo?.planMode);
        // 两档记忆：本会话允许（按工具粒度）与本会话允许全部（域级，覆盖全部 write）。
        const toolRemembered = !!memKey && this.grants.has(memKey);
        const allRemembered = this.grants.has(allKey);
        // 锁屏硬拒在 decideGate 层先生效，不受记忆与免审批档影响（安全底线）。
        if (autoMode || toolRemembered || allRemembered) {
          if (autoMode) {
            log.info('computer', '免审批档直通：跳过审批直接执行', { tool: def.name, tier: def.tier, mode: sessInfo?.permissionMode, sessionId });
          } else {
            log.debug('computer', 'session 记忆命中：跳过审批直接执行', { tool: def.name, memKey, allGranted: !toolRemembered && allRemembered });
          }
        } else {
          const approved = await this.requestApproval(sessionId, def, args, summary, gate.reason, memKey, allKey);
          if (!approved) {
            error = L('用户拒绝或审批超时', 'User denied or approval timed out');
            return textResult(L(`动作被拒绝：${summary}`, `Action denied: ${summary}`), true);
          }
          // 审批最长等 120s，期间用户可能锁屏 —— 执行前再查一次。
          if (this.isLocked()) {
            error = L('审批通过后会话已进入锁屏状态，写动作未执行', 'Session was locked after approval; write action was skipped');
            return textResult(error, true);
          }
          // 审批等待期间占用可能被其它会话取走 —— 与锁屏复查同位再查一次。
          const recheck = decideOwner(this.effectiveOwner(), sessionId, Date.now());
          if (recheck.decision === 'deny') {
            error = recheck.reason;
            return textResult(recheck.reason, true);
          }
        }
        // 闸口通过 → 获取/续租 write 独占（锁屏拒绝不走到这，不占占用位）。
        this.acquireOwner(sessionId);
      }

      if (def.tier === 'write') this.invalidateTreeCache();
      const result = await this.run(def, args, sessionId);
      ok = !result.isError;
      if (!ok) error = result.content[0]?.type === 'text' ? result.content[0].text : L('执行失败', 'Execution failed');
      // 写后自动验证：成功的写动作与上一帧比对屏幕像素变化（首帧/无法比对时不追加）。
      if (ok && def.tier === 'write') {
        const verify = await this.verifyScreenChange();
        if (verify) appendText(result, verify);
      }
      return result;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return textResult(L(`执行失败：${error}`, `Execution failed: ${error}`), true);
    } finally {
      if (inFlightToken !== undefined) this.inFlightSummaries.end(sessionId, inFlightToken);
      if (actingGeneration !== undefined) this.endActing(sessionId, actingGeneration);
      this.recordAction(def, summary, Date.now() - startedAt, ok, error, sessionId);
    }
  }

  /** 执行体 —— 每个分支只做动作 + 返回预算内回执，树/截图/文本正文绝不进日志。 */
  private async run(def: ComputerToolDef, args: Record<string, unknown>, sessionId: string): Promise<ToolResult> {
    switch (def.name) {
      case 'screenshot': {
        // 后台模式 + handle：PrintWindow 单窗口截图（被遮挡可截），并存
        // 坐标映射供后续 handle 坐标动作换算。无 handle = 主屏全屏（现状）。
        const handle = typeof args.handle === 'number' ? args.handle : undefined;
        if (handle !== undefined) {
          if (process.platform === 'darwin' && !this.hasDarwinScreenRecordingPermission()) {
            return textResult(
              L(
                'macOS 缺少屏幕录制权限：请在「系统设置 → 隐私与安全性 → 屏幕录制」中允许 CyberSlots，并重新启动应用后重试。',
                'macOS Screen Recording permission is missing: enable CyberSlots in "System Settings -> Privacy & Security -> Screen Recording", restart the app, and try again.',
              ),
              true,
            );
          }
          const win = (await this.host.call('capture_window', { handle }, WINDOW_CAPTURE_TIMEOUT_MS)) as
            | { image?: string; handle?: number; w?: number; h?: number; imgW?: number; imgH?: number; blank?: boolean }
            | undefined;
          if (!win?.image || !win.w || !win.h || !win.imgW || !win.imgH) {
            return textResult(
              L(
                '窗口截图失败（handle 无效 / 窗口已最小化 / 目标不支持）',
                'Window screenshot failed (invalid handle, window minimized, or unsupported target)',
              ),
              true,
            );
          }
          if (win.image.length > BUDGET.screenshotDataUrlMaxChars) {
            log.warn('computer', 'window screenshot exceeds budget, dropped', { handle, chars: win.image.length });
            return textResult(L('窗口截图超出预算上限，已丢弃', 'Window screenshot exceeded the size budget and was discarded'), true);
          }
          this.screenshot = `data:image/jpeg;base64,${win.image}`;
          this.screenshotAt = Date.now();
          this.screenshotSessionId = sessionId;
          this.screenshotTarget = { kind: 'window', handle };
          this.lastWinShot = { handle, winW: win.w, winH: win.h, imgW: win.imgW, imgH: win.imgH };
          // 字节去重（blank 灰图不判不存：纯色图压缩后本就极小，省不出字节）：
          // 与该会话该窗口上一帧逐字节相同 → 只回文本省图，连省封顶后强制回图。
          if (!win.blank) {
            const dup = this.dedupShot(sessionId, `win:${handle}:${win.imgW}x${win.imgH}`, win.image);
            if (dup !== undefined) {
              return textResult(
                L(
                  `[screenshot] 窗口截图（handle=${handle}）与上一帧逐字节相同，图片省略（连续第 ${dup} 次省图，` +
                    `连省 ${SHOT_DEDUP_MAX_STREAK} 次后强制回图）；JPEG 有损压缩，画面细微变化可能不被体现。`,
                  `[screenshot] Window screenshot (handle=${handle}) is byte-identical to the previous frame; image omitted (${dup} consecutive omission(s), ` +
                    `image will be re-sent after ${SHOT_DEDUP_MAX_STREAK}); minor visual changes may not reflect under lossy JPEG compression.`,
                ),
              );
            }
          }
          // blank = 侧车判定近纯色空图（GPU 直出/被遮挡时 PrintWindow「成功」返回灰图，
          // 实测 Firefox 被遮挡即如此）——必须明示模型不要据废图操作。
          const blankWarn = win.blank
            ? L(
                '⚠ 本图近乎纯色：目标窗口内容未真实绘制（被遮挡/GPU 直出时抓不到），不要据本图判断页面内容或坐标；可 activate 恢复后用主屏截图（不带 handle）。',
                ' WARNING: This image is nearly a solid color because the target window did not render into PrintWindow (occluded/GPU surface); do not rely on it for content or coordinates. Consider activate followed by a primary-display screenshot() without handle.',
              )
            : L('（遮挡不影响，最小化不可）。', ' (occlusion does not affect capture, minimized windows cannot be captured).');
          const note = L(
            `[screenshot] 已捕获窗口 handle=${handle}${blankWarn}` +
              `本图 ${win.imgW}x${win.imgH}（窗口 ${win.w}x${win.h}，坐标有效 0–${win.imgW - 1}，0–${win.imgH - 1}，越界报错）。` +
              '后台坐标动作：传 handle=' +
              handle +
              ' + 本图像素坐标 x/y。',
            `[screenshot] Captured window handle=${handle}${blankWarn} ` +
              `Image ${win.imgW}x${win.imgH} (window ${win.w}x${win.h}; valid coordinates 0–${win.imgW - 1}, 0–${win.imgH - 1}; out-of-range throws an error). ` +
              `For background coordinate actions: pass handle=${handle} with image pixel coordinates x/y.`,
          );
          return {
            content: [
              { type: 'image', data: win.image, mimeType: 'image/jpeg' },
              { type: 'text', text: note },
            ],
          };
        }
        // 锁屏下 desktopCapturer 抓的是 Winlogon 安全桌面 → 必返空帧报错；read 闸口
        // 放行后在此收口（handle 窗口截图走侧车 PrintWindow，不经 desktopCapturer 不受影响）。
        if (this.isLocked())
          return textResult(
            L(
              '当前 Windows 会话处于锁屏状态，无法截取屏幕（锁屏画面不出主机，解锁后重试）',
              'Current Windows session is locked; cannot capture the screen (unlock and try again)',
            ),
            true,
          );
        const data = await this.captureScreenJpeg({ sessionId });
        if (!data) return textResult(L('截图超出预算上限，已丢弃', 'Screenshot exceeded the size budget and was discarded'), true);
        const dup = this.dedupShot(sessionId, 'screen', data);
        if (dup !== undefined) {
          return textResult(
            L(
              `[screenshot] 主屏截图与上一帧逐字节相同，图片省略（连续第 ${dup} 次省图，` +
                `连省 ${SHOT_DEDUP_MAX_STREAK} 次后强制回图）；JPEG 有损压缩，画面细微变化可能不被体现。`,
              `[screenshot] Primary screen screenshot is byte-identical to the previous frame; image omitted (${dup} consecutive omission(s), ` +
                `image will be re-sent after ${SHOT_DEDUP_MAX_STREAK}); minor visual changes may not reflect under lossy JPEG compression.`,
            ),
          );
        }
        const sc = this.lastShotScaleBySession.get(sessionId);
        const note = sc
          ? L(
              `[screenshot] 主屏 ${sc.screenW}x${sc.screenH} → 已缩放为 ${sc.shotW}x${sc.shotH}（shot 坐标有效 0–${sc.shotW - 1}，0–${sc.shotH - 1}，越界报错）。后续 click/type/scroll 若使用本图像素坐标请传 space:"shot"（自动换算回真实桌面）；tree 元素坐标是桌面物理像素，直接传即可。`,
              `[screenshot] Primary display ${sc.screenW}x${sc.screenH} -> scaled to ${sc.shotW}x${sc.shotH} (shot coords valid 0–${sc.shotW - 1}, 0–${sc.shotH - 1}; out-of-range throws an error). Pass space:"shot" in subsequent click/type/scroll calls to use this image's coordinates (auto-scaled to physical screen); tree element coordinates are already physical pixels.`,
            )
          : L('[screenshot] 已捕获主屏截图', '[screenshot] Primary screen screenshot captured');
        return {
          content: [
            { type: 'image', data, mimeType: 'image/jpeg' },
            { type: 'text', text: note },
          ],
        };
      }
      case 'tree': {
        const includeShell = args.includeShell === true;
        const now = Date.now();
        // 150ms TTL 仅省「同状态连续 tree」；任何 write 都会先失效（见 execute）。
        if (
          this.lastTreeText !== undefined &&
          this.lastTreeIncludeShell === includeShell &&
          now - this.lastTreeAt < TREE_CACHE_TTL_MS
        ) {
          return textResult(this.lastTreeText);
        }
        const tree = (await this.host.call('get_tree', includeShell ? { includeShell: true } : {})) as string;
        this.lastTreeText = truncateMain(tree ?? '', BUDGET.treeMaxChars);
        this.lastTreeIncludeShell = includeShell;
        this.lastTreeAt = now;
        return textResult(this.lastTreeText);
      }
      case 'list_windows': {
        const result = (await this.host.call('list_windows', {})) as {
          windows?: Array<{
            handle?: number;
            pid?: number;
            title?: string;
            x?: number;
            y?: number;
            w?: number;
            h?: number;
            minimized?: boolean;
          }>;
        } | undefined;
        const lines = (result?.windows ?? []).map(
          (w) =>
            `${w.handle ?? '?'}|${w.pid ?? '?'}|${w.title ?? ''}|${w.x ?? '?'},${w.y ?? '?'},${w.w ?? '?'},${w.h ?? '?'}|${w.minimized === true ? 'minimized' : ''}`,
        );
        const header = 'handle|pid|title|x,y,w,h|minimized';
        return textResult(truncateMain([header, ...lines].join('\n'), BUDGET.treeMaxChars));
      }
      case 'activate': {
        const params: Record<string, unknown> = {};
        if (typeof args.handle === 'number') params.handle = args.handle;
        else if (typeof args.pid === 'number') params.pid = args.pid;
        else if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
        else return textResult(L('activate 需要 handle/pid/title 之一', 'activate requires one of handle, pid, or title'), true);
        if (this.isBg()) params.bg = true;
        const result = (await this.host.call('activate', params)) as
          | { ok?: boolean; mode?: string; window?: { title?: string } }
          | undefined;
        if (!result?.ok) return textResult(L('activate 失败：未找到目标窗口或无法置前', 'activate failed: target window not found or could not focus'), true);
        const untitled = L('(无标题)', '(untitled)');
        if (this.isBg()) {
          const title = result.window?.title || untitled;
          const msg =
            result.mode === 'restored'
              ? L(`已恢复窗口（后台模式：不抢占焦点）：${title}`, `Restored window (background mode, without stealing focus): ${title}`)
              : L(`窗口未最小化，后台模式不改变焦点与层级：${title}`, `Window is not minimized; background mode keeps focus and z-order unchanged: ${title}`);
          return textResult(truncateMain(msg, BUDGET.confirmMaxChars));
        }
        return textResult(truncateMain(L(`已激活窗口：${result.window?.title || untitled}`, `Activated window: ${result.window?.title || untitled}`), BUDGET.confirmMaxChars));
      }
      case 'click':
      case 'double_click':
      case 'right_click': {
        const target = clickParams(args);
        if (this.isBg()) {
          const routed = this.routeBgTarget(args, target);
          if (routed.error) return textResult(routed.error, true);
          return receiptResult(await this.host.call(def.name, routed.params));
        }
        if (!target.id) {
          const oob = this.shotSpaceError(args, sessionId);
          if (oob) return textResult(oob, true);
          const p = this.pointerCoords(args, sessionId);
          target.x = p.x;
          target.y = p.y;
        }
        return receiptResult(await this.host.call(def.name, target));
      }
      case 'type': {
        if (typeof args.text !== 'string') return textResult(L('type 需要 text 参数', 'type requires text parameter'), true);
        const target = clickParams(args);
        if (this.isBg()) {
          const routed = this.routeBgTarget(args, target);
          if (routed.error) return textResult(routed.error, true);
          return receiptResult(await this.host.call('type', { ...routed.params, text: args.text }));
        }
        if (!target.id) {
          // 无目标 type（模型省略 id/x,y）= 「输入到当前焦点」（如 Ctrl+L 进地址栏
          // 后直接输入）：传 focused 让侧车跳过点击直接粘贴；缺坐标兜底成 (0,0)
          // 会点中屏幕左上角什么都输不进（实测事故）。前台模式 handle 本就不参与
          // 坐标换算（bg 概念），仅有 handle 没有 x/y 同样走 focused。
          if (typeof args.x !== 'number' && typeof args.y !== 'number') {
            return receiptResult(await this.host.call('type', { focused: true, text: args.text }));
          }
          const oob = this.shotSpaceError(args, sessionId);
          if (oob) return textResult(oob, true);
          const p = this.pointerCoords(args, sessionId);
          target.x = p.x;
          target.y = p.y;
        }
        return receiptResult(await this.host.call('type', { ...target, text: args.text }));
      }
      case 'scroll': {
        if (this.isBg()) {
          const target = clickParams(args);
          const routed = this.routeBgTarget(args, target);
          if (routed.error) return textResult(routed.error, true);
          return receiptResult(await this.host.call('scroll', { ...routed.params, delta: num(args.delta, 0) }));
        }
        const oob = this.shotSpaceError(args, sessionId);
        if (oob) return textResult(oob, true);
        const p = this.pointerCoords(args, sessionId);
        return receiptResult(await this.host.call('scroll', { x: p.x, y: p.y, delta: num(args.delta, 0) }));
      }
      case 'hotkey': {
        const keys = String(args.keys ?? '');
        if (!keys) return textResult(L('hotkey 需要 keys 参数', 'hotkey requires keys parameter'), true);
        if (this.isBg()) {
          const handle = typeof args.handle === 'number' ? args.handle : undefined;
          const id = typeof args.id === 'number' ? args.id : undefined;
          if (handle === undefined && id === undefined)
            return textResult(L('后台模式：hotkey 需要目标窗口（handle 或元素 id）', 'Background mode: hotkey requires a target window (handle or element id)'), true);
          const params: Record<string, unknown> = { keys, bg: true };
          if (handle !== undefined) params.handle = handle;
          if (id !== undefined) params.id = id;
          return receiptResult(await this.host.call('hotkey', params));
        }
        return receiptResult(await this.host.call('hotkey', { keys }));
      }
      case 'wait': {
        const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? args.seconds : 1;
        await cdpSleep(Math.max(0, Math.min(Math.round(seconds * 1000), 15_000)));
        return textResult(L(`已等待 ${seconds}s`, `Waited ${seconds}s`));
      }
      case 'wait_for_window': {
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim().toLowerCase() : '';
        const pid = typeof args.pid === 'number' ? args.pid : undefined;
        if (!title && pid === undefined) return textResult(L('wait_for_window 需要 title 或 pid 参数', 'wait_for_window requires title or pid parameter'), true);
        const timeoutMs = clampTimeoutMs(args.timeoutMs);
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const result = (await this.host.call('list_windows', {})) as {
            windows?: Array<{ title?: string; pid?: number }>;
          } | undefined;
          const matched = (result?.windows ?? []).find(
            (w) => (pid !== undefined && w.pid === pid) || (title !== '' && (w.title ?? '').toLowerCase().includes(title)),
          );
          if (matched)
            return textResult(
              L(`已等到窗口：${truncateMain(matched.title ?? '', BUDGET.confirmMaxChars)}`, `Window appeared: ${truncateMain(matched.title ?? '', BUDGET.confirmMaxChars)}`),
            );
          if (Date.now() >= deadline) {
            return textResult(L(`等待窗口超时（${timeoutMs}ms）`, `Timed out waiting for window (${timeoutMs}ms)`), true);
          }
          await cdpSleep(250);
        }
      }
      case 'launch':
        return this.runLaunch(args, sessionId);

      default:
        return textResult(L(`未实现的工具：${def.name}`, `Unimplemented tool: ${def.name}`), true);
    }
  }

  /**
   * launch：path/name 二选一（都缺 → isError；都给 → path 优先）+ args 透传。
   * cdp:true（Electron 应用 DOM 级接管）：先取 127.0.0.1 空闲端口并把
   * --remote-debugging-port 追加进 args 发给侧车，启动后轮询等 CDP 端口就绪
   * （首等 500ms 首试，失败每 500ms 重试，总预算 10s）再委托 attachCdpApp
   * 注入 browser 工具集；接管失败/未接线只降级提示，不影响已启动程序。
   */
  private async runLaunch(args: Record<string, unknown>, sessionId: string): Promise<ToolResult> {
    const path = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
    const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;
    if (!path && !name) return textResult(L('launch 需要 path 或 name 参数（二选一）', 'launch requires path or name parameter'), true);
    const extraArgs = Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === 'string') : [];
    const cdp = args.cdp === true;

    const launchArgs = [...extraArgs];
    let port = 0;
    if (cdp) {
      port = await findFreePort();
      launchArgs.push(`--remote-debugging-port=${port}`);
      // Chromium 单实例坑：同 user-data-dir 已有实例时，新进程把命令行转交旧实例
      // 后立即退出，调试端口永不监听（对用户日常开着的 Chrome launch cdp 必撞）。
      // 浏览器目标且用户未显式指定 --user-data-dir → 追加独立临时 profile（与受管
      // Chrome 的 browser-profile 目录分开，避免互撞）；Electron 应用不加 —— 改写
      // 其数据目录的代价（应用数据丢失）远大于撞锁。
      const explicitProfile = extraArgs.some((a) => a.toLowerCase().startsWith('--user-data-dir='));
      if (!explicitProfile && isBrowserLaunch(path ?? name)) {
        const profileDir = join(app.getPath('userData'), 'cdp-launch-profiles', String(port));
        mkdirSync(profileDir, { recursive: true });
        launchArgs.push(`--user-data-dir=${profileDir}`);
      }
    }
    const launchParams: Record<string, unknown> = { ...(path ? { path } : { name: name! }), args: launchArgs };
    if (this.isBg()) launchParams.bg = true;
    const receipt = (await this.host.call('launch', launchParams)) as
      | { resolvedPath?: unknown; pid?: unknown }
      | string
      | undefined;
    const resolvedPath = typeof receipt === 'object' && receipt && typeof receipt.resolvedPath === 'string' ? receipt.resolvedPath : undefined;
    const pid = typeof receipt === 'object' && receipt && typeof receipt.pid === 'number' ? receipt.pid : 0;
    let text = truncateMain(
      resolvedPath
        ? L(
            `已启动：${resolvedPath}${pid ? `（pid ${pid}）` : ''}`,
            `Launched: ${resolvedPath}${pid ? ` (pid ${pid})` : ''}`,
          )
        : String(receipt ?? 'ok'),
      BUDGET.confirmMaxChars,
    );

    if (cdp) {
      if (this.attachCdpApp) {
        const attach = this.attachCdpApp;
        const label = name ?? resolvedPath ?? path ?? 'app';
        const req = { port, label, pid, sessionId };
        // 失败两种形态（resolve {ok:false} / reject）统一归一成结果对象再判定。
        const attempt = (): Promise<{ ok: true } | { ok: false; error: string }> =>
          attach(req).catch((err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          }));
        // 轮询等应用把 CDP 端口拉起来：首等首试，失败按间隔重试直到预算耗尽；
        // 成功立即返回，预算耗尽只降级提示并记一条摘要（不影响已启动程序）。
        let waitedMs = CDP_FIRST_DELAY_MS;
        await cdpSleep(CDP_FIRST_DELAY_MS);
        let res = await attempt();
        // pid 已退出且端口从未就绪：几乎必然是 Chromium 单实例锁（命令行被既有
        // 实例接收后新进程自杀），端口永远不可能起来 —— 提前终止给可操作提示，
        // 不傻等预算（Electron 应用 requestSingleInstanceLock 同款表现）。
        let pidGone = false;
        while (!res.ok && waitedMs < CDP_ATTACH_BUDGET_MS) {
          if (pid > 0 && !isPidAlive(pid)) {
            pidGone = true;
            break;
          }
          await cdpSleep(CDP_RETRY_INTERVAL_MS);
          waitedMs += CDP_RETRY_INTERVAL_MS;
          res = await attempt();
        }
        if (res.ok) {
          text += L(
            '\nCDP 接管成功：已注入 browser 工具集（list_pages 可见）',
            '\nCDP attached successfully: browser toolset injected (check list_pages)',
          );
        } else if (pidGone) {
          log.warn('computer', 'CDP 接管失败：进程已退出（疑似单实例锁）', { port, pid, waitedMs });
          text += L(
            `\nCDP 接管失败：进程已退出（pid ${pid}），疑似单实例锁——命令行被已在运行的同类程序接收后新进程退出。请关闭已在运行的实例后重试；浏览器目标也可在 args 里显式指定独立的 --user-data-dir。`,
            `\nCDP attach failed: process exited (pid ${pid}), likely due to single-instance lock (command line handed off to an already-running instance). Close the running instance and retry, or pass a separate --user-data-dir in args for browsers.`,
          );
        } else {
          const shortErr = truncateMain(res.error, 120);
          log.warn('computer', 'CDP 接管轮询预算耗尽，降级处理', { port, pid, waitedMs, error: shortErr });
          text += L(
            `\nCDP 接管失败：等待 ${(waitedMs / 1000).toFixed(1)}s 后 CDP 未就绪（${shortErr}；程序已启动，可用 UIA/坐标继续操作）`,
            `\nCDP attach failed: CDP not ready after ${(waitedMs / 1000).toFixed(1)}s (${shortErr}; app is launched and can be controlled via UIA/coordinates)`,
          );
        }
      } else {
        text += L('\n（cdp 接管未接线，程序已正常启动）', '\n(CDP attach is not wired; app launched normally)');
      }
    }
    return textResult(text);
  }

  // ------------------------------------------------------------ 审批通道

  /**
   * 写动作审批：复用 PermissionSheet 通道（permission.request，origin:'computer'；
   * requestId 前缀 `computer:` 供 SessionManager 路由回本类）。无会话上下文时
   * 写动作直接拒绝（fail closed）。memKey / allKey 分别为「本会话允许」（按工具
   * 粒度）与「本会话允许全部」（域级，见 policy.grantKey / policy.writeAllGrantKey）
   * 应答时写入记忆的键。
   */
  private async requestApproval(
    sessionId: string,
    def: ComputerToolDef,
    args: Record<string, unknown>,
    summary: string,
    reason: string,
    memKey?: string,
    allKey?: string,
  ): Promise<boolean> {
    if (!sessionId || !this.target || this.target.isDestroyed()) {
      log.warn('computer', 'write action denied: no session context for approval', { tool: def.name });
      return false;
    }
    const preview = await this.buildPreview(def, args, summary, sessionId);
    const requestId = `computer:${randomUUID()}`;
    const envelope: EngineEventEnvelope = {
      sessionId,
      ts: Date.now(),
      event: {
        type: 'permission.request',
        turnId: 0,
        requestId,
        isQuestion: false,
        title: `${L('[桌面]', '[Desktop]')} ${summary}`,
        body: reason,
        options: [
          { optionId: 'allow', name: L('允许', 'Allow'), kind: 'allow_once' },
          { optionId: 'allow_session', name: L('本会话允许', 'Allow for session'), kind: 'allow_always' },
          { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' },
          // 域级授权追加在**最后**：桌面卡片按数组下标给数字快捷键（1/2/3=允许/本会话
          // 允许/拒绝），插在拒绝之前会让按 3 的老手感从「拒绝」变成「放行全部」。
          // 只在用户显式选择时生效（默认仍是按工具的最小权限档）。
          {
            optionId: ALLOW_SESSION_ALL_OPTION_ID,
            name: L('本会话允许全部', 'Allow all for session'),
            kind: 'allow_always',
            description: L(
              '本会话内放行全部电脑写操作（点击 / 键入 / 快捷键 / 启动程序），换会话或重启后失效',
              'Approve every desktop write action for this session (click / type / hotkey / launch); resets when the session ends',
            ),
          },
        ],
        origin: 'computer',
        computerAction: preview,
      },
    };
    // 发送/挂起/超时收尾统一交给 ApprovalBroker（叶子模块，见 infra/approvalBroker）。
    const approved = this.broker.request({ sessionId, envelope, memKey, allKey });
    log.info('computer', 'approval requested', { requestId, sessionId, tool: def.name, tier: def.tier });
    return approved;
  }

  /** SessionManager 应答路由的落点（requestId 前缀 `computer:` 已被拦截判定）。
   *  optionId 原样透传（与 BrowserService 同语义）：'allow'/'allow_session'/
   *  'allow_session_all' 判通过；'allow_session' 把本动作写入「本会话允许」记忆
   *  （按工具粒度），'allow_session_all' 写入域级记忆（覆盖全部 write 工具）。
   *  返回是否有匹配中的挂起审批（无则 false，供路由侧回退引擎通道）。 */
  answerPermission(requestId: string, optionId?: string): boolean {
    return this.broker.answer(requestId, optionId);
  }

  /** 审批卡动作回放素材：优先 desktopCapturer 抓取，无源时经侧车兜底 + 外发知悉。 */
  private async buildPreview(
    def: ComputerToolDef,
    args: Record<string, unknown>,
    summary: string,
    sessionId: string,
  ): Promise<ComputerActionPreview> {
    const preview: ComputerActionPreview = { tool: def.name, tier: def.tier, summary };
    if (typeof args.x === 'number') preview.x = args.x;
    if (typeof args.y === 'number') preview.y = args.y;

    try {
      const reqHandle = typeof args.handle === 'number' ? args.handle : undefined;
      const reuseMatches =
        reqHandle !== undefined
          ? this.screenshotTarget.kind === 'window' && this.screenshotTarget.handle === reqHandle
          : this.screenshotTarget.kind === 'screen';
      const reuseWindowMs = reqHandle !== undefined ? 15_000 : PREVIEW_SCREENSHOT_REUSE_MS;
      // 连续 write 的审批卡复用最近截屏（后台 handle 动作优先复用匹配的窗口图，避免回退抓用户前台遮挡画面）。
      if (
        this.screenshot &&
        this.screenshotSessionId === sessionId &&
        reuseMatches &&
        this.screenshotAt > 0 &&
        Date.now() - this.screenshotAt < reuseWindowMs
      ) {
        preview.previewImage = this.screenshot;
      } else {
        const data = await this.captureScreenJpeg();
        if (data) preview.previewImage = `data:image/jpeg;base64,${data}`;
      }
    } catch {
      /* 截图失败不阻塞审批 */
    }

    const engine = this.sessionInfo?.(sessionId)?.engine;
    preview.outbound = {
      captures: L('屏幕截图与动作结果（回执文本/截图）', 'Screenshots and action results (receipt text / screenshots)'),
      endpoint: engine
        ? L(`${engine} 引擎的模型端点`, `${engine} engine model endpoint`)
        : L('当前会话引擎的模型端点', 'Current session engine model endpoint'),
    };
    return preview;
  }

  /** 主屏缩略图唯一出口：优先 desktopCapturer 等比缩到 ≤maxDim，空源或异常时
   *  经运行中的侧车 capture_screen（Windows GDI CopyFromScreen / X11 import）兜底。 */
  private async capturePrimaryThumbnail(maxDim: number = BUDGET.screenshotMaxDim): Promise<NativeImage> {
    if (process.platform === 'darwin' && !this.hasDarwinScreenRecordingPermission()) {
      throw new Error(
        L(
          'macOS 缺少屏幕录制权限：请在「系统设置 → 隐私与安全性 → 屏幕录制」中允许 CyberSlots，并重新启动应用后重试。',
          'macOS Screen Recording permission is missing: enable CyberSlots in "System Settings -> Privacy & Security -> Screen Recording", restart the app, and try again.',
        ),
      );
    }
    const primary = screen.getPrimaryDisplay();
    const { width, height } = primary.size;
    // HiDPI 屏按物理像素请求缩略图并按 maxDim 等比封顶（不改坐标空间，仅提升画面文字清晰度）。
    const sf = primary.scaleFactor && primary.scaleFactor > 1 ? primary.scaleFactor : 1;
    const physW = Math.round(width * sf);
    const physH = Math.round(height * sf);
    const scale = Math.min(1, maxDim / Math.max(physW, physH));
    const thumbnailSize = {
      width: Math.max(1, Math.round(physW * scale)),
      height: Math.max(1, Math.round(physH * scale)),
    };
    let lastSourceCount = 0;
    let lastEmptyCount = 0;
    let capturerError: unknown;
    // 锁屏/桌面切换瞬间 desktopCapturer 会返回空帧 —— 稍候立即重试一次，仍空再走侧车兜底。
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await cdpSleep(EMPTY_FRAME_RETRY_DELAY_MS);
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
        lastSourceCount = sources.length;
        lastEmptyCount = sources.filter((s) => s.thumbnail.isEmpty()).length;
        const source = sources.find((s) => s.display_id === String(primary.id)) ?? sources[0];
        if (source && !source.thumbnail.isEmpty()) return source.thumbnail;
      } catch (err) {
        capturerError = err;
      }
    }
    log.warn('computer', 'desktopCapturer returned no valid screen source', {
      primaryId: primary.id,
      displaySize: `${width}x${height}`,
      sourceCount: lastSourceCount,
      emptyCount: lastEmptyCount,
      sidecarRunning: this.host.running,
    }, capturerError);
    if (this.host.running) {
      const b = primary.bounds;
      try {
        const res = (await this.host.call(
          'capture_screen',
          { maxDim, ...(b ? { x: b.x, y: b.y, w: b.width, h: b.height } : {}) },
          WINDOW_CAPTURE_TIMEOUT_MS,
        )) as
          | { image?: string; blank?: boolean }
          | undefined;
        if (res?.blank) {
          log.warn('computer', 'sidecar capture_screen returned nearly-solid blank frame', { maxDim });
        } else if (res?.image) {
          const img = nativeImage.createFromBuffer(Buffer.from(res.image, 'base64'));
          if (!img.isEmpty()) {
            log.info('computer', 'screen capture recovered via sidecar capture_screen fallback', { maxDim });
            return img;
          }
        }
      } catch (fallbackErr) {
        log.warn('computer', 'sidecar capture_screen fallback failed', { maxDim }, fallbackErr);
      }
    }
    if (process.platform === 'darwin' && !this.hasDarwinScreenRecordingPermission()) {
      throw new Error(
        L(
          'macOS 缺少屏幕录制权限：请在「系统设置 → 隐私与安全性 → 屏幕录制」中允许 CyberSlots，并重新启动应用后重试。',
          'macOS Screen Recording permission is missing: enable CyberSlots in "System Settings -> Privacy & Security -> Screen Recording", restart the app, and try again.',
        ),
      );
    }
    throw new Error(L('未获取到屏幕截图源', 'Failed to obtain a screen capture source'));
  }

  private assertDarwinAccessibility(): void {
    if (process.platform !== 'darwin') return;
    try {
      const check = systemPreferences?.isTrustedAccessibilityClient;
      if (typeof check === 'function') {
        const shouldPrompt = !this.darwinAxPrompted;
        if (check(shouldPrompt) === false) {
          this.darwinAxPrompted = true;
          throw new Error(
            L(
              'macOS 未授予辅助功能（Accessibility）权限：请在「系统设置 → 隐私与安全性 → 辅助功能」勾选 CyberSlots 后重试。',
              'macOS Accessibility permission is not granted: enable CyberSlots in "System Settings -> Privacy & Security -> Accessibility" and retry.',
            ),
          );
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('Accessibility')) throw err;
    }
  }

  /**
   * 后台模式平台预检（审批前拦截，避免弹审批卡让用户同意后才在侧车必然报错）：
   * - Windows（UIA + PostMessage）与 macOS（AX + CGEventPostToPid）全动作走侧车；
   * - Linux X11 无可靠的后台坐标/滚轮/热键投递机制，诚实前置拒绝。
   */
  private bgUnsupportedReason(def: ComputerToolDef, args: Record<string, unknown>): string | undefined {
    if (process.platform !== 'linux' || !this.isBg()) return undefined;
    if (def.name === 'scroll') {
      return L('后台模式：Linux X11 不支持后台滚轮投递，请改用前台模式', 'Background mode: Linux X11 does not support background scroll dispatch; switch to foreground mode');
    }
    if (def.name === 'hotkey') {
      return L('后台模式：Linux X11 不支持后台键击投递，请改用前台模式', 'Background mode: Linux X11 does not support background keystroke dispatch; switch to foreground mode');
    }
    if (def.name === 'double_click' || def.name === 'right_click') {
      return L(
        '后台模式：Linux X11 仅支持单击与文本写入的 tree 元素 id 动作，不支持双击或右键，请改用前台模式',
        'Background mode: Linux X11 only supports single click and text set by tree element id; double-click and right-click require foreground mode',
      );
    }
    if ((def.name === 'click' || def.name === 'type') && typeof args.id !== 'number') {
      return L(
        '后台模式：Linux X11 不支持 handle 坐标投递（仅支持 tree 元素 id），请先调用 tree 获取元素 id 或改用前台模式',
        'Background mode: Linux X11 does not support handle coordinate dispatch (only tree element id); call tree for an element id or switch to foreground mode',
      );
    }
    return undefined;
  }

  private hasDarwinScreenRecordingPermission(): boolean {
    try {
      const getMedia = systemPreferences?.getMediaAccessStatus;
      if (typeof getMedia !== 'function') return true;
      const status = getMedia('screen');
      return status !== 'denied' && status !== 'restricted';
    } catch {
      return true;
    }
  }

  /** 屏幕截图唯一出口：主屏缩略图 → JPEG q75；超预算先降质量重编、仍超再缩尺寸
   *  重抓，全档仍超才丢弃（返回 undefined）。按 sessionId 独立记账 shot 映射，禁止跨会话串用。 */
  private async captureScreenJpeg(opts: { sessionId?: string; recordManual?: boolean } = {}): Promise<string | undefined> {
    let thumbnail = await this.capturePrimaryThumbnail();
    let b64 = thumbnail.toJPEG(BUDGET.screenshotQuality).toString('base64');
    if (b64.length > BUDGET.screenshotDataUrlMaxChars) {
      b64 = thumbnail.toJPEG(SCREENSHOT_FALLBACK_QUALITY).toString('base64');
      if (b64.length > BUDGET.screenshotDataUrlMaxChars) {
        thumbnail = await this.capturePrimaryThumbnail(SCREENSHOT_FALLBACK_MAX_DIM);
        b64 = thumbnail.toJPEG(SCREENSHOT_FALLBACK_QUALITY).toString('base64');
      }
    }
    if (b64.length > BUDGET.screenshotDataUrlMaxChars) {
      log.warn('computer', 'screenshot exceeds budget after downgrade, dropped', { chars: b64.length });
      return undefined;
    }
    if (opts.sessionId) {
      this.screenshot = `data:image/jpeg;base64,${b64}`;
      this.screenshotAt = Date.now();
      this.screenshotSessionId = opts.sessionId;
      this.screenshotTarget = { kind: 'screen' };
    }
    const primary = screen.getPrimaryDisplay();
    const pointerSize = pointerSpaceSize(primary);
    const shot = thumbnail.getSize();
    const scale: ShotScale = {
      screenW: pointerSize.width,
      screenH: pointerSize.height,
      shotW: shot.width,
      shotH: shot.height,
      displayKey: primaryDisplayKey(primary),
    };
    if (opts.sessionId) {
      this.lastShotScaleBySession.set(opts.sessionId, scale);
    } else if (opts.recordManual) {
      this.lastManualShotScale = scale;
    }
    return b64;
  }

  private activeShotScale(sessionId: string): ShotScale | undefined {
    const sc = this.lastShotScaleBySession.get(sessionId);
    if (!sc) return undefined;
    if (sc.displayKey !== undefined && typeof screen?.getPrimaryDisplay === 'function') {
      const primary = screen.getPrimaryDisplay();
      if (primary && primaryDisplayKey(primary) !== sc.displayKey) {
        this.lastShotScaleBySession.delete(sessionId);
        return undefined;
      }
    }
    return sc;
  }

  /** 点击/输入/滚动坐标归一：默认桌面坐标（tree bbox 直接可用）；space='shot' 必须本会话已有有效截图基准。 */
  private pointerCoords(args: Record<string, unknown>, sessionId: string): { x: number; y: number } {
    const x = num(args.x, 0);
    const y = num(args.y, 0);
    if (args.space !== 'shot') return { x, y };
    const sc = this.activeShotScale(sessionId);
    if (!sc) {
      throw new Error(L('使用 space:"shot" 坐标前请先调用 screenshot() 获取主屏截图', 'Call screenshot() first to capture the primary display before using space:"shot" coordinates'));
    }
    return { x: (x * sc.screenW) / sc.shotW, y: (y * sc.screenH) / sc.shotH };
  }

  /** shot 空间越界与基准存在性校验：本会话缺少主屏截图基准或坐标超出 shotW x shotH 直接拒绝。 */
  private shotSpaceError(args: Record<string, unknown>, sessionId: string): string | undefined {
    if (args.space !== 'shot') return undefined;
    const sc = this.activeShotScale(sessionId);
    if (!sc) {
      return L(
        '使用 space:"shot" 坐标前请先调用 screenshot() 获取主屏截图（当前无有效截图坐标系）',
        'Call screenshot() first before using space:"shot" coordinates (no active screenshot coordinate system)',
      );
    }
    return checkImagePoint(args, { w: sc.shotW, h: sc.shotH }, L('截图', 'screenshot'));
  }

  /** 写后验证取帧：主屏缩略图 → toBitmap 原始像素 → 固定网格亮度采样。 */
  private async captureScreenSample(): Promise<Uint8Array | undefined> {
    const thumbnail = await this.capturePrimaryThumbnail();
    const bmp = thumbnail.toBitmap();
    const size = thumbnail.getSize();
    const pixels = size.width * size.height;
    if (pixels <= 0) return undefined;
    const channels = bmp.length / pixels;
    if (!Number.isInteger(channels) || channels < 3) return undefined;
    return sampleBitmap(bmp, size.width, size.height, channels);
  }

  /** 写后验证取帧（后台窗口模式）：capture_window 重拍该窗口 → b64 解码 →
   *  toBitmap → 同一采样管线。窗口关闭等失败返回 undefined（回退主屏 diff）。 */
  private async captureWindowSample(handle: number): Promise<Uint8Array | undefined> {
    const win = (await this.host.call('capture_window', { handle }, WINDOW_CAPTURE_TIMEOUT_MS)) as
      | { image?: string; imgW?: number; imgH?: number }
      | undefined;
    if (!win?.image || !win.imgW || !win.imgH) return undefined;
    const buf = Buffer.from(win.image, 'base64');
    const img = nativeImage.createFromBuffer(buf);
    const size = img.getSize();
    if (size.width <= 0 || size.height <= 0) return undefined;
    const bmp = img.toBitmap();
    const pixels = size.width * size.height;
    const channels = bmp.length / pixels;
    if (!Number.isInteger(channels) || channels < 3) return undefined;
    return sampleBitmap(bmp, size.width, size.height, channels);
  }

  /**
   * 写后自动验证：取最新帧采样并与上一帧比对，产出 `[verify] 屏幕像素变化 N%`
   * 摘要（<2% 追加「几乎无变化」提示）。首帧/分辨率变化/取帧失败 → 不产生摘要
   * （不阻塞动作结果）；采样只保留内存最后一帧。
   */
  private async verifyScreenChange(): Promise<string> {
    try {
      // 后台模式且存在最近窗口截图 → 用窗口 diff（被遮挡目标的主屏 diff 会
      // 误报「无变化」）；窗口取帧失败回退主屏路径。跨窗口/屏窗切换时不互比。
      if (this.isBg() && this.lastWinShot) {
        const handle = this.lastWinShot.handle;
        const sample = await this.captureWindowSample(handle);
        if (!sample) {
          // 窗口大概率已关闭：丢弃映射，后续动作自然要求重新 screenshot(handle)。
          this.lastWinShot = undefined;
        } else {
          const targetKey = `win:${handle}`;
          const prev = this.lastVerifyTarget === targetKey ? this.lastVerifySample : undefined;
          this.lastVerifyTarget = targetKey;
          this.lastVerifySample = sample;
          if (!prev || prev.length !== sample.length) return '';
          const pct = diffPercent(prev, sample);
          const line = L(`[verify] 窗口像素变化 ${pct.toFixed(1)}%`, `[verify] Window pixel change ${pct.toFixed(1)}%`);
          return pct < 2
            ? L(`${line}（几乎无变化，动作可能未生效，建议 screenshot 确认）`, `${line} (nearly unchanged; action may not have taken effect, consider screenshot to confirm)`)
            : line;
        }
      }
      const sample = await this.captureScreenSample();
      if (!sample) return '';
      const prev = this.lastVerifyTarget === 'screen' ? this.lastVerifySample : undefined;
      this.lastVerifyTarget = 'screen';
      this.lastVerifySample = sample;
      if (!prev || prev.length !== sample.length) return '';
      const pct = diffPercent(prev, sample);
      const line = L(`[verify] 屏幕像素变化 ${pct.toFixed(1)}%`, `[verify] Screen pixel change ${pct.toFixed(1)}%`);
      return pct < 2
        ? L(`${line}（几乎无变化，动作可能未生效，建议 screenshot 确认）`, `${line} (nearly unchanged; action may not have taken effect, consider screenshot to confirm)`)
        : line;
    } catch {
      return '';
    }
  }

  // ------------------------------------------------------------ 审计

  /** 动作历史 + 日志：只记摘要（动作类型/坐标或元素 id/耗时/成功否）；
   *  截图、控件树正文、输入文本内容绝不落盘。 */
  private recordAction(def: ComputerToolDef, summary: string, durationMs: number, ok: boolean, error?: string, sessionId?: string): void {
    const record: ComputerActionRecord = {
      sessionId,
      id: `ca-${++this.seq}`,
      tool: def.name,
      tier: def.tier as ComputerToolTier,
      summary,
      at: Date.now(),
      durationMs,
      ok,
      error,
    };
    this.actions.push(record);
    if (this.actions.length > ACTION_HISTORY_MAX) this.actions.splice(0, this.actions.length - ACTION_HISTORY_MAX);
    log.info('computer', 'tool executed', {
      tool: def.name,
      tier: def.tier,
      summary,
      durationMs,
      ok,
      ...(error ? { error: truncateMain(error, 200) } : {}),
    });
    this.pushState();
  }
}

// ------------------------------------------------------------ helpers

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function receiptResult(receipt: unknown): ToolResult {
  return textResult(truncateMain(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
}

/** 往工具结果文本末尾追加一行（首个 text 内容项；无则新建）。 */
function appendText(result: ToolResult, line: string): void {
  const first = result.content[0];
  if (first && first.type === 'text') first.text = `${first.text}\n${line}`;
  else result.content.unshift({ type: 'text', text: line });
}

/* 空闲端口探测已下沉 util/net（browser 与 computer 共用唯一实现）。 */

/** launch 目标是否为 Chromium 系浏览器主程序（按 path/name 的 basename 判定，
 *  兼容带/不带 .exe、全路径/裸名形态）。 */
function isBrowserLaunch(input?: string): boolean {
  if (!input) return false;
  const trimmed = input.trim().replace(/[\\/]+$/, '');
  const stem = (trimmed.split(/[\\/]/).pop() ?? '').replace(/\.(?:exe|app)$/i, '').toLowerCase();
  return BROWSER_LAUNCH_BASENAMES.has(stem);
}

/** pid 存活探测（信号 0 不实际发送）。Windows 上对存在但无权限的进程抛
 *  EPERM —— 同样算活着。 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 点击族参数归一：id 优先，其次 handle，最后 x/y（bg 模式 handle 坐标换算另见
 *  ComputerService.routeBgTarget）。 */
function clickParams(args: Record<string, unknown>): Record<string, unknown> {
  if (typeof args.id === 'number') return { id: args.id };
  if (typeof args.handle === 'number') return { handle: args.handle, x: num(args.x, 0), y: num(args.y, 0) };
  return { x: num(args.x, 0), y: num(args.y, 0) };
}

function num(v: unknown, dflt: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

function primaryDisplayKey(display: Electron.Display): string {
  const b = display.bounds ?? { x: 0, y: 0 };
  return `${display.id}:${b.x},${b.y},${display.size.width}x${display.size.height}@${display.scaleFactor ?? 1}`;
}

/** wait_for_window 超时预算：500ms–20s。 */
function clampTimeoutMs(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 10_000;
  return Math.max(500, Math.min(n, 20_000));
}
