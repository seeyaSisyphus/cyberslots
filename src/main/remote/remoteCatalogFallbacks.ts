/**
 * RemoteCatalogFallbacks — 手机端会话运行时投影的目录兜底缓存（labels / models / thinking）。
 *
 * 多账号引擎（Antigravity）严格按账号槽位（`antigravity#slot` / `antigravity#active`）分桶隔离，
 * 杜绝两个绑定不同账号槽的冷会话互相覆盖 `modelFallbacks` / `modelLabels` / `thinkingFallbacks`
 * 或因引擎级单桶已命中而跳过目标槽水合。
 */
import { antigravityAccountPoolSupported, type AntigravityAccountSlotId } from '@shared/antigravity';
import type { EngineId } from '@shared/types';

export type RemoteCatalogSlotScope = AntigravityAccountSlotId | 'active';

export interface RemoteEffortFallback {
  efforts: string[];
  defaultEffort?: string;
}

function scopeKey(engine: EngineId | string, slot?: RemoteCatalogSlotScope): string {
  if (!antigravityAccountPoolSupported(engine)) return engine;
  return `${engine}#${slot ?? 'active'}`;
}

export class RemoteCatalogFallbacks {
  private readonly labels = new Map<string, Record<string, string>>();
  private readonly models = new Map<string, string[]>();
  private readonly thinking = new Map<string, RemoteEffortFallback>();
  private agyEpoch = 0;
  private agyGlobalEpoch = 0;
  private readonly agySlotEpochs = new Map<RemoteCatalogSlotScope, number>();

  /** 读取 Antigravity 远端目录失效代次：传具体 `scope` 时仅响应全局失效或该作用域失效，不因无关槽位失效误杀在途水合。 */
  antigravityEpoch(scope?: RemoteCatalogSlotScope): number {
    if (scope === undefined) return this.agyEpoch;
    return Math.max(this.agyGlobalEpoch, this.agySlotEpochs.get(scope) ?? 0);
  }

  setLabels(engine: EngineId, labels: Record<string, string>, slot?: RemoteCatalogSlotScope): void {
    const key = scopeKey(engine, slot);
    if (Object.keys(labels).length === 0) this.labels.delete(key);
    else this.labels.set(key, labels);
  }

  /** 仅展示名元数据（绝不用于 `models.available` 或 `thinking`）：Antigravity 单槽优先，缺项可按已知他槽展示名兜底以对齐桌面。 */
  getLabels(engine: EngineId, slot?: RemoteCatalogSlotScope): Record<string, string> | undefined {
    const own = this.labels.get(scopeKey(engine, slot));
    if (!antigravityAccountPoolSupported(engine)) return own;
    let merged: Record<string, string> | undefined;
    for (const [k, v] of this.labels.entries()) {
      if (k !== 'antigravity' && !k.startsWith('antigravity#')) continue;
      if (!merged) merged = { ...v };
      else Object.assign(merged, v);
    }
    if (!merged) return own;
    if (own) Object.assign(merged, own);
    return merged;
  }

  setModels(engine: EngineId, models: string[], slot?: RemoteCatalogSlotScope): void {
    const key = scopeKey(engine, slot);
    if (models.length === 0) this.models.delete(key);
    else this.models.set(key, models);
  }

  getModels(engine: EngineId, slot?: RemoteCatalogSlotScope): string[] | undefined {
    return this.models.get(scopeKey(engine, slot));
  }

  hasCatalog(engine: EngineId, slot?: RemoteCatalogSlotScope): boolean {
    const key = scopeKey(engine, slot);
    return (this.models.get(key)?.length ?? 0) > 0;
  }

  setThinking(
    engine: string,
    modelId: string,
    efforts: string[],
    defaultEffort?: string,
    slot?: RemoteCatalogSlotScope,
  ): void {
    const clean = [...new Set(efforts.filter((e) => e))];
    if (clean.length === 0) return;
    const key = `${scopeKey(engine, slot)}|${modelId}`;
    this.thinking.set(key, {
      efforts: clean,
      defaultEffort: defaultEffort && clean.includes(defaultEffort) ? defaultEffort : undefined,
    });
  }

  getThinking(
    engine: EngineId,
    modelId: string,
    fallbackModelId: string,
    slot?: RemoteCatalogSlotScope,
  ): RemoteEffortFallback | undefined {
    const prefix = scopeKey(engine, slot);
    return this.thinking.get(`${prefix}|${modelId}`) ?? this.thinking.get(`${prefix}|${fallbackModelId}`);
  }

  /** 清理指定 Antigravity 作用域（数值槽同时清 active；`'active'` 仅清未绑槽；省略则清全槽）并推进对应失效代次。 */
  clearAntigravity(slot?: RemoteCatalogSlotScope): void {
    this.agyEpoch += 1;
    if (slot === undefined) {
      this.agyGlobalEpoch = this.agyEpoch;
    } else {
      this.agySlotEpochs.set(slot, this.agyEpoch);
      if (slot !== 'active') this.agySlotEpochs.set('active', this.agyEpoch);
    }
    const targets =
      slot === 'active'
        ? new Set(['antigravity#active'])
        : slot !== undefined
          ? new Set([`antigravity#${slot}`, 'antigravity#active'])
          : undefined;
    const matches = (key: string): boolean =>
      targets ? targets.has(key) : key === 'antigravity' || key.startsWith('antigravity#');
    for (const key of [...this.labels.keys()]) {
      if (matches(key)) this.labels.delete(key);
    }
    for (const key of [...this.models.keys()]) {
      if (matches(key)) this.models.delete(key);
    }
    for (const key of [...this.thinking.keys()]) {
      const scope = key.split('|', 1)[0] ?? '';
      if (matches(scope)) this.thinking.delete(key);
    }
  }
}
