/**
 * DshCatalog — DSH 模型目录拉取与归一化（per-generation 缓存 + 事件驱动失效，
 * 仿 OpencodeServerHost.getCatalog 模式）。
 *
 * 数据源 = host 级 `session/modelCatalog` Remote（0.1.5-rc.1；rc8 的
 * llm.models 已移除）：groups 按 provider 分组 + default 引擎默认路由 +
 * failures 局部失败不拖垮成功分组。归一化：slug = `provider/model`
 * （cyberslots modelId 编码，opencode/omp 先例）；efforts 取 adapter 实报的
 * reasoning.efforts[].id（DeepSeek 档 off/low/high/max 由适配器自报，这里不
 * 硬编码）。目录条目不带 contextWindow —— 上下文上限由会话内
 * request/context 事件补（DshAdapter）。
 *
 * 失效与重拉：adapter 注册（llm-pi-ai 等 settings 驱动的 provider 路由）在
 * server 就绪后仍陆续落位（实测滞后 ~2s）——就绪即拉会抓到 provider 未全量
 * 的残版目录（设置页默认模型下拉只剩 deepseek-official 两模型即此坑）。dsh
 * 协议以宿主广播宣告拓扑/配置变更（$events 流 emit 转发 llm/adapters-updated
 * 与 settings/document-updated；官方 UI 模型面板同监听），故这里订阅
 * host.onCatalogSignal：信号到达 → 缓存失效 → 重拉 → onUpdated 广播（设置页
 * 下拉 / 会话模型列表随之自动补全）。不轮询 providers 签名——轮询稳定判据
 * 会在落位前的平稳窗口假收敛。
 */

import { createDshStaticPresetFallback } from '@shared/dshPresets';
import type { DshCatalog, DshModelEntry } from '@shared/types';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { EngineStartError } from '../engineError';
import { agentPresetFallbackReason, dshRpc, parseAgentPresets, parseModelCatalog, type DshConnection } from './protocol';
import type { DshServerHost } from './DshServerHost';
import type { DshResolveInput } from './resolveDsh';

const CATALOG_TIMEOUT_MS = 12_000;

/**
 * 拉取模型目录：0.3.0 起 `session/modelCatalog` 迁至 `models/catalog`；
 * 收到 HTTP 404 时回退旧端点一次，兼容 0.2.x 运行时。
 */
async function rpcModelCatalog(conn: DshConnection) {
  const primary = await dshRpc(conn, 'models/catalog', {}, CATALOG_TIMEOUT_MS);
  if (!primary.ok && 'transport' in primary && primary.transport === 'HTTP 404') {
    return {
      endpoint: 'session/modelCatalog' as const,
      call: await dshRpc(conn, 'session/modelCatalog', {}, CATALOG_TIMEOUT_MS),
    };
  }
  return { endpoint: 'models/catalog' as const, call: primary };
}
/** 信号去抖：拓扑提交点/配置连存可能短时连发，合并为一次重拉。 */
const SIGNAL_DEBOUNCE_MS = 300;

export type DshCatalogHostLike = Pick<DshServerHost, 'gen' | 'conn' | 'ensure' | 'onCatalogSignal'> &
  Partial<Pick<DshServerHost, 'running' | 'acquireDesktopHold'>>;

export class DshCatalogService {
  private cache: { gen: number; catalog: DshCatalog } | undefined;
  /** 同代首拉共享一个 promise（渲染层预拉与 adapter 启动常并发）。 */
  private inflight: { gen: number; p: Promise<DshCatalog> } | undefined;
  /** 同代请求/刷新单调代次，防止慢响应覆盖新缓存或广播陈旧目录。 */
  private fetchSeq = 0;
  private refreshSeq = 0;
  private latestCatalog: DshCatalog | undefined;
  private latestCatalogGen: number | undefined;
  private readonly updateListeners = new Set<(catalog: DshCatalog) => void>();
  private signalTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly host: DshCatalogHostLike,
    /** 最新完整启动解析输入（settings 热读，必须经 dshResolveInput 构造以带上
     *  presetPatchDir）：设置页改了 cliPath/sourceDir 后，目录拉取也要走新配置换代，
     *  不能停在 host 构造时的旧输入。 */
    private readonly input?: () => DshResolveInput,
  ) {
    // 目录失效信号订阅随服务生命周期（应用级单例，不退订）；host 侧按订阅
    // 台账管理 WS 的开合与重连。
    this.host.onCatalogSignal((event) => {
      log.info('dsh', 'catalog invalidation signal', { event });
      this.scheduleRefresh();
    });
  }

  /** 目录更新订阅（重拉成功后广播全量；失败不广播，保留旧目录）。返回退订函数。 */
  onUpdated(fn: (catalog: DshCatalog) => void): () => void {
    this.updateListeners.add(fn);
    return () => this.updateListeners.delete(fn);
  }

  /** 同步读取当前宿主代次最近一次非空目录快照（零 IPC/读盘，供赛马投影等展示位回显 alias）。 */
  peekCatalog(): DshCatalog | undefined {
    if (!this.latestCatalog) return undefined;
    if (this.latestCatalogGen !== this.host.gen) return undefined;
    if (this.latestCatalog.models.length === 0) return undefined;
    return this.latestCatalog;
  }

  /** 拉目录（按 server 代次缓存；force 绕过缓存重新拉取）。 */
  async get(force = false): Promise<DshCatalog> {
    const release = this.host.acquireDesktopHold?.();
    try {
      try {
        await this.host.ensure(this.input?.());
      } catch (err) {
        if (err instanceof EngineStartError && err.detail.code === 'cli.not-found') {
          return { models: [], presets: createDshStaticPresetFallback(), presetsSource: 'fallback', error: err.message };
        }
        throw err;
      }
      const gen = this.host.gen;
      if (!force && this.cache && this.cache.gen === gen) return this.cache.catalog;
      if (!force && this.inflight && this.inflight.gen === gen) return this.inflight.p;
      const p = this.fetch(gen);
      this.inflight = { gen, p };
      try {
        return await p;
      } finally {
        if (this.inflight?.p === p) this.inflight = undefined;
      }
    } finally {
      release?.();
    }
  }

  /** 信号去抖后重拉：缓存失效 → force 拉取 → 成功则广播。 */
  private scheduleRefresh(): void {
    const signalGen = this.host.gen;
    if (this.signalTimer) clearTimeout(this.signalTimer);
    this.signalTimer = setTimeout(() => {
      this.signalTimer = undefined;
      // 宿主已空闲停机或已换代时，不因滞后到达的目录失效信号重新拉起进程（防止桌面版空闲释放后被立即唤醒）。
      if (this.host.running === false || this.host.gen !== signalGen) return;
      this.cache = undefined;
      const refreshSeq = ++this.refreshSeq;
      void this.get(true)
        .then((catalog) => {
          if (refreshSeq !== this.refreshSeq || this.latestCatalog !== catalog) return;
          if (
            catalog.error
            || !catalog.models.length
            || !catalog.presets.length
            || catalog.presetsSource === 'fallback'
            || catalog.presetsDegraded
          ) return; // 重拉失败/空目录/降级 presets 保留旧视图
          for (const fn of [...this.updateListeners]) fn(catalog);
        })
        .catch(() => undefined);
    }, SIGNAL_DEBOUNCE_MS);
    this.signalTimer.unref?.();
  }

  private async fetch(gen: number): Promise<DshCatalog> {
    const seq = ++this.fetchSeq;
    const conn = this.host.conn();
    if (!conn) return { models: [], presets: createDshStaticPresetFallback(), presetsSource: 'fallback', error: 'dsh server not ready' };
    // preset 清单与模型目录并行拉：两者都是设置页/新建页要渲染的下拉数据源。
    // preset 失败**不阻断**模型目录（各自降级），故用 allSettled 而非 all。
    const [modelResult, presetCall] = await Promise.all([
      rpcModelCatalog(conn),
      dshRpc(conn, 'agentPresets/list', {}, CATALOG_TIMEOUT_MS),
    ]);
    const modelCall = modelResult.call;
    const parsedPresets = parseAgentPresets(presetCall.ok ? presetCall.value : undefined);
    const presets = parsedPresets.length ? parsedPresets : createDshStaticPresetFallback();
    const presetsSource: DshCatalog['presetsSource'] = parsedPresets.length ? 'live' : 'fallback';
    const presetFallback = presetCall.ok
      ? (parsedPresets.length ? undefined : 'agentPresets/list returned no usable preset')
      : agentPresetFallbackReason(presetCall);
    if (!modelCall.ok) {
      const message = 'transport' in modelCall ? modelCall.transport : `${modelCall.error.code}: ${modelCall.error.message}`;
      log.warn('dsh', `${modelResult.endpoint} fetch failed`, { message });
      compatAudit.record('dsh', 'rejected-method', modelResult.endpoint, message);
      // preset 拉到了也一并返回：新建页/设置页的模式下拉不因模型目录失败而空。
      return { models: [], presets, presetsSource, ...(presetFallback ? { presetsDegraded: presetFallback } : {}), error: message };
    }
    const { groups, defaultSelection } = parseModelCatalog(modelCall.value);
    const models: DshModelEntry[] = [];
    for (const g of groups) {
      for (const m of g.models) {
        models.push({
          slug: `${g.id}/${m.id}`,
          provider: g.id,
          model: m.id,
          displayName: m.name !== m.id ? m.name : undefined,
          efforts: m.efforts,
          defaultEffort: m.defaultEffort,
        });
      }
    }
    const catalog: DshCatalog = {
      models,
      presets,
      presetsSource,
      ...(presetFallback ? { presetsDegraded: presetFallback } : {}),
      ...(defaultSelection ? { defaultSelection } : {}),
    };
    if (this.host.gen === gen && seq === this.fetchSeq) {
      this.latestCatalog = catalog;
      this.latestCatalogGen = gen;
      // 空模型或降级 presets 结果不钉死在 gen 缓存里，允许后续 get() 重试自愈。
      if (models.length > 0 && !presetFallback) {
        this.cache = { gen, catalog };
      }
    }
    log.info('dsh', 'model catalog fetched', { providers: groups.length, models: models.length, presets: presets.length });
    return catalog;
  }
}
