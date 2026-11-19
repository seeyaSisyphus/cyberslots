/**
 * 引擎能力、生命周期、适配器装配与宿主差异的唯一编译期穷举注册表（Stage 4）。
 *
 * 实际各引擎插件实现已拆分至 `src/main/engine/plugins/<id>.plugin.ts` 并由
 * `src/main/engine/plugins/index.ts`（`ENGINE_PLUGINS`）统一汇流；本文件保留
 * 对 `SessionManager` 及历史消费者的稳定导出面。
 */

import { app } from 'electron';

import type {
  EngineId,
  EngineMap,
  ResolvedSubagentDef,
  UnifiedMessage,
} from '@shared/types';
import { L } from '../i18n';
import type { LedgerEngineId, UsageRow } from '../usage/usageLedger';
import { baselineSnapshots, cumulativeRowView, diffLedgerRows } from './claude/cumulativeUsageRepair';
import type { FacetedEngineAdapter } from './EngineAdapter';
import { ENGINE_PLUGINS, resolvePluginProtocolProfile } from './plugins';
import {
  buildKimiSecondaryModelConfig,
  buildOpencodeGlobalSubagentConfig,
  codexSubagentOverrideArgsForDir,
  resolveSubagentDefsForMeta,
} from './plugins/subagentHelpers';
import type { EngineAdapterBuildContext, EngineDescriptor, EngineHostRefs, MainEnginePlugin } from './plugins/types';

export type { EngineAdapterBuildContext, EngineDescriptor, EngineHostRefs, MainEnginePlugin };
export {
  buildKimiSecondaryModelConfig,
  buildOpencodeGlobalSubagentConfig,
  resolvePluginProtocolProfile,
  resolveSubagentDefsForMeta,
};

export function codexSubagentOverrideArgsFor(defs: ResolvedSubagentDef[], userDataDir = app.getPath('userData')): string[] {
  return codexSubagentOverrideArgsForDir(defs, userDataDir);
}

/** 唯一编译期穷举的 9 引擎能力与装配注册表（委派自 `ENGINE_PLUGINS`）。 */
export const ENGINE_REGISTRY: Readonly<EngineMap<EngineDescriptor>> = ENGINE_PLUGINS;

export function engineDescriptorOf(engine: EngineId): EngineDescriptor {
  const desc = ENGINE_REGISTRY[engine];
  if (!desc) throw new Error(L(`未知引擎: ${engine}`, `Unknown engine: ${engine}`));
  return desc;
}

export async function buildEngineAdapterFromRegistry(ctx: EngineAdapterBuildContext): Promise<FacetedEngineAdapter> {
  return engineDescriptorOf(ctx.meta.engine).createAdapter(ctx);
}

export function isLiveEngineId(engine: string): engine is EngineId {
  return Object.hasOwn(ENGINE_REGISTRY, engine);
}

export function repairEngineLedgerRows(
  engine: LedgerEngineId,
  rows: readonly UsageRow[],
  getHistory: () => { messages: UnifiedMessage[]; sessionCreatedAt?: number },
): UsageRow[] {
  const desc = isLiveEngineId(engine) ? ENGINE_REGISTRY[engine] : undefined;
  if (!desc?.tagsUsageRepairedOnWrite || !rows.some((r) => r.byModel?.length && !r.usageRepaired)) {
    return rows as UsageRow[];
  }
  try {
    const { messages, sessionCreatedAt } = getHistory();
    const chain = [...baselineSnapshots(messages, sessionCreatedAt)];
    for (const r of rows) {
      if (r.byModel?.length && !r.usageRepaired && r.turnId !== undefined) {
        chain.push(cumulativeRowView(r.turnId, r.input, r.output, r.byModel));
      }
    }
    if (!chain.length) return rows as UsageRow[];
    return diffLedgerRows(rows, chain) as UsageRow[];
  } catch {
    return rows as UsageRow[];
  }
}
