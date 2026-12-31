/**
 * useRaceAuditRolePresetController — 审计角色预设增删改与恢复默认共享控制器（R7-P 纯净，零平台依赖）。
 *
 * 纪律：
 *  - 内置预设支持直接编辑文案覆写与模型绑定；「恢复默认」**仅清除文案覆写**，保留模型绑定；
 *  - 自定义预设上限 `MAX_CUSTOM_AUDIT_ROLE_PRESETS`（20 条），提示词上限 `MAX_AUDIT_ROLE_PROMPT_CHARS`（4000 字）；
 *  - 全量实时保存（含空白/待补全自定义预设）：文本字段防抖后落盘，切项/删项/关窗/卸载立即 flush；
 *  - 新建自定义创建空白预设，若已存在完全空白的自定义预设则直接聚焦复用，避免连点堆叠空项；
 *  - 删除自定义预设时通过 `onCommit({ deleteAuditRolePresetIds: [id] })` 交给主进程原子摘除 default/remembered 引用。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_AUDIT_ROLE_PRESET_MAP,
  MAX_AUDIT_ROLE_DESC_CHARS,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  MAX_CUSTOM_AUDIT_ROLE_PRESETS,
  isAuditRolePresetComplete,
  resetBuiltinAuditRolePresetCopy,
  resolveEffectiveAuditRolePresets,
  type AuditLang,
  type RaceAuditRolePreset,
  type ResolvedAuditRolePreset,
} from '@shared/raceAuditRoles';
import type { EngineId } from '@shared/types';

export const AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS = 250;

export interface AuditRolePresetDraft {
  id: string;
  isNew: boolean;
  builtin: boolean;
  name: string;
  description: string;
  focusPrompt: string;
  defaultEngine?: EngineId;
  defaultModelId: string;
  defaultEffort: string;
}

export interface AuditRolePresetCommitPatch {
  auditRolePresets?: RaceAuditRolePreset[];
  deleteAuditRolePresetIds?: string[];
}

export interface UseRaceAuditRolePresetControllerOptions {
  rawPresets?: readonly RaceAuditRolePreset[];
  lang: AuditLang;
  onCommit: (patch: AuditRolePresetCommitPatch) => void;
  idFactory?: () => string;
  debounceMs?: number;
}

function defaultIdFactory(): string {
  return `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function buildAuditRolePresetDraft(preset: ResolvedAuditRolePreset): AuditRolePresetDraft {
  return {
    id: preset.id,
    isNew: false,
    builtin: preset.builtin,
    name: preset.name,
    description: preset.description,
    focusPrompt: preset.focusPrompt,
    ...(preset.defaultEngine ? { defaultEngine: preset.defaultEngine } : {}),
    defaultModelId: preset.defaultModelId ?? '',
    defaultEffort: preset.defaultEffort ?? '',
  };
}

export function createEmptyCustomPresetDraft(id: string): AuditRolePresetDraft {
  return {
    id,
    isNew: true,
    builtin: false,
    name: '',
    description: '',
    focusPrompt: '',
    defaultModelId: '',
    defaultEffort: '',
  };
}

export function isDraftCompletelyBlank(draft: AuditRolePresetDraft): boolean {
  return (
    !draft.builtin &&
    !draft.name.trim() &&
    !draft.description.trim() &&
    !draft.focusPrompt.trim() &&
    !draft.defaultEngine &&
    !draft.defaultModelId.trim() &&
    !draft.defaultEffort.trim()
  );
}

export function toPersistedAuditRolePreset(
  draft: AuditRolePresetDraft,
  lang: AuditLang,
): RaceAuditRolePreset {
  const name = draft.name.trim().slice(0, MAX_AUDIT_ROLE_NAME_CHARS);
  const description = draft.description.trim().slice(0, MAX_AUDIT_ROLE_DESC_CHARS);
  const focusPrompt = draft.focusPrompt.trim().slice(0, MAX_AUDIT_ROLE_PROMPT_CHARS);
  const model: Pick<RaceAuditRolePreset, 'defaultEngine' | 'defaultModelId' | 'defaultEffort'> =
    draft.defaultEngine
      ? {
          defaultEngine: draft.defaultEngine,
          ...(draft.defaultModelId.trim() ? { defaultModelId: draft.defaultModelId.trim().slice(0, 200) } : {}),
          ...(draft.defaultEffort.trim() ? { defaultEffort: draft.defaultEffort.trim().slice(0, 64) } : {}),
        }
      : {};

  const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(draft.id);
  if (builtin) {
    return {
      id: draft.id,
      builtin: true,
      ...(name && name !== builtin.name[lang] ? { name } : {}),
      ...(description && description !== builtin.description[lang] ? { description } : {}),
      ...(focusPrompt && focusPrompt !== builtin.focusPrompt[lang] ? { focusPrompt } : {}),
      ...model,
    };
  }

  return {
    id: draft.id,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(focusPrompt ? { focusPrompt } : {}),
    ...model,
  };
}

function sameDraftFields(a: AuditRolePresetDraft, b: AuditRolePresetDraft): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.focusPrompt === b.focusPrompt &&
    (a.defaultEngine ?? '') === (b.defaultEngine ?? '') &&
    a.defaultModelId === b.defaultModelId &&
    a.defaultEffort === b.defaultEffort
  );
}

function buildDraftMap(presets: readonly ResolvedAuditRolePreset[]): Record<string, AuditRolePresetDraft> {
  return Object.fromEntries(presets.map((preset) => [preset.id, buildAuditRolePresetDraft(preset)]));
}

export function useRaceAuditRolePresetController({
  rawPresets,
  lang,
  onCommit,
  idFactory = defaultIdFactory,
  debounceMs = AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS,
}: UseRaceAuditRolePresetControllerOptions) {
  const persistedPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawPresets, lang),
    [rawPresets, lang],
  );
  const [drafts, setDrafts] = useState<Readonly<Record<string, AuditRolePresetDraft>>>(() =>
    buildDraftMap(persistedPresets),
  );
  const [selectedId, setSelectedId] = useState<string>(() => persistedPresets[0]?.id ?? 'builtin:general');

  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const pendingCommitsRef = useRef<Map<string, RaceAuditRolePreset>>(new Map());
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevPersistedRef = useRef<Map<string, AuditRolePresetDraft>>(
    new Map(persistedPresets.map((p) => [p.id, buildAuditRolePresetDraft(p)])),
  );

  const flushPending = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    if (pendingCommitsRef.current.size === 0) return;
    const batch = [...pendingCommitsRef.current.values()];
    pendingCommitsRef.current.clear();
    onCommitRef.current({ auditRolePresets: batch });
  }, []);

  const cancelPendingFor = useCallback((id: string) => {
    pendingCommitsRef.current.delete(id);
    if (pendingCommitsRef.current.size === 0 && pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
  }, []);

  const scheduleCommit = useCallback(
    (preset: RaceAuditRolePreset, immediate = false) => {
      pendingCommitsRef.current.set(preset.id, preset);
      if (immediate || debounceMs <= 0) {
        flushPending();
        return;
      }
      if (pendingTimerRef.current !== null) {
        clearTimeout(pendingTimerRef.current);
      }
      pendingTimerRef.current = setTimeout(() => {
        pendingTimerRef.current = null;
        flushPending();
      }, debounceMs);
    },
    [debounceMs, flushPending],
  );

  useEffect(() => () => flushPending(), [flushPending]);

  useEffect(() => {
    const prevPersisted = prevPersistedRef.current;
    const nextPersisted = new Map(persistedPresets.map((p) => [p.id, buildAuditRolePresetDraft(p)]));
    prevPersistedRef.current = nextPersisted;

    setDrafts((prev) => {
      let changed = false;
      const next: Record<string, AuditRolePresetDraft> = { ...prev };
      for (const [id, incoming] of nextPersisted) {
        if (pendingCommitsRef.current.has(id)) continue;
        const before = prevPersisted.get(id);
        const current = next[id];
        if (!current) {
          next[id] = incoming;
          changed = true;
        } else if (!before || !sameDraftFields(before, incoming)) {
          next[id] = incoming;
          changed = true;
        }
      }
      for (const oldId of prevPersisted.keys()) {
        if (!nextPersisted.has(oldId) && !pendingCommitsRef.current.has(oldId) && oldId in next) {
          delete next[oldId];
          changed = true;
        }
      }
      if (!changed) return prev;
      draftsRef.current = next;
      return next;
    });
  }, [persistedPresets]);

  const presets = useMemo<ResolvedAuditRolePreset[]>(
    () =>
      Object.values(drafts).map((draft) => {
        const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(draft.id);
        return {
          id: draft.id,
          builtin: draft.builtin,
          hasCopyOverride: Boolean(
            builtin &&
              (draft.name !== builtin.name[lang] ||
                draft.description !== builtin.description[lang] ||
                draft.focusPrompt !== builtin.focusPrompt[lang]),
          ),
          name: draft.name,
          description: draft.description,
          focusPrompt: draft.focusPrompt,
          ...(draft.defaultEngine ? { defaultEngine: draft.defaultEngine } : {}),
          defaultModelId: draft.defaultModelId,
          defaultEffort: draft.defaultEffort,
        };
      }),
    [drafts, lang],
  );
  const customCount = useMemo(() => presets.filter((p) => !p.builtin).length, [presets]);
  const canCreate = customCount < MAX_CUSTOM_AUDIT_ROLE_PRESETS;
  const firstDraft = presets[0] ? drafts[presets[0].id] : undefined;
  const activeDraft = drafts[selectedId] ?? firstDraft ?? createEmptyCustomPresetDraft(selectedId);
  const selectedPreset = presets.find((p) => p.id === activeDraft.id);
  const activeDraftComplete = isAuditRolePresetComplete(activeDraft);

  const selectPreset = useCallback(
    (id: string) => {
      if (!draftsRef.current[id]) return;
      if (id !== selectedIdRef.current) flushPending();
      selectedIdRef.current = id;
      setSelectedId(id);
    },
    [flushPending],
  );

  const startCreate = useCallback((): string | null => {
    const existingBlank = Object.values(draftsRef.current).find((d) => isDraftCompletelyBlank(d));
    if (existingBlank) {
      if (existingBlank.id !== selectedIdRef.current) flushPending();
      selectedIdRef.current = existingBlank.id;
      setSelectedId(existingBlank.id);
      return existingBlank.id;
    }
    if (!canCreate) return null;
    flushPending();
    const id = idFactory();
    const created: AuditRolePresetDraft = {
      ...createEmptyCustomPresetDraft(id),
      isNew: false,
    };
    const nextDrafts = { ...draftsRef.current, [id]: created };
    draftsRef.current = nextDrafts;
    setDrafts(nextDrafts);
    selectedIdRef.current = id;
    setSelectedId(id);
    onCommitRef.current({ auditRolePresets: [toPersistedAuditRolePreset(created, lang)] });
    return id;
  }, [canCreate, flushPending, idFactory, lang]);

  const patchDraft = useCallback(
    (patch: Partial<Omit<AuditRolePresetDraft, 'id' | 'isNew' | 'builtin'>>) => {
      const targetId = draftsRef.current[selectedIdRef.current]
        ? selectedIdRef.current
        : activeDraft.id;
      const base = draftsRef.current[targetId] ?? activeDraft;
      const next: AuditRolePresetDraft = { ...base, ...patch, isNew: false };
      const nextDrafts = { ...draftsRef.current, [targetId]: next };
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
      const hasTextField = 'name' in patch || 'description' in patch || 'focusPrompt' in patch;
      scheduleCommit(toPersistedAuditRolePreset(next, lang), !hasTextField);
    },
    [activeDraft, lang, scheduleCommit],
  );

  const resetAll = useCallback(
    (nextSelectedId?: string) => {
      flushPending();
      const next = buildDraftMap(persistedPresets);
      draftsRef.current = next;
      setDrafts(next);
      const target =
        nextSelectedId && next[nextSelectedId]
          ? nextSelectedId
          : (persistedPresets[0]?.id ?? 'builtin:general');
      selectedIdRef.current = target;
      setSelectedId(target);
    },
    [flushPending, persistedPresets],
  );

  /** 恢复默认：仅清除内置预设文案覆写，完整保留用户配置的模型绑定。 */
  const resetCopy = useCallback(
    (id?: string): boolean => {
      const targetId = id ?? selectedIdRef.current;
      const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(targetId);
      if (!builtin) return false;
      cancelPendingFor(targetId);
      const current = draftsRef.current[targetId];
      const existing = (rawPresets ?? []).find((p) => p.id === targetId);
      const base: RaceAuditRolePreset = existing
        ? {
            ...existing,
            ...(current?.defaultEngine
              ? {
                  defaultEngine: current.defaultEngine,
                  ...(current.defaultModelId.trim() ? { defaultModelId: current.defaultModelId.trim() } : {}),
                  ...(current.defaultEffort.trim() ? { defaultEffort: current.defaultEffort.trim() } : {}),
                }
              : { defaultEngine: undefined, defaultModelId: undefined, defaultEffort: undefined }),
          }
        : {
            id: targetId,
            builtin: true,
            ...(current?.defaultEngine
              ? {
                  defaultEngine: current.defaultEngine,
                  ...(current.defaultModelId.trim() ? { defaultModelId: current.defaultModelId.trim() } : {}),
                  ...(current.defaultEffort.trim() ? { defaultEffort: current.defaultEffort.trim() } : {}),
                }
              : {}),
          };
      const cleared = resetBuiltinAuditRolePresetCopy(base);
      const nextDraft: AuditRolePresetDraft = {
        ...(current ?? {
          id: targetId,
          isNew: false,
          builtin: true,
          defaultModelId: '',
          defaultEffort: '',
        }),
        name: builtin.name[lang],
        description: builtin.description[lang],
        focusPrompt: builtin.focusPrompt[lang],
      };
      const nextDrafts = { ...draftsRef.current, [targetId]: nextDraft };
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
      onCommitRef.current({ auditRolePresets: [cleared] });
      return true;
    },
    [cancelPendingFor, lang, rawPresets],
  );

  const deleteCustom = useCallback(
    (id?: string): boolean => {
      const targetId = id ?? selectedIdRef.current;
      const target = draftsRef.current[targetId];
      if (!target || BUILTIN_AUDIT_ROLE_PRESET_MAP.has(targetId)) return false;
      cancelPendingFor(targetId);
      const nextDrafts = { ...draftsRef.current };
      delete nextDrafts[targetId];
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
      const fallback = Object.values(nextDrafts)[0];
      if (fallback && selectedIdRef.current === targetId) {
        selectedIdRef.current = fallback.id;
        setSelectedId(fallback.id);
      }
      onCommitRef.current({ deleteAuditRolePresetIds: [targetId] });
      return true;
    },
    [cancelPendingFor],
  );

  return {
    presets,
    customCount,
    maxCustom: MAX_CUSTOM_AUDIT_ROLE_PRESETS,
    canCreate,
    selectedId: activeDraft.id,
    selectedPreset,
    draft: activeDraft,
    activeDraftComplete,
    selectPreset,
    startCreate,
    patchDraft,
    flushPending,
    resetAll,
    resetCopy,
    deleteCustom,
  };
}
