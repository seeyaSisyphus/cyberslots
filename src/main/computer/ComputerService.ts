/**
 * ComputerService —— computer use 工具服务层（Windows / Linux X11 桌面，照 BrowserService 平移）。
 *
 * 职责：
 * 1. 经 ComputerHost 托管桌面侧车（Windows = DesktopSidecar.cs 编译产物，
 *    Linux/X11 = DesktopSidecar.py 直跑 python3；同一 stdio JSON Lines 协议）；
 * 2. 十一个工具原语（policy.COMPUTER_TOOLS）的执行 + 上下文预算硬约束；
 *    launch 支持 cdp:true（Electron 应用 DOM 级接管）：node:net 取空闲端口 →
 *    追加 --remote-debugging-port 启动 → 委托 attachCdpApp（由 index.ts 接线
 *    BrowserService 侧，未接线则降级提示不影响启动）；写动作成功后自动
 *    screen diff 验证（[verify] 屏幕像素变化百分比，见 screenDiff.ts）；
 * 3. 客户端出口统一钩子：所有工具调用（含 MCP 转发来的）必经本类的分级
 *    闸口 —— read 放行 / write 强制审批 / 锁屏下 write 直接拒绝（锁屏状态
 *    由 setLockResolver 注入的解析器判定），不依赖引擎主动发起审批；审批
 *    频次精简：审批卡「本会话允许」记忆（按工具粒度）与 auto/yolo 免审批
 *    档直通可跳过审批，锁屏硬拒不吃记忆与直通（安全底线）；
 *    write 会话独占（桌面唯一，多会话互斥）：首个过闸 write 的会话获取占用
 *    （ownerSessionId 内存态），非 owner 的 write 连闸口都过不了（直接报错
 *    含占用会话标识与预计释放时间）；read（tree/screenshot）任何会话可用不
 *    抢占；释放四路 —— 空闲 10 分钟惰性 TTL / releaseSession 会话关闭回收 /
 *    releaseOwnerForSession 回合结束回收 / stop 强制释放；
 * 4. 审批建模为 permission.request（origin:'computer'）复用 PermissionSheet
 *    通道，应答由 SessionManager 按 requestId 前缀 `computer:` 路由回本类；
 *    审批卡动作回放截图用 Electron desktopCapturer（主屏、toJPEG(75)、
 *    ≤1568px）现抓，不经侧车；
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

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';

import { app, desktopCapturer, nativeImage, screen, type NativeImage, type WebContents } from 'electron';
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
import { codexMcpOverrideArgs } from '../extension/mcpProjection';
import { L } from '../i18n';
import { log } from '../log/logger';
import { sleep } from '../util/async';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { findFreePort } from '../util/net';
import { ActingLedger } from '../actingLedger';
import { ComputerHost } from './ComputerHost';
import { MCP_SERVER_NAME, MCP_SERVER_SCRIPT } from './mcpServerScript';
import { diffPercent, sampleBitmap } from './screenDiff';
import {
  BUDGET,
  COMPUTER_TOOLS,
  GrantMemory,
  OWNER_IDLE_TTL_MS,
  decideGate,
  decideOwner,
  grantKey,
  isAutoApproveMode,
  summarizeArgs,
  toolDef,
  toolsForMode,
  truncate,
  type ComputerToolDef,
} from './policy';

const APPROVAL_TIMEOUT_MS = 120_000;
/** tree 结果短缓存窗口：同状态连续 tree 免重复遍历（write 动作前立即失效）。 */
const TREE_CACHE_TTL_MS = 150;
/** 审批卡复用最近截屏的窗口。 */
const PREVIEW_SCREENSHOT_REUSE_MS = 1_500;
const ACTION_HISTORY_MAX = 100;
const CALL_BODY_MAX = 64 * 1024;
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
  // Linux 发行版包名变体（Debian/Ubuntu/Fedora 常见命名）。
  'google-chrome',
  'google-chrome-stable',
  'chromium-browser',
  'brave-browser',
  'microsoft-edge',
  'microsoft-edge-stable',
]);
/** 轮询等待（实现下沉 util/async，全仓唯一；测试仍可用假定时器接管避免真等）。 */
const cdpSleep = sleep;

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
interface ToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

interface PendingApproval {
  sessionId: string;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
  /** 「本会话允许」应答时写入记忆的键（grantKey 产出；undefined = 不可归键不记忆）。 */
  memKey?: string;
}

/** 桌面推流画质档位（ScreencastHub 按网络反馈逐档降级/回升）。 */
export interface ComputerStreamProfile {
  intervalMs: number;
  quality: number;
  /** 帧最长边像素上限（等比缩放）。 */
  maxDim: number;
}

/** 桌面推流帧：data = base64 JPEG；screenWidth/Height = 桌面物理尺寸（触控坐标反算用）。 */
export interface ComputerStreamFrame {
  data: string;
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
type SessionInfoResolver = (sessionId: string) => { engine: EngineId; permissionMode?: PermissionMode; planMode?: boolean } | undefined;

export class ComputerService {
  private readonly host = new ComputerHost();
  private target: WebContents | undefined;
  private status: ComputerServiceStatus = 'off';
  private error: string | undefined;

  private screenshot: string | undefined;
  /** 最近一次截图写入时间（审批卡复用判定）。 */
  private screenshotAt = 0;
  /** 最近一次截图的坐标映射：真实主屏尺寸 → 发给模型的压缩图尺寸。 */
  private lastShotScale: { screenW: number; screenH: number; shotW: number; shotH: number } | undefined;
  private actions: ComputerActionRecord[] = [];
  private seq = 0;
  /** 进行中工具执行账本（跨会话并发 + 回合结束可强制作废僵尸执行）。 */
  private readonly acting = new ActingLedger(() => this.pushState());

  private http: Server | undefined;
  private httpPort = 0;
  private readonly token = randomBytes(16).toString('hex');
  private readonly pending = new Map<string, PendingApproval>();
  /** 「本会话允许」授权记忆（内存态，stop 清空；键见 policy.grantKey）。 */
  private readonly grants = new GrantMemory();
  /** write 会话独占：当前占用会话（无 = 空闲）。桌面唯一，多会话写动作互斥。 */
  private ownerSessionId: string | undefined;
  /** 最后一次 owner 写动作时间戳（ms）——空闲 TTL 惰性判定的基准。 */
  private ownerLastActionAt = 0;
  private sessionInfo: SessionInfoResolver | undefined;
  private lockResolver: (() => boolean) | undefined;

  /** 远程控制事件旁路（docs/远程控制实施规格.md §4.6 #3）：审批直发点在既有
   *  target 路径上同步旁路 tap；!target 的 fail-closed 拒绝逻辑原样保留。 */
  private actionTap?: (envelope: EngineEventEnvelope) => void;

  /** 注册远程控制旁路回调（RemoteService；undefined = 取消）。 */
  setActionTap(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.actionTap = cb;
  }

  /** 写后自动验证：上一次写动作后的屏幕亮度采样（仅存内存最后一帧，stop 清空）。 */
  private lastVerifySample: Uint8Array | undefined;
  /** UIA 树短 TTL 缓存：模型常在同一状态连续调用 tree，避免重复全桌面遍历。 */
  private lastTreeText: string | undefined;
  private lastTreeIncludeShell: boolean | undefined;
  private lastTreeAt = 0;
  /** 最近一次窗口截图的坐标映射（后台模式 handle 坐标动作换算用）。 */
  private lastWinShot: { handle: number; winW: number; winH: number; imgW: number; imgH: number } | undefined;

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
    log.warn('computer', 'desktop sidecar exited; will auto-relaunch on next call', {});
    this.releaseOwner('侧车退出');
    this.acting.clear();
    this.lastVerifySample = undefined;
    this.lastWinShot = undefined;
    if (this.status === 'running') this.status = 'error';
    this.error = '桌面侧车已退出，下一次调用将自动重启';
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
    return {
      ownerSessionId: owner?.sessionId,
      ownerExpiresAt: owner ? owner.lastActionAt + OWNER_IDLE_TTL_MS : undefined,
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
      this.releaseOwner('空闲超时自动释放');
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
   * 再把「模型图像素坐标」按比例换算成侧车窗口矩形坐标 wx/wy。
   * 裸 x/y（无 id/handle）在后台模式拒绝——会被解析到遮挡在顶层的用户窗口。
   */
  private routeBgTarget(
    args: Record<string, unknown>,
    target: Record<string, unknown>,
  ): { params: Record<string, unknown>; error?: string } {
    if (target.id !== undefined) return { params: { id: target.id, bg: true } };
    const handle = target.handle;
    if (handle === undefined)
      return { params: {}, error: '后台模式：坐标动作需要元素 id 或窗口 handle（先 tree 或 screenshot(handle) 取图）' };
    if (this.lastWinShot?.handle !== handle)
      return { params: {}, error: '后台模式：使用 handle 坐标前需先对该窗口 screenshot(handle) 取图' };
    if (typeof args.x !== 'number' || typeof args.y !== 'number')
      return { params: {}, error: 'handle 动作需要 x/y（取自该窗口截图）' };
    const s = this.lastWinShot;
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

  private releaseOwner(reason: string): void {
    if (!this.ownerSessionId) return;
    log.info('computer', '电脑控制占用释放', { sessionId: this.ownerSessionId, reason });
    this.ownerSessionId = undefined;
    this.ownerLastActionAt = 0;
    // 占用释放即丢弃上一帧采样：跨会话/长时间间隔后的首帧只存不比对，
    // 避免拿旧屏幕对比产生「变化 N%」的误导。
    this.lastVerifySample = undefined;
    this.lastWinShot = undefined;
  }

  /**
   * 会话关闭回收（由 SessionManager 会话销毁路径接线调用）：占用者是它 →
   * 立即释放 write 独占；同时清该会话的「本会话允许」记忆键。幂等，不触碰
   * 其它会话的占用与记忆。
   */
  async releaseSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    this.turnEnded(sessionId);
    if (this.ownerSessionId === sessionId) this.releaseOwner('会话关闭');
    this.grants.deleteSession(sessionId);
    try {
      rmSync(join(this.mcpDir(), `claude-mcp-${sessionId}.json`), { force: true });
    } catch {
      /* 忽略 */
    }
    this.pushState();
  }

  /**
   * 回合结束回收（由 SessionManager turn.ended 接线调用）：占用者是它 → 立即
   * 释放 write 独占与防干扰穿透 —— 穿透不跨回合悬挂（用户可立即回本窗），
   * 其它会话也不必等空闲 TTL。不触碰「本会话允许」记忆；幂等。
   */
  releaseOwnerForSession(sessionId: string): void {
    if (sessionId && this.ownerSessionId === sessionId) this.releaseOwner('回合结束');
  }

  private pushState(): void {
    if (this.target && !this.target.isDestroyed()) {
      this.target.send(IPC.computerEvent, this.getState());
    }
    if (this.stateListeners.size > 0) {
      const state = this.getState();
      const actingSessions = this.acting.activeByKey;
      for (const cb of this.stateListeners) cb(state, actingSessions);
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
    this.acting.reset(sessionId);
    // reset 在聚合计数未归零时不触发 onEdge —— 显式补推让远程 acting 投影收口。
    this.pushState();
  }

  // ------------------------------------------------------------ 远程画面观测（手机端 screencast 源）

  /** 远程 acting 投影订阅（ScreencastHub）：状态快照 + 各会话进行中计数表。 */
  private readonly stateListeners = new Set<(state: ComputerPanelState, acting: ReadonlyMap<string, number>) => void>();
  /** 正在观测画面流的手机设备数（面板知悉徽标）。 */
  private remoteObservers = 0;
  /** 桌面推流订阅者（全局单流多路扇出：屏幕只有一块，所有观测会话共享同一抓帧循环）。 */
  private readonly streamSubs = new Set<{ onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void }>();
  private streamTimer: NodeJS.Timeout | undefined;
  private streamInFlight = false;
  private streamSample: Uint8Array | undefined;
  private streamLastSentAt = 0;
  private streamPaused = false;
  /** 推流失败日志节流：true = 连续失败期已记首条 warn，恢复成功前不再重复刷。 */
  private streamFailing = false;
  private streamProfile: ComputerStreamProfile = { intervalMs: 700, quality: 60, maxDim: 1280 };

  onStateChange(cb: (state: ComputerPanelState, acting: ReadonlyMap<string, number>) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  setRemoteObservers(n: number): void {
    if (this.remoteObservers === n) return;
    this.remoteObservers = n;
    this.pushState();
  }

  /**
   * 订阅桌面主屏推流（desktopCapturer 现抓 + 帧差跳帧，不经侧车）。锁屏期间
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
      this.streamPaused = false;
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
        if (this.streamSubs.size === 0 && this.streamTimer) {
          clearInterval(this.streamTimer);
          this.streamTimer = undefined;
          this.streamSample = undefined;
          this.streamFailing = false;
          log.info('computer', 'screen stream stopped', {});
        }
      },
    };
  }

  private async streamTick(): Promise<void> {
    if (this.streamInFlight || this.streamSubs.size === 0) return;
    this.streamInFlight = true;
    try {
      if (this.isLocked()) {
        if (!this.streamPaused) {
          this.streamPaused = true;
          for (const s of this.streamSubs) s.onState({ paused: true, reason: 'locked' });
        }
        return;
      }
      const thumbnail = await this.capturePrimaryThumbnail(this.streamProfile.maxDim);
      if (this.streamFailing) {
        this.streamFailing = false;
        log.info('computer', 'screen stream capture recovered', {});
      }
      const size = thumbnail.getSize();
      if (size.width <= 0 || size.height <= 0) return;
      // 帧差跳帧：画面没变不重复发（心跳带宽浪费）；至多 4s 强制一帧保活。
      const bmp = thumbnail.toBitmap();
      const channels = bmp.length / (size.width * size.height);
      const now = Date.now();
      if (Number.isInteger(channels) && channels >= 3) {
        const sample = sampleBitmap(bmp, size.width, size.height, channels);
        const prev = this.streamSample;
        this.streamSample = sample;
        if (prev && prev.length === sample.length && diffPercent(prev, sample) < 1.2 && now - this.streamLastSentAt < 4000) return;
      }
      this.streamLastSentAt = now;
      const primary = screen.getPrimaryDisplay();
      const frame: ComputerStreamFrame = {
        data: thumbnail.toJPEG(this.streamProfile.quality).toString('base64'),
        width: size.width,
        height: size.height,
        screenWidth: primary.size.width,
        screenHeight: primary.size.height,
      };
      if (this.streamPaused) {
        this.streamPaused = false;
        for (const s of this.streamSubs) s.onState({ paused: false });
      }
      for (const s of this.streamSubs) s.onFrame(frame);
    } catch (err) {
      // 连续失败期只记首条（锁屏/显卡瞬断会按 intervalMs 逐帧刷屏），恢复记一条 info。
      if (!this.streamFailing) {
        this.streamFailing = true;
        log.warn('computer', 'screen stream capture failed', { error: err instanceof Error ? err.message : String(err) });
      }
      if (!this.streamPaused) {
        this.streamPaused = true;
        for (const s of this.streamSubs) s.onState({ paused: true, reason: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      this.streamInFlight = false;
    }
  }

  /** 手动高质量单帧（手机端下拉刷新兜底）：复用审批截图同一取帧路径。 */
  async captureNow(): Promise<{ data: string; width: number; height: number } | undefined> {
    const data = await this.captureScreenJpeg();
    if (!data) return undefined;
    const sc = this.lastShotScale;
    return { data, width: sc?.shotW ?? 0, height: sc?.shotH ?? 0 };
  }

  /**
   * 远程用户触控注入（用户亲自操作通道，已口令放行）：不产生审批，但保留
   * 锁屏硬拒（安全底线）与 write 独占互斥（注入即获取/续租本会话占用，防
   * 与 AI 会话同时写桌面）。坐标为桌面物理像素（hub 已从帧坐标反算）。
   * 文字经侧车剪贴板粘贴路径（中文 IME 安全），内容不落日志只记长度。
   */
  async remoteInput(sessionId: string, action: RemoteInputAction): Promise<void> {
    if (process.platform !== 'win32' && process.platform !== 'linux') {
      throw new Error(`computer use 目前支持 Windows 与 Linux（X11 会话），当前平台 ${process.platform} 不支持。`);
    }
    if (!this.settings.get().computerUse) throw new Error('computer use 未开启');
    if (this.isLocked()) throw new Error('locked');
    await this.ensure();
    this.acquireOwner(sessionId);
    const gen = this.beginActing(sessionId);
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
      log.info('computer', 'remote input injected', {
        kind: action.kind,
        sessionId,
        durationMs: Date.now() - t0,
        ok: true,
        ...(action.kind === 'text' ? { textLength: action.text.length } : {}),
      });
    } catch (err) {
      log.warn('computer', 'remote input failed', { kind: action.kind, sessionId, error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      this.endActing(sessionId, gen);
    }
  }

  // ------------------------------------------------------------ 生命周期

  /** 懒启动：侧车编译/拉起 + loopback HTTP 出口 + MCP 脚本物化（幂等）。 */
  async ensure(): Promise<ComputerPanelState> {
    if (process.platform !== 'win32' && process.platform !== 'linux') {
      throw new Error(`computer use 目前支持 Windows 与 Linux（X11 会话），当前平台 ${process.platform} 不支持。`);
    }
    if (!this.settings.get().computerUse) {
      throw new Error('computer use 未开启（settings.computerUse=false）。请在设置中打开后重试。');
    }
    if (this.status === 'running' && this.host.running) return this.getState();
    if (this.status === 'starting') {
      // 等待进行中的启动收敛（host 内部已去重，这里只做状态对齐）。
      await this.host.ensure().catch(() => undefined);
      return this.getState();
    }
    this.status = 'starting';
    this.error = undefined;
    this.pushState();
    try {
      await this.host.ensure();
      this.materializeMcpScript();
      await this.ensureHttp();
      this.status = 'running';
      log.info('computer', 'service ready', { httpPort: this.httpPort });
    } catch (err) {
      this.status = 'error';
      this.error = err instanceof Error ? err.message : String(err);
      log.error('computer', 'service start failed', {}, err);
    }
    this.pushState();
    return this.getState();
  }

  /** 关停（幂等）：拒掉挂起审批 → 停桌面推流 → 关 HTTP → 树杀侧车。 */
  async stop(): Promise<void> {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(false);
      this.emitResolved(p.sessionId, id, undefined);
    }
    this.pending.clear();
    this.grants.clear();
    this.releaseOwner('服务停止');
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = undefined;
    }
    this.streamSubs.clear();
    this.streamSample = undefined;
    this.lastVerifySample = undefined;
    this.lastWinShot = undefined;
    this.invalidateTreeCache();
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
    this.http = undefined;
    this.httpPort = 0;
    try {
      rmSync(join(this.mcpDir(), 'endpoint.json'), { force: true });
    } catch {
      /* 忽略 */
    }
    this.host.stop();
    this.acting.clear();
    this.status = 'off';
    log.info('computer', 'service stopped');
    this.pushState();
  }

  // ------------------------------------------------------------ MCP 注册面

  /** ACP（kimi/omp）newSession 的 mcpServers 规格（stdio，每会话携带 sessionId）。 */
  acpMcpServers(sessionId: string): McpServerStdio[] {
    return [
      {
        name: MCP_SERVER_NAME,
        command: process.execPath,
        args: [this.mcpScriptPath()],
        env: Object.entries(this.mcpEnv(sessionId)).map(([name, value]) => ({ name, value })),
      },
    ];
  }

  /** claude --mcp-config 配置文件路径：与用户 claudeMcpConfig 合并后按会话物化
   *  （per-session 文件：sessionId env 随会话不同，共享文件会互相覆写）。 */
  claudeMcpConfigPath(sessionId: string): string {
    const ours = {
      [MCP_SERVER_NAME]: {
        command: process.execPath,
        args: [this.mcpScriptPath()],
        env: this.mcpEnv(sessionId),
      },
    };
    let merged: Record<string, unknown> = {};
    const userPath = this.settings.get().claudeMcpConfig;
    if (userPath && existsSync(userPath)) {
      try {
        const parsed = JSON.parse(readFileSync(userPath, 'utf8')) as { mcpServers?: Record<string, unknown> };
        merged = parsed.mcpServers ?? {};
      } catch (err) {
        log.warn('computer', '用户 claudeMcpConfig 解析失败，仅注册受管桌面 MCP', { userPath }, err);
      }
    }
    const file = join(this.mcpDir(), `claude-mcp-${sessionId}.json`);
    writeJsonAtomicSync(file, { mcpServers: { ...merged, ...ours } });
    return file;
  }

  /** codex `-c mcp_servers.*` 配置覆盖参数（值一律 smol-toml 序列化，见
   *  mcpProjection；spawn 走 argv 无 shell 转义）。 */
  codexConfigArgs(sessionId: string): string[] {
    return codexMcpOverrideArgs(MCP_SERVER_NAME, {
      command: process.execPath,
      args: [this.mcpScriptPath()],
      env: this.mcpEnv(sessionId),
    });
  }

  /** 未接线的引擎面（opencode 共享 server / antigravity / kimi-KAP）—— 降级记录。 */
  logDegraded(engine: EngineId): void {
    log.info('computer', 'engine MCP surface not wired, computer tools degraded off for this engine', { engine });
  }

  private mcpEnv(sessionId: string): Record<string, string> {
    return {
      ELECTRON_RUN_AS_NODE: '1',
      CYBERSLOTS_MCP_MANIFEST: this.manifestJson(),
      // 端口不烘进 spec：会话创建时 HTTP 出口可能尚未拉起。脚本每次调用
      // 现读 endpoint.json（ensureHttp 落盘），杜绝「spec 端口=0」竞态。
      CYBERSLOTS_MCP_PORTFILE: join(this.mcpDir(), 'endpoint.json'),
      CYBERSLOTS_MCP_TOKEN: this.token,
      CYBERSLOTS_SESSION_ID: sessionId,
    };
  }

  private manifestJson(): string {
    return JSON.stringify(
      toolsForMode(this.settings.get().computerUseMode ?? 'foreground').map(
        (t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }),
      ),
    );
  }

  private mcpDir(): string {
    const dir = join(app.getPath('userData'), 'computer-mcp');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private mcpScriptPath(): string {
    // spec 创建可能早于 ensure()（引擎会话建档即注册 MCP）——物化必须随取随做；
    // 同时后台拉起 HTTP 出口，保证引擎侧首次 tools/call 时 endpoint.json 已存在
    // （browser 侧靠 warmEndpoint 由 app 启动时调用，这里在 spec 创建点自愈）。
    this.materializeMcpScript();
    if (this.settings.get().computerUse) {
      void this.ensureHttp().catch((err) => log.warn('computer', 'mcp endpoint warm failed', {}, err));
    }
    return join(this.mcpDir(), 'server.mjs');
  }

  /** 物化 MCP server 脚本（内容比对后幂等覆写，版本升级自动刷新）。 */
  private materializeMcpScript(): void {
    const file = join(this.mcpDir(), 'server.mjs');
    const stale = !existsSync(file) || readFileSync(file, 'utf8') !== MCP_SERVER_SCRIPT;
    if (stale) writeFileSync(file, MCP_SERVER_SCRIPT, 'utf8');
  }

  // ------------------------------------------------------------ HTTP 出口

  /** loopback HTTP 出口：MCP 脚本 tools/call 的统一入口（Bearer token 鉴权）。 */
  private async ensureHttp(): Promise<void> {
    if (this.http) return;
    this.http = createServer((req, res) => {
      void (async () => {
        try {
          if (req.method === 'GET' && req.url === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            return;
          }
          if (req.method !== 'POST' || req.url !== '/call') {
            res.writeHead(404).end();
            return;
          }
          if (req.headers.authorization !== `Bearer ${this.token}`) {
            res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
            return;
          }
          const body = await readBody(req, CALL_BODY_MAX);
          const { sessionId, name, args } = JSON.parse(body) as {
            sessionId?: string;
            name?: string;
            args?: Record<string, unknown>;
          };
          if (!name) throw new Error('missing tool name');
          // 审计：受管 stdio MCP 子进程一律带 X-Cyberslots-Client 头（见
          // mcpServerScript）；缺头的调用多半是本机其它进程读到 token 直连
          // loopback —— 不阻断（token 已鉴权），但留痕供排查。
          if (typeof req.headers['x-cyberslots-client'] !== 'string' || !req.headers['x-cyberslots-client']) {
            log.warn('computer', 'external MCP caller (no stdio client marker)', { tool: name, sessionId });
          }
          const result = await this.execute(sessionId ?? '', name, args ?? {});
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: msg }));
        }
      })();
    });
    await new Promise<void>((resolve, reject) => {
      this.http!.once('error', reject);
      this.http!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.http.address();
    this.httpPort = typeof address === 'object' && address ? address.port : 0;
    // 端点落盘：MCP 脚本每次调用现读（spec 创建早于 HTTP 拉起的竞态解）。
    writeJsonAtomicSync(join(this.mcpDir(), 'endpoint.json'), { port: this.httpPort });
  }

  // ------------------------------------------------------------ 工具执行（出口统一钩子）

  /**
   * 所有动作执行的必经路径（MCP 转发 / 未来面板直调都走这里）：
   * 分级闸口（含锁屏拒绝）→ 审批（如需要）→ 侧车/截图执行 → 摘要审计 +
   * 历史 + 状态推送。
   */
  async execute(sessionId: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const def = toolDef(name);
    if (!def) return textResult(`未知工具：${name}`, true);
    if (!this.settings.get().computerUse) return textResult('computer use 未开启', true);

    const startedAt = Date.now();
    const summary = summarizeArgs(name, args);
    let ok = false;
    let error: string | undefined;
    let actingGeneration: number | undefined;
    try {
      // 双保险（同 BrowserService.execute 的 CDP 活性检查）：status 还挂着
      // running 但侧车进程已死（钩子竞态/漏投）时，这里也能当场自愈。
      if (this.status === 'running' && !this.host.running) this.onHostGone();
      if (this.status !== 'running') await this.ensure();
      if (this.status !== 'running') {
        error = `受管桌面未就绪：${this.error ?? this.status}`;
        return textResult(error, true);
      }

      const gate = decideGate(def, this.isLocked());
      if (gate.decision === 'deny') {
        error = gate.reason;
        return textResult(gate.reason, true);
      }
      actingGeneration = this.beginActing(sessionId);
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
        const sessInfo = this.sessionInfo?.(sessionId);
        const autoMode = isAutoApproveMode(sessInfo?.permissionMode, sessInfo?.planMode);
        const remembered = !!memKey && this.grants.has(memKey);
        // 锁屏硬拒在 decideGate 层先生效，不受记忆与免审批档影响（安全底线）。
        if (autoMode || remembered) {
          if (autoMode) {
            log.info('computer', '免审批档直通：跳过审批直接执行', { tool: def.name, tier: def.tier, mode: sessInfo?.permissionMode, sessionId });
          } else {
            log.debug('computer', 'session 记忆命中：跳过审批直接执行', { tool: def.name, memKey });
          }
        } else {
          const approved = await this.requestApproval(sessionId, def, args, summary, gate.reason, memKey);
          if (!approved) {
            error = '用户拒绝或审批超时';
            return textResult(`动作被拒绝：${summary}`, true);
          }
          // 审批最长等 120s，期间用户可能锁屏 —— 执行前再查一次。
          if (this.isLocked()) {
            error = '审批通过后会话已进入锁屏状态，写动作未执行';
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
      if (!ok) error = result.content[0]?.type === 'text' ? result.content[0].text : '执行失败';
      // 写后自动验证：成功的写动作与上一帧比对屏幕像素变化（首帧/无法比对时不追加）。
      if (ok && def.tier === 'write') {
        const verify = await this.verifyScreenChange();
        if (verify) appendText(result, verify);
      }
      return result;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return textResult(`执行失败：${error}`, true);
    } finally {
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
          const win = (await this.host.call('capture_window', { handle }, WINDOW_CAPTURE_TIMEOUT_MS)) as
            | { image?: string; handle?: number; w?: number; h?: number; imgW?: number; imgH?: number; blank?: boolean }
            | undefined;
          if (!win?.image || !win.w || !win.h || !win.imgW || !win.imgH) {
            return textResult('窗口截图失败（handle 无效 / 窗口已最小化 / 目标不支持）', true);
          }
          if (win.image.length > BUDGET.screenshotDataUrlMaxChars) {
            log.warn('computer', 'window screenshot exceeds budget, dropped', { handle, chars: win.image.length });
            return textResult('窗口截图超出预算上限，已丢弃', true);
          }
          this.screenshot = `data:image/jpeg;base64,${win.image}`;
          this.screenshotAt = Date.now();
          this.lastWinShot = { handle, winW: win.w, winH: win.h, imgW: win.imgW, imgH: win.imgH };
          // blank = 侧车判定近纯色空图（GPU 直出/被遮挡时 PrintWindow「成功」返回灰图，
          // 实测 Firefox 被遮挡即如此）——必须明示模型不要据废图操作。
          const blankWarn = win.blank
            ? '⚠ 本图近乎纯色：目标窗口内容未真实绘制（被遮挡/GPU 直出时抓不到），不要据本图判断页面内容或坐标；可 activate 恢复后用主屏截图（不带 handle）。'
            : '（遮挡不影响，最小化不可）。';
          const note =
            `[screenshot] 已捕获窗口 handle=${handle}${blankWarn}` +
            `本图 ${win.imgW}x${win.imgH}（窗口 ${win.w}x${win.h}）。` +
            '后台坐标动作：传 handle=' + handle + ' + 本图像素坐标 x/y。';
          return {
            content: [
              { type: 'image', data: win.image, mimeType: 'image/jpeg' },
              { type: 'text', text: note },
            ],
          };
        }
        // 锁屏下 desktopCapturer 抓的是 Winlogon 安全桌面 → 必返空帧报错；read 闸口
        // 放行后在此收口（handle 窗口截图走侧车 PrintWindow，不经 desktopCapturer 不受影响）。
        if (this.isLocked()) return textResult('当前 Windows 会话处于锁屏状态，无法截取屏幕（锁屏画面不出主机，解锁后重试）', true);
        const data = await this.captureScreenJpeg();
        if (!data) return textResult('截图超出预算上限，已丢弃', true);
        this.screenshot = `data:image/jpeg;base64,${data}`;
        const sc = this.lastShotScale;
        const note = sc
          ? `[screenshot] 主屏 ${sc.screenW}x${sc.screenH} → 已缩放为 ${sc.shotW}x${sc.shotH}。后续 click/type/scroll 若使用本图像素坐标请传 space:"shot"（自动换算回真实桌面）；tree 元素坐标是桌面物理像素，直接传即可。`
          : '[screenshot] 已捕获主屏截图';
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
        this.lastTreeText = truncate(tree ?? '', BUDGET.treeMaxChars);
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
        return textResult(truncate([header, ...lines].join('\n'), BUDGET.treeMaxChars));
      }
      case 'activate': {
        const params: Record<string, unknown> = {};
        if (typeof args.handle === 'number') params.handle = args.handle;
        else if (typeof args.pid === 'number') params.pid = args.pid;
        else if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
        else return textResult('activate 需要 handle/pid/title 之一', true);
        if (this.isBg()) params.bg = true;
        const result = (await this.host.call('activate', params)) as
          | { ok?: boolean; mode?: string; window?: { title?: string } }
          | undefined;
        if (!result?.ok) return textResult('activate 失败：未找到目标窗口或无法置前', true);
        if (this.isBg()) {
          const title = result.window?.title || '(无标题)';
          const msg =
            result.mode === 'restored'
              ? `已恢复窗口（后台模式：不抢占焦点）：${title}`
              : `窗口未最小化，后台模式不改变焦点与层级：${title}`;
          return textResult(truncate(msg, BUDGET.confirmMaxChars));
        }
        return textResult(truncate(`已激活窗口：${result.window?.title || '(无标题)'}`, BUDGET.confirmMaxChars));
      }
      case 'click':
      case 'double_click':
      case 'right_click': {
        const target = clickParams(args);
        if (this.isBg()) {
          const routed = this.routeBgTarget(args, target);
          if (routed.error) return textResult(routed.error, true);
          const receipt = await this.host.call(def.name, routed.params);
          return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
        }
        if (!target.id) {
          const p = this.pointerCoords(args);
          target.x = p.x;
          target.y = p.y;
        }
        const receipt = await this.host.call(def.name, target);
        return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
      }
      case 'type': {
        if (typeof args.text !== 'string') return textResult('type 需要 text 参数', true);
        const target = clickParams(args);
        if (this.isBg()) {
          const routed = this.routeBgTarget(args, target);
          if (routed.error) return textResult(routed.error, true);
          const receipt = await this.host.call('type', { ...routed.params, text: args.text });
          return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
        }
        if (!target.id) {
          // 无目标 type（模型省略 id/x,y）= 「输入到当前焦点」（如 Ctrl+L 进地址栏
          // 后直接输入）：传 focused 让侧车跳过点击直接粘贴；缺坐标兜底成 (0,0)
          // 会点中屏幕左上角什么都输不进（实测事故）。前台模式 handle 本就不参与
          // 坐标换算（bg 概念），仅有 handle 没有 x/y 同样走 focused。
          if (typeof args.x !== 'number' && typeof args.y !== 'number') {
            const receipt = await this.host.call('type', { focused: true, text: args.text });
            return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
          }
          const p = this.pointerCoords(args);
          target.x = p.x;
          target.y = p.y;
        }
        const receipt = await this.host.call('type', { ...target, text: args.text });
        return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
      }
      case 'scroll': {
        if (this.isBg()) {
          const target = clickParams(args);
          const routed = this.routeBgTarget(args, target);
          if (routed.error) return textResult(routed.error, true);
          const receipt = await this.host.call('scroll', { ...routed.params, delta: num(args.delta, 0) });
          return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
        }
        const p = this.pointerCoords(args);
        const receipt = await this.host.call('scroll', { x: p.x, y: p.y, delta: num(args.delta, 0) });
        return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
      }
      case 'hotkey': {
        const keys = String(args.keys ?? '');
        if (!keys) return textResult('hotkey 需要 keys 参数', true);
        if (this.isBg()) {
          const handle = typeof args.handle === 'number' ? args.handle : undefined;
          const id = typeof args.id === 'number' ? args.id : undefined;
          if (handle === undefined && id === undefined)
            return textResult('后台模式：hotkey 需要目标窗口（handle 或元素 id）', true);
          const params: Record<string, unknown> = { keys, bg: true };
          if (handle !== undefined) params.handle = handle;
          if (id !== undefined) params.id = id;
          const receipt = await this.host.call('hotkey', params);
          return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
        }
        const receipt = await this.host.call('hotkey', { keys });
        return textResult(truncate(String(receipt ?? 'ok'), BUDGET.confirmMaxChars));
      }
      case 'wait': {
        const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? args.seconds : 1;
        await cdpSleep(Math.max(0, Math.min(Math.round(seconds * 1000), 15_000)));
        return textResult(`已等待 ${seconds}s`);
      }
      case 'wait_for_window': {
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim().toLowerCase() : '';
        const pid = typeof args.pid === 'number' ? args.pid : undefined;
        if (!title && pid === undefined) return textResult('wait_for_window 需要 title 或 pid 参数', true);
        const timeoutMs = clampTimeoutMs(args.timeoutMs);
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const result = (await this.host.call('list_windows', {})) as {
            windows?: Array<{ title?: string; pid?: number }>;
          } | undefined;
          const matched = (result?.windows ?? []).find(
            (w) => (pid !== undefined && w.pid === pid) || (title !== '' && (w.title ?? '').toLowerCase().includes(title)),
          );
          if (matched) return textResult(`已等到窗口：${truncate(matched.title ?? '', BUDGET.confirmMaxChars)}`);
          if (Date.now() >= deadline) {
            return textResult(`等待窗口超时（${timeoutMs}ms）`, true);
          }
          await cdpSleep(250);
        }
      }
      case 'launch':
        return this.runLaunch(args, sessionId);

      default:
        return textResult(`未实现的工具：${def.name}`, true);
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
    if (!path && !name) return textResult('launch 需要 path 或 name 参数（二选一）', true);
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
    const receipt = (await this.host.call('launch', { ...(path ? { path } : { name: name! }), args: launchArgs })) as
      | { resolvedPath?: unknown; pid?: unknown }
      | string
      | undefined;
    const resolvedPath = typeof receipt === 'object' && receipt && typeof receipt.resolvedPath === 'string' ? receipt.resolvedPath : undefined;
    const pid = typeof receipt === 'object' && receipt && typeof receipt.pid === 'number' ? receipt.pid : 0;
    let text = truncate(
      resolvedPath ? `已启动：${resolvedPath}${pid ? `（pid ${pid}）` : ''}` : String(receipt ?? 'ok'),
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
          text += '\nCDP 接管成功：已注入 browser 工具集（list_pages 可见）';
        } else if (pidGone) {
          log.warn('computer', 'CDP 接管失败：进程已退出（疑似单实例锁）', { port, pid, waitedMs });
          text += `\nCDP 接管失败：进程已退出（pid ${pid}），疑似单实例锁——命令行被已在运行的同类程序接收后新进程退出。请关闭已在运行的实例后重试；浏览器目标也可在 args 里显式指定独立的 --user-data-dir。`;
        } else {
          log.warn('computer', 'CDP 接管轮询预算耗尽，降级处理', { port, pid, waitedMs, error: truncate(res.error, 120) });
          text += `\nCDP 接管失败：等待 ${(waitedMs / 1000).toFixed(1)}s 后 CDP 未就绪（${truncate(res.error, 120)}；程序已启动，可用 UIA/坐标继续操作）`;
        }
      } else {
        text += '\n（cdp 接管未接线，程序已正常启动）';
      }
    }
    return textResult(text);
  }

  // ------------------------------------------------------------ 审批通道

  /**
   * 写动作审批：复用 PermissionSheet 通道（permission.request，origin:'computer'；
   * requestId 前缀 `computer:` 供 SessionManager 路由回本类）。无会话上下文时
   * 写动作直接拒绝（fail closed）。memKey 为「本会话允许」应答时写入记忆的键
   * （见 policy.grantKey）。
   */
  private async requestApproval(
    sessionId: string,
    def: ComputerToolDef,
    args: Record<string, unknown>,
    summary: string,
    reason: string,
    memKey?: string,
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
        ],
        origin: 'computer',
        computerAction: preview,
      },
    };
    this.target.send(IPC.engineEvent, envelope);
    this.actionTap?.(envelope); // 远程旁路：与渲染层直发同时发生
    log.info('computer', 'approval requested', { requestId, sessionId, tool: def.name, tier: def.tier });

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.emitResolved(sessionId, requestId, undefined);
        log.warn('computer', 'approval timed out', { requestId, tool: def.name });
        resolve(false);
      }, APPROVAL_TIMEOUT_MS);
      this.pending.set(requestId, { sessionId, resolve, timer, memKey });
    });
  }

  /** SessionManager 应答路由的落点（requestId 前缀 `computer:` 已被拦截判定）。
   *  optionId 原样透传（与 BrowserService 同语义）：'allow'/'allow_session'
   *  判通过，'allow_session' 额外把本动作写入「本会话允许」记忆（有 memKey
   *  可归键时）。返回是否有匹配中的挂起审批（无则 false，供路由侧回退引擎
   *  通道）。 */
  answerPermission(requestId: string, optionId?: string): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    this.emitResolved(p.sessionId, requestId, optionId);
    log.info('computer', 'approval answered', { requestId, optionId: optionId ?? '(cancelled)' });
    if (optionId === 'allow_session' && p.memKey) {
      this.grants.add(p.memKey);
      log.info('computer', '本会话允许已写入记忆', { memKey: p.memKey });
    }
    p.resolve(optionId === 'allow' || optionId === 'allow_session');
    return true;
  }

  /** 解锁审批卡（超时/关停路径；用户应答路径渲染层已做乐观锁定，此事件兜底）。 */
  private emitResolved(sessionId: string, requestId: string, optionId: string | undefined): void {
    if (this.target && !this.target.isDestroyed()) {
      const envelope: EngineEventEnvelope = {
        sessionId,
        ts: Date.now(),
        event: { type: 'permission.resolved', requestId, optionId },
      };
      this.target.send(IPC.engineEvent, envelope);
      this.actionTap?.(envelope);
    }
  }

  /** 审批卡动作回放素材：审批时刻桌面截图（desktopCapturer，不经侧车）+ 外发知悉。 */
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
      // 连续 write 的审批卡复用 1.5s 内的现成截屏，省一次全屏抓帧。
      if (this.screenshot && this.screenshotAt > 0 && Date.now() - this.screenshotAt < PREVIEW_SCREENSHOT_REUSE_MS) {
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
      captures: '屏幕截图与动作结果（回执文本/截图）',
      endpoint: engine ? `${engine} 引擎的模型端点` : '当前会话引擎的模型端点',
    };
    return preview;
  }

  /** 主屏缩略图唯一出口（desktopCapturer、等比缩到 ≤maxDim，不经侧车）：
   *  截图工具、写后自动验证与桌面推流共用同一条取帧路径。 */
  private async capturePrimaryThumbnail(maxDim: number = BUDGET.screenshotMaxDim): Promise<NativeImage> {
    const primary = screen.getPrimaryDisplay();
    const { width, height } = primary.size;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const thumbnailSize = {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    };
    // 锁屏/桌面切换瞬间 desktopCapturer 会返回空帧 —— 稍候立即重试一次，仍空才抛错。
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await cdpSleep(EMPTY_FRAME_RETRY_DELAY_MS);
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
      const source = sources.find((s) => s.display_id === String(primary.id)) ?? sources[0];
      if (source && !source.thumbnail.isEmpty()) return source.thumbnail;
    }
    throw new Error('未获取到屏幕截图源');
  }

  /** 屏幕截图唯一出口：主屏缩略图 → JPEG q75；超预算先降质量重编、仍超再缩尺寸
   *  重抓，全档仍超才丢弃（返回 undefined）。 */
  private async captureScreenJpeg(): Promise<string | undefined> {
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
    this.screenshotAt = Date.now();
    const primary = screen.getPrimaryDisplay();
    const shot = thumbnail.getSize();
    this.lastShotScale = {
      screenW: primary.size.width,
      screenH: primary.size.height,
      shotW: shot.width,
      shotH: shot.height,
    };
    return b64;
  }

  /** 点击/输入/滚动坐标归一：默认桌面物理像素（tree bbox 直接可用，tree-first
   *  流程不再要求先截图建立坐标系）；space='shot' 且有本会话截图时把「最近截图
   *  坐标」等比换算回真实桌面。后台模式不走这里（routeBgTarget 按窗口图换算）。 */
  private pointerCoords(args: Record<string, unknown>): { x: number; y: number } {
    const x = num(args.x, 0);
    const y = num(args.y, 0);
    const sc = this.lastShotScale;
    if (args.space !== 'shot' || !sc) return { x, y };
    return { x: (x * sc.screenW) / sc.shotW, y: (y * sc.screenH) / sc.shotH };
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
      // 误报「无变化」）；窗口取帧失败回退主屏路径。
      if (this.isBg() && this.lastWinShot) {
        const handle = this.lastWinShot.handle;
        const sample = await this.captureWindowSample(handle);
        if (!sample) {
          // 窗口大概率已关闭：丢弃映射，后续动作自然要求重新 screenshot(handle)。
          this.lastWinShot = undefined;
        } else {
          const prev = this.lastVerifySample;
          this.lastVerifySample = sample;
          if (!prev || prev.length !== sample.length) return '';
          const pct = diffPercent(prev, sample);
          const line = `[verify] 窗口像素变化 ${pct.toFixed(1)}%`;
          return pct < 2 ? `${line}（几乎无变化，动作可能未生效，建议 screenshot 确认）` : line;
        }
      }
      const sample = await this.captureScreenSample();
      if (!sample) return '';
      const prev = this.lastVerifySample;
      this.lastVerifySample = sample;
      if (!prev || prev.length !== sample.length) return '';
      const pct = diffPercent(prev, sample);
      const line = `[verify] 屏幕像素变化 ${pct.toFixed(1)}%`;
      return pct < 2 ? `${line}（几乎无变化，动作可能未生效，建议 screenshot 确认）` : line;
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
      ...(error ? { error: truncate(error, 200) } : {}),
    });
    this.pushState();
  }
}

// ------------------------------------------------------------ helpers

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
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
  const stem = (input.split(/[\\/]/).pop() ?? '').replace(/\.exe$/i, '').toLowerCase();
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

/** wait_for_window 超时预算：500ms–20s。 */
function clampTimeoutMs(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 10_000;
  return Math.max(500, Math.min(n, 20_000));
}

function readBody(req: import('node:http').IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.setEncoding('utf8');
    req.on('data', (d: string) => {
      buf += d;
      if (buf.length > max) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}
