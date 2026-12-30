/**
 * OpencodeServerHost — 懒启动的单例 `opencode serve` 宿主（**v2 协议**）。
 *
 * 全部 opencode 会话共享一个 server 进程（opencode 官方设计即单实例、
 * 按请求 x-opencode-directory 头路由多目录）。生命周期模式沿用
 * 共用模式：starting promise 去重、exit 自清理、退出树杀；不做
 * 周期健康守护 —— 进程挂了走「error 态 + 下次操作懒重启」。
 *
 * **v2 迁移要点（探针 2026-09-30 / v2.0.20 实测）**：
 *   · ready 行未变：`server listening on http://…`（现有正则直接复用）；
 *   · 鉴权未变：Basic / `OPENCODE_SERVER_PASSWORD` env 仍被采纳
 *     （但 v2 **不再打印** `server password …` 明文行，故只能自备密码）；
 *   · `x-opencode-directory` 头仍有效；
 *   · 健康检查 `/global/health` → **`/api/info`**；
 *   · 模型目录 `/config/providers` → **`/api/model`**，且**形状全变**；
 *   · 未注册路径回 **200 + SPA HTML** —— 所有响应必须验 content-type，
 *     否则协议错配会伪装成「引擎没数据」（红线 #1）。
 *
 * 安全：serve 未设密码时 127.0.0.1 上无鉴权，本机任意进程可驱动它 ——
 * 这里每次启动生成随机密码注入 env，所有请求带 Basic auth 头。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { app } from 'electron';

import { sanitizePublicEndpointUrl } from '@shared/modelCatalog';
import type { OpencodeCatalog, OpencodeIntegrationsSnapshot, OpencodeModelEntry } from '@shared/types';
import { L } from '../../i18n';
import { withLoopbackNoProxy } from '../../util/loopbackProxyEnv';
import { killEngineTree } from '../killTree';
import { EngineStartError } from '../engineError';
import { log } from '../../log/logger';
import { readOpencodeProviderBaseUrls } from '../../usage/engineConfigCredentials';
import { spawnParentWatchdog } from '../../platform/parentWatchdog';
import { identity } from '../../platform/processIdentity';
import {
  getManagedChildrenRegistryPath,
  initManagedChildrenRegistry,
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { harnessEngineEnv } from '../../devHarness';
import { findFreePort } from '../../util/net';
import { pathKeyOf } from '../../util/pathFlavor';
import * as resolveOpencodeModule from './resolveOpencode';
import {
  rejectNonV2,
  resolveOpencodeConfigPath,
} from './resolveOpencode';
import { opencodeFetchWithTimeout, opencodeFetchWithTimeoutBody } from './opencodeHttp';
import { OC_V2_ROUTES, isOpencodeTodoCapableVersion, looksLikeHtml } from './opencodeProtocol';
import {
  parseOpencodeCatalogJson,
  parseOpencodeConfigPayload,
  parseOpencodeDefaultModel,
  parseOpencodeIntegrationsJson,
  parseOpencodePluginRegistryRows,
} from './dialect/wireParse';
import { decideOpencodeExperimental, mergeOpencodeContent } from './subagentConfig';
import type { OpencodeMcpConfigOverlay } from './opencodeMcpConfig';

const READY_TIMEOUT_MS = 30_000;

/** `/api/config` 读取预算（§2.2.2）。与控制类短请求同档：冷启动多等 8s 也不能挂死。 */
const CONFIG_READ_TIMEOUT_MS = 8_000;

/**
 * 目录「就绪」轮询的总预算。
 *
 * **必须显著小于** `rpcHandler.OPENCODE_CATALOG_BUDGET_MS`（15s）：聚合目录 RPC
 * 用 `settleSegment` 到点即放弃该段，超预算会让手机端设置页**整段 opencode 不下发**。
 * 这里取 8s，给其后的目录重试环留头寸。
 *
 * 实测（真机、真实配置）：正常冷启动 1.6~2.1s 即满足就绪判据（见 `catalogSettled`）。
 * 这里取 12s，给随后的 `/api/model/default`（2s）留足余量并低于 15s 聚合 RPC 预算。
 */
const CATALOG_SETTLE_DEADLINE_MS = 12_000;
/** 就绪轮询间隔。实测 stale→full 跃迁是瞬时的，150ms 足以在 ~150ms 内捕获。 */
const CATALOG_SETTLE_POLL_MS = 150;

/**
 * `settled:false` 目录的**重拉节流窗**（按 server 代次记账，含失败也记账）。
 *
 * 为什么必须节流：未就绪目录不缓存（见 `getCatalog`）后，每次调用都会重跑就绪轮询；
 * 而 Composer / 赛马 / 设置页 / 手机端聚合段会**并发**调用 —— 不节流会形成
 * 「每次都付完整目录轮询预算」的停顿风暴，把聚合段的 15s 预算吃穿。
 */
const CATALOG_SETTLE_RETRY_MS = 10_000;
/** 看门狗异常退出后的退避重建档位（最多 3 次；健康运行 ≥30s 后计数归零）。 */
const WATCHDOG_RESPAWN_BACKOFF_MS = [1_000, 3_000, 10_000] as const;
const WATCHDOG_HEALTHY_UPTIME_MS = 30_000;
const GLOBAL_FORM_OWNER_CAP = 256;

function catalogDirCacheKey(directory?: string): string {
  const trimmed = directory?.trim();
  return trimmed ? pathKeyOf(trimmed) : '';
}

type Json = Record<string, unknown>;

export class OpencodeServerHost {
  private child: ChildProcess | undefined;
  /** 父死看门狗（应用硬死时由它收掉 serve，契约 133）。 */
  private watchdog: ChildProcess | undefined;
  private watchdogRespawnTimer: NodeJS.Timeout | undefined;
  private baseUrl = '';
  private password = '';
  /** server 代次 — 每次进程更替 +1；catalog 缓存与 SSE 订阅据此失效。 */
  private generation = 0;
  private starting: Promise<string> | undefined;
  private lifecycleGen = 0;
  private readonly catalogCacheByDir = new Map<string, { gen: number; catalog: OpencodeCatalog }>();
  /** `settled:false` 的上次尝试时刻（按目录 + gen 记账）——重拉节流用。 */
  private readonly catalogRetryByDir = new Map<string, { gen: number; at: number }>();
  private readonly exitListeners = new Set<() => void>();
  private readonly readyListeners = new Set<() => void>();
  private readonly hostRetiredListeners = new Set<(retiredGen: number) => void>();
  private readonly globalFormOwners = new Map<string, string>();
  private defaultDirectoryProvider: (() => string | undefined) | undefined;
  private integrationsProvider: ((refresh?: boolean) => Promise<OpencodeIntegrationsSnapshot>) | undefined;
  private readonly stderrTail: string[] = [];
  /** 当前/期望的 OPENCODE_CONFIG_CONTENT（全局作用域；key=JSON 指纹）。 */
  private subagentConfig: { content: string; key: string } | undefined;
  /** v2 需要 `agents` 键（v1 是 `agent`）—— 由 config 构建方决定，这里只记录来源。 */

  /**
   * B 案（§2.2.2）的 todo 判定状态。**只在冷启动 `start(0)` 入口重置**：
   *   · `todoDecided`：本次冷启动是否已判定（失败保持 false → 下次冷启动重试）；
   *   · `todoExperimental`：判定 unset 后要叠加的 `experimental`（递归 spawn 用）。
   */
  private todoDecided = false;
  private todoExperimental: Record<string, unknown> | undefined;
  /** `/api/config` 的 `x-opencode-directory`（最近一次显式传入的会话目录；session.moved
   *  后随 ensureLive 更新；缺省=server cwd，即 catalog 预取先起服时的已知残留）。 */
  private bootstrapDirectory: string | undefined;
  /** 「运行中补判定」是否已尝试过（每代 server 只试一次：失败不逐 prompt 重试）。 */
  private todoBootstrapTried = false;
  /** 父环境 content 非法：保留父值、不注入（contentForSpawn 内只记一次 warn）。 */
  private parentContentInvalid = false;
  private parentInvalidLogged = false;

  /** 全局子代理配置的实时来源（SessionManager 注入）：每次 spawn 现取，
   *  避免 host 长期持有「打开设置页那一刻」的旧快照。 */
  private subagentConfigProvider: (() => { content: string; key: string } | undefined) | undefined;
  /** 共享宿主 MCP 覆盖提供者（每次 spawn 按当次 generation 异步拉起网关并签发代次 token）。 */
  private mcpConfigProvider:
    | ((hostGen: number) => Promise<OpencodeMcpConfigOverlay | undefined> | OpencodeMcpConfigOverlay | undefined)
    | undefined;
  private lastMcpOverlay: OpencodeMcpConfigOverlay | undefined;
  private conflictedBuiltinMcp = new Set<string>();

  /** @param settleDeadlineMs 目录就绪轮询预算（测试注入用；生产走常量默认值）。
   *  @param settleRetryMs    未就绪目录的重拉节流窗（同上）。 */
  constructor(
    private readonly settleDeadlineMs: number = CATALOG_SETTLE_DEADLINE_MS,
    private readonly settleRetryMs: number = CATALOG_SETTLE_RETRY_MS,
  ) {}

  setSubagentConfigProvider(fn: () => { content: string; key: string } | undefined): void {
    this.subagentConfigProvider = fn;
  }

  /** 注册 MCP 配置覆盖提供者（每次 spawn 按当次 generation 现取，保证网关先就绪、无 port=0 竞态）。 */
  setMcpConfigProvider(
    fn:
      | ((hostGen: number) => Promise<OpencodeMcpConfigOverlay | undefined> | OpencodeMcpConfigOverlay | undefined)
      | undefined,
  ): void {
    this.mcpConfigProvider = fn;
  }

  /** 当前代次宿主托管的 MCP 清单与父环境冲突集（供适配器构造会话权限规则）。 */
  mcpInventory(): {
    readonly builtinServerNames: readonly string[];
    readonly externalServerNames: readonly string[];
    readonly conflictedBuiltinServers: ReadonlySet<string>;
  } {
    const overlay = this.lastMcpOverlay;
    return {
      builtinServerNames: overlay ? [...overlay.builtinServerNames] : [],
      externalServerNames: overlay ? overlay.externalServerNames : [],
      conflictedBuiltinServers: this.conflictedBuiltinMcp,
    };
  }

  /** 宿主换代/退出前通知监听者（吊销旧代 MCP token 与在途调用）。 */
  onHostRetired(fn: (retiredGen: number) => void): () => void {
    this.hostRetiredListeners.add(fn);
    return () => this.hostRetiredListeners.delete(fn);
  }

  /** 注册默认工作目录提供者（用于无显式会话目录时路由 `/api/model` 与 `/api/integration`）。 */
  setDefaultDirectoryProvider(fn: (() => string | undefined) | undefined): void {
    this.defaultDirectoryProvider = fn;
  }

  /** 注册集成状态快照提供者（通常由 `OpencodeCatalogWatcher` 接管以附带漂移检测）。 */
  setIntegrationsProvider(fn: ((refresh?: boolean) => Promise<OpencodeIntegrationsSnapshot>) | undefined): void {
    this.integrationsProvider = fn;
  }

  /** 解析用于目录/集成查询的 `x-opencode-directory`（绝不写入 `bootstrapDirectory`，保留预载 defer 语义）。 */
  catalogDirectory(explicit?: string): string | undefined {
    const e = explicit?.trim();
    if (e) return e;
    if (this.bootstrapDirectory) return this.bootstrapDirectory;
    const d = this.defaultDirectoryProvider?.()?.trim();
    return d || undefined;
  }

  /** 只读查询内存中的模型目录缓存（零 I/O / 零启动，不调 defaultDirectoryProvider 避开磁盘 stat）；
   *  优先命中显式 directory 或 bootstrapDirectory，未命中时跨目录回落当前代次首个非空缓存。 */
  peekCatalog(directory?: string): OpencodeCatalog | undefined {
    const preferred = directory?.trim() || this.bootstrapDirectory;
    if (preferred) {
      const key = catalogDirCacheKey(preferred);
      const direct = this.catalogCacheByDir.get(key);
      if (direct && direct.gen === this.generation && direct.catalog.models.length > 0) {
        return direct.catalog;
      }
    }
    for (const entry of this.catalogCacheByDir.values()) {
      if (entry.gen === this.generation && entry.catalog.models.length > 0) {
        return entry.catalog;
      }
    }
    return undefined;
  }

  /** 清除目录缓存（指定目录或全部）。 */
  invalidateCatalogCache(directory?: string): void {
    if (directory !== undefined) {
      const key = catalogDirCacheKey(directory);
      this.catalogCacheByDir.delete(key);
      this.catalogRetryByDir.delete(key);
      return;
    }
    this.catalogCacheByDir.clear();
    this.catalogRetryByDir.clear();
  }

  /** 读取 `/api/integration` 连接快照（优先委托注册的 watcher 提供者）。 */
  getIntegrationsSnapshot(refresh?: boolean): Promise<OpencodeIntegrationsSnapshot> {
    if (this.integrationsProvider) return this.integrationsProvider(refresh);
    if (!this.running) return Promise.resolve({ integrations: [], serverStopped: true });
    return this.fetchIntegrations({ startIfStopped: false });
  }

  /** 抢占 `sessionID === 'global'` 表单的所有权（先到先得；防多适配器同目录串台或误取消）。 */
  claimGlobalForm(formId: string, ownerId: string): boolean {
    if (!formId || !ownerId) return false;
    const existing = this.globalFormOwners.get(formId);
    if (existing !== undefined) return existing === ownerId;
    if (this.globalFormOwners.size >= GLOBAL_FORM_OWNER_CAP) {
      const oldest = this.globalFormOwners.keys().next().value;
      if (oldest !== undefined) this.globalFormOwners.delete(oldest);
    }
    this.globalFormOwners.set(formId, ownerId);
    return true;
  }

  isGlobalFormOwner(formId: string, ownerId: string): boolean {
    return this.globalFormOwners.get(formId) === ownerId;
  }

  isGlobalFormClaimed(formId: string): boolean {
    return this.globalFormOwners.has(formId);
  }

  get running(): boolean {
    return !!this.child && !!this.baseUrl;
  }

  get gen(): number {
    return this.generation;
  }

  get url(): string {
    return this.baseUrl;
  }

  /** 请求头：Basic auth + directory 路由（按上游 client 统一做 percent-encoding，兼容非 ASCII / `%` 路径）。 */
  headers(directory?: string): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`,
    };
    if (directory) h['x-opencode-directory'] = encodeURIComponent(directory);
    return h;
  }

  /** server 进程意外退出时的通知（adapter 借此推 error 态）。 */
  onExit(fn: () => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  /** server 启动并健康检查通过（含至多一次 todo 重启完成）时的通知。 */
  onReady(fn: () => void): () => void {
    this.readyListeners.add(fn);
    return () => this.readyListeners.delete(fn);
  }

  /** 确保 server 在跑，返回 baseUrl（幂等；并发调用汇合到同一次启动）。
   *  角色配置指纹变化**不在此处硬杀**：那会打断正在执行的回合（本函数在
   *  每次 prompt 前都会被调）。由 SessionManager 等到该引擎全部空闲再
   *  stop()，随后本函数按新配置 spawn；忙时的改动排队，见
   *  SessionManager.flushSharedSubagentApply。 */
  ensure(subagentConfig?: { content: string; key: string }, directory?: string): Promise<string> {
    // B 案 `/api/config` 的目录路由：只在显式传入时更新（后续 ensure() 无目录的
    // 调用不能把已知目录清掉，否则冷启动读取会退回 server cwd）。
    if (directory) this.bootstrapDirectory = directory;
    // provider 注册后即唯一真源（调用方传入的是「构建那一刻」的快照，不该压过
    // 更新后的设置）。返回 undefined = 显式清除 —— 必须真的清缓存：清空角色表后
    // 若保留旧值，下一次 spawn 仍会把已删除的 agent 配置注入 serve（表现为
    // 「改回跟随主模型、重启了、却没生效」）。
    const next = this.subagentConfigProvider ? this.subagentConfigProvider() : subagentConfig;
    this.subagentConfig = next;
    // `starting` 先于「已有 url」判断：B 案判定为 unset 时要 `stop()` 换代，此刻
    // baseUrl 已置位而换届尚未完成；并发 ensure() 若拿缓存 url 就会拿到一个即将
    // 被杀的 server。汇合到启动 Promise 才是唯一安全的应答。
    if (this.starting) return this.starting;
    if (this.child && this.baseUrl) {
      // 已在运行但待办尚未判定（预载 `getCatalog` 走的是**无目录** ensure）：按
      // 首个真实会话目录补一次判定。**必须有目录** —— server cwd（userData）的
      // effective 不含项目级 `todo:false`，拿它判定会把用户显式关闭覆盖成开启。
      if (this.todoDecided || this.bootstrapDirectory === undefined) return Promise.resolve(this.baseUrl);
      const req = this.decideTodoOnRunning().finally(() => {
        if (this.starting === req) this.starting = undefined;
      });
      this.starting = req;
      return req;
    }
    const req = this.start().finally(() => {
      if (this.starting === req) this.starting = undefined;
    });
    this.starting = req;
    return req;
  }

  /** 已在运行、待办尚未判定时补一次判定（§2.2.2「按会话目录读回」的补齐路径）。 */
  private async decideTodoOnRunning(): Promise<string> {
    // 每代 server 只尝试一次：`/api/config` 读失败时 `todoDecided` 会保持 false，
    // 若每 prompt 的 `ensureLive()` 都重试，会把 8s 预算摊到每一次发送上。
    if (this.todoBootstrapTried) return this.baseUrl;
    const startGen = this.lifecycleGen;
    this.todoBootstrapTried = true;
    const version = await probeCliVersionAsync();
    if (startGen !== this.lifecycleGen || !this.child || !this.baseUrl) {
      throw new Error('opencode server start cancelled');
    }
    if (!isOpencodeTodoCapableVersion(version)) {
      this.todoDecided = true;
      log.info('host.opencode', 'todo bootstrap skipped (CLI < 2.1)', { version });
      return this.baseUrl;
    }
    return (await this.bootstrapTodo(true)) ?? this.baseUrl;
  }

  private async start(depth = 0): Promise<string> {
    const startGen = this.lifecycleGen;
    const assertCurrent = (): void => {
      if (startGen !== this.lifecycleGen) throw new Error('opencode server start cancelled');
    };
    if (depth === 0) {
      // 每次冷启动都重新判定 effective（用户改 opencode.json 后下次启动生效；
      // 绝不拿旧 effective 覆盖用户新配置 —— §2.2.2 判定时机）。
      this.todoDecided = false;
      this.todoBootstrapTried = false;
      this.todoExperimental = undefined;
      this.parentContentInvalid = false;
      this.parentInvalidLogged = false;
    }
    const version = await probeCliVersionAsync();
    assertCurrent();
    // v1 CLI 会被 v2 路径静默喂成「零事件」——启动前显式拒绝，给出可行动文案。
    const bad = rejectNonV2(version);
    if (bad) {
      throw new EngineStartError(
        {
          source: 'engine',
          cause: 'engine',
          impact: 'blocking',
          phase: 'version-gate',
          code: 'opencode.protocol-unsupported',
        },
        bad,
      );
    }

    const port = await findFreePort();
    assertCurrent();
    this.password = randomBytes(16).toString('hex');
    // 显式传自选空闲端口 —— 不用 `--port 0`（其语义是「优先抢 4096」，
    // 会与用户自跑的 opencode 抢默认端口）。
    const spec = await resolveCliSpecAsync(['serve', '--hostname', '127.0.0.1', '--port', String(port)]);
    assertCurrent();
    // Windows 环境变量名大小写不敏感：父环境可能已有 `OpenCode_Password` 等变体，
    // 与显式大写键形成重复项（子进程环境块重复名解析未定义）。先按大写比较清掉
    // 三个名字的所有变体，再写入本次生成的凭据。
    const env: NodeJS.ProcessEnv = harnessEngineEnv('opencode', { ...process.env, ...spec.env });
    if (spec.command === process.execPath) {
      env.ELECTRON_RUN_AS_NODE = '1';
    } else {
      delete env.ELECTRON_RUN_AS_NODE;
    }
    if (process.platform === 'win32') {
      for (const key of Object.keys(env)) {
        const upper = key.toUpperCase();
        if (
          upper === 'OPENCODE_PASSWORD' ||
          upper === 'OPENCODE_SERVER_PASSWORD' ||
          upper === 'OPENCODE_SERVER_USERNAME'
        ) {
          delete env[key];
        }
      }
    }
    // B 案：首启（depth 0）**不带**本端 experimental；递归 retry（depth 1）才叠加。
    // 父环境 content 参与合并（绝不整份覆盖），非法父值保留原样、不注入。
    // 启动前先解析当次 generation 的 MCP 覆盖（确保网关已监听、不注入 port=0）。
    let mcpOverlay: OpencodeMcpConfigOverlay | undefined;
    if (this.mcpConfigProvider) {
      try {
        mcpOverlay = await this.mcpConfigProvider(this.generation);
      } catch (err) {
        log.warn('host.opencode', 'opencode MCP config overlay provider failed — spawning without managed MCP', {}, err);
      }
      assertCurrent();
    }
    this.lastMcpOverlay = mcpOverlay;
    const sourceContent = this.contentForSpawn(depth, mcpOverlay);
    const child = spawn(spec.command, spec.args, {
      cwd: app.getPath('userData'),
      detached: process.platform === 'darwin',
      shell: spec.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: withLoopbackNoProxy({
        ...env,
        // v2 仍认 OPENCODE_SERVER_PASSWORD（实测 200），且**不再回打明文密码行**。
        // **两个变量必须同时写**：CLI 的读取顺序是 `OPENCODE_PASSWORD` 优先
        //（`packages/cli/src/env.ts`），只写 legacy 名时，父进程环境里若已有
        // `OPENCODE_PASSWORD`（用户自跑过 service/pair），serve 会用**那个**密码启动，
        // 本端所有 Basic 请求随即 401。双写 = 无论走哪个名字都是本次生成的密码。
        OPENCODE_SERVER_PASSWORD: this.password,
        OPENCODE_PASSWORD: this.password,
        // 用户名：**必须恒为 `opencode`**（本端 Basic 头固定 `opencode:<password>`，
        // 见 `headers()`）。
        //   · 2.2.x：上游已回退 `OPENCODE_SERVER_USERNAME` 支持（2.2.0 的
        //     "Revert: honor OPENCODE_SERVER_USERNAME for serve and --server"），
        //     服务端把用户名**硬编码**成 `opencode`（`packages/server/src/auth.ts`：
        //     `ServerAuth.Config.configLayer` 只收 password），且 `authorized()`
        //     现在**先比对用户名**（配对 token 也不例外）—— 名字不是 `opencode`
        //     一律 401。本端写的这个变量在 2.2.x 是**空写**（被忽略），无害。
        //   · 2.1.x：该变量被采纳（默认 `opencode`），父环境若设了自定义用户名，
        //     serve 会改用它 → 本端 Basic 头全部 401。显式钉住 = 防父环境劫持，
        //     与密码双写同因。
        // 两个版本下服务端用户名都是 `opencode` → 显式写死既防 2.1.x 劫持，
        // 又不与 2.2.x 的硬编码冲突。
        OPENCODE_SERVER_USERNAME: 'opencode',
        ...(sourceContent !== undefined ? { OPENCODE_CONFIG_CONTENT: sourceContent } : {}),
      }),
    });
    this.child = child;
    this.stderrTail.length = 0;
    if (child.pid) {
      if (process.platform === 'darwin' && !getManagedChildrenRegistryPath()) initManagedChildrenRegistry(app.getPath('userData'));
      registerDarwinManagedChild({
        pid: child.pid,
        pathHint: managedChildPathHint(spec.command, spec.args, 'opencode'),
        kind: 'opencode-serve',
      });
    }
    if (child.pid) {
      void isolateLinuxChildProcess({ pid: child.pid, kind: 'engine-host', tag: 'opencode' });
    }
    log.info('host.opencode', 'serve spawned', { command: spec.command, port, pid: child.pid });
    this.attachWatchdog(child);

    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });
    child.once('exit', (code) => {
      if (child.pid) unregisterDarwinManagedChild(child.pid);
      log.warn('host.opencode', 'serve exited', { code, stderrTail: this.stderrTail.slice(-6).join(' | ') });
      if (this.child === child) {
        const retiredGen = this.generation;
        this.child = undefined;
        this.baseUrl = '';
        this.generation++;
        this.globalFormOwners.clear();
        for (const fn of [...this.hostRetiredListeners]) {
          try {
            fn(retiredGen);
          } catch {
            /* ignore */
          }
        }
        for (const fn of [...this.exitListeners]) fn();
        // 目标已死：放走看门狗（否则它要等 5s 轮询才发现，白占一个进程）。
        this.endWatchdog('exit');
      }
    });

    // 就绪 = stdout 打印 "server listening on http://…"（v2 同格式，实测未变）。
    const url = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(
        () => reject(new Error(`${L('opencode serve 启动超时', 'opencode serve startup timed out')}\n${this.stderrTail.slice(-6).join('\n')}`)),
        READY_TIMEOUT_MS,
      );
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (d: string) => {
        buf += d;
        const m = buf.match(/listening on\s+(https?:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`${L('opencode serve 提前退出', 'opencode serve exited early')} (code=${code})\n${this.stderrTail.slice(-6).join('\n')}`));
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        if (spec.installType === 'bundled') {
          reject(
            new Error(
              L(
                `无法启动 OpenCode 桌面端内置 CLI（${spec.command}）: ${err.message}（若桌面端正在更新，请等待更新完成后重试，或另行安装独立 CLI）`,
                `Failed to launch OpenCode Desktop's bundled CLI (${spec.command}): ${err.message} (if the desktop app is updating, wait for it to finish and retry, or install the standalone CLI)`,
              ),
            ),
          );
          return;
        }
        reject(new Error(L(`无法启动 opencode CLI: ${err.message}（未安装？运行 npm i -g @opencode/cli）`, `Failed to launch the opencode CLI: ${err.message} (not installed? run npm i -g @opencode/cli)`)));
      });
    }).catch((err) => {
      // 失败也必须成对清理：留下看门狗会把下一次正常启动的 serve 当成孤儿收掉。
      this.disposeChild(child, 'ready-failed');
      throw err;
    });

    // `/api/info` 双确认（就绪行之后通常立即通过）。
    try {
      assertCurrent();
      await this.waitHealthy(url);
      assertCurrent();
    } catch (err) {
      // 健康检查失败 = 启动失败：server + 看门狗成对清掉，绝不留 `this.child`
      // 指向一个不可用进程（否则 running=true，下一次 ensure 直接返回坏地址）。
      this.disposeChild(child, 'healthcheck-failed');
      throw err;
    }
    this.baseUrl = url;
    log.info('host.opencode', 'serve ready', { url });

    // B 案（§2.2.2）：先起服务再读回 effective；判定 unset 时叠加 experimental
    // 并**至多重启一次**。失败/非法保持 todoDecided=false（下次冷启动重试），不重启。
    if (!this.todoDecided) {
      if (this.bootstrapDirectory === undefined) {
        // 无真实会话目录（渲染层预载目录走的是无目录 ensure）：server cwd 是
        // userData，它的 effective 里没有项目级配置 —— 此时判定会把项目级
        // `todo:false` 误判成 unset 并覆盖。留待首个会话目录（`decideTodoOnRunning`）。
        log.info('host.opencode', 'todo bootstrap deferred (no session directory yet)');
      } else if (!isOpencodeTodoCapableVersion(version)) {
        // 软门：2.0.x 直接 decided —— 不读、不注入、不重启。
        this.todoDecided = true;
        log.info('host.opencode', 'todo bootstrap skipped (CLI < 2.1)', { version });
      } else {
        const restarted = await this.bootstrapTodo(depth === 0);
        if (restarted) return restarted;
      }
    }
    try {
      assertCurrent();
    } catch (err) {
      this.disposeChild(child, 'start-cancelled');
      throw err;
    }
    for (const fn of [...this.readyListeners]) {
      try {
        fn();
      } catch (err) {
        log.error('host.opencode', 'ready listener error', undefined, err);
      }
    }
    return url;
  }

  /**
   * B 案判定 + 至多一次重启（§2.2.2）。返回新 server 的 url（发生重启时）。
   *
   * 时序固定为：`waitHealthy` → `GET /api/config` → `decideOpencodeExperimental`
   * → off/on 只置 decided；unset 才 `stop()` + 递归 `start(1)`。递归入口不会再次
   * 读取（`todoDecided` 已为 true），所以每个冷启动最多重启一次。
   *
   * `allowRestart=false` 用于「已在运行、由 `ensure(dir)` 补判定」之外的路径：
   * 只做判定与记账，不换届。
   */
  private async bootstrapTodo(allowRestart: boolean): Promise<string | undefined> {
    const startGen = this.lifecycleGen;
    const read = await this.readExperimental();
    if (startGen !== this.lifecycleGen) return undefined;
    if (!read.ok) {
      // 只记 status/HTML/parse 三类摘要；**绝不**记 body（含 API key）。
      log.warn('host.opencode', 'todo config read failed — todo left undecided', {
        reason: read.reason,
        ...(read.status !== undefined ? { status: read.status } : {}),
      });
      return undefined;
    }
    const decision = decideOpencodeExperimental(read.entries);
    if (decision.invalid) {
      log.warn('host.opencode', 'todo config entries invalid — todo left undecided', { reason: 'parse' });
      return undefined;
    }
    if (decision.todo === 'off') {
      this.todoDecided = true;
      log.info('host.opencode', 'todo disabled by user config');
      return undefined;
    }
    if (decision.todo === 'on') {
      this.todoDecided = true;
      log.info('host.opencode', 'todo already enabled by config');
      return undefined;
    }
    if (this.parentContentInvalid) {
      // 父值未知：注入会覆盖用户配置，禁止；重启也改变不了 effective。
      log.warn('host.opencode', 'todo not injected: parent OPENCODE_CONFIG_CONTENT invalid');
      return undefined;
    }
    this.todoExperimental = { ...(decision.experimental ?? {}), todo: true };
    this.todoDecided = true;
    if (!allowRestart) return undefined; // 至多一次重启（调用方已换届过）
    log.info('host.opencode', 'todo experimental injected — restarting serve once');
    this.stop();
    return this.start(1);
  }

  /**
   * 专用只读读取器（§2.2.4 安全边界）：**只**把响应投射成
   * `{type, path?, experimental?}[]` 后返回。原始 `text` / 完整 `entries` 仅存在于
   * 本函数栈上 —— 不缓存、不写文件、不进日志/RPC/审计 raw。
   *
   * 失败只回 `reason`（http/html/parse）与可选 `status`，调用方据此记摘要。
   */
  private async readExperimental(): Promise<
    | { ok: true; entries: Array<{ type: string; path?: string; experimental?: unknown }> }
    | { ok: false; reason: 'http' | 'html' | 'parse'; status?: number }
  > {
    let res: Response;
    let text: string;
    try {
      const fetched = await opencodeFetchWithTimeoutBody(
        `${this.baseUrl}${OC_V2_ROUTES.config}`,
        { headers: this.headers(this.bootstrapDirectory) },
        CONFIG_READ_TIMEOUT_MS,
      );
      res = fetched.res;
      text = fetched.text;
    } catch {
      return { ok: false, reason: 'http' };
    }
    if (!res.ok) return { ok: false, reason: 'http', status: res.status };
    if (looksLikeHtml(text)) return { ok: false, reason: 'html', status: res.status };
    const decoded = parseOpencodeConfigPayload(text);
    if (!decoded.ok) return { ok: false, reason: 'parse' };
    return { ok: true, entries: projectConfigEntries(decoded.value) };
  }

  /** B 案的 content 来源：父 env + 本端角色 + （仅 depth>0 的）todo experimental + 本端 MCP 覆盖。 */
  private contentForSpawn(depth: number, mcpOverlay?: OpencodeMcpConfigOverlay): string | undefined {
    const parent = harnessEngineEnv('opencode', process.env).OPENCODE_CONFIG_CONTENT;
    const experimental = depth > 0 ? this.todoExperimental : undefined;
    const merged = mergeOpencodeContent(parent, this.subagentConfig?.content, experimental, mcpOverlay);
    if (merged.error) {
      // 父值未知：env 已展开父环境，保持原样即可（绝不写本端 content 覆盖）。
      this.parentContentInvalid = true;
      this.conflictedBuiltinMcp = new Set();
      if (!this.parentInvalidLogged) {
        this.parentInvalidLogged = true;
        log.warn('host.opencode', 'parent OPENCODE_CONFIG_CONTENT is not a JSON object — keeping parent value', {
          error: merged.error,
        });
      }
      return undefined;
    }
    this.conflictedBuiltinMcp = new Set(merged.conflictedBuiltinServers ?? []);
    if (this.conflictedBuiltinMcp.size > 0) {
      log.warn(
        'host.opencode',
        'builtin MCP server name conflicted with parent OPENCODE_CONFIG_CONTENT — preserving user entry without allow',
        { conflicted: [...this.conflictedBuiltinMcp] },
      );
    }
    return merged.content;
  }

  private async waitHealthy(url: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const res = await opencodeFetchWithTimeout(`${url}${OC_V2_ROUTES.info}`, { headers: this.headers() }, 8_000);
        if (res.ok) return;
      } catch {
        /* retry */
      }
      if (Date.now() > deadline) throw new Error(L('opencode serve 健康检查超时', 'opencode serve health check timed out'));
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * 模型目录：`GET /api/model`（v2）。v2 把「已连接 + 启用的可用集」直接给在
   * 这个端点（v1 是 `/config/providers`），返回 `{location, data:[…]}`
   * 信封（v1 是 `{providers:{…}, default:{…}}` 裸对象）。
   *
   * ⚠ **冷启动竞态（真机实测，2026-09-30）**：server ready 后**首次**调用该端点
   * 会回 `200 + {data:[]}`，隔 ~300ms 再调就是 79 条 —— location 是**惰性加载**的。
   *
   * ⚠⚠ **「非空」≠「完整」（2026-10-07 根治，用户报障「自加模型选不了思考深度」）**：
   * v2 的 provider 注册是**两阶段**的 —— 内置 `ModelsDevPlugin`（bundled snapshot，本地）
   * 在 `pre` 阶段注册，**用户配置的 provider**（`wb`/`qoder`/…）在 `post` 阶段的
   * `ConfigProviderPlugin` 才注册。故目录会经历
   * `0 → 83 条（仅内置 opencode）→ 41 条 → 442 条（含用户 provider）`，
   * 而引擎自己的 API 文档也承认这一点：
   *   "Retrieve the current snapshot of available models… **The snapshot may precede
   *    initial plugin settlement.**"（`packages/protocol/src/groups/model.ts:21`）
   *
   * 旧实现把**首个非空**结果按 server 代次缓存 → 整个 server 生命周期都返回残缺目录
   * （实测首拉 83 条 @0.7s，完整 442 条 @1.6~2.1s）。用户侧表现极具误导性：
   * 模型**能选**（选择器另有兜底链），但 `effort.ts` 按目录条目取 `efforts` 查不到 →
   * 思考深度控件**整块消失**；适配器还会因「目录里没这个模型」把它**静默重置**成免费模型。
   *
   * **就绪判据**（三条件，全部满足才算 `settled:true`）：
   *   1. 目录非空；
   *   2. `GET /api/plugin` 非空 —— 插件登记表非空 ⟺ `ConfigProviderPlugin` 已激活，
   *      正是注册用户 provider 的那一步。实测与目录完备性**同刻跃迁**
   *      （`plugin 0→86` 与 `442 条` 落在同一采样点；挂起场景下同样成立）；
   *   3. provider 集合跨两次采样稳定（覆盖「插件表已非空但目录仍在长」的残余窗口）。
   *
   * **为何不用 `/api/integration` 做阻塞屏障**（曾评估，2026-10-07 实测否决）：
   * 它的 handler 会 `yield* Plugin.awaitActivation`，看似权威；但引擎的 `ready` latch 在
   * `npm reify` 期间**关闭且无 timeout**（`util/src/npm.ts` 的 reify 无包裹），实测
   * 「配置了未安装的 plugin 包 + registry 不可达」时 `/api/integration` **>81s 不返回**，
   * 而 `/api/model` 全程健康 —— 阻塞屏障会把本函数拖死。且 v2.0.2~v2.0.9 的该端点
   * **不** await activation，拿它判就绪会**谎报**。`/api/plugin` 是非阻塞观测点，两个问题都没有。
   *
   * **为何不用 `/api/config`**：其响应**明文含用户 API key**（实测 `sk-or-v1-…`）；
   * 且用它的 `enabled_providers` 当声明集会在「声明了但永不出现」的 provider 上死等。
   * ⚠ `/api/model` 的条目同样带敏感字段：`settings`（实测含 `apiKey` 明文）与
   * `headers`（可能含 Authorization）。`normalizeCatalog` **只挑白名单展示字段**，
   * 原始 body 绝不可入日志 / 审计 / RPC（见下方 normalize 注释与回归用例）。
   *
   * ⚠ **`force` 会重启进程**（语义是「用户显式点 ↻」）—— **目录刷新事件绝不能传它**：
   * 那些事件会在回合进行中到达，重启会把在跑的回合连同子进程一起杀掉
   * （真机 e2e 实测，2026-09-30）。目录刷新走 `refresh`。
   *
   * @param force   用户显式点 ↻：**重启 serve** 再拉（应对引擎握着旧快照且无 watcher）。
   * @param refresh 目录变更事件触发的**就地重拉**：跳过缓存但**不重启**进程。
   */
  async getCatalog(force = false, refresh = false, directory?: string): Promise<OpencodeCatalog> {
    if (force && this.child) this.stop();
    await this.ensure();
    // 代次锚点：循环期间 server 可能崩溃/被 stop（generation++）。缓存/节流必须按
    // **启动本次拉取的代次**记账，否则会把旧代次的空结果写进新代次缓存（毒化新 server）。
    const gen = this.generation;
    const requestedDir = this.catalogDirectory(directory);
    const cacheKey = catalogDirCacheKey(requestedDir);
    let activeDir = requestedDir;
    let dirFallbackTried = false;
    // 缓存短路**仅对已就绪目录生效**：未就绪（settled:false）的目录必须能被重拉，
    // 否则整个 server 代次锁死在残缺态（这正是本 bug 的原始形态）。
    if (!force && !refresh) {
      const cachedEntry = this.catalogCacheByDir.get(cacheKey);
      if (cachedEntry && cachedEntry.gen === gen) {
        const cached = cachedEntry.catalog;
        if (cached.settled !== false) return cached;
        // 未就绪：按节流窗重拉（含失败也记账）——既自愈又不形成停顿风暴。
        const retry = this.catalogRetryByDir.get(cacheKey);
        if (retry && retry.gen === gen && Date.now() - retry.at < this.settleRetryMs) {
          return cached;
        }
      }
    }

    const deadline = Date.now() + this.settleDeadlineMs;
    const remaining = (): number => deadline - Date.now();
    let lastCatalog: OpencodeCatalog | undefined;
    let prevProviders: string | undefined;
    let lastError: string | undefined;
    let attempt = 0;
    for (;;) {
      if (attempt > 0) {
        if (remaining() <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(CATALOG_SETTLE_POLL_MS, remaining())));
      }
      if (remaining() <= 0) break;
      // server 换代：本次循环的 baseUrl 已失效，继续重试只会打空地址。
      if (this.generation !== gen) break;
      attempt++;

      let fetched: { res: Response; text: string };
      try {
        // 超时按剩余预算裁剪，且覆盖到 body 读完（防「发头后挂起 body」拖穿 deadline）。
        fetched = await opencodeFetchWithTimeoutBody(
          `${this.baseUrl}${OC_V2_ROUTES.models}`,
          { headers: this.headers(activeDir) },
          Math.min(12_000, Math.max(250, remaining())),
        );
      } catch (err) {
        // 网络层失败/超时（serve 重启中的瞬态）同样按可重试处理：预算内继续，
        // 到点后如实返回 settled:false（调用方按节流窗自愈）。
        lastError = err instanceof Error ? err.message : String(err);
        continue;
      }
      const { res, text: raw } = fetched;

      if (!res.ok) {
        if (res.status === 404 && activeDir !== undefined && !dirFallbackTried) {
          // 失效的历史项目目录 → 回退一次到 server 默认目录重试，绝不让目录加载整段挂掉。
          dirFallbackTried = true;
          activeDir = undefined;
          lastError = undefined;
          continue;
        }
        // **v2.0.27+ 的 `model.list` 先 `awaitPlugins`（最多 5s）**：插件尚未激活完
        // 时回 503。这是瞬态，不能当硬失败 —— 否则冷启动首次调用直接拿到空目录，
        // 用户看到「模型选择器空 / 思考深度消失」（2026-10 回归）。
        // 其它非 2xx（401/404…）是协议/鉴权错配，立即如实上报。
        if (res.status === 503) {
          lastError = `GET ${OC_V2_ROUTES.models} → 503（插件尚未就绪）`;
          continue;
        }
        return {
          models: [],
          defaults: {},
          error: `GET ${OC_V2_ROUTES.models} → ${res.status}`,
          settled: false,
        };
      }

      // 200 = 本次请求成功：之前的瞬态失败不再代表最终状态。
      lastError = undefined;
      let catalog: OpencodeCatalog;
      try {
        // v2 对未知路径回 SPA HTML + 200 —— 必须显式挡，不能当空目录吞掉。
        if (looksLikeHtml(raw)) {
          throw new Error(`GET ${OC_V2_ROUTES.models} 返回 HTML（协议不符：需要 opencode v2 的 /api 面）`);
        }
        const cfg = typeof resolveOpencodeConfigPath === 'function' ? resolveOpencodeConfigPath() : undefined;
        const configBaseUrls = cfg ? readOpencodeProviderBaseUrls(cfg.configPath, cfg.configExists) : undefined;
        catalog = normalizeCatalog(parseOpencodeCatalogJson(raw), configBaseUrls);
      } catch (err) {
        // 协议错配（HTML / 非 JSON）：硬失败，不重试。
        return {
          models: [],
          defaults: {},
          error: err instanceof Error ? err.message : String(err),
          settled: false,
        };
      }

      if (catalog.models.length > 0) {
        const providers = providersSignature(catalog);
        // 截止前不再做 5s 插件探测：把剩余预算交给它，避免整段超过聚合 RPC 预算。
        if (remaining() <= 0) {
          catalog.settled = false;
          lastCatalog = catalog;
          break;
        }
        // server 在响应后崩溃/换代：不要拿新 server 的插件表去判旧目录 settled。
        if (this.generation !== gen) {
          catalog.settled = false;
          lastCatalog = catalog;
          break;
        }
        const settled = await this.catalogSettled(providers, prevProviders, remaining(), activeDir);
        prevProviders = providers;
        catalog.settled = settled;
        lastCatalog = catalog;
        if (settled) {
          if (this.generation !== gen) {
            catalog.settled = false;
            lastCatalog = catalog;
            break;
          }
          const def = await this.fetchDefaultModel(Math.min(2_000, Math.max(250, remaining())), activeDir);
          if (this.generation !== gen) {
            catalog.settled = false;
            lastCatalog = catalog;
            break;
          }
          catalog = this.applyDefaultModel(catalog, def);
          // 404 回退结果不得写入失效请求目录的缓存键，避免目录重建后继续命中旧的默认目录。
          const storeKey = dirFallbackTried ? '' : cacheKey;
          this.writeCatalogCache(storeKey, gen, catalog);
          this.catalogRetryByDir.delete(storeKey);
          return catalog;
        }
      }
    }

    // 预算用尽仍不就绪：返回**当前最好结果**并如实标 `settled:false`（不缓存就绪性，
    // 下次调用按节流窗重拉自愈）。绝不谎报就绪。
    let best: OpencodeCatalog = lastCatalog ?? { models: [], defaults: {} };
    best.settled = false;
    if (best.models.length > 0 && remaining() > 0 && this.generation === gen) {
      const def = await this.fetchDefaultModel(Math.min(1_000, Math.max(250, remaining())), activeDir);
      if (this.generation === gen) best = this.applyDefaultModel(best, def);
    }
    // 有残缺目录时不贴 error（UI 仍可展示已有模型）；空目录才把最后一次失败原因透出。
    if (!best.models.length && lastError) best.error = lastError;
    // **不降级**：已就绪的旧缓存不能被本次 503/网络失败的空结果覆盖 —— 否则目录事件
    // 触发的 refresh 会把 442 条打成空目录，并让后续 10s 全吃这份空错误。
    const storeKey = dirFallbackTried ? '' : cacheKey;
    const prevEntry = this.catalogCacheByDir.get(storeKey);
    const prev = prevEntry?.gen === gen ? prevEntry.catalog : undefined;
    // 代次已变（server 崩溃/重启）：本次结果不属于新代次，不写缓存/节流；有旧目录则
    // 返回旧目录（调用方仍可用），否则返回本次结果。
    if (this.generation !== gen) return prev ?? best;
    if (prev && (prev.settled !== false || prev.models.length > best.models.length)) {
      log.warn('host.opencode', 'model catalog refresh failed — keeping previous catalog', {
        url: this.baseUrl,
        models: prev.models.length,
        error: best.error,
      });
      return prev;
    }
    this.writeCatalogCache(storeKey, gen, best);
    this.catalogRetryByDir.set(storeKey, { gen, at: Date.now() });
    log.warn('host.opencode', 'model catalog not settled within budget — serving partial catalog', {
      url: this.baseUrl,
      models: best.models.length,
      providers: providersSignature(best),
      error: best.error,
    });
    return best;
  }

  private writeCatalogCache(cacheKey: string, gen: number, catalog: OpencodeCatalog): void {
    for (const [k, v] of this.catalogCacheByDir) {
      if (v.gen !== gen) this.catalogCacheByDir.delete(k);
    }
    if (this.catalogCacheByDir.size >= 16 && !this.catalogCacheByDir.has(cacheKey)) {
      const oldest = this.catalogCacheByDir.keys().next().value;
      if (oldest !== undefined) this.catalogCacheByDir.delete(oldest);
    }
    this.catalogCacheByDir.set(cacheKey, { gen, catalog });
  }

  /**
   * 拉取 `/api/integration` 只读连接快照（严格白名单投影，不含任何密钥值）。
   * 默认不单独冷启动 server；仅当服务已运行（或调用方显式 `startIfStopped`）时查询。
   */
  async fetchIntegrations(opts?: {
    directory?: string;
    startIfStopped?: boolean;
    timeoutMs?: number;
  }): Promise<OpencodeIntegrationsSnapshot> {
    if (!this.running) {
      if (opts?.startIfStopped) await this.ensure();
      else return { integrations: [] };
    }
    const timeoutMs = opts?.timeoutMs ?? 4_000;
    const runFetch = (dir: string | undefined) =>
      opencodeFetchWithTimeoutBody(
        `${this.baseUrl}${OC_V2_ROUTES.integrations}`,
        { headers: this.headers(dir) },
        timeoutMs,
      );
    const activeDir = this.catalogDirectory(opts?.directory);
    let fetched: { res: Response; text: string };
    try {
      fetched = await runFetch(activeDir);
      if (fetched.res.status === 404 && activeDir !== undefined) {
        fetched = await runFetch(undefined);
      }
    } catch (err) {
      return { integrations: [], error: err instanceof Error ? err.message : String(err) };
    }
    const { res, text: raw } = fetched;
    if (!res.ok) return { integrations: [], error: `GET ${OC_V2_ROUTES.integrations} → ${res.status}` };
    if (looksLikeHtml(raw)) {
      return {
        integrations: [],
        error: `GET ${OC_V2_ROUTES.integrations} 返回 HTML（协议不符：需要 opencode v2 的 /api 面）`,
      };
    }
    const integrations = parseOpencodeIntegrationsJson(raw);
    if (!integrations) {
      return { integrations: [], error: `GET ${OC_V2_ROUTES.integrations} parse error` };
    }
    return { integrations };
  }

  private async fetchDefaultModel(
    timeoutMs: number,
    directory?: string,
  ): Promise<{ providerID: string; modelID: string; slug: string } | undefined> {
    try {
      const { res, text: raw } = await opencodeFetchWithTimeoutBody(
        `${this.baseUrl}${OC_V2_ROUTES.modelDefault}`,
        { headers: this.headers(directory) },
        timeoutMs,
      );
      if (!res.ok || looksLikeHtml(raw)) return undefined;
      return parseOpencodeDefaultModel(raw);
    } catch {
      return undefined;
    }
  }

  private applyDefaultModel(
    catalog: OpencodeCatalog,
    def: { providerID: string; modelID: string; slug: string } | undefined,
  ): OpencodeCatalog {
    if (!def) return catalog;
    return {
      ...catalog,
      defaultModel: def.slug,
      defaults: { ...catalog.defaults, [def.providerID]: def.modelID },
    };
  }

  /**
   * 目录是否已「就绪」（判定见 `getCatalog` 文档）。返回 true 才允许缓存短路。
   *
   * `GET /api/plugin` 的三种结果语义（**必须区分**，禁把「没读到」当「已就绪」）：
   *   · 非空数组 → activation 已落地 → 本判据通过；
   *   · 空数组   → 明确未激活 → 本判据**不**通过（继续轮询）；
   *   · 请求失败/端点不可得（旧版/异常）→ **降级**为只看稳定性判据，不让整条目录失败。
   */
  private async catalogSettled(
    providers: string,
    prevProviders: string | undefined,
    remainingMs: number,
    directory?: string,
  ): Promise<boolean> {
    // 首次采样（无前值）稳定性必然不通过；此时不必花预算探测插件表（插件端点
    // 最坏 5s，叠在 503 重试上会把聚合 RPC 预算吃穿）。
    if (prevProviders === undefined) return false;
    const plugins = await this.pluginRegistryNonEmpty(Math.min(5_000, Math.max(250, remainingMs)), directory);
    if (plugins === false) return false; // 明确未激活
    // plugins === true（已激活）或 undefined（端点不可得，降级）→ 再看稳定性。
    // 稳定性兜底覆盖「插件表因别的原因非空、但目录仍在长」的残余窗口。
    return prevProviders === providers;
  }

  /**
   * `GET /api/plugin` 是否返回非空登记表。
   *   true = 非空；false = 明确为空；undefined = 不可得（端点缺失/请求失败/非 JSON）。
   */
  private async pluginRegistryNonEmpty(timeoutMs = 5_000, directory?: string): Promise<boolean | undefined> {
    try {
      const { res, text: raw } = await opencodeFetchWithTimeoutBody(
        `${this.baseUrl}${OC_V2_ROUTES.plugins}`,
        { headers: this.headers(directory) },
        timeoutMs,
      );
      if (!res.ok) return undefined;
      if (looksLikeHtml(raw)) return undefined;
      const rows = parseOpencodePluginRegistryRows(raw);
      if (!rows) return undefined;
      return rows.length > 0;
    } catch {
      return undefined;
    }
  }

  /**
   * 起父死看门狗（崩溃保护）。**fail-open**：身份读不到 / spawn 抛错 / 看门狗
   * 自己挂掉，一律只降级日志，绝不影响 serve（R-07）；异常退出时按有界退避重建。
   */
  private attachWatchdog(child: ChildProcess, retryCount = 0): void {
    const serverPid = child.pid;
    if (!serverPid) return;
    if (this.watchdogRespawnTimer) {
      clearTimeout(this.watchdogRespawnTimer);
      this.watchdogRespawnTimer = undefined;
    }
    const resolveWatchdogIdentity = async (): Promise<string | undefined> => {
      const first = await identity(serverPid);
      if (first) return first;
      if (process.platform === 'darwin') {
        await new Promise((r) => setTimeout(r, 40));
        return identity(serverPid);
      }
      return undefined;
    };
    void resolveWatchdogIdentity()
      .then((id) => {
        if (this.child !== child || !child.pid) return; // 期间已换代/清理
        if (!id && process.platform === 'darwin') {
          log.warn('host.opencode', 'parent watchdog skipped on darwin: server identity unavailable', { pid: serverPid });
          return;
        }
        let wd: ChildProcess;
        try {
          wd = spawnParentWatchdog(child.pid, process.pid, id ? { serverIdentity: id } : undefined);
        } catch {
          log.error('host.opencode', 'parent watchdog unavailable; crash protection degraded');
          return;
        }
        this.watchdog = wd;
        const startedAt = Date.now();
        let stderrTail = '';
        wd.stderr?.on?.('data', (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-512);
        });
        wd.once('error', () => {
          if (this.watchdog !== wd) return; // 已主动收尾/换代：不是「保护失效」
          this.watchdog = undefined;
          log.error('host.opencode', 'parent watchdog unavailable; crash protection degraded');
        });
        wd.once('exit', (code, signal) => {
          if (this.watchdog !== wd) return; // 正常 EOF 收尾（endWatchdog 主动放行）
          this.watchdog = undefined;
          if (this.child !== child || !child.pid) return;
          const nextAttempt = Date.now() - startedAt >= WATCHDOG_HEALTHY_UPTIME_MS ? 0 : retryCount;
          const delayMs = WATCHDOG_RESPAWN_BACKOFF_MS[nextAttempt];
          log.warn('host.opencode', 'parent watchdog exited; crash protection lost', {
            code: code ?? undefined,
            signal: signal ?? undefined,
            stderr: stderrTail.trim() || undefined,
            attempt: nextAttempt + 1,
            willRetry: delayMs !== undefined,
          });
          if (delayMs === undefined) return;
          this.watchdogRespawnTimer = setTimeout(() => {
            this.watchdogRespawnTimer = undefined;
            if (this.child !== child || !child.pid || this.watchdog) return;
            this.attachWatchdog(child, nextAttempt + 1);
          }, delayMs);
          this.watchdogRespawnTimer.unref?.();
        });
      })
      .catch(() => {
        log.error('host.opencode', 'parent watchdog unavailable; crash protection degraded');
      });
  }

  /**
   * 放走看门狗：**只** EOF stdin，让它自己收尾（必要时自行升级 SIGKILL）并退出。
   * 绝不主动 SIGTERM/SIGKILL 看门狗 —— 那会在 serve 之后立刻新造孤儿（R-06）。
   */
  private endWatchdog(reason: string): void {
    if (this.watchdogRespawnTimer) {
      clearTimeout(this.watchdogRespawnTimer);
      this.watchdogRespawnTimer = undefined;
    }
    const wd = this.watchdog;
    this.watchdog = undefined;
    if (!wd) return;
    try {
      wd.stdin?.end();
    } catch (err) {
      log.debug('host.opencode', 'watchdog shutdown failed', {
        reason,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 启动失败的**唯一出口**：先派发 server 停止，再让看门狗 EOF 收尾（顺序不可
   * 交换 —— 先收看门狗会让 serve 失去最后的监护人）。幂等。
   */
  private disposeChild(child: ChildProcess, reason: string): void {
    if (child.pid && (child.exitCode !== null || child.signalCode !== null)) {
      unregisterDarwinManagedChild(child.pid);
    }
    killEngineTree(child, { group: process.platform === 'darwin' });
    // 旧 child 的看门狗已随换代收尾；这里再 EOF 会误关新 child 的监护人。
    if (this.child !== child) return;
    this.child = undefined;
    this.baseUrl = '';
    this.endWatchdog(reason);
  }

  stop(): void {
    this.lifecycleGen++;
    this.starting = undefined;
    const child = this.child;
    const retiredGen = this.generation;
    // 先停自有 server，再放走看门狗（顺序不可交换，见 disposeChild）。
    if (child) {
      if (child.pid && (child.exitCode !== null || child.signalCode !== null)) {
        unregisterDarwinManagedChild(child.pid);
      }
      killEngineTree(child, { group: process.platform === 'darwin' });
    }
    this.child = undefined;
    this.baseUrl = '';
    this.generation++;
    this.catalogCacheByDir.clear();
    this.catalogRetryByDir.clear();
    this.globalFormOwners.clear();
    for (const fn of [...this.hostRetiredListeners]) {
      try {
        fn(retiredGen);
      } catch {
        /* ignore */
      }
    }

    if (child) {
      // 主动停机也通知监听者（后续 child exit 事件因 child 已换不会重复
      // 广播）—— 正在等回合的 adapter 据此结束等待，避免队列永久卡死。
      for (const fn of [...this.exitListeners]) fn();
    }
    this.endWatchdog('stop');
  }
}

// ------------------------------------------------------------- normalize

/**
 * `/api/config` 的 `Config.Entry[]` → **最小投影**（§2.2.4-1）。
 *
 * 响应里含用户 API key（明文），所以这里只保留 `type/path/experimental` 三个字段：
 * 原始条目、`info` 其余键、请求/响应 body 一律不离开 `readExperimental` 的栈帧。
 * 非数组 / 元素形状违约时返回 `[]`（调用方据此判 `invalid`，不得据此重启）。
 */
function projectConfigEntries(
  body: unknown,
): Array<{ type: string; path?: string; experimental?: unknown }> {
  if (!Array.isArray(body)) return [];
  const out: Array<{ type: string; path?: string; experimental?: unknown }> = [];
  for (const raw of body) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.type !== 'string') continue;
    const info = entry.info;
    const projected: { type: string; path?: string; experimental?: unknown } = { type: entry.type };
    if (typeof entry.path === 'string') projected.path = entry.path;
    if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
      const experimental = (info as Record<string, unknown>).experimental;
      if (experimental !== undefined) projected.experimental = experimental;
    }
    out.push(projected);
  }
  return out;
}

/** v2 `GET /api/model` → OpencodeCatalog。
 *
 * v1→v2 形状差异（探针 v2.0.20 实测 79 模型）：
 *   · 信封：`{location, data:[…]}`（v1 `{providers:{…}, default:{…}}`）
 *   · 模型标识：`id` = modelID，`providerID` 平铺在条目上（v1 按 provider 分组的
 *     `models` 映射，slug 要自己拼 `providerID/modelID`）
 *   · 能力：`capabilities:{tools:boolean, input:[…], output:[…]}`（v1 的
 *     `capabilities.{toolcall,reasoning,attachment}` 三个布尔）
 *   · 窗口：`limit:{context,input,output}`（v1 `limit.context`）
 *   · 档位：`variants:[{id,settings}]`（v1 `variants` 的**键**）
 *   · 定价：`cost:[{input,output,cache:{read,write},tier?}]`（v1 扁平 `cost.{input,output}`）
 *
 * ⚠ **安全不变量**：条目还带 `settings`（实测含 `apiKey` 明文）与 `headers`（可能含
 * Authorization）。本函数是**白名单构造** —— 只把下面显式列出的展示字段搬进
 * `OpencodeModelEntry`，绝不 spread 原条目、绝不把 `settings`/`headers` 带出去；
 * 调用方也绝不把原始 body 写日志/审计/RPC。回归锚点见
 * `OpencodeServerHost.test.ts` 的「目录凭据不外泄」用例。
 */
function normalizeCatalog(
  body: Json,
  configProviderBaseUrls?: Readonly<Record<string, string>>,
): OpencodeCatalog {
  const rows = Array.isArray(body.data) ? (body.data as Json[]) : [];
  const models: OpencodeModelEntry[] = [];
  const defaults: Record<string, string> = {};

  for (const m of rows) {
    const providerID = String(m.providerID ?? '');
    const modelID = String(m.modelID ?? m.id ?? '');
    if (!providerID || !modelID) continue;

    const caps = (m.capabilities ?? {}) as Json;
    const limit = (m.limit ?? {}) as Json;
    const variants = Array.isArray(m.variants) ? (m.variants as Json[]) : [];
    const efforts = variants.map((v) => String(v.id ?? '')).filter(Boolean);

    // 白名单提取端点地址并严格脱敏为 origin（绝不拷贝/透传 settings 其余键或 headers，防 apiKey/Authorization 外泄）。
    const settingsObj =
      m.settings && typeof m.settings === 'object' && !Array.isArray(m.settings)
        ? (m.settings as Json)
        : undefined;
    const rawSettingsUrl =
      typeof settingsObj?.baseURL === 'string'
        ? settingsObj.baseURL
        : typeof settingsObj?.baseUrl === 'string'
          ? settingsObj.baseUrl
          : undefined;
    const baseUrl = sanitizePublicEndpointUrl(rawSettingsUrl ?? configProviderBaseUrls?.[providerID]) || undefined;

    // 定价：v2 是分档数组，取**首档**（无 tier 的基础档）作展示价；
    // 非内置 opencode 的本地/自定义 provider 全 0 时按「未定价」抹成 undefined，
    // 内置 `opencode` 保留 0/0 让免费 zen 模型兜底判据可识别。
    const cost = Array.isArray(m.cost) ? (m.cost as Json[]) : [];
    const base = (cost.find((c) => !c.tier) ?? cost[0] ?? {}) as Json;
    const costInput = numOr(base.input);
    const costOutput = numOr(base.output);
    const unpriced = providerID !== 'opencode' && costInput === 0 && costOutput === 0;

    models.push({
      slug: `${providerID}/${modelID}`,
      providerID,
      providerName: String(m.providerName ?? m.providerID ?? providerID),
      modelID,
      displayName: m.name ? String(m.name) : undefined,
      ...(baseUrl ? { baseUrl } : {}),
      contextWindow: numOr(limit.context),
      inputModalities: strArray(caps.input),
      outputModalities: strArray(caps.output),
      efforts: efforts.length ? efforts : undefined,
      toolCall: boolOr(caps.tools),
      // v2 无独立 reasoning 布尔：有档位（variants）即视为可推理 —— 与
      // renderer effort 选择器的判据一致（`efforts` 非空才出档位控件）。
      reasoning: efforts.length ? true : undefined,
      // v2 capabilities.input 用模态数组表达附件能力（含 pdf/image）。
      attachment: strArray(caps.input)?.some((x) => x !== 'text') ?? undefined,
      costInput: unpriced ? undefined : costInput,
      costOutput: unpriced ? undefined : costOutput,
    });
    // `defaults` 的 v1 语义是「providerID → 默认 modelID」；v2 的默认值走
    // 独立端点 `/api/model/default`（单条），此处留空由消费方按需拉取。
  }

  return { models, defaults };
}

function strArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string');
  return out.length ? out : undefined;
}

/**
 * 目录的 provider 集合签名（**顺序无关**）——就绪判据的「稳定性」比较用。
 *
 * 必须排序：`/api/model` 是按 release 时间排序的，provider 首次出现的位置不稳定；
 * 不排序会把「同一集合、不同顺序」误判成「还在长」，白白拖到预算用尽。
 */
function providersSignature(catalog: OpencodeCatalog): string {
  return [...new Set(catalog.models.map((m) => m.providerID))].sort().join(',');
}

function numOr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function boolOr(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

/** 异步解析 CLI spawn 规格（优先走 `resolveOpencodeCliAsync`，兼容仅桩同步入口的单测）。 */
async function resolveCliSpecAsync(extraArgs: string[]): Promise<ReturnType<typeof resolveOpencodeModule.resolveOpencodeCli>> {
  if (
    Object.prototype.hasOwnProperty.call(resolveOpencodeModule, 'resolveOpencodeCliAsync') &&
    typeof resolveOpencodeModule.resolveOpencodeCliAsync === 'function'
  ) {
    return resolveOpencodeModule.resolveOpencodeCliAsync(extraArgs);
  }
  return resolveOpencodeModule.resolveOpencodeCli(extraArgs);
}

/** CLI 版本（惰性异步；失败不抛，返回 undefined 让版本门放行，避免 spawnSync 阻塞主进程）。 */
async function probeCliVersionAsync(): Promise<string | undefined> {
  try {
    if (
      Object.prototype.hasOwnProperty.call(resolveOpencodeModule, 'probeOpencodeVersionAsync') &&
      typeof resolveOpencodeModule.probeOpencodeVersionAsync === 'function'
    ) {
      return await resolveOpencodeModule.probeOpencodeVersionAsync();
    }
    return resolveOpencodeModule.probeOpencodeVersion();
  } catch {
    return undefined;
  }
}
