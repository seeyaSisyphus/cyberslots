/**
 * SessionManager — owns every live engine session: creates adapters,
 * routes their events to the renderer, persists session metadata, and
 * guarantees no orphan child processes on shutdown.
 */

import { app } from 'electron';
import { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename as renameAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { WebContents } from 'electron';

import type { EngineEvent, EngineEventEnvelope, EngineId, GoalControlAction, McpServerEntry, PermissionMode, PermissionOptionView, SessionMeta, UnifiedMessage, UsageBucket, UsageStatsQuery, UsageStatsResult } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import type { CancelSessionResult, SearchHit, SessionChangeDiff, SessionChangeEntry, SessionRevertResult, SessionSearchRequest, UndoPreview } from '@shared/ipc';
import type { SessionCreateRequest } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import type { McpServer, McpServerStdio } from '@agentclientprotocol/sdk';
import type { EngineAdapter } from './EngineAdapter';
import { KimiAdapter } from './kimi/KimiAdapter';
import { KimiKapAdapter } from './kimi/KimiKapAdapter';
import type { KapServerHost } from './kimi/KapServerHost';
import { CodexAdapter } from './codex/CodexAdapter';
import { ChangeTracker } from './changeTracker';
import { compatAudit } from './compatAudit';
import { log } from '../log/logger';
import { OpencodeAdapter } from './opencode/OpencodeAdapter';
import { OmpAdapter } from './omp/OmpAdapter';
import { AntigravityAdapter } from './antigravity/AntigravityAdapter';
import { ClaudeAdapter } from './claude/ClaudeAdapter';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { OpencodeEventHub } from './opencode/OpencodeEventHub';
import {
  buildKimiRouteMirror,
  codexRouteOverrideArgs,
  kimiHomeDir,
  readCodexConfig,
  readKimiConfig,
  resolveCodexRouteUpstreams,
  resolveKimiRouteUpstreams,
} from '../config/engineConfigs';
import type { SettingsStore } from '../config/settings';
import { L } from '../i18n';
import { dirKey, trustService, UntrustedWorkspaceError } from '../trust/trustService';
import { notifyWithSession } from '../notify';
import type { AiServerHost } from '../proxy/AiServerHost';
import { routeSlashPrompt } from '../slash/slashService';
import { mergeMcpServerMaps, McpProjectionError, registryAcpServers, registryClaudeServers, registryCodexArgs } from '../extension/mcpProjection';
import { mcpDegradedNotice, mcpInjectedToolHint } from './mcpToolHints';
import type { McpDegradedChannel } from './mcpToolHints';

interface LiveSession {
  meta: SessionMeta;
  adapter: EngineAdapter | undefined;
  /** 后台启动中的 promise — prompt 等路径据此汇合，避免重复 spawn。 */
  starting?: Promise<void>;
  /** 用户 setModel 在途的期望模型 — 引擎启动完成时回推的「启动时模型」
   *  快照不得覆盖它，否则进入对话后快速改模型会被旧快照重置。 */
  desiredModel?: string;
}

/** browser use 工具服务提供方契约（由 src/main/browser/BrowserService 实现，
 *  settings.browserUse 开时经 setBrowserTools 注入；engine 侧只做纯新增接线，
 *  flag 关闭即回到注入前的行为）。 */
export interface BrowserToolProvider {
  /** ACP（kimi/omp）每会话 MCP 注册（stdio，env 携带 sessionId 供审批路由）。 */
  acpMcpServers(sessionId: string): McpServerStdio[];
  /** claude --mcp-config 合并配置（与用户 claudeMcpConfig 叠加，按会话物化）。 */
  claudeMcpConfigPath(sessionId: string): string;
  /** codex `-c mcp_servers.*` 配置覆盖参数。 */
  codexConfigArgs(sessionId: string): string[];
  /** 无 MCP 接线面的引擎（opencode / antigravity / kimi-KAP）降级记录。 */
  logDegraded(engine: EngineId): void;
  /** 会话关闭时按会话回收资源（browser 标签页 / computer 占用 / 授权记忆）。幂等。 */
  releaseSession?(sessionId: string): Promise<void>;
}

/** computer use 工具服务提供方契约（由 src/main/computer/ComputerService 实现，
 *  settings.computerUse 开时经 setComputerTools 注入）。形状与 BrowserToolProvider
 *  相同；两个服务可独立/同时开启，引擎侧并列注入。 */
export type ComputerToolProvider = BrowserToolProvider;

/** 从消息文件抽取的单回合用量行（turn_end 折叠）。 */
interface UsageRow {
  ts: number;
  /** 回合内真实 API 调用次数；无逐调用信号（omp/老数据）按 1 回合兜底。 */
  calls: number;
  input: number;
  output: number;
  cached: number;
}

export class SessionManager {
  private readonly sessions = new Map<string, LiveSession>();
  /** 各会话活跃 goal 跟踪（goal.update 事件维护）— 见 onEngineEvent。 */
  private readonly goalActive = new Map<string, boolean>();
  private target: WebContents | undefined;
  /** 逐会话文件编辑台账 + 回退能力（变更面板接受/拒绝）。 */
  private readonly changes = new ChangeTracker();
  /** 内部事件订阅（赛马编排器观察 turn.ended 等，与 renderer 转发并行）。 */
  private readonly localListeners = new Map<string, Set<(event: EngineEvent) => void>>();
  /** 主进程侧「当前回合助手正文」缓冲（供赛马角色产物交接；renderer
   *  持久化有防抖延迟，主进程不能依赖磁盘文件的即时性）。 */
  private readonly turnText = new Map<string, string>();
  private readonly turnOpen = new Set<string>();
    /** 懒重置标记：新回合开始时不立刻清空上回合产物，等本回合真正
     *  产出新内容（正文/工具活动）才清 —— 防无产出的自发回合（auto-
     *  compact 等）把赛马刚拿到的 transcript 产物摧毁成空串。 */
  private readonly turnFresh = new Set<string>();
  /** 回合内「工具前正文」暂存：工具启动会清空 turnText（收敛为最后一段
   *  连续正文）；若回合止于工具、没有再产出收尾总结，turnText 为空 ≠
   *  本回合无产出 —— transcript 回落此段，避免慢热/截断收尾的回合被
   *  赛马误判「未产出内容」。 */
  private readonly turnFallback = new Map<string, string>();
  /** 每会话在途的「回合末改动扫描」链（scanTurnEnd 串行化 + 等待句柄）：
   *  shell 写文件没有 fileChange 事件，归属靠回合末影子快照 diff（有耗时），
   *  changesDigest 先等它落地，否则审计会拿到「改动尚未归档」的空摘要。 */
  private readonly scanSettle = new Map<string, Promise<void>>();
  /** 当前适配器代的 turnId 偏移：会话全局回合号 = base + 适配器局部号。
   *  各适配器的回合计数器都从 1 重启（切引擎/重启/resume 换实例即撞号），
   *  而渲染层按 turnId 折叠「已完成回合」——撞号会把进行中回合的过程块
   *  折进历史回合的 Worked 行（执行中界面全空、Working 指示被误抑制）。
   *  故每次 adapter 重建都以「会话历史最大回合号」为底续号（startRuntime）。 */
  private readonly turnIdBase = new Map<string, number>();
  /** 本进程已发出的最大会话全局回合号（重映射时同步推进，供续号取底）。 */
  private readonly maxSessionTurnId = new Map<string, number>();
  /** MCP 降级系统提示防重：同一会话同引擎只推一次（内存态，app 重启后允许再提示一次）。 */
  private readonly mcpDegradeNotified = new Set<string>();
  /** codex 等「steer 可确认」引擎的待回显登记：RPC 已接受、引擎尚未真正
   *  消费（drain pending input）的 steer。确认或超时后补发 user.echo。 */
  private readonly pendingSteerEcho = new Map<string, Map<string, { text: string; attachments?: string[]; timer: ReturnType<typeof setTimeout> }>>();
  /** steer 确认兜底：引擎接受后迟迟没有 userMessage item（回合中断/连接
   *  异常）时按已送达回显，避免队列项和气泡永久卡在「引导中」。 */
  private readonly STEER_CONFIRM_TIMEOUT_MS = 60_000;

  /** 逐 token IPC 合批（P0）：每帧（16ms）最多一次 webContents.send，
   *  多会话并发时把 IPC 唤醒从 N×token 频率降到 ~60 次/秒。 */
  private batchQueue: EngineEventEnvelope[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly BATCH_WINDOW_MS = 16;

  /** 冷启动并发软限（P2）：同时 spawn+握手最多 2 个引擎（不限制已运行
   *  总数，赛马等并行场景只是排队逐个拉起，避免 N 个 CLI 同时冷启动
   *  抢 CPU/内存峰值）。 */
  private readonly MAX_CONCURRENT_SPAWNS = 2;
  private activeSpawns = 0;
  private spawnQueue: Array<() => void> = [];

  /** 消息文件异步写串行链（sessionId → promise）：保顺序、防并发覆盖。 */
  private readonly messageWriteChains = new Map<string, Promise<void>>();
  /** sessions.json 异步写串行链。 */
  private metaWriteChain: Promise<void> = Promise.resolve();
  private persistMetasTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly settings: SettingsStore,
    private readonly proxy: AiServerHost,
    private readonly opencodeHost: OpencodeServerHost,
    private readonly opencodeHub: OpencodeEventHub,
    private readonly kapHost: KapServerHost,
  ) {
    this.loadPersistedMetas();
    // kimi 引擎原生信任桥（KAP REST）：trustService 统一卡口经此读写 kimi home
    // 的 workspace-trust 记录（ACP 每次新进程启动读同一记录，两个通道一并覆盖）。
    trustService.setKimiTrustBridge({
      check: (cwd) => this.kimiTrustCheck(cwd),
      confirm: (cwd) => this.kimiTrustConfirm(cwd),
    });
  }

  // ---------------------------------------------------------- workspaceTrust（kimi 桥）

  /** 与 buildAdapter 的 kimi 分支同一套 home 解析：路由开 → 镜像 home；关 → 用户 home。 */
  private async kimiTrustHome(): Promise<string> {
    const settings = this.settings.get();
    if (!settings.routing.kimi) return kimiHomeDir();
    const kimiCfg = readKimiConfig();
    if (!kimiCfg.exists) throw new Error(L(`未找到 Kimi Code 配置（${kimiCfg.configPath}），无法启用路由`, `Kimi Code config not found (${kimiCfg.configPath}) — cannot enable routing`));
    const port = await this.proxy.ensureKimiFront(resolveKimiRouteUpstreams(kimiCfg));
    return buildKimiRouteMirror(app.getPath('userData'), kimiCfg, port);
  }

  private async kimiTrustApi<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const home = await this.kimiTrustHome();
    const info = await this.kapHost.ensure(home);
    const res = await fetch(`${info.origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const env = (await res.json()) as { code: number; msg?: string; data?: T };
    if (!res.ok || env.code !== 0) {
      throw new Error(`KAP ${method} ${path} → ${res.status}/${env.code}${env.msg ? ` ${env.msg}` : ''}`);
    }
    return env.data as T;
  }

  private async kimiTrustCheck(cwd: string): Promise<boolean | undefined> {
    const list = await this.kimiTrustApi<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
    const key = dirKey(cwd);
    const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
    // 未注册过的目录不可能有信任记录；check 不做注册副作用
    if (!hit) return false;
    const t = await this.kimiTrustApi<{ trusted: boolean }>('GET', `/workspaces/${encodeURIComponent(hit.id)}/trust`);
    return !!t?.trusted;
  }

  private async kimiTrustConfirm(cwd: string): Promise<void> {
    const key = dirKey(cwd);
    const list = await this.kimiTrustApi<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
    const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
    const id = hit?.id ?? (await this.kimiTrustApi<{ id: string }>('POST', '/workspaces', { root: cwd })).id;
    await this.kimiTrustApi('POST', `/workspaces/${encodeURIComponent(id)}/trust`);
  }

  /** Renderer webContents that receives engine events. */
  attach(target: WebContents): void {
    this.target = target;
  }

  /** browser use 工具服务提供方（可选；flag 开时由 index.ts 注入）。 */
  private browserTools: BrowserToolProvider | undefined;
  /** computer use 工具服务提供方（可选；flag 开时由 index.ts 注入）。 */
  private computerTools: ComputerToolProvider | undefined;
  /** 工具服务层审批应答拦截器（requestId 前缀 `browser:`/`computer:` 路由，不进引擎）。 */
  private permissionInterceptor: ((requestId: string, optionId?: string) => boolean) | undefined;

  setBrowserTools(provider: BrowserToolProvider | undefined): void {
    this.browserTools = provider;
  }

  setComputerTools(provider: ComputerToolProvider | undefined): void {
    this.computerTools = provider;
  }

  setPermissionInterceptor(fn: ((requestId: string, optionId?: string) => boolean) | undefined): void {
    this.permissionInterceptor = fn;
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()]
      .map((s) => s.meta)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async create(req: SessionCreateRequest): Promise<SessionMeta> {
    const id = randomUUID();
    const settings = this.settings.get();
    const workspace = req.workspaceId ? settings.workspaces.find((w) => w.id === req.workspaceId) : undefined;
    // Workspace sessions run in the first root. Extra roots reach engines
    // through two channels: a one-shot context prefix (认知，所有引擎) +
    // per-engine native 硬放行 (claude --add-dir / codex writable_roots /
    // omp --add-dir / opencode 会话级权限预放行；kimi acp 无任何原生
    // 通道 — 已验证 CLI/ACP 均不收多根参数，仅剩提示注入).
    const cwd = workspace?.folders[0] ?? req.cwd ?? '';
    // workspaceTrust 卡口：引擎进程/会话创建前。未信任抛 UntrustedWorkspaceError，
    // 渲染层识别前缀弹确认框（chat/scratch 目录与 antigravity 由 trustService 豁免）。
    if (cwd && !(await trustService.isTrusted(req.engine, cwd)).trusted) {
      // 设置开启自动信任：静默落信任（含引擎原生传播），不打断流程。
      if (settings.workspaceAutoTrust) await trustService.confirm(req.engine, cwd);
      else throw new UntrustedWorkspaceError(req.engine, cwd);
    }
    const meta: SessionMeta = {
      id,
      engine: req.engine,
      title: req.title ?? L('新会话', 'New chat'),
      cwd: cwd || this.makeScratchDir(id),
      chatMode: cwd ? 'work' : 'chat',
      workspaceId: workspace?.id,
      raceId: req.raceId,
      contextSeed:
        workspace && workspace.folders.length > 1
          ? `本会话绑定多根工作区「${workspace.name}」，包含以下根目录（当前工作目录是第一个，其余目录也属于本项目范围，可用绝对路径访问）：\n${workspace.folders.join('\n')}`
          : undefined,
      // 新会话默认模型优先级：请求显式指定 → 本程序每引擎默认 → antigravity
      // 旧字段回退 → 空（引擎自身配置默认）。历史会话不经过 create，不受影响。
      modelId:
        req.modelId ??
        settings.engineDefaults?.[req.engine]?.modelId ??
        (req.engine === 'antigravity' ? settings.antigravityDefaultModel : '') ??
        '',
      effort: req.effort || undefined,
      // antigravity headless 无法交互式审批 → 默认自动放行（否则工作区外读写/shell 均被软拒）。
      permissionMode: req.permissionMode ?? (req.engine === 'antigravity' ? 'auto' : settings.defaultPermissionMode),
      planMode: req.planMode ?? false,
      status: 'starting',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
    };
    this.sessions.set(id, { meta, adapter: undefined });
    this.persistMetas();
    log.info('session', 'session created', {
      sessionId: id,
      engine: meta.engine,
      chatMode: meta.chatMode,
      cwd: meta.cwd,
      workspaceId: meta.workspaceId,
      raceId: meta.raceId,
      modelId: meta.modelId || undefined,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
    });

    // 不等引擎起完 — 立刻返回 meta 让 UI 秒跳新会话，进程后台启动，
    // 状态由 session.status 事件推进（starting → idle / error）。
    const live = this.sessions.get(id)!;
    void this.trackStarting(live, this.startRuntime(live)).catch(() => undefined);
    return meta;
  }

  async prompt(sessionId: string, text: string, attachments?: string[], effort?: string, userMessageId?: string): Promise<void> {
    const s = this.require(sessionId);
    // 逐提问快照（AI 未动手，race-free）——「回退到此提问」的还原点；
    // 与引擎启动并行，不拖慢首条消息的投递。
    const marking = userMessageId && s.meta.cwd
      ? this.changes.markPrompt(sessionId, s.meta.cwd, userMessageId).catch(() => undefined)
      : undefined;
    await this.ensureRuntime(s);
    await marking;
    this.touch(s.meta);
    // Fallback-fork branches carry the parent history as a one-shot prefix.
    let engineText = text;
    let seedAttached = false;
    if (s.meta.contextSeed) {
      seedAttached = true;
      engineText = `${s.meta.contextSeed}\n\n用户消息：${text}`;
    } else if (text.startsWith('/')) {
      // 发送侧斜杠路由：引擎不解析斜杠文本时客户端补齐执行语义
      //（opencode 命令/技能走原生端点；codex 技能原生注入；
      //  codex/antigravity 展开模板/技能文本）。
      const route = await routeSlashPrompt(s.meta.cwd, s.meta.engine, text).catch(() => null);
      if (route?.type === 'command' && s.adapter?.command) {
        await s.adapter.command(route.name, route.args, attachments, route.path, route.skill);
        this.touch(s.meta);
        return;
      }
      if (route?.type === 'skill') {
        if (s.adapter?.promptSkill) {
          await s.adapter.promptSkill(route.name, route.path, route.args);
          this.touch(s.meta);
          return;
        }
        // 无原生注入面的引擎（理论兜底 — 目前仅 codex 返回 skill 路由且
        // CodexAdapter 已实现 promptSkill）：退回「读技能文件」文本展开。
        engineText = [
          `请读取技能文件 ${route.path}，严格按其中的说明执行任务。`,
          route.args ? `任务输入：${route.args}` : '（无附加输入，按技能默认流程执行。）',
        ].join('\n');
      }
      if (route?.type === 'text') engineText = route.text;
    }
    const promptStart = Date.now();
    log.info('session', 'prompt dispatched', {
      sessionId,
      engine: s.meta.engine,
      // 当前生效模型（models.update 事件持续回填）；空串 = 引擎默认模型。
      modelId: s.meta.modelId || 'engine-default',
      chars: engineText.length,
      attachments: attachments?.length ?? 0,
      // 渲染层下发的就是界面显示档（含未显选时的默认档，所见即所得）；
      // undefined = 该引擎/模型无档位面（antigravity/目录未就绪）→ 跟随引擎当前档。
      effort: effort ?? 'engine-current',
      slashCommand: engineText !== text,
    });
    try {
      await s.adapter?.prompt(engineText, attachments, effort);
      // Clear the one-shot seed only after a successful dispatch: when the
      // adapter throws (rpc closed / disposed / busy), the message never
      // reached the engine and the seed must survive for the retry.
      if (seedAttached) {
        s.meta.contextSeed = undefined;
        this.persistMetas();
      }
      log.info('session', 'prompt turn completed', { sessionId, ms: Date.now() - promptStart });
    } catch (err) {
      log.error('session', 'prompt turn failed', { sessionId, ms: Date.now() - promptStart }, err);
      throw err;
    }
    this.touch(s.meta);
  }

  /** Lazily revive the engine process for sessions closed by app restart. */
  private async ensureRuntime(s: LiveSession): Promise<void> {
    if (s.starting) await s.starting; // 后台启动进行中 — 汇合而非重复 spawn
    if (s.adapter) return;
    // 登记 in-flight — 并发调用（如快速连点的 warmUp 与 prompt）汇合到
    // 同一次启动，否则会并行 spawn 两个引擎，adapter 互覆 → 孤儿进程
    // + 两路状态事件打架（会话卡在 starting 转圈）。
    await this.trackStarting(s, this.startRuntime(s));
  }

  /** Spawn + 握手；create（后台）与 ensureRuntime（懒唤醒）共用。
   *  失败时广播 error 事件并抛出，adapter 清空以便下次重试。 */
  /** Registers an in-flight startRuntime promise; only the registrar's own
   *  generation clears the slot, so a stale finally cannot wipe the next
   *  generation's registration (close() -> immediate prompt() re-entry). */
  private trackStarting(s: LiveSession, p: Promise<void>): Promise<void> {
    const tracked = p.finally(() => {
      if (s.starting === tracked) s.starting = undefined;
    });
    s.starting = tracked;
    return tracked;
  }

  private async startRuntime(s: LiveSession): Promise<void> {
    // workspaceTrust 第二道卡：create 之前存在的历史会话懒唤醒也在这里拦
    //（omp/opencode 项目代码在引擎启动时执行，spawn 前必须过信任门）。
    if (s.meta.cwd && !(await trustService.isTrusted(s.meta.engine, s.meta.cwd)).trusted) {
      if (this.settings.get().workspaceAutoTrust) await trustService.confirm(s.meta.engine, s.meta.cwd);
      else throw new UntrustedWorkspaceError(s.meta.engine, s.meta.cwd);
    }
    // 冷启动并发软限：只约束 spawn+握手并发，不限制已运行引擎总数。
    if (this.activeSpawns >= this.MAX_CONCURRENT_SPAWNS) {
      await new Promise<void>((resolve) => this.spawnQueue.push(resolve));
    }
    this.activeSpawns += 1;
    try {
      await this.startRuntimeInner(s);
    } finally {
      this.activeSpawns -= 1;
      this.spawnQueue.shift()?.();
    }
  }

  private async startRuntimeInner(s: LiveSession): Promise<void> {
    const wasResume = !!s.meta.engineSessionId;
    const adapter = await this.buildAdapter(s.meta, s.meta.engineSessionId);
    s.adapter = adapter;
    // 新适配器代：局部 turnId 从 1 重计 → 以会话已知最大回合号续号。
    this.turnIdBase.set(s.meta.id, this.sessionMaxTurnId(s.meta.id));
    // 能力快照：单一真源 = adapter 可选方法存在性（同一引擎不同通道
    // 能力不同，如 kimi KAP/ACP）— UI 据此显隐 goal/steer 等控件。
    s.meta.capabilities = {
      goal: !!adapter.setGoal,
      steer: !!adapter.steer,
      fork: !!adapter.fork,
      compact: !!adapter.compact,
      swarm: !!adapter.setSwarm,
    };
    // 预热/唤醒的状态过渡只持久化，不刷 updatedAt — 否则选中即预热
    // 会把会话顶到侧栏顶部，快速连点时列表顺序乱跳。
    s.meta.status = 'starting';
    this.persistMetas();
    this.forward(s.meta.id, { type: 'session.status', status: 'starting' });
    this.forward(s.meta.id, {
      type: 'session.meta',
      patch: { capabilities: s.meta.capabilities, kimiChannel: s.meta.kimiChannel },
    });
    const startTs = Date.now();
    try {
      const { engineSessionId } = await adapter.start();
      // close() detached us mid-start: the session was closed/reset while
      // the engine handshake was in flight. Writing back engineSessionId /
      // status would resurrect it (undo silently failing) and leak the
      // engine process -- self-destruct instead.
      if (s.adapter !== adapter) {
        log.info('session', 'engine runtime start raced close, disposing', { sessionId: s.meta.id, engine: s.meta.engine });
        await adapter.dispose().catch(() => undefined);
        return;
      }
      s.meta.engineSessionId = engineSessionId;
      s.meta.status = 'idle';
      this.persistMetas();
      log.info('session', 'engine runtime ready', {
        sessionId: s.meta.id,
        engine: s.meta.engine,
        channel: s.meta.kimiChannel,
        engineSessionId,
        resumed: wasResume,
        ms: Date.now() - startTs,
      });
      this.forward(s.meta.id, { type: 'session.status', status: 'idle' });
    } catch (err) {
      s.adapter = undefined;
      s.meta.status = 'error';
      this.persistMetas();
      log.error(
        'session',
        'engine runtime start failed',
        { sessionId: s.meta.id, engine: s.meta.engine, ms: Date.now() - startTs },
        err,
      );
      this.forward(s.meta.id, { type: 'session.status', status: 'error' });
      this.forward(s.meta.id, {
        type: 'error',
        source: 'client',
        message: `${L('会话启动失败', 'Session failed to start')}: ${err instanceof Error ? err.message : String(err)}`,
      });
      await adapter.dispose().catch(() => undefined);
      throw err;
    }
  }

  async cancel(sessionId: string): Promise<CancelSessionResult> {
    log.info('session', 'turn cancel requested', { sessionId });
    const s = this.require(sessionId);
    let goalPauseFailed = false;
    // 官方 codex 客户端行为（TUI pause_active_goal_for_interrupt）：中断时
    // 有活跃 goal 一并暂停 —— 否则 codex 回合中断后 idle 会立刻自动重启
    // goal 续跑，「停止」看起来无效。（kimi 引擎中断会自己 pauseOnInterrupt，
    // 多发一次 pause 无害且幂等。）
    if (this.goalActive.get(sessionId) && s.adapter?.controlGoal) {
      // pause 失败/超时都不能拖住停止 —— 引擎卡死时停止按钮必须照样可用，
      // 3s 上限后照常 interrupt（暂停失败的最坏结果是续跑再起，再点一次即可）。
      let pauseRejected = false;
      const pause = s.adapter.controlGoal('pause').catch((err) => {
        pauseRejected = true;
        log.warn('session', 'goal pause on cancel failed', { sessionId, error: String(err) });
      });
      const settled = await Promise.race([
        pause.then(
          () => 'ok' as const,
          () => 'err' as const,
        ),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]);
      // 超时 = 未确认暂停成功（引擎卡在 goal 续跑里），照算软失败并回传 UI；
      // reject 由 pauseRejected 捕获，同样不能静默。
      goalPauseFailed = pauseRejected || settled === 'timeout';
    }
    await s.adapter?.cancel();
    return { goalPauseFailed: goalPauseFailed || undefined };
  }

  /** 预热：选中会话时提前唤醒引擎（已在跑则无操作），
   *  使模型/思考深度/命令等 models.update 事件即时就绪。
   *  启动失败不抛（仅预热，错误已通过 session.status 事件传给 UI）。 */
  async warmUp(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || s.adapter) return;
    await this.ensureRuntime(s).catch(() => undefined);
  }

  /**
   * Sidechat: fork an existing session into an independent branch.
   * Preferred path is the engine's native session/fork; kimi CLI 0.29.1
   * rejects it (-32601, scripts/probe-fork.mjs), so we fall back to a
   * fresh engine session seeded with the serialized parent history on
   * first prompt. Either way the full parent context is preserved (native
   * engineSessionId or contextSeed) and the folded history is copied into
   * the branch's message store so it survives restarts — but the branch
   * records forkSeedCount so SideChatPanel can hide that inherited history
   * and only render questions asked inside the branch (§4.8).
   */
  async fork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta> {
    const src = this.require(sessionId);
    await this.ensureRuntime(src);
    // claude native fork: copy the transcript file NOW for an exact fork
    // point (lazy --fork-session at the branch's first prompt would leak
    // post-fork parent turns into the branch). Falls back to the lazy path
    // when the transcript file cannot be located.
    let claudeForkNewId: string | undefined;
    let claudeForkPending: string | undefined;
    if (src.meta.engine === 'claude' && src.meta.engineSessionId) {
      claudeForkNewId = forkClaudeTranscript(src.meta.engineSessionId);
      if (!claudeForkNewId) claudeForkPending = src.meta.engineSessionId;
    }
    const claudeForkAny = !!(claudeForkNewId || claudeForkPending);
    const native = !claudeForkAny && src.adapter?.fork ? await src.adapter.fork() : null;
    const id = randomUUID();
    const history = this.getMessages(sessionId);
    const meta: SessionMeta = {
      // Explicit field whitelist (was: ...src.meta spread, which leaked
      // archived/unread/raceId/capabilities/kimiChannel onto the branch).
      id,
      engine: src.meta.engine,
      kimiChannel: src.meta.engine === 'kimi' ? src.meta.kimiChannel : undefined,
      cwd: src.meta.cwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      modelId: src.meta.modelId,
      effort: src.meta.effort,
      permissionMode: src.meta.permissionMode,
      planMode: src.meta.planMode,
      engineSessionId: claudeForkNewId ?? native?.engineSessionId, // undefined → fresh session on revive
      forkPendingFromId: claudeForkPending,
      title: `⑂ ${src.meta.title.replace(/^⑂ /, '')}`,
      parentId: src.meta.id,
      sidechat: opts?.sidechat || undefined, // 临时分支：不入侧栏，只活在 SideChatPanel
      chained: undefined, // 分支不折叠父会话（区别于 forkToEngine）
      // 原生分叉（native 或 claudeFork）无需重放种子；否则注入历史。
      contextSeed: native || claudeForkAny ? undefined : serializeHistory(history),
      forkSeedCount: history.length, // 面板隐藏这段继承历史，仅显示分支内新问答
      status: 'closed', // revived lazily on first prompt
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
    };
    this.sessions.set(id, { meta, adapter: undefined });
    this.persistMetas();
    await this.saveMessages(id, history);
    log.info('session', 'session forked', {
      sessionId: id,
      parentId: src.meta.id,
      engine: meta.engine,
      nativeFork: !!native,
      claudeFork: claudeForkNewId ? 'file' : claudeForkPending ? 'lazy' : false,
      historyMessages: history.length,
    });
    return meta;
  }

  /**
   * “换引擎继续聊”：历史重放式分支到另一个引擎（引擎侧无法跨引擎
   * 迁移会话，所以始终走 contextSeed 前缀注入）。数据上是新会话（干净的
   * 分支模型，父会话原生上下文完整保留可无损回切），视觉上接管父会话：
   * 沿用原标题、chained 标记让侧栏折叠链上祖先、消息流末尾追加切换分割线。
   */
  async forkToEngine(sessionId: string, engine: SessionMeta['engine']): Promise<SessionMeta> {
    const src = this.require(sessionId);
    const history = this.getMessages(sessionId);
    const engineChanged = engine !== src.meta.engine;
    // 空白会话（一条消息都没有）：原地换引擎 — 无历史可保、无上下文可迁，
    // fork 只会留下一个毫无意义的空祖先（侧栏 ⎇ 噪音）；等价于新会话页
    // 重选引擎：不产生分支链、不写切换分割线；contextSeed（多根工作区提示）
    // 保留继续待注入。await close 防竞态：fire-and-forget 的 dispose 回调会
    // 把随后懒唤醒的新 adapter 置空造成孤儿进程。
    if (history.length === 0) {
      await this.close(sessionId);
      src.meta.engine = engine;
      src.meta.engineSessionId = undefined;
      // channel tag belongs to the kimi engine only -- clear it when switching
      // away (buildAdapter re-stamps it if the session ever switches back).
      if (engine !== 'kimi') src.meta.kimiChannel = undefined;
      if (engineChanged) src.meta.modelId = '';
      src.meta.permissionMode = engine === 'antigravity' ? 'auto' : src.meta.permissionMode;
      this.touch(src.meta);
      log.info('session', 'empty session engine switched in place', { sessionId, engine });
      return src.meta;
    }
    const id = randomUUID();
    const meta: SessionMeta = {
      // Explicit field whitelist (was: ...src.meta spread -- same leak as fork()).
      id,
      engine,
      kimiChannel: engine === 'kimi' ? src.meta.kimiChannel : undefined,
      cwd: src.meta.cwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      engineSessionId: undefined,
      title: src.meta.title.replace(/^[⑂⇄] /, ''), // 视觉连续：沿用原标题，不加分支前缀
      parentId: src.meta.id,
      chained: true, // 侧栏把父会话折叠进本分支（同一条对话只显示最新叶子）
      contextSeed: serializeHistory(history),
      // 切到不同引擎时重置模型（否则沿用上一个引擎的模型名）；空串 = 目标引擎用其默认。
      modelId: engineChanged ? '' : src.meta.modelId,
      // antigravity headless 默认自动放行（同 create；无法交互式审批）。
      permissionMode: engine === 'antigravity' ? 'auto' : src.meta.permissionMode,
      planMode: src.meta.planMode,
      status: 'closed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
    };
    this.sessions.set(id, { meta, adapter: undefined });
    this.persistMetas();
    // 聊天区呈现为原地换引擎：历史原样带入 + 一条切换分割线。
    const divider: UnifiedMessage = {
      kind: 'system',
      id: randomUUID(),
      turnId: -1,
      text: L(
        `⇄ 已切换引擎 ${ENGINE_LABELS[src.meta.engine]} → ${ENGINE_LABELS[engine]}，上下文已接续`,
        `⇄ Engine switched ${ENGINE_LABELS[src.meta.engine]} → ${ENGINE_LABELS[engine]}, context carried over`,
      ),
      createdAt: Date.now(),
    };
    await this.saveMessages(id, [...history, divider]);
    log.info('session', 'session forked to engine', {
      sessionId: id,
      parentId: src.meta.id,
      fromEngine: src.meta.engine,
      toEngine: engine,
      historyMessages: history.length,
    });
    return meta;
  }

  async compact(sessionId: string): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.compact) throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
    log.info('session', 'context compaction requested', { sessionId, engine: s.meta.engine });
    await s.adapter.compact();
  }

  /** 本会话 AI 编辑过的文件清单（含 +/- 与变更类型）。 */
  changesList(sessionId: string): Promise<SessionChangeEntry[]> {
    const s = this.sessions.get(sessionId);
    return s ? this.changes.list(sessionId, s.meta.cwd) : Promise.resolve([]);
  }

  /** 单文件编辑前/后内容（diff 视图）。 */
  changesDiff(sessionId: string, path: string): Promise<SessionChangeDiff> {
    const s = this.sessions.get(sessionId);
    return s ? this.changes.diff(sessionId, s.meta.cwd, path) : Promise.resolve({ path, before: null, after: null });
  }

  /** 回退（默认只撤销本会话的改动；force = 整文件恢复到基线）；path 省略 = 全部。 */
  changesRevert(sessionId: string, path?: string, force?: boolean): Promise<SessionRevertResult> {
    const s = this.sessions.get(sessionId);
    return s ? this.changes.revert(sessionId, s.meta.cwd, path, force) : Promise.resolve({ reverted: [], conflicts: [] });
  }

  /** 接受（保留改动、标记已接受）；path 省略 = 全部。 */
  async changesAccept(sessionId: string, path?: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) await this.changes.accept(sessionId, s.meta.cwd, path);
  }

  /** 回退到某提问将撤销的本会话文件清单 + 未归属变更计数；null = 该提问无快照（旧消息/cron 注入）。 */
  undoPreview(sessionId: string, messageId: string): Promise<UndoPreview | null> {
    const s = this.sessions.get(sessionId);
    return s ? this.changes.undoPreview(sessionId, s.meta.cwd, messageId) : Promise.resolve(null);
  }

  /**
   * 回退到某个提问：还原文件 → 截断消息（先全量备份）→ 重置引擎
   * 上下文（下次 prompt 以截断后历史作 contextSeed 新建引擎会话）。
   * 返回被移除的提问内容供输入框回填。
   */
  async undoToMessage(sessionId: string, messageId: string): Promise<{ text: string; attachments?: string[] }> {
    const s = this.require(sessionId);
    if (s.meta.status === 'running' || s.meta.status === 'awaiting') {
      throw new Error(L('会话进行中，无法回退', 'Session is busy — cannot undo'));
    }
    const messages = this.getMessages(sessionId);
    const idx = messages.findIndex((m) => m.kind === 'user' && m.id === messageId);
    if (idx < 0) throw new Error(L('未找到该提问', 'Question message not found'));
    const target = messages[idx] as Extract<UnifiedMessage, { kind: 'user' }>;

    // 1. 磁盘文件还原到该提问发送前的快照（无快照 = 仅移除消息）。
    await this.changes.undoRevert(sessionId, s.meta.cwd, messageId);

    // 2. 截断消息；先全量备份（数据安全底线：保留最近一次回退前的历史）。
    try {
      writeFileSync(this.messagesFile(sessionId).replace(/\.json$/, '.undo-bak.json'), JSON.stringify(messages), 'utf8');
    } catch {
      /* best effort */
    }
    const truncated = messages.slice(0, idx);
    this.saveMessages(sessionId, truncated);

    // 3. 重置引擎绑定 — 引擎侧历史无法截断（codex/kimi 无 rollback API），
    //    统一换新会话 + contextSeed 重播，三引擎行为一致。
    await this.close(sessionId);
    s.meta.engineSessionId = undefined;
    s.meta.contextSeed = truncated.length > 0 ? serializeHistory(truncated) : undefined;
    this.persistMetas();

    return { text: target.text, attachments: target.attachments };
  }

  /** Steer the running turn; false = not supported / not steerable (re-queue). */
  async steer(sessionId: string, text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    const s = this.require(sessionId);
    if (!s.adapter?.steer) return false;
    const confirmable = !!s.adapter.steerConfirmable && !!messageId;
    let ok = false;
    if (confirmable) {
      // 预登记：引擎的 userMessage item 通知可能早于 turn/steer 响应恢复
      // 到达（同一 JSONL chunk 内先于 await 恢复被处理），晚登记会错过确认。
      this.trackPendingSteerEcho(sessionId, messageId!, text, attachments);
    }
    try {
      // 与普通提问同语义：注入前先拍「该提问发送前」的快照，作为回退还原点。
      // 快照失败（引擎正在写盘/影子 git 不可用）不影响注入，undo 自动降级为
      // 「无快照」消息级回退——最坏情况与旧行为一致，不会更糟。
      if (messageId && s.meta.cwd) {
        await this.changes.markPrompt(sessionId, s.meta.cwd, messageId).catch(() => undefined);
      }
      ok = await s.adapter.steer(text, attachments, messageId);
    } finally {
      // 注入失败/被拒（含抛错）时清理孤儿快照标记，避免台账堆积。
      if (!ok && messageId) {
        await this.changes.dropMark(sessionId, messageId).catch(() => undefined);
        if (confirmable) this.cancelPendingSteerEcho(sessionId, messageId);
      }
    }
    if (!ok) return false;
    if (!confirmable) {
      // kimi 等无确认能力的引擎：接受即视为已注入，立即回显（原行为）。
      this.forward(sessionId, { type: 'user.echo', turnId: 0, text, attachments, messageId });
    }
    return true;
  }

  /** 登记待确认的 steer 回显；确认到达或超时后统一补发 user.echo。 */
  private trackPendingSteerEcho(
    sessionId: string,
    messageId: string,
    text: string,
    attachments?: string[],
  ): void {
    this.cancelPendingSteerEcho(sessionId, messageId);
    const timer = setTimeout(
      () => this.flushPendingSteerEcho(sessionId, messageId),
      this.STEER_CONFIRM_TIMEOUT_MS,
    );
    let byMessage = this.pendingSteerEcho.get(sessionId);
    if (!byMessage) {
      byMessage = new Map();
      this.pendingSteerEcho.set(sessionId, byMessage);
    }
    byMessage.set(messageId, { text, attachments, timer });
  }

  /** 取消登记（注入被拒/会话关闭）：不回显、只清定时器。 */
  private cancelPendingSteerEcho(sessionId: string, messageId: string): void {
    const byMessage = this.pendingSteerEcho.get(sessionId);
    const entry = byMessage?.get(messageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    byMessage!.delete(messageId);
    if (byMessage!.size === 0) this.pendingSteerEcho.delete(sessionId);
  }

  /** 确认/超时路径统一出口：补发 user.echo 并清理登记。 */
  private flushPendingSteerEcho(sessionId: string, messageId: string, turnId = 0): void {
    const byMessage = this.pendingSteerEcho.get(sessionId);
    const entry = byMessage?.get(messageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    byMessage!.delete(messageId);
    if (byMessage!.size === 0) this.pendingSteerEcho.delete(sessionId);
    if (!this.sessions.has(sessionId)) return; // 会话已关闭/删除：不再回显
    this.forward(sessionId, {
      type: 'user.echo',
      turnId,
      text: entry.text,
      attachments: entry.attachments,
      messageId,
    });
  }

  private clearPendingSteerEcho(sessionId: string): void {
    const byMessage = this.pendingSteerEcho.get(sessionId);
    if (!byMessage) return;
    for (const entry of byMessage.values()) clearTimeout(entry.timer);
    this.pendingSteerEcho.delete(sessionId);
  }

  /** Engine-native goal (codex thread/goal 或 kimi KAP goal_objective)。
   *  Throws for adapters without a goal API（UI 已按能力快照隐藏入口）。 */
  async setGoal(sessionId: string, objective: string): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.setGoal) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Goal`, `Engine ${s.meta.engine} does not support native Goal`));
    await s.adapter.setGoal(objective);
  }

  async controlGoal(sessionId: string, action: GoalControlAction): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.controlGoal) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Goal`, `Engine ${s.meta.engine} does not support native Goal`));
    await s.adapter.controlGoal(action);
  }

  /** 原生 swarm 模式开关（kimi KAP）。无原生面的引擎抛错 — UI 已按
   *  capabilities.swarm 分流到提示词引导，正常不会走到这。 */
  async setSwarm(sessionId: string, active: boolean): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.setSwarm) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Swarm`, `Engine ${s.meta.engine} does not support native Swarm`));
    await s.adapter.setSwarm(active);
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    const s = this.require(sessionId);
    const prev = s.meta.modelId;
    s.desiredModel = modelId; // 登记在等待之前 — 启动快照不得覆盖用户选择
    try {
      if (s.starting) await s.starting; // 后台启动中 — 等握手完再下发
      await s.adapter?.setModel(modelId);
      s.meta.modelId = modelId;
    } catch (err) {
      s.meta.modelId = prev; // 下发失败恢复原值（引擎实际状态未变）
      throw err;
    } finally {
      if (s.desiredModel === modelId) s.desiredModel = undefined;
    }
    this.touch(s.meta);
  }

  /** 持久化会话级思考深度（渲染层 picker/新建默认写入；null = 清除，
   *  回落到引擎默认解析链）。只改 meta，不碰引擎 —— 生效值由 renderer
   *  在下一条 prompt 显式下发。 */
  setEffort(sessionId: string, effort: string | null): void {
    const s = this.require(sessionId);
    const next = effort?.trim() ? effort : undefined;
    if (s.meta.effort === next) return;
    s.meta.effort = next;
    this.forward(sessionId, { type: 'session.meta', patch: { effort: next } });
    this.touch(s.meta);
    log.info('session', 'session effort set', { sessionId, effort: next });
  }

  async setMode(sessionId: string, mode: PermissionMode): Promise<PermissionMode> {
    const s = this.require(sessionId);
    if (s.starting) await s.starting;
    await s.adapter?.setMode(mode);
    s.meta.permissionMode = mode;
    this.touch(s.meta);
    return mode;
  }

  /** 计划模式独立开关：与 setMode 的权限轴解耦 —— 进/出 plan 不动
   *  meta.permissionMode，修复单枚举时代「退 plan 丢 yolo」（2026-08-07）。 */
  async setPlanMode(sessionId: string, active: boolean): Promise<boolean> {
    const s = this.require(sessionId);
    if (s.starting) await s.starting;
    await s.adapter?.setPlanMode(active);
    s.meta.planMode = active;
    this.touch(s.meta);
    return active;
  }

  answerPermission(sessionId: string, requestId: string, optionId?: string | string[], note?: string): void {
    // 工具服务层（browser use）审批应答按 requestId 前缀路由，不进引擎通道。
    //（数组只会来自引擎提问卡；拦截器恒单值 — 防御性取首项。）
    if (this.permissionInterceptor?.(requestId, Array.isArray(optionId) ? optionId[0] : optionId)) return;
    this.require(sessionId).adapter?.answerPermission(requestId, optionId, note);
  }

  /** Push a user-message echo to the renderer for prompts sent from main (cron/race). */
  announceUser(sessionId: string, text: string, attachments?: string[]): void {
    this.forward(sessionId, { type: 'user.echo', turnId: 0, text, attachments });
  }

  rename(sessionId: string, title: string): void {
    const s = this.require(sessionId);
    s.meta.title = title;
    this.touch(s.meta);
  }

  markRead(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s || !s.meta.unread) return;
    s.meta.unread = false;
    this.touch(s.meta);
    this.forward(sessionId, { type: 'session.meta', patch: { unread: false } });
  }

  /** 归档/还原 — 只改展示态，不碰引擎进程与消息数据（区别于删除）。 */
  setArchived(sessionId: string, archived: boolean): void {
    const s = this.require(sessionId);
    s.meta.archived = archived;
    // 归档顺手清未读 — 隐藏的会话不该继续亮红点。
    if (archived) s.meta.unread = false;
    this.touch(s.meta);
    this.forward(sessionId, { type: 'session.meta', patch: { archived, unread: s.meta.unread } });
  }

  /** Project → Workspace 升级：把同 cwd 的散装 Project 会话挂到工作区下。 */
  assignWorkspace(cwd: string, workspaceId: string): void {
    for (const s of this.sessions.values()) {
      if (!s.meta.workspaceId && s.meta.chatMode === 'work' && s.meta.cwd === cwd) {
        s.meta.workspaceId = workspaceId;
        this.forward(s.meta.id, { type: 'session.meta', patch: { workspaceId } });
      }
    }
    this.persistMetas();
  }

  /** 工作区目录集变化后，给其所有会话注入一次性目录公告（下一条
   *  prompt 前置注入，引擎即时获知新增/移除的根目录）。 */
  announceWorkspaceFolders(workspaceId: string): void {
    const ws = this.settings.get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return;
    const seed = `工作区「${ws.name}」的目录集已更新，当前包含以下根目录（第一个是工作目录，其余目录同属本项目范围，可用绝对路径访问；不在列表内的旧目录已移出本工作区）：\n${ws.folders.join('\n')}`;
    for (const s of this.sessions.values()) {
      // Append rather than overwrite: a pending fork/undo history seed must
      // not be clobbered by the workspace-folder announcement.
      if (s.meta.workspaceId === workspaceId) {
        s.meta.contextSeed = s.meta.contextSeed ? `${s.meta.contextSeed}\n\n${seed}` : seed;
      }
    }
    this.persistMetas();
  }

  async close(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.clearPendingSteerEcho(sessionId);
    const hadAdapter = !!s.adapter;
    // Detach BEFORE dispose: an in-flight startRuntime checks this reference
    // after adapter.start() resolves and self-destructs instead of writing
    // engineSessionId/status back over the closed/reset session (undo/fork
    // during the startup window used to silently fail + orphan the engine).
    const adapter = s.adapter;
    s.adapter = undefined;
    await adapter?.dispose().catch(() => undefined);
    // 工具服务层按会话回收：browser 关该会话标签页并清授权记忆，computer 释放
    // write 独占；fire-and-forget（两边实现幂等且不 reject），delete() 经 close 覆盖。
    void this.browserTools?.releaseSession?.(sessionId)?.catch(() => undefined);
    void this.computerTools?.releaseSession?.(sessionId)?.catch(() => undefined);
    s.meta.status = 'closed';
    log.info('session', 'session closed', { sessionId, engine: s.meta.engine, engineWasRunning: hadAdapter });
    this.touch(s.meta);
  }

  async delete(sessionId: string): Promise<void> {
    const engine = this.sessions.get(sessionId)?.meta.engine;
    await this.close(sessionId);
    this.sessions.delete(sessionId);
    this.goalActive.delete(sessionId);
    this.changes.clear(sessionId);
    this.localListeners.delete(sessionId);
    this.turnText.delete(sessionId);
    this.turnOpen.delete(sessionId);
    this.turnIdBase.delete(sessionId);
    this.maxSessionTurnId.delete(sessionId);
    this.persistMetas();
    // 等该会话在途的异步写完成再删文件，否则写链后置的 rename 会把
    // 已删除的文件「复活」成孤儿（旧同步写不存在此窗口）。
    const pendingWrite = this.messageWriteChains.get(sessionId);
    if (pendingWrite) {
      this.messageWriteChains.delete(sessionId);
      await pendingWrite.catch(() => undefined);
    }
    try {
      rmSync(this.messagesFile(sessionId), { force: true });
    } catch {
      /* best effort */
    }
    log.info('session', 'session deleted', { sessionId, engine });
  }

  // -------------------------------------------------- message persistence

  getMessages(sessionId: string): UnifiedMessage[] {
    try {
      const f = this.messagesFile(sessionId);
      if (!existsSync(f)) return [];
      const raw = JSON.parse(readFileSync(f, 'utf8')) as UnifiedMessage[];
      const reconciled = reconcilePersistedMessages(raw);
      // 收敛后回写，避免磁盘文件长期留存 in_progress 脏状态。
      if (reconciled !== raw) this.saveMessages(sessionId, reconciled);
      return reconciled;
    } catch {
      return [];
    }
  }

  /** 异步原子写（tmp → rename）+ 按会话串行化：不阻塞主进程事件循环，
   *  且并发写不会乱序覆盖（旧实现 writeFileSync 全量阻塞主线程）。 */
  saveMessages(sessionId: string, messages: UnifiedMessage[]): Promise<void> {
    const file = this.messagesFile(sessionId);
    const run = async (): Promise<void> => {
      try {
        mkdirSync(join(app.getPath('userData'), 'messages'), { recursive: true });
        const tmp = `${file}.tmp`;
        await writeFileAsync(tmp, JSON.stringify(messages), 'utf8');
        await renameAsync(tmp, file);
      } catch (err) {
        log.error('session', 'save messages failed', { sessionId }, err);
      }
    };
    const prev = this.messageWriteChains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.messageWriteChains.set(sessionId, next);
    // 链上错误已在 run 内记日志，这里吞掉防 unhandled rejection。
    void next.catch(() => undefined);
    return next;
  }

  private messagesFile(sessionId: string): string {
    return join(app.getPath('userData'), 'messages', `${sessionId}.json`);
  }

  // -------------------------------------------------------- global search

  /** 跨会话全文搜索：先匹配标题，再按 updatedAt 降序扫描消息文件匹配内容。
   *  纯 CPU 同步搜索（消息文件已在内存），结果上限 limit（默认 50）。 */
  search(req: SessionSearchRequest): SearchHit[] {
    const q = req.query.trim().toLowerCase();
    if (!q) return [];
    const limit = req.limit ?? 50;
    const hits: SearchHit[] = [];

    // 按 updatedAt 降序排列会话（最近的优先）
    const sorted = [...this.sessions.values()]
      .map((s) => s.meta)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    // 1. 标题匹配
    for (const meta of sorted) {
      if (hits.length >= limit) break;
      if (meta.title && meta.title.toLowerCase().includes(q)) {
        hits.push({ sessionId: meta.id, kind: 'title', snippet: meta.title });
      }
    }

    // 2. 消息内容匹配
    for (const meta of sorted) {
      if (hits.length >= limit) break;
      let messages: UnifiedMessage[];
      try {
        const f = this.messagesFile(meta.id);
        if (!existsSync(f)) continue;
        messages = JSON.parse(readFileSync(f, 'utf8')) as UnifiedMessage[];
      } catch { continue; }

      for (const msg of messages) {
        if (hits.length >= limit) break;
        const text = this.extractSearchText(msg);
        if (!text) continue;
        const lower = text.toLowerCase();
        const idx = lower.indexOf(q);
        if (idx < 0) continue;
        // 构造摘要：关键词前后各取 ~30 字
        const start = Math.max(0, idx - 30);
        const end = Math.min(text.length, idx + q.length + 30);
        let snippet = '';
        if (start > 0) snippet += '…';
        snippet += text.slice(start, end);
        if (end < text.length) snippet += '…';
        hits.push({ sessionId: meta.id, messageId: msg.id, kind: 'content', snippet });
      }
    }
    return hits;
  }

  /** 从 UnifiedMessage 提取可搜索文本。 */
  private extractSearchText(msg: UnifiedMessage): string | undefined {
    switch (msg.kind) {
      case 'user': return msg.text;
      case 'text': return msg.text;
      case 'thinking': return msg.text;
      case 'error': return msg.message;
      case 'system': return msg.text;
      case 'tool_call': return msg.title;
      case 'ask_user': return msg.question;
      default: return undefined;
    }
  }

  // -------------------------------------------------------- usage stats

  /** turn_end 抽取行缓存 — mtime 命中直接复用，避免每次查询重析全部消息文件。 */
  private readonly usageRowCache = new Map<string, { mtimeMs: number; rows: UsageRow[] }>();

  /** 聚合各会话消息文件里的 turn_end 用量（不含费用）：requests 口径为
   *  真实 API 调用次数（usage.apiCalls 累加，缺失时按 1 回合兜底）。
   *  跨度 ≤24h 按小时桶（起点对齐），否则按本地日历天分桶，空桶补零。
   *  字符数估算行（usage.approx，kimi ACP 降级 / claude 兜底）不参与统计；
   *  kimi KAP 通道有 turn.step.completed 真实 usage，照常计入。 */
  usageStats(query: UsageStatsQuery): UsageStatsResult {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const endTs = query.endTs;
    const startTs = Math.min(query.startTs, endTs);
    const hourly = endTs - startTs <= DAY;

    const bucketStarts: number[] = [];
    if (hourly) {
      const count = Math.max(1, Math.ceil((endTs - startTs) / HOUR));
      for (let i = 0; i < count; i++) bucketStarts.push(startTs + i * HOUR);
    } else {
      const first = new Date(startTs);
      first.setHours(0, 0, 0, 0);
      for (const d = new Date(first); d.getTime() <= endTs; d.setDate(d.getDate() + 1)) {
        bucketStarts.push(d.getTime());
      }
    }
    const buckets: UsageBucket[] = bucketStarts.map((ts) => ({
      ts,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
    }));
    // 天桶索引表：按本地午夜时刻反查（不用除法 — 避开 DST 时差）。
    const dayIndex = new Map<number, number>();
    if (!hourly) bucketStarts.forEach((ts, i) => dayIndex.set(ts, i));

    const totals = { requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
    for (const s of this.sessions.values()) {
      if (query.engine && s.meta.engine !== query.engine) continue;
      for (const r of this.usageRows(s.meta.id)) {
        if (r.ts < startTs || r.ts > endTs) continue;
        let idx: number;
        if (hourly) {
          idx = Math.min(buckets.length - 1, Math.floor((r.ts - startTs) / HOUR));
        } else {
          const d = new Date(r.ts);
          d.setHours(0, 0, 0, 0);
          const found = dayIndex.get(d.getTime());
          if (found === undefined) continue;
          idx = found;
        }
        const b = buckets[idx];
        if (!b) continue;
        b.requests += r.calls;
        b.inputTokens += r.input;
        b.outputTokens += r.output;
        b.cachedTokens += r.cached;
        totals.requests += r.calls;
        totals.inputTokens += r.input;
        totals.outputTokens += r.output;
        totals.cachedTokens += r.cached;
      }
    }
    totals.totalTokens = totals.inputTokens + totals.outputTokens;
    return { bucketMs: hourly ? HOUR : DAY, buckets, totals };
  }

  private usageRows(sessionId: string): UsageRow[] {
    const f = this.messagesFile(sessionId);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(f).mtimeMs;
    } catch {
      return [];
    }
    const hit = this.usageRowCache.get(sessionId);
    if (hit && hit.mtimeMs === mtimeMs) return hit.rows;
    let rows: UsageRow[] = [];
    try {
      const raw = JSON.parse(readFileSync(f, 'utf8')) as UnifiedMessage[];
      rows = raw.flatMap((m) => {
        if (m.kind !== 'turn_end') return [];
        // 字符数估算行（approx，kimi ACP 降级 / claude 兜底）不入统计。
        if (m.usage?.approx) return [];
        const rawInput = m.usage?.inputTokens ?? 0;
        const cached = m.usage?.cachedInputTokens ?? 0;
        // 部分引擎（omp/antigravity）透传 API 原始值：inputTokens 不含缓存，
        // cachedInputTokens 单列；归一成 codex 语义（input 含缓存、cached 为子集）。
        const input = cached > rawInput ? rawInput + cached : rawInput;
        return [
          {
            ts: m.createdAt,
            calls: Math.max(1, m.usage?.apiCalls ?? 1),
            input,
            output: m.usage?.outputTokens ?? 0,
            cached,
          },
        ];
      });
    } catch {
      rows = [];
    }
    this.usageRowCache.set(sessionId, { mtimeMs, rows });
    return rows;
  }


  /** Kill every child process — called on app quit (anti-orphan). */
  async disposeAll(): Promise<void> {
    // 合批队列尾部事件直接冲刷；防抖元数据改为强制落盘。
    this.flushBatch();
    if (this.persistMetasTimer) {
      clearTimeout(this.persistMetasTimer);
      this.persistMetasTimer = null;
    }
    const live = [...this.sessions.values()].filter((s) => s.adapter).length;
    log.info('session', 'disposeAll: killing engine processes', { live, total: this.sessions.size });
    const results = await Promise.allSettled([...this.sessions.values()].map((s) => s.adapter?.dispose()));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) log.warn('session', 'disposeAll: some engines failed to dispose', { failed: failed.length });
    // 等消息链与 sessions.json 全部写盘完成，避免退出丢尾部数据。
    await Promise.allSettled([...this.messageWriteChains.values()]);
    await this.persistMetasNow();
  }

  // ---------------------------------------------------------------- private

  private async buildAdapter(meta: SessionMeta, resumeSessionId?: string): Promise<EngineAdapter> {
    const settings = this.settings.get();
    // browser use 工具服务：flag + provider 双门（flag 关掉后新会话即不注册 MCP）。
    const browserTools = settings.browserUse ? this.browserTools : undefined;
    // computer use 工具服务：同双门；与 browser 独立/可同时开启，引擎侧并列注入。
    const computerTools = settings.computerUse ? this.computerTools : undefined;
    // ACP（kimi/omp）mcpServers：两个 provider 输出并列 concat；全空保持
    // undefined（等于注入前行为，适配器对 undefined/[] 语义可能不同）。
    const acpMcpServers = [
      ...(browserTools?.acpMcpServers(meta.id) ?? []),
      ...(computerTools?.acpMcpServers(meta.id) ?? []),
    ];
    // 统一扩展管理：MCP 注册表按引擎启用位投影（settings.mcpManager flag 关闭
    // 即回到注入前行为）；注册表源与内置 browser/computer 源在投影层 concat。
    const mcpEntries = settings.mcpManager ? settings.mcpServers : [];
    // 空会话（无客户端历史）恢复失败时静默降级 — 没发过消息的线程
    // 引擎侧常未落盘（no rollout），报错纯噪音。
    const quietResumeFallback = resumeSessionId ? this.getMessages(meta.id).length === 0 : undefined;
    // 多根工作区的其余根目录（提示注入只解决「认知」，有访问控制的
    // 引擎还需原生硬放行）。读当前 settings 而非建会时快照 — 目录
    // 增删后的懒唤醒/重启自动生效。
    const wsFolders = meta.workspaceId
      ? settings.workspaces.find((w) => w.id === meta.workspaceId)?.folders ?? []
      : [];
    const extraRoots = wsFolders.filter((f) => f !== meta.cwd);
    if (meta.engine === 'kimi') {
      // 路由开：镜像 home（base_url 指向本地 chat 前端）；关：不设
      // KIMI_CODE_HOME → kimi 直接用用户自己的 ~/.kimi-code 配置。
      // 多根工作区：kimi 无原生多根通道 — 仅靠 contextSeed 提示注入，
      // 好在 kimi 的文件工具允许绝对路径访问工作区外目录。
      let kimiHome: string | undefined;
      if (settings.routing.kimi) {
        const kimiCfg = readKimiConfig();
        if (!kimiCfg.exists) throw new Error(L(`未找到 Kimi Code 配置（${kimiCfg.configPath}），无法启用路由`, `Kimi Code config not found (${kimiCfg.configPath}) — cannot enable routing`));
        const port = await this.proxy.ensureKimiFront(resolveKimiRouteUpstreams(kimiCfg));
        kimiHome = buildKimiRouteMirror(app.getPath('userData'), kimiCfg, port);
      }
      const kimiOpts = {
        kimiHome,
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId,
        quietResumeFallback,
        // 赛马角色会话无人值守：自动批准权限请求，防死锁（对齐 claude unattended）。
        unattended: !!meta.raceId,
        // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
        turnTimeoutMin: settings.engineTurnTimeoutMin,
      };
      const sink = (event: EngineEvent): void => this.onEngineEvent(meta.id, event);
      // 通道选路：KAP（kimi web REST+WS，goal/steer/fork/真实 usage 全原生）
      // 优先，失败降级 ACP。会话粒度粘性：已有引擎历史的 ACP 会话不迁
      // KAP（两侧引擎代际不同，跨通道 resume 必丢上下文）；降级只发生
      // 在会话启动时，不做回合中热切。
      const stickyAcp =
        meta.kimiChannel === 'acp' && !!resumeSessionId && this.getMessages(meta.id).length > 0;
      if (settings.kimiPreferKap && !stickyAcp) {
        try {
          await this.kapHost.ensure(kimiHome);
          meta.kimiChannel = 'kap';
          // KAP 通道暂无 MCP 接线面（REST /sessions schema 未验证）→ 降级记录。
          browserTools?.logDegraded('kimi');
          computerTools?.logDegraded('kimi');
          this.logRegistryDegraded('kimi', mcpEntries);
          // 降级对用户可见化：仅真有工具被降级时推一条会话内系统提示（赛马会话不推）。
          if (browserTools || computerTools) this.notifyMcpDegraded(meta, 'kimi-kap');
          return new KimiKapAdapter({ ...kimiOpts, host: this.kapHost }, sink);
        } catch (err) {
          // KAP 起不来（未安装/版本不支持 web 子命令/端口被占且探测失败）
          // → 降级 ACP 兼容兜底；证据入兼容审计，对用户仅提示一次。
          const msg = err instanceof Error ? err.message : String(err);
          compatAudit.record('kimi', 'rejected-method', 'kap-server unavailable', msg);
          log.warn('engine.kimi', 'KAP unavailable, falling back to ACP', { sessionId: meta.id, detail: msg });
        }
      }
      meta.kimiChannel = 'acp';
      const kimiMcp: McpServer[] = [...acpMcpServers, ...registryAcpServers(mcpEntries, 'kimi')];
      // ACP 通道真实注入 browser/computer MCP → 新会话追加一次性工具使用提示（contextSeed）。
      this.seedMcpToolHint(meta, browserTools, computerTools);
      return new KimiAdapter({ ...kimiOpts, mcpServers: kimiMcp.length ? kimiMcp : undefined }, sink);
    }
    if (meta.engine === 'codex') {
      // 路由开：纯 `-c` 命令行覆盖指向本地 responses 前端（零文件写入）；
      // 关：不加覆盖，codex 完全按用户 ~/.codex 配置/登录直连。
      let overrideArgs: string[] = [];
      let availableModels: string[] = [];
      const codexCfg = readCodexConfig();
      if (settings.routing.codex) {
        const kimiCfg = readKimiConfig();
        const ups = resolveCodexRouteUpstreams(codexCfg, kimiCfg);
        if (!ups.chat && !ups.responses) throw new Error(L('Codex 路由无可用上游端点（见设置-模型页）', 'Codex routing has no usable upstream endpoint (see Settings → Engines)'));
        const port = await this.proxy.ensureCodexFront(ups);
        overrideArgs = codexRouteOverrideArgs(port);
        // 路由模式下模型名驱动路由：候选 = kimi 配置的模型别名。
        availableModels = kimiCfg.providers.flatMap((p) => p.models.map((m) => m.alias));
      } else {
        // 直连：候选 = model_catalog_json 目录（slug 即 model 参数），无目录
        // 时退回配置默认模型；配置默认模型不在目录里时也补进候选。
        const catalog = codexCfg.catalogModels ?? [];
        if (catalog.length) availableModels = catalog.map((m) => m.slug);
        else if (codexCfg.model) availableModels = [codexCfg.model];
        if (codexCfg.model && !availableModels.includes(codexCfg.model)) availableModels.unshift(codexCfg.model);
      }
      // 直连未显式选模型时加载 ~/.codex/config.toml 的默认 model —
      // UI 与实际生效模型一致，且下发值等于 codex 自身默认，不改变行为。
      const directModelId = meta.modelId || codexCfg.model || '';
      // codexConfigArgs 真实注入 browser/computer MCP → 新会话追加一次性工具使用提示（contextSeed）。
      this.seedMcpToolHint(meta, browserTools, computerTools);
      return new CodexAdapter(
        {
          cwd: meta.cwd,
          modelId: settings.routing.codex ? meta.modelId : directModelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeThreadId: resumeSessionId,
          quietResumeFallback,
          // 赛马角色会话无人值守（对齐 claude unattended）。
          unattended: !!meta.raceId,
          configOverrideArgs: [
            ...overrideArgs,
            ...(browserTools?.codexConfigArgs(meta.id) ?? []),
            ...(computerTools?.codexConfigArgs(meta.id) ?? []),
            // MCP 注册表 codex 启用项（长度超限显式报错降级，见 registryCodexArgsSafe）。
            ...this.registryCodexArgsSafe(mcpEntries),
          ],
          // 其余根目录并入 workspace-write 沙盒可写根（codex 是唯一有
          // OS 沙盒会硬拦写的引擎）。
          extraWritableRoots: extraRoots,
          modelProvider: settings.routing.codex ? 'cyberslots' : undefined,
          availableModels,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'opencode') {
      // 共享单例 serve（按 x-opencode-directory 头路由多目录）；
      // 模型/凭据完全委托 opencode 自身配置，无协议路由。
      // opencode 为共享 server 进程：无 per-session MCP 注入面（全局配置只读
      // 政策不改写）→ 浏览器/桌面工具对该引擎降级关闭。
      browserTools?.logDegraded('opencode');
      computerTools?.logDegraded('opencode');
      // 降级对用户可见化：仅真有工具被降级时推一条会话内系统提示（赛马会话不推）。
      if (browserTools || computerTools) this.notifyMcpDegraded(meta, 'opencode');
      return new OpencodeAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId,
          quietResumeFallback,
          // 赛马角色会话无人值守（对齐 claude unattended）。
          unattended: !!meta.raceId,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
          // opencode 引擎侧无多根概念 — 其余根目录经会话级
          // external_directory 规则预放行，免逐次弹权限卡。
          extraDirs: extraRoots,
        },
        this.opencodeHost,
        this.opencodeHub,
        (event) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'omp') {
      const ompMcpServers: McpServer[] = [...acpMcpServers, ...registryAcpServers(mcpEntries, 'omp')];
      // 每会话一个 `omp acp` 子进程（ACP，同 kimi 基建）。approval 与
      // 精细思考档走 spawn flag（probe-omp-findings §3）；模型/凭据完全
      // 委托 omp 自身（~/.omp），无协议路由。
      // ACP 通道真实注入 browser/computer MCP → 新会话追加一次性工具使用提示（contextSeed）。
      this.seedMcpToolHint(meta, browserTools, computerTools);
      return new OmpAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId,
          quietResumeFallback,
          // 赛马角色会话无人值守（对齐 claude unattended）。
          unattended: !!meta.raceId,
          // 其余根目录走 omp 原生 multi-root（spawn 级 --add-dir）。
          extraDirs: extraRoots,
          mcpServers: ompMcpServers.length ? ompMcpServers : undefined,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'antigravity') {
      // headless `agy -p --output-format stream-json`，每回合一个进程。
      // agy 无已知 MCP 配置面（文档未捕获）→ 浏览器/桌面工具降级关闭。
      browserTools?.logDegraded('antigravity');
      computerTools?.logDegraded('antigravity');
      // 降级对用户可见化：仅真有工具被降级时推一条会话内系统提示（赛马会话不推）。
      if (browserTools || computerTools) this.notifyMcpDegraded(meta, 'antigravity');
      // 账号切换由 agyAccounts 覆写 keyring 完成，本适配器无需感知——
      // 下一个 prompt 进程自然以新账号启动（实时读 keyring）。
      return new AntigravityAdapter(
        {
          cwd: meta.cwd,
          // 未显式选模型时回落设置里的 agy 默认模型（仍为空则适配器用内置默认）。
          // 读当前 settings 而非建会时快照 — 改默认后懒唤醒/重启自然生效。
          modelId: meta.modelId || settings.antigravityDefaultModel || '',
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId,
          // 工作态会话：把项目根传给适配器，首个 prompt 注入工作目录上下文
          // （headless agent 不把进程 cwd 当「工作区」自述，不告知就说“未设置工作区”）。
          quietResumeFallback,
          workDir: meta.chatMode === 'work' ? meta.cwd : undefined,
        },
        (event) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'claude') {
      // 常驻 `claude -p --input-format stream-json --output-format stream-json`
      // 子进程（双向 stream-json）。模型/凭据完全委托 claude 自身
      // （OAuth token / ANTHROPIC_API_KEY），无协议路由。多根工作区的其余
      // 根目录经 --add-dir 放行（首个根是进程 cwd）。
      // claudeMergedMcpConfigPath 真实注入 browser/computer MCP → 新会话追加一次性工具使用提示（contextSeed）。
      this.seedMcpToolHint(meta, browserTools, computerTools);
      // 物化合并 mcp 配置（path + server 名列表；名列表只作 'engine spawned' 日志字段）。
      const claudeMcp = this.claudeMergedMcpConfigPath(meta.id, browserTools, computerTools, mcpEntries);
      return new ClaudeAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId,
          quietResumeFallback,
          extraDirs: extraRoots,
          // 赛马角色会话（meta.raceId）无人值守：自动放行权限/计划审批，防死锁。
          unattended: !!meta.raceId,
          // claude 原生分叉：首个 prompt 以 --fork-session 从此父 id 分支。
          forkFromSessionId: meta.forkPendingFromId,
          // 额外 MCP 服务器配置（可选；~/.claude MCP 仍自动加载）。browser/computer
          // use 任一开时改为注入「用户配置 + 各受管工具 server」的三方合并文件
          // （--mcp-config 只收一个文件；按会话物化，sessionId 烘进文件名防共享覆写）。
          mcpConfigPath: claudeMcp.path,
          mcpServerNames: claudeMcp.serverNames,
          // 自定义启动命令/路径（空 = 自动探测）— 支持完整路径或 PATH 命令名（如 cc）。
          cliEntry: settings.claudeCliPath || undefined,
          // 回合活性看门狗分钟数（0 = 关）——读当前 settings，新会话/懒唤醒自然生效。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event) => this.onEngineEvent(meta.id, event),
      );
    }
    throw new Error(L(`未知引擎: ${meta.engine}`, `Unknown engine: ${meta.engine}`));
  }

  /** claude --mcp-config 只收一个文件：N 源 key 级合并后按会话物化 ——
   *  ① 用户 claudeMcpConfig 遗留文件（只读保留，不自动迁移/下线）；
   *  ② browser/computer 内置工具服务（各自文件已含 ① 的合并结果，深比较去重）；
   *  ③ MCP 注册表 claude 启用项（settings.mcpServers，mcpManager flag 门控）。
   *  同名 server 命名空间前缀防冲突（mergeMcpServerMaps：先源优先，后源改名
   *  origin__name 并记 warn）。三源全空 = 原样透传用户配置路径（注入前行为）。
   *  按会话物化：sessionId 烘进文件名，防共享覆写。
   *  返回值附带合并 mcpServers 的 key 列表（'engine spawned' 日志结构化字段用，
   *  免适配器回读临时文件）；透传用户配置时 serverNames=undefined（内容未知）。 */
  private claudeMergedMcpConfigPath(
    sessionId: string,
    browserTools: BrowserToolProvider | undefined,
    computerTools: ComputerToolProvider | undefined,
    mcpEntries: McpServerEntry[],
  ): { path: string | undefined; serverNames: string[] | undefined } {
    const legacyPath = this.settings.get().claudeMcpConfig || undefined;
    const registryServers = registryClaudeServers(mcpEntries);
    const haveRegistry = Object.keys(registryServers).length > 0;
    if (!browserTools && !computerTools && !haveRegistry) return { path: legacyPath, serverNames: undefined };
    const sources: Array<{ origin: string; servers: Record<string, unknown> }> = [];
    // 无内置 provider 时 ① 需显式读入（有 provider 时其文件已含 ①，去重即可）。
    if (!browserTools && !computerTools && legacyPath) {
      const legacy = readMcpServersFile(legacyPath, sessionId);
      if (legacy) sources.push({ origin: 'user', servers: legacy });
    }
    for (const [origin, provider] of [['browser', browserTools], ['computer', computerTools]] as const) {
      if (!provider) continue;
      try {
        const file = provider.claudeMcpConfigPath(sessionId);
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
        sources.push({ origin, servers: parsed.mcpServers ?? {} });
      } catch (err) {
        log.warn('session', 'tool-provider claude mcp config merge failed', { sessionId, origin }, err);
      }
    }
    if (haveRegistry) sources.push({ origin: 'ext', servers: registryServers });
    const { merged, renames } = mergeMcpServerMaps(sources);
    for (const r of renames) {
      log.warn('extension.mcp', 'mcp server name conflict renamed', { from: r.from, to: r.to, origin: r.origin, sessionId });
    }
    const dir = join(app.getPath('userData'), 'claude-mcp');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `claude-mcp-${sessionId}.json`);
    writeFileSync(file, JSON.stringify({ mcpServers: merged }, null, 2), 'utf8');
    return { path: file, serverNames: Object.keys(merged) };
  }

  /** 注册表 → codex `-c mcp_servers.*` 投影：长度超预算显式报错降级（记 error
   *  后跳过注册表投影，会话创建不受影响；绝不静默截断）。sse 等引擎不支持
   *  的 transport 逐条跳过并记 warn。 */
  private registryCodexArgsSafe(entries: McpServerEntry[]): string[] {
    if (!entries.length) return [];
    try {
      const { args, skipped } = registryCodexArgs(entries);
      for (const s of skipped) {
        log.warn('extension.mcp', 'mcp server skipped for codex', { name: s.name, reason: s.reason });
      }
      return args;
    } catch (err) {
      if (err instanceof McpProjectionError) {
        log.error('extension.mcp', 'registry codex mcp args exceed budget, degraded off', { detail: err.message });
        return [];
      }
      throw err;
    }
  }

  /** 注册表条目在无注入面通道（kimi-KAP）的降级记录 —— 与内置 provider 的
   *  logDegraded 同一语义：降级不是报错，只留痕。 */
  private logRegistryDegraded(engine: EngineId, entries: McpServerEntry[]): void {
    const count = entries.filter((e) => (engine === 'kimi' ? e.engines.kimi : e.engines.omp)).length;
    if (count > 0) {
      log.info('extension.mcp', 'engine MCP surface not wired on this channel, registry MCP servers degraded off', { engine, count });
    }
  }

  /** 无 MCP 注入面的降级对用户可见化：除 logDegraded 留痕外，往该会话消息流
   *  推一条系统提示（system.notice 事件 → 渲染层折叠为 kind:'system' 消息）。
   *  赛马角色会话（meta.raceId）无人值守不推（噪音）；同一会话同引擎只推一次。 */
  private notifyMcpDegraded(meta: SessionMeta, channel: McpDegradedChannel): void {
    if (meta.raceId) return;
    const key = `${meta.id}:${meta.engine}`;
    if (this.mcpDegradeNotified.has(key)) return;
    this.mcpDegradeNotified.add(key);
    this.onEngineEvent(meta.id, { type: 'system.notice', turnId: -1, text: mcpDegradedNotice(channel) });
  }

  /** 注入成功会话的一次性工具使用提示：仅新会话（无消息历史）追加进
   *  contextSeed；已有 seed（fork/undo 历史重放、多根工作区提示）用 \n\n 拼接不覆盖。
   *  meta 变更由 startRuntimeInner 随后的 persistMetas 随车落盘。 */
  private seedMcpToolHint(
    meta: SessionMeta,
    browserTools: BrowserToolProvider | undefined,
    computerTools: ComputerToolProvider | undefined,
  ): void {
    const hint = mcpInjectedToolHint({ browser: !!browserTools, computer: !!computerTools });
    if (!hint) return;
    if (this.getMessages(meta.id).length > 0) return;
    meta.contextSeed = meta.contextSeed ? `${meta.contextSeed}\n\n${hint}` : hint;
  }

  /** 适配器局部回合号 → 会话全局回合号（同一适配器代内 base 恒定、局部号
   *  单调递增 → 全局号单调）。turnId<=0 为「无回合」哨兵
   *  （system / 无回合 error / steer·cron 的 user.echo），原样透传。 */
  private withSessionTurnId(sessionId: string, event: EngineEvent): EngineEvent {
    const raw = (event as { turnId?: number }).turnId;
    if (typeof raw !== 'number' || raw <= 0) return event;
    const base = this.turnIdBase.get(sessionId) ?? 0;
    const mapped = base + raw;
    if (mapped > (this.maxSessionTurnId.get(sessionId) ?? 0)) this.maxSessionTurnId.set(sessionId, mapped);
    // 只在变体本就有 turnId 时到达（raw 取自事件自身）；联合 spread 加不了
    // 成员未声明的属性，这里收窄回 EngineEvent。
    return { ...event, turnId: mapped } as EngineEvent;
  }

  /** 会话已知最大回合号：运行态计数与磁盘历史取大（进程重启后首个适配器
   *  代只能靠磁盘历史续号；分支会话复制来的历史也在磁盘文件里）。 */
  private sessionMaxTurnId(sessionId: string): number {
    let max = this.maxSessionTurnId.get(sessionId) ?? 0;
    for (const m of this.getMessages(sessionId)) if (m.turnId > max) max = m.turnId;
    return max;
  }

  private onEngineEvent(sessionId: string, event: EngineEvent): void {
    event = this.withSessionTurnId(sessionId, event);
    const s = this.sessions.get(sessionId);
    if (s) {
      if (event.type === 'session.status') {
        s.meta.status = event.status;
        // Engine process died unexpectedly (kimi/codex/omp ACP adapters emit
        // detail 'engine-exited'): drop the dead adapter so the next prompt /
        // warmUp goes through ensureRuntime -> fresh startRuntime -> resume
        // via the persisted engineSessionId. Previously the dead adapter
        // lingered and every prompt failed with 'rpc closed' until app restart.
        if (event.detail === 'engine-exited') {
          s.adapter = undefined;
        }
        // 仅真正开跑才刷 updatedAt — 预热/唤醒的状态过渡不该改变
        // 侧栏排序（与 renderer 侧同规则）。
        if (event.status === 'running') s.meta.updatedAt = Date.now();
        // 持久化运行态：崩溃/重启后 loadPersistedMetas 才能据此识别
        // 「上次仍在执行/待回答」并标记未读（否则中断的任务无痕）。
        this.persistMetas();
      } else if (event.type === 'session.meta') {
        // 适配器回填的元数据（如 antigravity 首个 prompt 后的 conversation_id、
        // opencode 服务端会话重建后的新 id）必须合并进 meta 并落盘 —— 否则
        // 重启后 resumeSessionId 为空，续接断链（上下文丢失）。
        Object.assign(s.meta, event.patch);
        // claude 原生分叉已实例化（拿到新 engineSessionId）→ 清分叉待就标记，
        // 否则重启/唤醒会对已分支的会话再次 --fork-session（重复分叉）。
        if (s.meta.forkPendingFromId && event.patch.engineSessionId) {
          s.meta.forkPendingFromId = undefined;
        }
        this.persistMetas();
      } else if (event.type === 'models.update') {
        if (s.desiredModel) {
          // 用户 setModel 在途：启动/引擎侧回推的旧模型快照不能覆盖刚选的
          // 目标。current 对外显示期望值，available 照常吸收（列表要就绪）。
          s.meta.modelId = s.desiredModel;
          event = { ...event, current: s.desiredModel };
        } else {
          s.meta.modelId = event.current;
        }
      } else if (event.type === 'modes.update' && event.current) {
        s.meta.permissionMode = event.current;
        s.meta.planMode = event.planMode === true;
      } else if (event.type === 'turn.ended') {
        s.meta.unread = true;
        s.meta.updatedAt = Date.now(); // 真实活动 — 回合完成刷新排序时间
        this.persistMetas();
        // shell 命令产生的文件改动没有 fileChange 事件 → 回合结束快照 diff 扫尾登记。
        // 串行化进 scanSettle 链：changesDigest（赛马审计）会等它落地再取摘要。
        this.scanSettle.set(
          s.meta.id,
          (this.scanSettle.get(s.meta.id) ?? Promise.resolve())
            .then(() => this.changes.scanTurnEnd(s.meta.id, s.meta.cwd))
            .catch((err) => log.warn('session', 'turn-end change scan failed', { sessionId: s.meta.id }, err)),
        );
      } else if (event.type === 'turn.started') {
        // AI 尚未动手：首个回合拍基线影子快照（含用户未提交手改）。
        void this.changes.onTurnStart(s.meta.id, s.meta.cwd);
      } else if (event.type === 'goal.update') {
        // 跟踪活跃 goal：① 完成桌面通知仅发给「本会话真实经历过进行中」的
        // goal（resume 快照重放引擎 DB 里的 complete 残留行不重复通知）；
        // ② cancel 时联动暂停（见 cancel()）。
        const wasActive = this.goalActive.get(sessionId) === true;
        this.goalActive.set(sessionId, !!event.goal && event.goal.status !== 'complete');
        if (event.goal?.status === 'complete' && wasActive) this.notifyGoalComplete(s.meta, event.goal.objective);
      } else if (event.type === 'steer.confirmed') {
        // 引擎确认已真正消费该 steer：此刻补发 user.echo（turnId 已映射为
        // 会话全局号），确认事件本身不转发渲染层。
        this.flushPendingSteerEcho(sessionId, event.messageId, event.turnId);
        return;
      } else if (event.type === 'tool.upsert') {
        // 文件编辑事件 → 标记本会话编辑过该文件（供变更面板过滤）。
        const kind = event.toolKind ?? '';
        const editish =
          ['edit', 'write', 'delete', 'move'].includes(kind) ||
          /^(writing|editing|creating|deleting|moving|\u4fee\u6539|\u521b\u5efa|\u5220\u9664|\u5199\u5165)/i.test(event.title ?? '');
        if (editish) {
          const paths = new Set<string>(event.locations ?? []);
          if (event.content?.diff?.path) paths.add(event.content.diff.path);
          for (const p of paths) {
            // omp 等引擎的内部 URL scheme（agent:// / pr:// / conflict:// …）
            // 不是磁盘文件，不进变更台账。
            if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) continue;
            this.changes.noteEdit(s.meta.id, p, s.meta.cwd);
          }
        }
      }
      if (event.type === 'error') {
        // 引擎/供应商侧错误全量留痕（UI 通知可能关闭或被错过）。
        log.warn('session', 'engine error event', {
          sessionId,
          engine: s.meta.engine,
          source: event.source,
          quotaExhausted: event.quotaExhausted,
          message: event.message,
        });
      }
      this.maybeNotify(s.meta, event);
    }
    this.trackTurnText(sessionId, event);
    this.emitLocal(sessionId, event);
    this.forward(sessionId, event);
  }

  /** Goal 完成桌面通知（仅窗口失焦时）— 调用方已判过「曾活跃」。 */
  private notifyGoalComplete(meta: SessionMeta, objective: string): void {
    const prefs = this.settings.get().notifications;
    if (!prefs.taskComplete || BrowserWindow.getFocusedWindow()) return;
    notifyWithSession({
      title: L(`Goal 执行完成：${meta.title}`, `Goal completed: ${meta.title}`),
      body: objective.slice(0, 100),
      sessionId: meta.id,
    });
  }

  /** System notifications per user preference; only when the window is unfocused. */
  private maybeNotify(meta: SessionMeta, event: EngineEvent): void {
    const prefs = this.settings.get().notifications;
    if (BrowserWindow.getFocusedWindow()) return;
    if (event.type === 'turn.ended' && prefs.taskComplete && !meta.title.startsWith('⏰')) {
      // 只在真正正常完成时提醒 — 出错/手动停止的回合不算「任务完成」，
      // 否则关了报错通知的用户还会收到伪装成完成的弹窗。引擎自发回合
      // （goal continuation / compact）也不算：goal 有自己的完成通知。
      if (
        event.stopReason === 'error' ||
        event.stopReason === 'cancelled' ||
        event.stopReason === 'interrupted' ||
        event.stopReason === 'background'
      )
        return;
      notifyWithSession({
        title: L(`任务完成：${meta.title}`, `Task done: ${meta.title}`),
        body: L('点击查看结果', 'Click to view the result'),
        sessionId: meta.id,
      });
    } else if (event.type === 'permission.request' && prefs.question) {
      notifyWithSession({
        title: L(`需要你的确认：${meta.title}`, `Needs your confirmation: ${meta.title}`),
        body: event.title,
        sessionId: meta.id,
      });
    } else if (event.type === 'error' && prefs.error) {
      notifyWithSession({
        title: L(`出错了：${meta.title}`, `Error: ${meta.title}`),
        body: event.message.slice(0, 120),
        sessionId: meta.id,
      });
    }
  }

  private forward(sessionId: string, event: EngineEvent): void {
    const envelope: EngineEventEnvelope = { sessionId, event, ts: Date.now() };
    this.batchQueue.push(envelope);
    if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => this.flushBatch(), this.BATCH_WINDOW_MS);
    }
  }

  /** 合批窗口到点：一次性把积压事件发给渲染层；目标销毁/退出时清空。 */
  private flushBatch(): void {
    this.batchTimer = null;
    if (!this.target || this.target.isDestroyed()) {
      this.batchQueue = [];
      return;
    }
    const batch = this.batchQueue;
    this.batchQueue = [];
    if (batch.length === 0) return;
    this.target.send(IPC.engineEvent, batch);
  }

  /** 内部订阅某会话的引擎事件（返回取消函数）；赛马编排器据此观察
   *  turn.ended 推进阶段，与 renderer 事件转发互不影响。 */
  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void {
    let set = this.localListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.localListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      const cur = this.localListeners.get(sessionId);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) this.localListeners.delete(sessionId);
    };
  }

  private emitLocal(sessionId: string, event: EngineEvent): void {
    const set = this.localListeners.get(sessionId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(event);
      } catch {
        /* 单个监听器异常隔离，不影响其它订阅与 renderer 转发 */
      }
    }
  }

  private trackTurnText(sessionId: string, event: EngineEvent): void {
    if (event.type === 'turn.started') {
      // 懒重置：先只打标记，等本回合真产出内容时才清空上回合正文，
      // 防无产出的自发回合把刚拿到的产物摧毁成空串。
      this.turnFresh.add(sessionId);
      this.turnOpen.add(sessionId);
    } else if (event.type === 'text.delta') {
      // 本回合真产出 → 上回合产物与暂存一并作废（懒重置点）。
      if (this.turnFresh.delete(sessionId)) {
        this.turnText.set(sessionId, '');
        this.turnFallback.delete(sessionId);
      }
      if (!this.turnOpen.has(sessionId)) {
        this.turnText.set(sessionId, '');
        this.turnFallback.delete(sessionId);
        this.turnOpen.add(sessionId);
      }
      this.turnText.set(sessionId, (this.turnText.get(sessionId) ?? '') + event.text);
    } else if (event.type === 'tool.upsert') {
      // 新工具活动开始 → 之前的正文只是过程叙述（“我先看一下…”），
      // 非最终产物；清空使 transcript 收敛为「最后一段连续正文」
      // （plan/答案主体），赛马产物交接不再被探索独白稀释。
      // 仅在回合进行中且新工具启动时重置（completed 等尾部状态更新不重置）。
      if (
        this.turnOpen.has(sessionId) &&
        (event.status === 'pending' || event.status === 'in_progress')
      ) {
        // 本回合尚无正文（工具先行）→ turnText 是上回合遗留：直接清掉，
        // 不得入暂存（否则上回合产物会伪装成本回合产出被回落采用）。
        if (this.turnFresh.delete(sessionId)) {
          this.turnText.set(sessionId, '');
          this.turnFallback.delete(sessionId);
        } else {
          // 清空前暂存非空正文：回合若止于工具、无收尾总结，transcript 仍有
          // 本回合真实产出可回落（慢热选手被误判「未产出」的主要源头）。
          const prev = (this.turnText.get(sessionId) ?? '').trim();
          if (prev) this.turnFallback.set(sessionId, prev);
          this.turnText.set(sessionId, '');
        }
      }
    } else if (event.type === 'turn.ended') {
      this.turnOpen.delete(sessionId);
      this.turnFresh.delete(sessionId);
      // 收尾正文为空但暂存非空 → transcript 将回落暂存段；每回合仅此
      // 时点留痕一次（摘要计数，正文不入日志）。
      const fallback = (this.turnFallback.get(sessionId) ?? '').trim();
      if (!(this.turnText.get(sessionId) ?? '').trim() && fallback) {
        log.debug('session', 'turn ended without closing text; transcript falls back to pre-tool segment', {
          sessionId,
          fallbackChars: fallback.length,
        });
      }
    }
  }

  /** 最新一个回合的助手正文（赛马角色间产物交接用）。优先「最后一段
   *  连续正文」；但当工具前暂存段显著更长时说明真正的产物在工具之前、
   *  收尾只是一句总结（裁判调 xd://propose 提交方案的典型模式），此时
   *  取暂存段。回合止于工具而无收尾正文时同样回落暂存段。 */
  transcript(sessionId: string): string {
    const final = (this.turnText.get(sessionId) ?? '').trim();
    const fallback = (this.turnFallback.get(sessionId) ?? '').trim();
    if (!final) return fallback;
    if (!fallback) return final;
    // 暂存段（工具前完整正文）比收尾段长 3 倍以上 → 收尾段只是一句
    // 工具后总结（"已完成。…"），真正产物在工具之前。
    if (fallback.length > final.length * 3) return fallback;
    return final;
  }

  /** 赛马交接/计时用的引擎身份（引擎 id + 引擎侧会话 id）；会话不存在 → undefined。 */
  engineRef(sessionId: string): { engine: EngineId; engineSessionId?: string } | undefined {
    const m = this.sessions.get(sessionId)?.meta;
    return m ? { engine: m.engine, engineSessionId: m.engineSessionId } : undefined;
  }

  /** Builder 改动的文本摘要（供审计角色对照 diff）；无改动返回空串，
   *  占位文案由调用方（auditPrompt）决定。先等在途的回合末改动扫描落地：
   *  shell 写文件无 fileChange 事件，归属靠影子快照 diff（有耗时），不等
   *  就会拿到「改动尚未归档」的空摘要（2026-08-08 审计误判 FAIL 的根因）。 */
  async changesDigest(sessionId: string): Promise<string> {
    await (this.scanSettle.get(sessionId) ?? Promise.resolve()).catch(() => {});
    const list = await this.changesList(sessionId);
    if (!list.length) return '';
    return list
      .map((c) => `${c.status === 'accepted' ? '✓' : c.status === 'added' ? 'A' : c.status === 'deleted' ? 'D' : 'M'} ${c.path} (+${c.adds}/-${c.dels})${c.status === 'accepted' ? ' [已接受]' : ''}`)
      .join('\n');
  }

  private require(sessionId: string): LiveSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    return s;
  }

  private touch(meta: SessionMeta): void {
    meta.updatedAt = Date.now();
    this.persistMetas();
  }

  private makeScratchDir(id: string): string {
    const dir = join(app.getPath('userData'), 'scratch', id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private get metaFile(): string {
    return join(app.getPath('userData'), 'sessions.json');
  }

  /** sessions.json 防抖 + 异步原子写：状态变更频繁但无需每次同步阻塞
   *  事件循环；退出时由 disposeAll 强制 flush。 */
  private persistMetas(): void {
    if (this.persistMetasTimer) return;
    this.persistMetasTimer = setTimeout(() => {
      this.persistMetasTimer = null;
      void this.persistMetasNow();
    }, 200);
  }

  private persistMetasNow(): Promise<void> {
    const file = this.metaFile;
    const run = async (): Promise<void> => {
      try {
        const tmp = `${file}.tmp`;
        await writeFileAsync(tmp, JSON.stringify(this.list(), null, 2), 'utf8');
        await renameAsync(tmp, file);
      } catch (err) {
        log.error('session', 'persist sessions.json failed', { count: this.sessions.size }, err);
      }
    };
    const next = this.metaWriteChain.then(run, run);
    this.metaWriteChain = next;
    return next;
  }

  private loadPersistedMetas(): void {
    try {
      if (!existsSync(this.metaFile)) return;
      const metas = JSON.parse(readFileSync(this.metaFile, 'utf8')) as SessionMeta[];
      for (const meta of metas) {
        // 旧数据迁移：单枚举时代的 permissionMode:'plan' → default 权限 + planMode:true。
        if ((meta.permissionMode as string) === 'plan') {
          meta.permissionMode = 'default';
          meta.planMode = true;
        }
        meta.planMode = meta.planMode === true;
        // Engine processes did not survive the restart — mark closed until resumed.
        // 上次仍在执行/待回答的会话 = 被重启打断：置未读，让侧栏有醒目
        // 提示，用户不会把半截任务误当已完成。
        const wasActive =
          meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting';
        this.sessions.set(meta.id, {
          meta: { ...meta, status: 'closed', unread: meta.unread || wasActive },
          adapter: undefined,
        });
      }
      log.info('session', 'persisted sessions restored', { count: this.sessions.size });
    } catch (err) {
      log.error('session', 'load sessions.json failed', undefined, err);
    }
  }
}

/**
 * 收敛上次运行遗留的“进行中”状态：app 退出/崩溃时，引擎进程被杀，
 * 持久化历史里的 tool_call 转圈、待处理授权、进行中计划项永远不会再有
 * 后续事件，重启后必须按终态渲染，否则界面永远停在加载中。
 */
function reconcilePersistedMessages(messages: UnifiedMessage[]): UnifiedMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    if (m.kind === 'tool_call' && (m.status === 'pending' || m.status === 'in_progress' || m.status === 'proposed')) {
      changed = true;
      // 被重启打断 ≠ 工具真的报错：用 canceled 与 failed 区分（灰色而非红色）。
      // proposed（omp 两阶段编辑预览待确认）重启后同样永无后续 → 收敛。
      return { ...m, status: 'canceled' as const };
    }
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
      changed = true;
      return { ...m, answeredOptionId: '__cancelled__' };
    }
    if (m.kind === 'plan' && m.entries.some((e) => e.status === 'in_progress')) {
      changed = true;
      return {
        ...m,
        entries: m.entries.map((e) => (e.status === 'in_progress' ? { ...e, status: 'pending' as const } : e)),
      };
    }
    if ((m.kind === 'text' || m.kind === 'thinking') && m.streaming) {
      changed = true;
      return { ...m, streaming: false };
    }
    return m;
  });
  const merged = mergeSplitSegments(out);
  return changed || merged.length !== out.length ? merged : messages;
}

/** 相邻同 turn 的 text/thinking 碎段并回一条 —— 渲染层 foldMessage 曾在工具/
 *  计划就地刷新时误收尾流式段（kimi 对运行中工具高频推 tool_call_update 触发），
 *  把一条回复切成几十条碎消息（正文中字被劈开）。正常流程下同 turn 相邻同种段
 *  只可能来自该 bug（段间必隔其它消息），合并无损。 */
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

// ------------------------------------------------------------ history seed
//
// 跨引擎切换 / fork 降级 / 回退重播的上下文种子。目标：在纯文本通道里
// 最大化保真 —— 覆盖全部消息类型（工具轨迹/计划/权限决策/错误），分层
// 压缩（最近回合全保真含工具输出预览、更早回合瘦身、再超预算才整轮省略
// 并留提问摘要），取代旧版“只留 user/text + 尾部 12k 硬截断”的重度有损序列化。
// thinking/turn_end 不入种子：内部推理跨模型重放易被模仿且性价比极低，
// 统计行无信息量 —— 与 oh-my-pi 跨 provider 丢弃 thinking 的取舍一致。

const SEED_MAX_CHARS = 40_000; // 总预算（≈ 1–2 万 token，六引擎窗口均 ≥128k）
const SEED_RECENT_TURNS = 6; // 最近 N 轮全保真（含工具输出/补丁预览）
const SEED_FULL_TEXT_CAP = 6_000; // 全保真轮次单条正文上限
const SEED_TOOL_OUT_CAP = 700; // 工具输出/补丁预览上限（仅全保真轮次）
const SEED_OLD_TEXT_CAP = 500; // 压缩轮次正文截断

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…（截断 ${s.length - max} 字）` : s;
}

function optionName(options: PermissionOptionView[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

/** 单条消息 → transcript 片段；null = 不入种子。lastPlanId：只保留最终计划快照。 */
function seedLine(m: UnifiedMessage, full: boolean, lastPlanId: string | undefined): string | null {
  switch (m.kind) {
    case 'user': {
      const extras: string[] = [];
      if (m.attachments?.length) extras.push(`附件: ${m.attachments.join(', ')}`);
      if (m.selections?.length)
        extras.push(
          `引用: ${m.selections
            .map((s) => ('termId' in s ? `${s.cwd}（终端 ${s.text.split('\n').length} 行）` : `${s.path}#L${s.startLine}-${s.endLine}`))
            .join(', ')}`,
        );
      return `【用户】${clip(m.text, full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}${extras.length ? `\n（${extras.join('；')}）` : ''}`;
    }
    case 'text':
      return `【助手】${clip(m.text, full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}`;
    case 'tool_call': {
      if (m.toolKind === 'think') return null; // 思考类工具对续接无信息量
      const marks: string[] = [];
      if (m.locations?.length) marks.push(`@ ${m.locations.join(', ')}`);
      if (m.content?.changeKind) marks.push({ add: '新增文件', modify: '修改文件', delete: '删除文件' }[m.content.changeKind]);
      if (m.content?.additions !== undefined || m.content?.deletions !== undefined)
        marks.push(`+${m.content?.additions ?? 0}/-${m.content?.deletions ?? 0}`);
      if (m.content?.matches !== undefined) marks.push(`${m.content.matches} 处命中`);
      if (m.content?.exitCode !== undefined && m.content.exitCode !== 0) marks.push(`exit ${m.content.exitCode}`);
      if (m.status === 'failed') marks.push('失败');
      else if (m.status === 'canceled') marks.push('被中断');
      let line = `· [${m.toolName ?? m.toolKind}] ${m.title}${marks.length ? `（${marks.join('，')}）` : ''}`;
      if (full) {
        // 补丁优于输出预览（编辑类工具的 patch 信息密度更高）。
        const out = m.content?.patch ?? m.content?.text;
        if (out?.trim()) line += `\n  ↳ ${clip(out.trim(), SEED_TOOL_OUT_CAP).replace(/\n/g, '\n    ')}`;
      }
      return line;
    }
    case 'plan': {
      if (m.id !== lastPlanId) return null; // 中间态计划被后续快照取代
      const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
      return `【计划】\n${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`;
    }
    case 'permission':
      return `【权限】${m.title} → ${optionName(m.options, m.answeredOptionId)}`;
    case 'ask_user':
      return `【AI 提问】${clip(m.question, SEED_OLD_TEXT_CAP)} → 用户回答: ${m.answeredNote ?? optionName(m.options, m.answeredOptionId)}`;
    case 'error':
      return `【错误】${clip(m.message, 300)}`;
    case 'system':
      return `【系统】${clip(m.text, 300)}`;
    default:
      return null; // thinking / turn_end
  }
}

/** Maximal-fidelity transcript used as engine-switch / fallback-fork / undo context. */
function serializeHistory(messages: UnifiedMessage[]): string {
  // 按用户提问切轮：一轮 = 一条 user 消息到下一条 user 之前（首轮前的引导消息自成一组）。
  const turns: UnifiedMessage[][] = [];
  let cur: UnifiedMessage[] = [];
  for (const m of messages) {
    if (m.kind === 'user' && cur.length) {
      turns.push(cur);
      cur = [];
    }
    cur.push(m);
  }
  if (cur.length) turns.push(cur);

  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  // 会话概览：全程改动过的文件清单 —— 即使早期轮次被省略，这条关键线索也不丢。
  const edited = new Set<string>();
  for (const m of messages) {
    if (m.kind !== 'tool_call') continue;
    const editish = m.content?.changeKind !== undefined || m.content?.additions !== undefined || m.toolKind === 'edit';
    if (editish) for (const loc of m.locations ?? []) edited.add(loc);
  }

  const renderTurn = (turn: UnifiedMessage[], full: boolean): string =>
    turn
      .map((m) => seedLine(m, full, lastPlanId))
      .filter((l): l is string => l !== null)
      .join('\n');

  const recentStart = Math.max(0, turns.length - SEED_RECENT_TURNS);
  let dropped = 0;
  const assemble = (): string => {
    const parts: string[] = [];
    if (dropped > 0) {
      // 被省略轮次不默默蒸发 —— 留提问摘要行，新引擎至少知道聊过什么。
      const qs = turns
        .slice(0, dropped)
        .map((t) => t.find((m) => m.kind === 'user'))
        .filter((m): m is Extract<UnifiedMessage, { kind: 'user' }> => !!m)
        .map((m) => clip(m.text.replace(/\s+/g, ' '), 60));
      parts.push(`…（最早 ${dropped} 轮已省略，其间用户问过：${qs.join(' / ') || '（无提问记录）'}）`);
    }
    for (let i = dropped; i < turns.length; i++) {
      const body = renderTurn(turns[i]!, i >= recentStart);
      if (body) parts.push(body);
    }
    return parts.join('\n\n');
  };

  let transcript = assemble();
  // 超预算：从最早轮次起整轮省略（最近 SEED_RECENT_TURNS 轮保底不丢）。
  while (transcript.length > SEED_MAX_CHARS && dropped < recentStart) {
    dropped++;
    transcript = assemble();
  }
  if (transcript.length > SEED_MAX_CHARS) {
    // 保底轮次仍超预算（单轮超长工具输出等极端情形）— 尾部硬截断兑底。
    transcript = `…（更早内容已截断）\n${transcript.slice(-SEED_MAX_CHARS)}`;
  }

  const overview = edited.size
    ? `本会话此前已改动的文件（磁盘上即当前状态）：\n${[...edited].slice(0, 40).join('\n')}\n\n`
    : '';

  return [
    '以下是本会话此前的对话与执行历史（可能由另一个 AI 引擎执行），请接续上下文继续工作：',
    '<history>',
    overview + transcript,
    '</history>',
    '历史中的工具调用与文件改动都已真实执行完毕，请勿重复执行；磁盘文件以当前实际内容为准。',
    '请基于以上上下文回答用户接下来的消息。',
  ].join('\n');
}

// ----------------------------------------------------- claude file-level fork

/** Copy a claude transcript (~/.claude/projects/<slug>/<sid>.jsonl) to a new
 *  session id for an exact-point fork. `claude --resume <newId>` detects the
 *  lines belong to another (still existing) session and migrates them into a
 *  fresh session id on first contact (probe-claude-fork-init: PASS -- the
 *  init event already carries the final id, so the existing captureSession
 *  backfill applies). Returns undefined when the transcript cannot be found
 *  or copied (caller falls back to the lazy --fork-session path). */
function forkClaudeTranscript(parentEngineSessionId: string): string | undefined {
  try {
    const root = join(homedir(), '.claude', 'projects');
    for (const dir of readdirSync(root)) {
      const src = join(root, dir, `${parentEngineSessionId}.jsonl`);
      if (!existsSync(src)) continue;
      const raw = readFileSync(src);
      // jsonl is append-only: cut at the last complete line so a line caught
      // mid-write cannot corrupt the copy.
      let end = raw.length;
      while (end > 0 && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end--;
      const lastNl = raw.lastIndexOf(0x0a, Math.max(0, end - 1));
      if (lastNl <= 0) return undefined;
      const newId = randomUUID();
      writeFileSync(join(root, dir, `${newId}.jsonl`), raw.subarray(0, lastNl + 1));
      return newId;
    }
  } catch {
    /* fall through to lazy fork */
  }
  return undefined;
}

/** 读取 claude --mcp-config JSON 文件的 mcpServers map（遗留合并源；解析失败
 *  记 warn 并返回 undefined，不阻塞会话创建）。 */
function readMcpServersFile(path: string, sessionId: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, unknown> };
    return parsed.mcpServers ?? {};
  } catch (err) {
    log.warn('extension.mcp', 'user claudeMcpConfig parse failed, skipped', { path, sessionId }, err);
    return undefined;
  }
}
