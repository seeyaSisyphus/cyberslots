/**
 * RpcHandler — 远程 RPC 方法路由（docs/远程控制实施规格.md §3.4/§3.5/§4.4）。
 *
 * 全部映射既有主进程 API，不发明新业务逻辑；额外做四件事：可见性守卫
 * （requireRemoteSession）、参数校验、session.send 的 nonce 去重、结果投影。
 * 内部异常一律回 -32603（message 不携带堆栈），完整堆栈只进日志。
 */

import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { app } from 'electron';

import type { EngineConfigsSnapshot, EngineId, SessionMeta } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import {
  isRemoteVisible,
  type EngineInfo,
  type PublicSettings,
  type RemoteCronTask,
  type RemoteFsListing,
  type RemoteMessage,
  type RemoteProjectEntry,
  type RemoteSessionWorkspaceUpdateResult,
  type RemoteWorkspaceEntry,
  type SafeSessionMeta,
  type SessionSummary,
} from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { readEngineConfigs } from '../config/engineConfigs';
import type { SessionManager } from '../engine/SessionManager';
import type { RaceManager } from '../race/RaceManager';
import { isRaceActive } from '@shared/race';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import { log } from '../log/logger';
import { UntrustedWorkspaceError, trustService } from '../trust/trustService';
import { DeviceRegistry, RemoteError } from './deviceRegistry';
import type { ApprovalTracker } from './approvalTracker';
import type { RemoteService } from './remoteService';
import { isAllowedImageMime, saveRemoteAttachments, type RemoteAttachmentInput } from './attachmentStore';
import { listDirs, listRoots } from './fsBrowse';
import { toPublicSettings, toRemoteCronTask, toRemoteMessages, toSafeMeta, toSessionSummary } from './settingsProjection';
import { generateTitle } from '../titleGen';
import type { DirectUsageRecorder } from '../usage/directUsage';

const SCOPE = 'remote.rpc';

/** session.send 附件上限：6 张 / base64 合计 ≤ 5MB（host ws maxPayload 8MB 内）。 */
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENTS_BASE64_TOTAL = 5 * 1024 * 1024;

export interface RpcCtx {
  connId: string;
  deviceId: string;
  deviceName?: string;
}

/** 会话守卫：存在且满足可见性策略（非 archived/sidechat/race）；隐藏会话按不存在处理。 */
function requireRemoteSession(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || !isRemoteVisible(m)) throw new RemoteError(4004, 'session not found');
  return m;
}

/**
 * 注意：「closed」在桌面语义里是内部懒挂起标记（forkToEngine 空会话切换 /
 * undo 等场景设置，首次 prompt 自动复活），不是用户可见终态 —— 桌面
 * Composer 对其零特殊处理。远程侧同样按普通可聊状态对待，不再拦截写动作。
 */

function assertNotUndoing(sessions: SessionManager, meta: SessionMeta): void {
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
}

function str(v: unknown, name: string, max = 4096): string {
  if (typeof v !== 'string') throw new RemoteError(-32602, `invalid_params: ${name}`);
  if (v.length > max) throw new RemoteError(-32602, `invalid_params: ${name} too long`);
  return v;
}

const NONCE_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** 远程思考档水合兜底（与桌面 effort.ts / RemoteService.fallbackThinking 同口径）。 */
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const OMP_BASE_EFFORTS = ['off', 'auto'];

interface SendInFlightEntry {
  promise: Promise<{ accepted: true; messageId: string }>;
}
/** 同 nonce 重试去重键必须含 deviceId 与 sessionId。 */
const sendInFlight = new Map<string, SendInFlightEntry>();
const SEND_DEDUPE_TTL_MS = 120_000;

/** 引擎目录快照缓存（engine.listAvailable；10s 本地缓存，force 绕过）。 */
let enginesCache: { at: number; snap: EngineConfigsSnapshot } | null = null;
let enginesLoading: Promise<EngineConfigsSnapshot> | null = null;

function availabilityFromSnap(settings: SettingsStore, snap: EngineConfigsSnapshot): Record<EngineId, boolean> {
  // 与渲染层 chatStore.applySnapshot 同口径：opencode/omp/antigravity/claude 真实探测，
  // kimi/codex 用配置存在性近似；dsh 折叠总开关。
  return {
    kimi: snap.kimi.exists,
    codex: snap.codex.exists,
    opencode: snap.opencode.installed,
    omp: snap.omp.installed,
    antigravity: snap.antigravity.installed,
    claude: snap.claude.installed,
    dsh: !!settings.get().dshEnabled && snap.dsh.installed,
  };
}

async function loadEngineSnap(force: boolean, settings: SettingsStore): Promise<EngineConfigsSnapshot> {
  if (!force && enginesCache && Date.now() - enginesCache.at < 10_000) return enginesCache.snap;
  if (!force && enginesLoading) return enginesLoading;
  const opts = {
    claudeCliPath: settings.get().claudeCliPath,
    dshCliPath: settings.get().dshCliPath,
    dshSourceDir: settings.get().dshSourceDir,
  };
  const p = readEngineConfigs(opts).then((snap) => {
    enginesCache = { at: Date.now(), snap };
    return snap;
  });
  if (!force) {
    enginesLoading = p.finally(() => {
      enginesLoading = null;
    });
  }
  return p;
}

export class RpcHandler {
  constructor(
    private readonly deps: {
      settings: SettingsStore;
      sessions: SessionManager;
      notifications: NotificationCenter;
      cron: CronService;
      registry: DeviceRegistry;
      tracker: ApprovalTracker;
      service: RemoteService;
      /** 可选：AI 标题生成的用量记账（缺省 = 跳过 AI 档，只落截取式标题）。 */
      directUsage?: DirectUsageRecorder;
      /** 可选：归档拦截要查宿主会话名下有无进行中赛马（同桌面口径）。 */
      race?: RaceManager;
    },
  ) {}

  /** engine.listAvailable 数据源（remoteService 转发用）。 */
  async engineList(force: boolean): Promise<EngineInfo[]> {
    const snap = await loadEngineSnap(force, this.deps.settings);
    const avail = availabilityFromSnap(this.deps.settings, snap);
    const order = this.deps.settings.get().engineOrder;
    return order.map((id) => ({ id, label: ENGINE_LABELS[id], available: avail[id] }));
  }

  async handle(method: string, params: Record<string, unknown>, ctx: RpcCtx): Promise<unknown> {
    switch (method) {
      // ---------------------------------------------------------- 查询
      case 'session.list':
        return this.sessionList();
      case 'session.getMeta':
        return this.sessionGetMeta(params);
      case 'session.getMessages':
        return this.sessionGetMessages(params);
      case 'session.getRuntime':
        return this.sessionGetRuntime(params);
      case 'session.locate':
        return this.sessionLocate(params);
      case 'engine.listAvailable':
        return this.engineList(params.force === true);
      case 'project.list':
        return this.projectList();
      case 'workspace.list':
        return this.workspaceList();
      case 'fs.browse':
        return this.fsBrowse(params);
      case 'settings.getPublic':
        return this.publicSettings();
      case 'session.workspaceUpdate':
        return this.sessionWorkspaceUpdate(params);
      case 'trust.confirm':
        return this.trustConfirm(params);
      case 'notification.list':
        return this.deps.notifications.list();
      case 'approval.list':
        return this.deps.tracker.list();
      case 'cron.list':
        return this.cronList();
      case 'device.ping': {
        this.deps.registry.touchLastSeen(ctx.deviceId);
        return { version: app.getVersion(), uptime: Math.round(process.uptime()), hostname: hostname(), now: Date.now() };
      }
      case 'device.createTransfer':
        return this.deps.service.transfer.issue(ctx.deviceId, ctx.deviceName);
      // ---------------------------------------------------------- 动作
      case 'session.send':
        return this.sessionSend(params, ctx);
      case 'session.enqueue':
        return this.sessionEnqueue(params);
      case 'session.create':
        return this.sessionCreate(params);
      case 'session.cancel':
        return this.sessionCancel(params);
      case 'session.warmUp':
        return this.sessionWarmUp(params);
      case 'session.markRead':
        return this.sessionMarkRead(params);
      case 'session.setArchived':
        return this.sessionSetArchived(params);
      case 'session.rename':
        return this.sessionRename(params);
      case 'session.setModel':
        return this.sessionSetModel(params);
      case 'session.setEffort':
        return this.sessionSetEffort(params);
      case 'session.setMode':
        return this.sessionSetMode(params);
      case 'session.setPlanMode':
        return this.sessionSetPlanMode(params);
      case 'session.forkToEngine':
        return this.sessionForkToEngine(params);
      case 'approval.respond':
        return this.approvalRespond(params);
      case 'notification.markRead':
        return this.deps.notifications.markRead(str(params.id, 'id', 128));
      case 'notification.markAllRead':
        return this.deps.notifications.markAllRead();
      case 'notification.clearRead':
        return this.deps.notifications.clearRead();
      case 'cron.trigger':
        return this.cronTrigger(params);
      default:
        throw new RemoteError(-32601, 'method_not_found');
    }
  }

  // ------------------------------------------------------------- 查询实现

  private sessionList(): SessionSummary[] {
    return this.deps.sessions
      .list()
      .filter((m) => isRemoteVisible(m))
      .map(toSessionSummary);
  }

  private sessionGetMeta(params: Record<string, unknown>): SafeSessionMeta {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return toSafeMeta(meta);
  }

  /** session.locate — 通知点击定位：只回答「该会话在手机上为何不可见」，
   *  不外发标题/正文等任何内容。可见 = { found:true }；不可见带 reason
   * （archived=已归档 / race=赛马角色 / sidechat=分支）；不存在 =
   * { found:false }。requireRemoteSession 对隐藏会话一律按不存在拒绝，
   * 手机端无从区分 —— 这里补一个只泄露存在性与类别的旁路查询，让
   * 「点击前刚被归档」的场景给出准确文案而非笼统的「不可在手机查看」。 */
  private sessionLocate(params: Record<string, unknown>): { found: boolean; reason?: 'archived' | 'race' | 'sidechat' } {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
    const m = this.deps.sessions.list().find((s) => s.id === sessionId);
    if (!m) return { found: false };
    if (isRemoteVisible(m)) return { found: true };
    return { found: true, reason: m.archived ? 'archived' : m.raceId ? 'race' : 'sidechat' };
  }

  private sessionGetMessages(params: Record<string, unknown>): { total: number; items: RemoteMessage[] } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    let offset = 0;
    if (params.offset !== undefined) {
      if (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0) {
        throw new RemoteError(-32602, 'invalid_params: offset');
      }
      offset = params.offset;
    }
    let limit = 50;
    if (params.limit !== undefined) {
      if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
        throw new RemoteError(-32602, 'invalid_params: limit');
      }
      limit = params.limit;
    }
    const all = this.deps.sessions.getMessages(meta.id);
    return { total: all.length, items: toRemoteMessages(all.slice(offset, offset + limit)) };
  }

  /** getRuntime 必须给手机端「打开会话即可见思考深度选择器」的确定视图：
   *  codex/claude/omp 由 buildRuntimeView 静态兜底；kimi/opencode/dsh 依赖
   *  模型目录，这里在缺省时补一次水合再返回（warmUp 并发水合只做去重），
   *  避免手机端 warmUp 与 getRuntime 竞态拿到空 thinking 后不再重试。 */
  private async sessionGetRuntime(params: Record<string, unknown>): Promise<unknown> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    let view = this.deps.service.buildRuntimeView(meta);
    if (!view.thinking && (meta.engine === 'kimi' || meta.engine === 'opencode' || meta.engine === 'dsh')) {
      await this.hydrateThinkingCatalog(meta);
      view = this.deps.service.buildRuntimeView(meta);
    }
    return view;
  }

  private publicSettings(): PublicSettings {
    return toPublicSettings(this.deps.settings.get());
  }

  private cronList(): RemoteCronTask[] {
    const metas = this.deps.sessions.list();
    const out: RemoteCronTask[] = [];
    for (const t of this.deps.cron.list()) {
      const projected = toRemoteCronTask(t, metas);
      if (projected) out.push(projected);
    }
    return out;
  }

  // ------------------------------------------------------------- 动作实现

  private async sessionSend(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const text = str(params.text, 'text', 200_000);
    if (!text.trim()) throw new RemoteError(-32602, 'invalid_params: text');
    const nonce = str(params.nonce, 'nonce', 64);
    if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');

    // busy 预检：starting/running/awaiting 一律拒绝（手机端转本地排队）。
    // closed 不拦 —— 桌面语义里它是懒挂起标记，prompt 会自动复活（同桌面行为）。
    if (meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting') {
      throw new RemoteError(4009, 'busy');
    }
    if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');

    // nonce 去重：同 nonce 重试复用同一 messageId，绝不二次投递。
    // 响应已改为即时返回（见下），TTL 只覆盖网络层重试窗口。
    const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
    const existing = sendInFlight.get(key);
    if (existing) return existing.promise;

    // 附件（手机相册图片）：先校验落盘，失败即整个请求报错（不产生半条消息）。
    const attachmentPaths = await this.ingestAttachments(meta.id, params.attachments);

    // ⚠ 不能 await prompt()：adapter.prompt 语义 = 等到回合结束才 resolve
    // （实测长回合 871s），await 会把 RPC 拖过手机端超时 → 手机误判失败、
    // 撤气泡回显输入框。与桌面渲染层同构：announce 后台投递、状态走事件推送。
    const messageId = randomUUID();
    this.autoTitleRemote(meta.id, text);
    sessions.announceUser(meta.id, text, attachmentPaths.length ? attachmentPaths : undefined, messageId);
    // 思考深度所见即所得：与桌面 sendPromptTo 同解析口径。会话显式选档优先；
    // 未显选时 codex/kimi/claude/omp 下发 buildRuntimeView 解析出的默认档，
    // opencode/dsh 无默认声明则不下发、跟随引擎当前档。
    const effort = this.deps.service.promptEffort(meta);
    void sessions.prompt(meta.id, text, attachmentPaths.length ? attachmentPaths : undefined, effort, messageId, 'user').catch(() => undefined);
    log.info(SCOPE, 'session send accepted', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length });

    const result = { accepted: true as const, messageId };
    const entry: SendInFlightEntry = { promise: Promise.resolve(result) };
    sendInFlight.set(key, entry);
    setTimeout(() => {
      if (sendInFlight.get(key) === entry) sendInFlight.delete(key);
    }, SEND_DEDUPE_TTL_MS).unref();
    return result;
  }

  /** 首条消息自动命名（远端路径补齐）：桌面渲染层在 sendPromptTo 里做这件事，
   *  手机 session.send 直达主进程不经渲染层 —— 这里同口径复刻（chatStore.
   *  autoTitleSession）：仍是默认标题哨兵（新会话 / New chat）时先落截取式
   *  标题；设置为 AI 生成再异步覆盖，期间被改名则放弃，失败静默保留截取式，
   *  绝不阻塞发送。rename 走 sessions.rename → touch，标题经 session.updated
   *  / listChanged 推回手机。 */
  private autoTitleRemote(sessionId: string, text: string): void {
    const sessions = this.deps.sessions;
    const meta = sessions.list().find((s) => s.id === sessionId);
    if (!meta || !(meta.title === '新会话' || meta.title === 'New chat')) return;
    const fallback = text.trim().slice(0, 24) || meta.title;
    if (fallback !== meta.title) sessions.rename(sessionId, fallback);
    const tg = this.deps.settings.get().titleGen;
    if (!tg || tg.mode !== 'ai' || !text.trim() || !this.deps.directUsage) return;
    void generateTitle(tg, text, this.deps.directUsage)
      .then((ai) => {
        if (!ai) return;
        const cur = sessions.list().find((s) => s.id === sessionId);
        if (cur && cur.title === fallback) {
          sessions.rename(sessionId, ai);
          log.info(SCOPE, 'session auto-titled via remote', { sessionId });
        }
      })
      .catch((err: unknown) => log.warn(SCOPE, 'remote auto title failed', { sessionId }, err instanceof Error ? err : undefined));
  }

  /** session.send attachments 校验 + 落盘。缺省/空数组 → []；非法即抛 RemoteError。 */
  private async ingestAttachments(sessionId: string, raw: unknown): Promise<string[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new RemoteError(-32602, 'invalid_params: attachments');
    if (raw.length > MAX_ATTACHMENTS) throw new RemoteError(-32602, 'invalid_params: too many attachments');
    let total = 0;
    const items: RemoteAttachmentInput[] = [];
    for (const it of raw) {
      const mime = typeof (it as { mime?: unknown })?.mime === 'string' ? (it as { mime: string }).mime : '';
      const data = typeof (it as { dataBase64?: unknown })?.dataBase64 === 'string' ? (it as { dataBase64: string }).dataBase64 : '';
      if (!isAllowedImageMime(mime) || !data) throw new RemoteError(-32602, 'invalid_params: attachment');
      total += data.length;
      if (total > MAX_ATTACHMENTS_BASE64_TOTAL) throw new RemoteError(-32602, 'attachment_too_large');
      items.push({ mime, dataBase64: data });
    }
    try {
      return await saveRemoteAttachments(this.attachmentRoot(), sessionId, items);
    } catch (err) {
      log.warn(SCOPE, 'attachment save failed', { sessionId }, err instanceof Error ? err : undefined);
      throw new RemoteError(-32603, 'attachment_save_failed');
    }
  }

  /** 附件根目录（userData/remote-attachments）。 */
  private attachmentRoot(): string {
    return join(app.getPath('userData'), 'remote-attachments');
  }

  /** session.enqueue：手机端在会话忙碌时排队 —— 委托给桌面渲染层队列（唯一
   *  权威）：桌面同款可见、outbox.json 落盘、回合结束自动派发；手机端只镜像
   *  展示不重复派发。真正空闲（无运行态且无投递在途）才回 4005，手机端降级为直接发送。 */
  private async sessionEnqueue(params: Record<string, unknown>): Promise<{ ok: true }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const text = str(params.text, 'text', 200_000);
    if (!text.trim()) throw new RemoteError(-32602, 'invalid_params: text');
    if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
    const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
    // 投递在途（dispatching）同样是忙碌态：桌面 Composer 在 dispatching 期间也会把
    // 新消息折进 outbox。此前把 dispatching 当 not_busy，手机会退回 session.send，
    // 产生「主对话气泡闪一下再进等待队列」的双跳。
    if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
    const attachmentPaths = await this.ingestAttachments(meta.id, params.attachments);
    sessions.enqueueRemote(meta.id, text, attachmentPaths.length ? attachmentPaths : undefined);
    log.info(SCOPE, 'session enqueued via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length });
    return { ok: true };
  }

  private async sessionCancel(params: Record<string, unknown>): Promise<{ goalPauseFailed?: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const r = await sessions.cancel(meta.id);
    return { goalPauseFailed: r.goalPauseFailed };
  }

  private async sessionWarmUp(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    await sessions.warmUp(meta.id);
    // 目录水合：codex/kimi 等引擎不发 thinking.update，思考档位从引擎目录补齐
    // 并立即回推 runtime —— 手机打开会话后选择器即有可选项。
    await this.hydrateThinkingCatalog(meta);
    this.pushRuntime(meta.id);
    return {};
  }

  /** 引擎目录 → 思考档位兜底表（RemoteService.buildRuntimeView 消费）。
   *  codex 无 catalog 也补通用四档（桌面选择器同款兜底）；kimi 命不中模型
   *  配置就保持隐藏；opencode/dsh 运行时目录无声明也保持隐藏。 */
  private async hydrateThinkingCatalog(meta: SessionMeta): Promise<void> {
    try {
      const snap = await loadEngineSnap(false, this.deps.settings);
      let efforts: string[] | undefined;
      let defaultEffort: string | undefined;
      if (meta.engine === 'codex') {
        const entry = snap.codex.catalogModels?.find((m) => m.slug === meta.modelId);
        efforts = entry?.efforts ?? CODEX_EFFORTS;
        defaultEffort = [snap.codex.reasoningEffort, entry?.defaultEffort, 'medium'].find((e) => e && efforts?.includes(e)) ?? efforts[efforts.length - 1];
      } else if (meta.engine === 'kimi') {
        const entry = snap.kimi.providers.flatMap((p) => p.models).find((m) => m.model === meta.modelId || m.alias === meta.modelId);
        efforts = entry?.efforts;
        defaultEffort = entry?.defaultEffort;
      } else if (meta.engine === 'claude') {
        efforts = CLAUDE_EFFORTS;
        defaultEffort = 'max';
      } else if (meta.engine === 'omp') {
        // ACP 启动后会推 thinking.update（runtime 事件优先）；启动前先给
        // off/auto 基础值域，选择器不消失。
        efforts = OMP_BASE_EFFORTS;
        defaultEffort = 'auto';
      } else if (meta.engine === 'opencode' || meta.engine === 'dsh') {
        // 运行时目录（opencode serve /config/providers、dsh llm.models）在
        // SessionManager 手里，经其统一取档；defaultEffort 一并水合，无声明
        // 时手机端显示「跟随默认」且发送侧不下发（同桌面 opencode/dsh 口径）。
        const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
        efforts = info?.efforts;
        defaultEffort = info?.defaultEffort;
      }
      if (efforts?.length) this.deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort);
    } catch {
      /* 目录探测失败静默（codex/claude/omp 仍有 buildRuntimeView 静态兜底） */
    }
  }

  private pushRuntime(sessionId: string): void {
    this.deps.service.pushRuntimeFor(sessionId);
  }

  /** 远端新建会话（与桌面 NewSessionView 对齐）：cwd='' → 纯聊天 scratch；
   *  cwd=已有项目目录 → work 会话；workspaceId → 多目录工作区会话。
   *  模型/权限等跟随桌面默认链；信任门在 sessions.create 内统一把关。 */
  private async sessionCreate(params: Record<string, unknown>): Promise<{ sessionId: string }> {
    const engineId = str(params.engineId, 'engineId', 64) as EngineId;
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 80) : undefined;
    // cwd / workspaceId 二选一：工作区优先（同桌面 create 语义，folders[0] 为 cwd）。
    let cwd = '';
    if (typeof params.cwd === 'string' && params.cwd.trim()) {
      cwd = params.cwd.trim();
      if (cwd.length > 1024 || cwd.includes('\0')) throw new RemoteError(-32602, 'invalid_params: cwd');
    }
    let workspaceId: string | undefined;
    if (typeof params.workspaceId === 'string' && params.workspaceId) {
      workspaceId = params.workspaceId.slice(0, 128);
      if (!this.deps.settings.get().workspaces.some((w) => w.id === workspaceId)) {
        throw new RemoteError(-32602, 'workspace_not_found');
      }
    }
    try {
      const created = await this.deps.sessions.create({
        engine: engineId,
        cwd: workspaceId ? '' : cwd,
        ...(workspaceId ? { workspaceId } : {}),
        title,
        permissionMode: this.deps.settings.get().defaultPermissionMode,
        planMode: this.deps.settings.get().defaultPlanMode,
      });
      log.info(SCOPE, 'session created via remote', { sessionId: created.id, engineId, chatMode: created.chatMode, workspaceId });
      return { sessionId: created.id };
    } catch (err) {
      // 未信任目录：映射为可识别错误码并携带 engine/cwd —— 手机端可就地
      // 弹「信任并创建」（trust.confirm 后重试），不必再退回桌面端操作。
      if (err instanceof UntrustedWorkspaceError) {
        throw new RemoteError(4030, 'workspace_untrusted', { engine: err.engine, cwd: err.cwd });
      }
      throw err;
    }
  }

  /** 已有项目列表（桌面 NewSessionView useProjects 同口径：work 会话的
   *  cwd 去重，排除已归属工作区者，按最近使用排序）。 */
  private projectList(): RemoteProjectEntry[] {
    const wsIds = new Set(this.deps.settings.get().workspaces.map((w) => w.id));
    const seen = new Set<string>();
    const latest = new Map<string, number>();
    for (const s of this.deps.sessions.list()) {
      if (!isRemoteVisible(s)) continue;
      if (s.chatMode !== 'work' || !s.cwd) continue;
      if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
      seen.add(s.cwd);
      latest.set(s.cwd, Math.max(latest.get(s.cwd) ?? 0, s.updatedAt));
    }
    return [...seen]
      .map((cwd) => ({ cwd, name: cwd.split(/[\\/]/).pop() ?? cwd }))
      .sort((a, b) => (latest.get(b.cwd) ?? 0) - (latest.get(a.cwd) ?? 0));
  }

  /** 已有工作区列表（只给名称与目录数，路径不外发）。 */
  private workspaceList(): RemoteWorkspaceEntry[] {
    return this.deps.settings.get().workspaces.map((w) => ({ id: w.id, name: w.name, folderCount: w.folders.length }));
  }

  /** fs.browse：手机端目录浏览器。缺省 path = 根层（Windows 盘符列表）；
   *  只读列子目录，错误映射为 -32602 + 原因码（dir_not_found / dir_unavailable）。 */
  private async fsBrowse(params: Record<string, unknown>): Promise<RemoteFsListing> {
    const raw = params.path;
    if (raw === undefined || raw === null || raw === '') return listRoots();
    return listDirs(str(raw, 'path', 1024));
  }

  /** session.workspaceUpdate：手机端会话级工作区调整（增删目录 / 切 active /
   *  绑定工作区实体），委托 SessionManager.sessionWorkspaceUpdate 唯一入口
   *  （含信任门、指纹绑定、引擎热重启）。结果投影为 SafeSessionMeta，
   *  ambiguous/untrusted 原样透传由手机端交互处理。 */
  private async sessionWorkspaceUpdate(params: Record<string, unknown>): Promise<RemoteSessionWorkspaceUpdateResult> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    // busy 预检与桌面同口径（sessionWorkspaceUpdate 内也再查一道）。
    const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
    if (busy || sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
    let members: string[] | undefined;
    if (params.members !== undefined && params.members !== null) {
      if (!Array.isArray(params.members)) throw new RemoteError(-32602, 'invalid_params: members');
      if (params.members.length > 32) throw new RemoteError(-32602, 'invalid_params: too many members');
      members = params.members.map((m) => str(m, 'members[]', 1024));
    }
    const activeCwd = typeof params.activeCwd === 'string' && params.activeCwd.trim() ? params.activeCwd.trim().slice(0, 1024) : undefined;
    const workspaceId = typeof params.workspaceId === 'string' && params.workspaceId ? params.workspaceId.slice(0, 128) : undefined;
    try {
      const r = await this.deps.sessions.sessionWorkspaceUpdate({ sessionId: meta.id, ...(members !== undefined ? { members } : {}), ...(activeCwd ? { activeCwd } : {}), ...(workspaceId ? { workspaceId } : {}) });
      log.info(SCOPE, 'session workspace updated via remote', { sessionId: meta.id, ambiguous: !!r.ambiguous, untrusted: !!r.untrusted });
      return {
        meta: toSafeMeta(r.meta),
        ...(r.ambiguous ? { ambiguous: r.ambiguous.map((w) => ({ id: w.id, name: w.name, folderCount: w.folders.length })) } : {}),
        ...(r.untrusted ? { untrusted: r.untrusted } : {}),
      };
    } catch (err) {
      // 桌面该路径抛普通 Error（纯聊天会话/至少一个目录等）：转可读 RPC 错误。
      throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 120));
    }
  }

  /** trust.confirm：手机端信任确认（untrusted 流程第二步），写本程序记录并
   *  传播引擎原生状态；返回体只含 propagated/warning 摘要，无敏感字段。 */
  private async trustConfirm(params: Record<string, unknown>): Promise<{ propagated: boolean; warning?: string }> {
    const engineId = str(params.engine, 'engine', 64) as EngineId;
    const cwd = str(params.cwd, 'cwd', 1024);
    const r = await trustService.confirm(engineId, cwd);
    log.info(SCOPE, 'trust confirmed via remote', { engine: engineId });
    return { propagated: r.propagated, ...(r.warning ? { warning: r.warning } : {}) };
  }

  private sessionMarkRead(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    sessions.markRead(meta.id); // closed 会话可用（只读语义）
    return {};
  }

  /** session.setArchived — 手机端左滑归档。只支持 archived=true：归档会话对
   *  手机不可见（isRemoteVisible 过滤），还原没有入口，生命周期动作留桌面。
   *  busy 拦截同桌面 chatStore.archiveSession 口径：starting/running、发送
   *  在途（dispatching/undoing）、宿主名下有进行中赛马 → 4009，手机端提示后
   *  卡片弹回不归档。成功后 touch→persistMetas→onMetasChanged 链路自动推
   *  session.listChanged，手机端重拉列表即消失（本地另有乐观移除先行动画）。 */
  private sessionSetArchived(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const raceActive =
      this.deps.race?.list().some((g) => g.parentSessionId === meta.id && isRaceActive(g)) ?? false;
    if (
      meta.status === 'starting' ||
      meta.status === 'running' ||
      sessions.isDispatching(meta.id) ||
      sessions.isUndoing(meta.id) ||
      raceActive
    ) {
      throw new RemoteError(4009, 'busy');
    }
    sessions.setArchived(meta.id, true);
    log.info(SCOPE, 'session archived via remote', { sessionId: meta.id });
    return {};
  }

  /** session.rename — 手机端重命名会话标题（桌面 ChatView 同款能力）。
   *  不拦 busy：重命名只改 meta 展示态，与引擎回合无冲突（同桌面口径）。
   *  成功后 touch→persistMetas→onMetasChanged 链路自动推 session.listChanged，
   *  手机端重拉列表即得新标题（本地另有乐观更新先行动画）。 */
  private sessionRename(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const title = str(params.title, 'title', 200).trim();
    if (!title) throw new RemoteError(-32602, 'invalid_params: title');
    if (title.length > 80) throw new RemoteError(-32602, 'invalid_params: title too long');
    sessions.rename(meta.id, title);
    log.info(SCOPE, 'session renamed via remote', { sessionId: meta.id });
    return {};
  }

  private async sessionSetModel(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const modelId = str(params.modelId, 'modelId', 256);
    await sessions.setModel(meta.id, modelId);
    // 切模型后思考档值域可能变化：先水合新模型目录再推 runtime，
    // 手机端选择器不会在 models.update 事件帧短暂消失。
    await this.hydrateThinkingCatalog(meta);
    this.pushRuntime(meta.id);
    return {};
  }

  private sessionSetEffort(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const effort = params.effort === null || params.effort === undefined ? null : str(params.effort, 'effort', 64);
    sessions.setEffort(meta.id, effort);
    this.pushRuntime(meta.id);
    return {};
  }

  private async sessionSetMode(params: Record<string, unknown>): Promise<{ mode: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const mode = str(params.mode, 'mode', 32);
    if (mode !== 'default' && mode !== 'auto' && mode !== 'yolo') throw new RemoteError(-32602, 'invalid_params: mode');
    const effective = await sessions.setMode(meta.id, mode);
    this.pushRuntime(meta.id);
    return { mode: effective };
  }

  private async sessionSetPlanMode(params: Record<string, unknown>): Promise<{ planMode: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
    const planMode = await sessions.setPlanMode(meta.id, params.active);
    this.pushRuntime(meta.id);
    return { planMode };
  }

  private async sessionForkToEngine(params: Record<string, unknown>): Promise<{ newSessionId: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const engineId = str(params.engineId, 'engineId', 64) as EngineId;
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    const created = await sessions.forkToEngine(meta.id, engineId);
    log.info(SCOPE, 'fork to engine ok', { sessionId: meta.id, engineId, newSessionId: created.id });
    return { newSessionId: created.id };
  }

  private async approvalRespond(params: Record<string, unknown>): Promise<{ ok: true; alreadyResolved?: boolean }> {
    const sessions = this.deps.sessions;
    const tracker = this.deps.tracker;
    const sessionId = str(params.sessionId, 'sessionId', 128);
    const requestId = str(params.requestId, 'requestId', 256);
    const note = typeof params.note === 'string' && params.note.length > 0 ? params.note.slice(0, 8_000) : undefined;
    const optionId = params.optionId as string | string[] | null | undefined;

    const card = tracker.get(sessionId, requestId);
    if (!card) return { ok: true, alreadyResolved: true }; // 双端竞态/超时兜底，静默短路

    // 校验 optionId：
    const validIds = new Set(card.options.map((o) => o.optionId));
    const toolLayer = requestId.startsWith('browser:') || requestId.startsWith('computer:');
    if (Array.isArray(optionId)) {
      if (!card.isQuestion || !card.multiSelect) throw new RemoteError(-32602, 'invalid_params: multiSelect required');
      if (optionId.some((o) => !validIds.has(o))) throw new RemoteError(-32602, 'invalid_params: unknown optionId');
    } else if (typeof optionId === 'string') {
      if (!toolLayer && !validIds.has(optionId) && optionId !== '__back__') {
        throw new RemoteError(-32602, 'invalid_params: unknown optionId');
      }
    } else if (optionId != null) {
      throw new RemoteError(-32602, 'invalid_params: optionId');
    } else if (!(card.isQuestion && note)) {
      // 自由文本提问允许缺省 optionId 只提交 note；其余必须有选项。
      throw new RemoteError(-32602, 'invalid_params: optionId required');
    }
    sessions.answerPermission(sessionId, requestId, optionId ?? undefined, note);
    return { ok: true };
  }

  private cronTrigger(params: Record<string, unknown>): Record<string, never> {
    const id = str(params.id, 'id', 128);
    const visible = this.cronList().find((t) => t.id === id);
    if (!visible) throw new RemoteError(4004, 'task not found');
    if (visible.sessionId && this.deps.sessions.isUndoing(visible.sessionId)) throw new RemoteError(4009, 'undoing');
    try {
      this.deps.cron.runNow(id); // fire-and-forget；不消耗一次性计划
    } catch (err) {
      // 已归档绑定会话等抛错映射为普通 RPC error（文案本地化、不含正文）。
      throw new RemoteError(-32603, err instanceof Error ? err.message.slice(0, 120) : 'cron_run_failed');
    }
    return {};
  }
}
