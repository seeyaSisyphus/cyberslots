/**
 * useRaceAuditorSelectionController — 赛马 1~3 路审计槽位选择与脏值管理控制器（R7-P 纯净，零平台依赖）。
 *
 * 职责：
 *  - 管理 `auditor` / `auditor2` / `auditor3` 的槽位增减（1~3 路）与预设绑定；
 *  - **独立按槽位**追踪 `configDirty`（修改某槽位引擎/模型/思考档不会污染或锁死兄弟槽位）；
 *  - **仅在新增全新槽位**（1→2 / 2→3）时，若该预设未显式绑定引擎，才自动挑选与现有槽位异构的可用引擎；
 *  - 设置面禁重（`allowDuplicates: false`），发令面/审计前调整面允许重复（`allowDuplicates: true`）。
 */

import { useCallback, useRef, useState } from 'react';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  assignAuditPresetOrdinals,
  buildAuditRoleBinding,
  isAuditRolePresetComplete,
  resolveAuditorRoleConfig,
  type AuditLang,
  type AuditorRole,
  type RaceAuditRoleBinding,
  type RaceAuditRolePreset,
  type ResolvedAuditRolePreset,
} from '@shared/raceAuditRoles';
import type { RaceRoleConfig } from '@shared/race';
import type { EngineId, PartialEngineMap } from '@shared/types';

export interface AuditorSlotDraft {
  role: AuditorRole;
  presetId: string;
  engine: EngineId;
  modelId: string;
  effort: string;
  /** 仅标记用户是否手动修改过该槽位的引擎/模型/思考档（未修改时切预设会自动带上新预设的模型绑定）。 */
  configDirty: boolean;
}

export function pickHeterogeneousAuditorEngine(
  usedEngines: readonly EngineId[],
  engineOrder: readonly EngineId[],
  availability?: PartialEngineMap<boolean> | null,
  fallback: EngineId = 'codex',
): EngineId {
  const candidates = engineOrder.filter((eng) => (availability ? Boolean(availability[eng]) : true));
  const pool = candidates.length > 0 ? candidates : engineOrder;
  const distinct = pool.find((eng) => !usedEngines.includes(eng));
  if (distinct) return distinct;
  return pool[0] ?? fallback;
}

export function pickNextAuditorPresetId(
  existingPresetIds: readonly string[],
  presets: readonly Pick<ResolvedAuditRolePreset, 'id'>[],
  allowDuplicates: boolean,
): string {
  const unused = presets.find((p) => !existingPresetIds.includes(p.id));
  if (unused) return unused.id;
  if (allowDuplicates) return presets[0]?.id ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
  return DEFAULT_BUILTIN_AUDIT_PRESET_ID;
}

export function hasDuplicateAuditorPresets(slots: readonly Pick<AuditorSlotDraft, 'presetId'>[]): boolean {
  const seen = new Set<string>();
  for (const s of slots) {
    if (seen.has(s.presetId)) return true;
    seen.add(s.presetId);
  }
  return false;
}

export function buildAuditorSlotFromPreset(params: {
  role: AuditorRole;
  presetId: string;
  presets: readonly ResolvedAuditRolePreset[];
  fallback: { engine: EngineId; modelId: string; effort?: string };
  usedEngines: readonly EngineId[];
  engineOrder: readonly EngineId[];
  availability?: PartialEngineMap<boolean> | null;
  heterogeneousWhenUnbound: boolean;
}): AuditorSlotDraft {
  const { role, presetId, presets, fallback, usedEngines, engineOrder, availability, heterogeneousWhenUnbound } = params;
  const preset = presets.find((p) => p.id === presetId);
  if (preset?.defaultEngine) {
    const resolved = resolveAuditorRoleConfig(preset, fallback);
    return {
      role,
      presetId,
      engine: resolved.engine,
      modelId: resolved.modelId,
      effort: resolved.effort ?? '',
      configDirty: false,
    };
  }
  if (heterogeneousWhenUnbound) {
    const engine = pickHeterogeneousAuditorEngine(usedEngines, engineOrder, availability, fallback.engine);
    const sameAsFallback = engine === fallback.engine;
    return {
      role,
      presetId,
      engine,
      modelId: sameAsFallback ? fallback.modelId : '',
      effort: sameAsFallback ? (fallback.effort ?? '') : '',
      configDirty: false,
    };
  }
  return {
    role,
    presetId,
    engine: fallback.engine,
    modelId: fallback.modelId,
    effort: fallback.effort ?? '',
    configDirty: false,
  };
}

export function createInitialAuditorSlots(params: {
  presetIds: readonly string[];
  presets: readonly ResolvedAuditRolePreset[];
  fallback: { engine: EngineId; modelId: string; effort?: string };
  engineOrder: readonly EngineId[];
  availability?: PartialEngineMap<boolean> | null;
  allowDuplicates: boolean;
  /** 可选覆盖（克隆/审计前调整时传入每槽位已有配置）。 */
  overrides?: Partial<Record<AuditorRole, { engine: EngineId; modelId?: string; effort?: string; presetId?: string }>>;
}): AuditorSlotDraft[] {
  const { presetIds, presets, fallback, engineOrder, availability, allowDuplicates, overrides } = params;
  const validIds = new Set(presets.map((p) => p.id));
  const picked: string[] = [];
  for (const rawId of presetIds) {
    if (picked.length >= AUDITOR_ROLES.length) break;
    if (!validIds.has(rawId)) continue;
    if (!allowDuplicates && picked.includes(rawId)) continue;
    picked.push(rawId);
  }
  if (picked.length === 0) {
    const firstComplete = presets.find((p) => isAuditRolePresetComplete(p));
    picked.push(firstComplete?.id ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID);
  }

  const slots: AuditorSlotDraft[] = [];
  for (let i = 0; i < picked.length; i++) {
    const role = AUDITOR_ROLES[i]!;
    const ov = overrides?.[role];
    const presetId = ov?.presetId && validIds.has(ov.presetId) ? ov.presetId : picked[i]!;
    if (ov) {
      slots.push({
        role,
        presetId,
        engine: ov.engine,
        modelId: ov.modelId ?? '',
        effort: ov.effort ?? '',
        configDirty: false,
      });
    } else {
      slots.push(
        buildAuditorSlotFromPreset({
          role,
          presetId,
          presets,
          fallback,
          usedEngines: slots.map((s) => s.engine),
          engineOrder,
          availability,
          heterogeneousWhenUnbound: i > 0,
        }),
      );
    }
  }
  return slots;
}

export function resizeAuditorSlots(params: {
  current: readonly AuditorSlotDraft[];
  nextCount: 1 | 2 | 3;
  presets: readonly ResolvedAuditRolePreset[];
  fallback: { engine: EngineId; modelId: string; effort?: string };
  engineOrder: readonly EngineId[];
  availability?: PartialEngineMap<boolean> | null;
  allowDuplicates: boolean;
}): AuditorSlotDraft[] {
  const { current, nextCount, presets, fallback, engineOrder, availability, allowDuplicates } = params;
  const target = Math.max(1, Math.min(AUDITOR_ROLES.length, nextCount));
  if (target <= current.length) {
    return current.slice(0, target).map((s, idx) => ({ ...s, role: AUDITOR_ROLES[idx]! }));
  }
  const next = current.map((s, idx) => ({ ...s, role: AUDITOR_ROLES[idx]! }));
  const completePresets = presets.filter((p) => isAuditRolePresetComplete(p));
  while (next.length < target) {
    const role = AUDITOR_ROLES[next.length]!;
    const presetId = pickNextAuditorPresetId(
      next.map((s) => s.presetId),
      completePresets.length > 0 ? completePresets : presets,
      allowDuplicates,
    );
    next.push(
      buildAuditorSlotFromPreset({
        role,
        presetId,
        presets,
        fallback,
        usedEngines: next.map((s) => s.engine),
        engineOrder,
        availability,
        heterogeneousWhenUnbound: true,
      }),
    );
  }
  return next;
}

export function buildAuditorRosterPayload(
  slots: readonly AuditorSlotDraft[],
  rawPresets: readonly RaceAuditRolePreset[] | undefined,
  lang: AuditLang,
): Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }> {
  const ordinals = assignAuditPresetOrdinals(slots.map((s) => s.presetId));
  return slots.map((slot, idx) => {
    const role = AUDITOR_ROLES[idx]!;
    const config: RaceRoleConfig = {
      engine: slot.engine,
      modelId: slot.modelId.trim(),
      ...(slot.effort ? { effort: slot.effort } : {}),
    };
    const binding = buildAuditRoleBinding(slot.presetId, rawPresets, lang, ordinals[idx]);
    return { role, config, binding };
  });
}

export function buildAuditRoleBindingsMap(
  slots: readonly AuditorSlotDraft[],
  rawPresets: readonly RaceAuditRolePreset[] | undefined,
  lang: AuditLang,
): Partial<Record<AuditorRole, RaceAuditRoleBinding>> {
  const out: Partial<Record<AuditorRole, RaceAuditRoleBinding>> = {};
  const ordinals = assignAuditPresetOrdinals(slots.map((s) => s.presetId));
  slots.forEach((slot, idx) => {
    const role = AUDITOR_ROLES[idx]!;
    out[role] = buildAuditRoleBinding(slot.presetId, rawPresets, lang, ordinals[idx]);
  });
  return out;
}

export interface UseRaceAuditorSelectionControllerOptions {
  presets: readonly ResolvedAuditRolePreset[];
  fallback: { engine: EngineId; modelId: string; effort?: string };
  engineOrder: readonly EngineId[];
  availability?: PartialEngineMap<boolean> | null;
  allowDuplicates: boolean;
  initialPresetIds?: readonly string[];
}

export function useRaceAuditorSelectionController(options: UseRaceAuditorSelectionControllerOptions) {
  const { presets, fallback, engineOrder, availability, allowDuplicates, initialPresetIds } = options;
  const optsRef = useRef(options);
  optsRef.current = options;

  const [slots, setSlots] = useState<AuditorSlotDraft[]>(() =>
    createInitialAuditorSlots({
      presetIds: initialPresetIds ?? [DEFAULT_BUILTIN_AUDIT_PRESET_ID],
      presets,
      fallback,
      engineOrder,
      availability,
      allowDuplicates,
    }),
  );

  const reset = useCallback(
    (
      presetIds: readonly string[],
      overrides?: Partial<Record<AuditorRole, { engine: EngineId; modelId?: string; effort?: string; presetId?: string }>>,
    ) => {
      const o = optsRef.current;
      setSlots(
        createInitialAuditorSlots({
          presetIds,
          presets: o.presets,
          fallback: o.fallback,
          engineOrder: o.engineOrder,
          availability: o.availability,
          allowDuplicates: o.allowDuplicates,
          overrides,
        }),
      );
    },
    [],
  );

  const setCount = useCallback((nextCount: 1 | 2 | 3) => {
    const o = optsRef.current;
    setSlots((prev) =>
      resizeAuditorSlots({
        current: prev,
        nextCount,
        presets: o.presets,
        fallback: o.fallback,
        engineOrder: o.engineOrder,
        availability: o.availability,
        allowDuplicates: o.allowDuplicates,
      }),
    );
  }, []);

  const setPreset = useCallback((role: AuditorRole, presetId: string) => {
    const o = optsRef.current;
    setSlots((prev) => {
      if (!o.allowDuplicates && prev.some((s) => s.role !== role && s.presetId === presetId)) {
        return prev;
      }
      return prev.map((slot) => {
        if (slot.role !== role) return slot;
        const preset = o.presets.find((p) => p.id === presetId);
        if (slot.presetId !== presetId && preset && !isAuditRolePresetComplete(preset)) {
          return slot;
        }
        if (slot.configDirty) {
          return { ...slot, presetId };
        }
        const resolved = resolveAuditorRoleConfig(preset, o.fallback);
        return {
          ...slot,
          presetId,
          engine: resolved.engine,
          modelId: resolved.modelId,
          effort: resolved.effort ?? '',
        };
      });
    });
  }, []);

  const patchConfig = useCallback((role: AuditorRole, next: { engine: EngineId; modelId: string; effort?: string }) => {
    setSlots((prev) =>
      prev.map((slot) =>
        slot.role === role
          ? {
              ...slot,
              engine: next.engine,
              modelId: next.modelId,
              effort: next.effort ?? '',
              configDirty: true,
            }
          : slot,
      ),
    );
  }, []);

  const reconcile = useCallback(
    (updater: (slot: AuditorSlotDraft) => AuditorSlotDraft) => {
      setSlots((prev) => {
        let changed = false;
        const next = prev.map((s) => {
          const u = updater(s);
          if (u !== s) changed = true;
          return u;
        });
        return changed ? next : prev;
      });
    },
    [],
  );

  return {
    slots,
    count: slots.length as 1 | 2 | 3,
    setSlots,
    reset,
    setCount,
    setPreset,
    patchConfig,
    reconcile,
    hasDuplicates: hasDuplicateAuditorPresets(slots),
  };
}
