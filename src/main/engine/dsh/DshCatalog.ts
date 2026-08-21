/**
 * DshCatalog — DSH 模型目录拉取与归一化（per-generation 缓存 + 事件驱动失效，
 * 仿 OpencodeServerHost.getCatalog 模式）。
 *
 * 数据源 = host 级 `llm.models`（全会话无关的目录；groups 按 provider 分组，
 * failures 局部失败不拖垮成功分组）。归一化：slug = `provider/model`
 * （cyberslots modelId 编码，opencode/omp 先例）；efforts 取 adapter 实报的
 * reasoning.efforts[].id（DeepSeek 档 off/low/high/max 由适配器自报，这里不
 * 硬编码）。rc8 的目录条目不带 contextWindow —— 上下文上限由会话内
 * request/context 事件补（DshAdapter）。
 *
 * 失效与重拉：rc8 的 adapter 注册（llm-pi-ai 等 settings 驱动的 provider 路由）
 * 在 host.describe 可答后才陆续落位（实测滞后 ~2s）——就绪即拉会抓到
 * provider 未全量的残版目录（设置页默认模型下拉只剩 deepseek-official 两模型
 * 即此坑）。dsh 协议以宿主广播宣告拓扑/配置变更（host/remote-event 转发
 * llm/adapters-updated 与 settings/document-updated；官方 UI 模型面板同监听），
 * 故这里订阅 host.onCatalogSignal：信号到达 → 缓存失效 → 重拉 → onUpdated
 * 广播（设置页下拉 / 会话模型列表随之自动补全）。不轮询 providers 签名——
 * 轮询稳定判据会在落位前的平稳窗口假收敛。
 */

import type { DshCatalog, DshModelEntry } from '@shared/types';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { dshRpc, parseCatalogGroups } from './protocol';
import type { DshServerHost } from './DshServerHost';
import type { DshResolveInput } from './resolveDsh';

const CATALOG_TIMEOUT_MS = 12_000;
/** 信号去抖：拓扑提交点/配置连存可能短时连发，合并为一次重拉。 */
const SIGNAL_DEBOUNCE_MS = 300;

export class DshCatalogService {
  private cache: { gen: number; catalog: DshCatalog } | undefined;
  /** 同代首拉共享一个 promise（渲染层预拉与 adapter 启动常并发）。 */
  private inflight: { gen: number; p: Promise<DshCatalog> } | undefined;
  private readonly updateListeners = new Set<(catalog: DshCatalog) => void>();
  private signalTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly host: DshServerHost,
    /** 最新启动解析输入（settings 热读）：设置页改了 cliPath/sourceDir 后，
     * 目录拉取也要走新配置换代，不能停在 host 构造时的旧输入。 */
    private readonly input?: () => DshResolveInput,
  ) {
    // 目录失效信号订阅随服务生命周期（应用级单例，不退订）；host 侧 refcount
    // 管理 host 事件 WS 的开合与重连。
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
    await this.host.ensure(this.input?.());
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
    const call = await dshRpc(this.host.origin, 'llm.models', {}, CATALOG_TIMEOUT_MS);
    if (!call.ok) {
      const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
      log.warn('dsh', 'llm.models fetch failed', { message });
      compatAudit.record('dsh', 'rejected-method', 'llm.models', message);
      return { models: [], error: message };
    }
    const groups = parseCatalogGroups(call.value);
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
    const catalog: DshCatalog = { models };
    this.cache = { gen: this.host.gen, catalog };
    log.info('dsh', 'model catalog fetched', { providers: groups.length, models: models.length });
    return catalog;
  }
}
