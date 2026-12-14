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

import type { DshAgentPresetEntry, DshCatalog, DshModelEntry } from '@shared/types';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { EngineStartError } from '../engineError';
import { agentPresetFallbackReason, dshRpc, parseAgentPresets, parseModelCatalog, type DshConnection } from './protocol';
import type { DshServerHost } from './DshServerHost';
import type { DshResolveInput } from './resolveDsh';

/** preset 清单完全拉不到时的静态兜底：dsh 内置且 web bundle 必带的两个。
 *  仅用于「新建页/设置页的下拉不至于空」—— 若用户实际用不了其中一个，适配器的
 *  `agent-preset/not-found` 兜底会降级为不带 preset 重建（不会卡住建会话）。
 *
 *  **不带 `label`**（2026-10-03）：这两档的展示名/描述由 `@shared/dshPresets` 按
 *  id 解析（与动态清单同一条口径）。若此处硬写 `label: 'Standard'`，中文界面下
 *  静态兜底会显示英文、动态清单却显示「标准模式」—— 同一条清单两种叫法。 */
const STATIC_PRESET_FALLBACK: DshAgentPresetEntry[] = [
  { id: 'standard' },
  { id: 'minimal' },
];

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

export type DshCatalogHostLike = Pick<DshServerHost, 'gen' | 'conn' | 'ensure' | 'onCatalogSignal'>;

export class DshCatalogService {
  private cache: { gen: number; catalog: DshCatalog } | undefined;
  /** 同代首拉共享一个 promise（渲染层预拉与 adapter 启动常并发）。 */
  private inflight: { gen: number; p: Promise<DshCatalog> } | undefined;
  private readonly updateListeners = new Set<(catalog: DshCatalog) => void>();
  private signalTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly host: DshCatalogHostLike,
    /** 最新启动解析输入（settings 热读）：设置页改了 cliPath/sourceDir 后，
     *  目录拉取也要走新配置换代，不能停在 host 构造时的旧输入。 */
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

  /** 拉目录（按 server 代次缓存；force 绕过缓存重新拉取）。 */
  async get(force = false): Promise<DshCatalog> {
    try {
      await this.host.ensure(this.input?.());
    } catch (err) {
      if (err instanceof EngineStartError && err.detail.code === 'cli.not-found') {
        return { models: [], presets: STATIC_PRESET_FALLBACK, error: err.message };
      }
      throw err;
    }
    const gen = this.host.gen;
    if (!force && this.cache && this.cache.gen === gen) return this.cache.catalog;
    if (this.inflight && this.inflight.gen === gen) return this.inflight.p;
    const p = this.fetch(gen);
    this.inflight = { gen, p };
    try {
      return await p;
    } finally {
      if (this.inflight?.p === p) this.inflight = undefined;
    }
  }

  /** 信号去抖后重拉：缓存失效 → force 拉取 → 成功则广播。 */
  private scheduleRefresh(): void {
    if (this.signalTimer) clearTimeout(this.signalTimer);
    this.signalTimer = setTimeout(() => {
      this.signalTimer = undefined;
      this.cache = undefined;
      void this.get(true)
        .then((catalog) => {
          if (catalog.error) return; // 重拉失败保留旧目录与旧订阅者视图
          for (const fn of [...this.updateListeners]) fn(catalog);
        })
        .catch(() => undefined);
    }, SIGNAL_DEBOUNCE_MS);
    this.signalTimer.unref?.();
  }

  private async fetch(gen: number): Promise<DshCatalog> {
    const conn = this.host.conn();
    if (!conn) return { models: [], presets: STATIC_PRESET_FALLBACK, error: 'dsh server not ready' };
    // preset 清单与模型目录并行拉：两者都是设置页/新建页要渲染的下拉数据源。
    // preset 失败**不阻断**模型目录（各自降级），故用 allSettled 而非 all。
    const [modelResult, presetCall] = await Promise.all([
      rpcModelCatalog(conn),
      dshRpc(conn, 'agentPresets/list', {}, CATALOG_TIMEOUT_MS),
    ]);
    const modelCall = modelResult.call;
    const parsedPresets = parseAgentPresets(presetCall.ok ? presetCall.value : undefined);
    const presets = parsedPresets.length ? parsedPresets : STATIC_PRESET_FALLBACK;
    const presetFallback = presetCall.ok
      ? (parsedPresets.length ? undefined : 'agentPresets/list returned no usable preset')
      : agentPresetFallbackReason(presetCall);
    if (!modelCall.ok) {
      const message = 'transport' in modelCall ? modelCall.transport : `${modelCall.error.code}: ${modelCall.error.message}`;
      log.warn('dsh', `${modelResult.endpoint} fetch failed`, { message });
      compatAudit.record('dsh', 'rejected-method', modelResult.endpoint, message);
      // preset 拉到了也一并返回：新建页/设置页的模式下拉不因模型目录失败而空。
      return { models: [], presets, ...(presetFallback ? { presetsDegraded: presetFallback } : {}), error: message };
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
      ...(presetFallback ? { presetsDegraded: presetFallback } : {}),
      ...(defaultSelection ? { defaultSelection } : {}),
    };
    this.cache = { gen: this.host.gen, catalog };
    log.info('dsh', 'model catalog fetched', { providers: groups.length, models: models.length, presets: presets.length });
    return catalog;
  }
}
