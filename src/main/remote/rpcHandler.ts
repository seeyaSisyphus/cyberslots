/**
 * RpcHandler — 远程 RPC 方法路由（docs/远程控制实施规格.md §3.4/§3.5/§4.4）。
 *
 * 全部映射既有主进程 API，不发明新业务逻辑；额外做四件事：可见性守卫
 * （requireRemoteSession）、参数校验、session.send 的 nonce 去重、结果投影。
 * 内部异常一律回 -32603（message 不携带堆栈），完整堆栈只进日志。
 */

import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

import { app } from 'electron';

import type { EngineConfigsSnapshot, EngineId, SessionMeta } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { isRemoteVisible, type EngineInfo, type PublicSettings, type RemoteCronTask, type RemoteMessage, type SafeSessionMeta, type SessionSummary } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { readEngineConfigs } from '../config/engineConfigs';
import type { SessionManager } from '../engine/SessionManager';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import { log } from '../log/logger';
import { DeviceRegistry, RemoteError } from './deviceRegistry';
import type { ApprovalTracker } from './approvalTracker';
import type { RemoteService } from './remoteService';
import { toPublicSettings, toRemoteCronTask, toRemoteMessages, toSafeMeta, toSessionSummary } from './settingsProjection';

const SCOPE = 'remote.rpc';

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
      case 'engine.listAvailable':
        return this.engineList(params.force === true);
      case 'settings.getPublic':
        return this.publicSettings();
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
      // ---------------------------------------------------------- 动作
      case 'session.send':
        return this.sessionSend(params, ctx);
      case 'session.create':
        return this.sessionCreate(params);
      case 'session.cancel':
        return this.sessionCancel(params);
      case 'session.warmUp':
        return this.sessionWarmUp(params);
      case 'session.markRead':
        return this.sessionMarkRead(params);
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
      if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw new RemoteError(-32602, 'invalid_params: limit');
      }
      limit = params.limit;
    }
    const all = this.deps.sessions.getMessages(meta.id);
    return { total: all.length, items: toRemoteMessages(all.slice(offset, offset + limit)) };
  }

  private sessionGetRuntime(params: Record<string, unknown>): unknown {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return this.deps.service.buildRuntimeView(meta);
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

    // busy 预检：starting/running/awaiting 一律拒绝（不排队）。
    // closed 不拦 —— 桌面语义里它是懒挂起标记，prompt 会自动复活（同桌面行为）。
    if (meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting') {
      throw new RemoteError(4009, 'busy');
    }
    if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');

    // nonce 去重：手机超时重试必须复用同一 nonce；完成后再保留 120s，
    // 覆盖 90s 客户端超时后的同 nonce 重试（同 key 复用原 messageId）。
    const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
    const existing = sendInFlight.get(key);
    if (existing) return existing.promise;
    const messageId = randomUUID();
    const task = (async (): Promise<{ accepted: true; messageId: string }> => {
      sessions.announceUser(meta.id, text, undefined, messageId);
      await sessions.prompt(meta.id, text, undefined, undefined, messageId, 'user');
      // messageId 随响应返回：手机端据此立即乐观回显（渲染层落盘沿用同 id，对账零歧义）。
      return { accepted: true, messageId };
    })();
    const remembered: SendInFlightEntry = { promise: task };
    task.finally(() => {
      setTimeout(() => {
        if (sendInFlight.get(key) === remembered) sendInFlight.delete(key);
      }, SEND_DEDUPE_TTL_MS).unref();
    }).catch(() => undefined); // rejection 已在响应路径处理，防 unhandled
    sendInFlight.set(key, remembered);
    return task;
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

  /** 引擎目录 → 思考档位兜底表（RemoteService.buildRuntimeView 消费）。 */
  private async hydrateThinkingCatalog(meta: SessionMeta): Promise<void> {
    try {
      const snap = await loadEngineSnap(false, this.deps.settings);
      let efforts: string[] | undefined;
      if (meta.engine === 'codex') {
        efforts = snap.codex.catalogModels?.find((m) => m.slug === meta.modelId)?.efforts;
      } else if (meta.engine === 'kimi') {
        efforts = snap.kimi.providers.flatMap((p) => p.models).find((m) => m.model === meta.modelId || m.alias === meta.modelId)?.efforts;
      }
      if (efforts?.length) this.deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts);
    } catch {
      /* 目录探测失败静默（选择器退化为无档位可选项） */
    }
  }

  private pushRuntime(sessionId: string): void {
    this.deps.service.pushRuntimeFor(sessionId);
  }

  /** 远端新建纯聊天会话（规格 Phase 2 项，应用户要求提前）：cwd='' 走 scratch
   *  chat 模式、绕过 trust 门；引擎必须在可用清单内。模型/权限等跟随桌面默认链。 */
  private async sessionCreate(params: Record<string, unknown>): Promise<{ sessionId: string }> {
    const engineId = str(params.engineId, 'engineId', 64) as EngineId;
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 80) : undefined;
    const settings = this.deps.settings.get();
    // cwd='' → chatMode='chat' + userData scratch 目录；不携带任何工作区/信任语义。
    const created = await this.deps.sessions.create({
      engine: engineId,
      cwd: '',
      title,
      permissionMode: settings.defaultPermissionMode,
      planMode: settings.defaultPlanMode,
    });
    log.info(SCOPE, 'session created via remote', { sessionId: created.id, engineId });
    return { sessionId: created.id };
  }

  private sessionMarkRead(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    sessions.markRead(meta.id); // closed 会话可用（只读语义）
    return {};
  }

  private async sessionSetModel(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const modelId = str(params.modelId, 'modelId', 256);
    await sessions.setModel(meta.id, modelId);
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
