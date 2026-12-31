/**
 * MobileAuditRoleManagerSheet — 手机端审计角色预设管理抽屉（Settings / Fire 共用；中场调参不暴露入口）。
 *
 * 架构与交互：
 *  - 单一 `100dvh` `Sheet`，内部三视图原地切换：`list ↔ edit ↔ prompt-picker`（避免多层 Sheet 叠压）；
 *  - 复用 `useRaceAuditRolePresetController`：内置预设支持直接编辑与「恢复默认」（仅清文案覆写，保留模型绑定）；
 *  - 自定义预设上限 20 条，提示词上限 4000 字，删除走 3s 武装确认；
 *  - 提示词插入复用 `useMobilePromptsStore` + `insertPromptText`（纯内嵌 `prompt-picker` 视图，不嵌套 `PromptPickerSheet`）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, ChevronLeft, ChevronRight, Plus, RotateCcw, Search, Shield, Trash2, X } from 'lucide-react';

import {
  MAX_AUDIT_ROLE_DESC_CHARS,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  isAuditRolePresetComplete,
  type AuditLang,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import { insertPromptText, filterAndSortPrompts } from '@shared/prompts';
import { effortLabel } from '@shared/format';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import {
  useRaceAuditRolePresetController,
  type AuditRolePresetCommitPatch,
} from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { useT } from '../../i18n';
import type { EngineInfo, RemoteEngineSettingsCatalog } from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { useMobilePromptsStore } from '../../store/promptsStore';
import { useRemoteStore } from '../../store/remoteStore';
import { EngineIcon } from '../EngineIcon';
import { EnginePickerSheet } from '../EnginePickerSheet';
import { SelectSheet } from '../SelectSheet';
import { Sheet } from '../Sheet';
import { deriveRaceRoleFieldState, type RaceEngineDefaultsMap } from './raceRoleModel';

type ManagerView = 'list' | 'edit' | 'prompt-picker';
type ModelPickerField = 'engine' | 'model' | 'effort' | null;

export interface MobileAuditRoleManagerSheetProps {
  open: boolean;
  onClose: () => void;
  rawPresets?: readonly RaceAuditRolePreset[];
  lang: AuditLang;
  engines: readonly EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  engineDefaults?: RaceEngineDefaultsMap;
  initialPresetId?: string | null;
  onCommit: (patch: AuditRolePresetCommitPatch) => void;
}

export function MobileAuditRoleManagerSheet({
  open,
  onClose,
  rawPresets,
  lang,
  engines,
  catalog,
  engineDefaults,
  initialPresetId,
  onCommit,
}: MobileAuditRoleManagerSheetProps): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const promptItems = useMobilePromptsStore((s) => s.items);
  const promptLoaded = useMobilePromptsStore((s) => s.loaded);
  const promptLoading = useMobilePromptsStore((s) => s.loading);
  const hydratePrompts = useMobilePromptsStore((s) => s.hydrate);
  const recordPromptUse = useMobilePromptsStore((s) => s.recordUse);

  const [view, setView] = useState<ManagerView>('list');
  const [promptQuery, setPromptQuery] = useState('');
  const [modelPicker, setModelPicker] = useState<ModelPickerField>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const selRef = useRef<{ start: number; end: number } | null>(null);

  const ctrl = useRaceAuditRolePresetController({
    rawPresets,
    lang,
    onCommit,
  });

  const deleteConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: 'two-step-3s',
    resetKey: ctrl.draft.id,
    disabled: ctrl.draft.builtin,
    onConfirm: () => {
      ctrl.deleteCustom(ctrl.draft.id);
      setView('list');
    },
  });

  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      ctrl.resetAll(initialPresetId ?? undefined);
      setView(initialPresetId ? 'edit' : 'list');
      setPromptQuery('');
      setModelPicker(null);
    } else if (!open && prevOpenRef.current) {
      ctrl.flushPending();
      setView('list');
      setPromptQuery('');
      setModelPicker(null);
    }
    prevOpenRef.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPresetId]);

  const handleClose = (): void => {
    ctrl.flushPending();
    onClose();
  };

  useEffect(() => {
    if (open && view === 'prompt-picker' && !promptLoaded) {
      void hydratePrompts(false);
    }
  }, [open, view, promptLoaded, hydratePrompts]);

  const handleBack = (): void => {
    if (view === 'prompt-picker') {
      setView('edit');
      return;
    }
    if (view === 'edit') {
      setView('list');
      return;
    }
    handleClose();
  };

  useBackIntercept(open && modelPicker === null, handleBack, { modal: 'mobile-audit-role-manager' });

  const filteredPrompts = useMemo(
    () => filterAndSortPrompts(promptItems, { query: promptQuery, tag: 'all' }),
    [promptItems, promptQuery],
  );

  const boundEngine = ctrl.draft.defaultEngine;
  const boundState = useMemo(() => {
    if (!boundEngine) return null;
    return deriveRaceRoleFieldState({
      role: 'auditor',
      value: {
        engine: boundEngine,
        modelId: ctrl.draft.defaultModelId,
        effort: ctrl.draft.defaultEffort,
      },
      engines: [...engines],
      catalog,
      engineDefaults,
      locale: lang,
      showAgentPreset: false,
    });
  }, [boundEngine, ctrl.draft.defaultEffort, ctrl.draft.defaultModelId, catalog, engineDefaults, engines, lang]);

  const openPromptPicker = (): void => {
    haptics.impact('light');
    const el = promptInputRef.current;
    selRef.current = el
      ? { start: el.selectionStart, end: el.selectionEnd }
      : { start: ctrl.draft.focusPrompt.length, end: ctrl.draft.focusPrompt.length };
    setPromptQuery('');
    setView('prompt-picker');
  };

  const applyPromptItem = (content: string, id: string): void => {
    const sel = selRef.current ?? { start: ctrl.draft.focusPrompt.length, end: ctrl.draft.focusPrompt.length };
    const next = insertPromptText(ctrl.draft.focusPrompt, sel.start, sel.end, content);
    ctrl.patchDraft({ focusPrompt: next.text.slice(0, MAX_AUDIT_ROLE_PROMPT_CHARS) });
    void recordPromptUse(id);
    showToast(t('promptsInserted'));
    setView('edit');
  };

  const handleEnginePick = (nextEngine: string): void => {
    const sameEngine = nextEngine === ctrl.draft.defaultEngine;
    ctrl.patchDraft({
      defaultEngine: nextEngine as import('@shared/types').EngineId,
      defaultModelId: sameEngine ? ctrl.draft.defaultModelId : '',
      defaultEffort: sameEngine ? ctrl.draft.defaultEffort : '',
    });
  };

  const builtinPresets = ctrl.presets.filter((p) => p.builtin);
  const customPresets = ctrl.presets.filter((p) => !p.builtin);

  const renderPresetListItem = (p: (typeof ctrl.presets)[number]): JSX.Element => {
    const incomplete = !isAuditRolePresetComplete(p);
    return (
      <button
        key={p.id}
        type="button"
        data-mobile-audit-preset={p.id}
        onClick={() => {
          haptics.impact('light');
          ctrl.selectPreset(p.id);
          setView('edit');
        }}
        className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition active:bg-bg-hover"
      >
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-bg-hover/80 text-ink-faint">
          {p.defaultEngine ? <EngineIcon engine={p.defaultEngine} size={13} /> : <Shield size={12} strokeWidth={1.7} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`min-w-0 truncate text-[13px] font-medium ${p.name.trim() ? 'text-ink' : 'text-ink-faint'}`}>
              {p.name.trim() || t('raceAuditRoleUnnamed')}
            </span>
            {incomplete && (
              <span
                data-mobile-audit-preset-incomplete=""
                className="shrink-0 whitespace-nowrap rounded-full bg-warn/10 px-1.5 py-0.5 text-[10px] font-medium text-warn"
              >
                {t('raceAuditRoleIncompleteBadge')}
              </span>
            )}
          </div>
          {p.description && (
            <p className="mt-0.5 truncate text-[11px] text-ink-faint">{p.description}</p>
          )}
        </div>
        <ChevronRight size={14} className="shrink-0 text-ink-faint" />
      </button>
    );
  };

  const headerTitle =
    view === 'prompt-picker'
      ? t('promptsTitle')
      : view === 'edit'
        ? t('raceAuditRolePresetListBack')
        : t('raceAuditRoleManagerTitle');

  return (
    <>
      <Sheet
        open={open}
        onClose={handleClose}
        dock
        fullHeight
        dismissable={false}
        cardClassName="h-[100dvh] flex flex-col"
      >
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 select-none"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {view !== 'list' && (
              <button
                type="button"
                onClick={handleBack}
                aria-label={t('racePageBack')}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-soft transition active:scale-90 active:bg-bg-hover"
              >
                <ChevronLeft size={17} />
              </button>
            )}
            <span className="truncate text-[15.5px] font-semibold tracking-tight text-ink">
              {headerTitle}
            </span>
            {view === 'list' && (
              <span className="shrink-0 rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] text-ink-faint">
                {t('raceAuditRoleCustomCount', { n: ctrl.customCount, max: ctrl.maxCustom })}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6">
          {view === 'list' && (
            <div className="space-y-3.5">
              <div className="space-y-1.5">
                <div className="px-1 text-[11px] font-semibold tracking-wide text-ink-faint">
                  {t('raceAuditRoleGroupBuiltin', { n: builtinPresets.length })}
                </div>
                <div className="overflow-hidden rounded-2xl bg-bg-panel/75 py-0.5">
                  {builtinPresets.map(renderPresetListItem)}
                </div>
              </div>

              {customPresets.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-1 text-[11px] font-semibold tracking-wide text-ink-faint">
                    {t('raceAuditRoleGroupCustom', { n: customPresets.length })}
                  </div>
                  <div className="overflow-hidden rounded-2xl bg-bg-panel/75 py-0.5">
                    {customPresets.map(renderPresetListItem)}
                  </div>
                </div>
              )}

              <button
                type="button"
                disabled={!ctrl.canCreate}
                data-mobile-audit-preset-create=""
                onClick={() => {
                  if (ctrl.startCreate()) setView('edit');
                }}
                className="flex h-10 w-full items-center justify-center gap-1.5 rounded-2xl bg-bg-panel/75 text-[13px] font-medium text-ink-soft transition active:scale-[0.99] active:bg-bg-hover disabled:opacity-40"
              >
                <Plus size={15} />
                <span>
                  {ctrl.canCreate
                    ? t('raceAuditRoleNewCustom')
                    : t('raceAuditRoleCustomLimit', { max: ctrl.maxCustom })}
                </span>
              </button>

              <p className="px-1 text-[11px] leading-relaxed text-ink-faint">
                {t('raceAuditRoleSaveHint')}
              </p>
            </div>
          )}

          {view === 'edit' && (
            <div className="flex min-h-full flex-col pt-2">
              <div className="flex items-start justify-between gap-2">
                <input
                  type="text"
                  maxLength={MAX_AUDIT_ROLE_NAME_CHARS}
                  value={ctrl.draft.name}
                  aria-label={t('raceAuditRoleNameLabel')}
                  onChange={(e) => ctrl.patchDraft({ name: e.target.value })}
                  placeholder={t('raceAuditRoleNamePlaceholder')}
                  className="min-w-0 flex-1 bg-transparent text-[21px] font-semibold tracking-tight text-ink outline-none placeholder:text-ink-faint/60"
                />
                {ctrl.draft.builtin && (
                  <button
                    type="button"
                    disabled={!ctrl.selectedPreset?.hasCopyOverride}
                    onClick={() => ctrl.resetCopy(ctrl.draft.id)}
                    data-mobile-audit-preset-reset=""
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] text-ink-faint transition active:bg-bg-hover active:text-ink disabled:opacity-35"
                  >
                    <RotateCcw size={12} />
                    <span>{t('raceAuditRoleResetDefault')}</span>
                  </button>
                )}
                {!ctrl.draft.builtin && (
                  <button
                    type="button"
                    onClick={() => deleteConfirm.trigger()}
                    data-mobile-audit-preset-delete=""
                    className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium transition ${
                      deleteConfirm.armed
                        ? 'bg-err text-white'
                        : 'text-err/80 active:bg-err/10'
                    }`}
                  >
                    <Trash2 size={12} />
                    <span>{deleteConfirm.armed ? t('raceAuditRoleDeleteArmed') : t('raceAuditRoleDelete')}</span>
                  </button>
                )}
              </div>

              <input
                type="text"
                maxLength={MAX_AUDIT_ROLE_DESC_CHARS}
                value={ctrl.draft.description}
                aria-label={t('raceAuditRoleDescLabel')}
                onChange={(e) => ctrl.patchDraft({ description: e.target.value })}
                placeholder={t('raceAuditRoleDescPlaceholder')}
                className="mt-1.5 w-full bg-transparent text-[13px] text-ink-soft outline-none placeholder:text-ink-faint/70"
              />

              <div className="my-4 h-px bg-line/50" />

              {!ctrl.activeDraftComplete && (
                <div
                  data-mobile-audit-preset-incomplete-hint=""
                  className="mb-3 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] leading-relaxed text-warn"
                >
                  {t('raceAuditRoleIncompleteHint')}
                </div>
              )}

              <div className="flex flex-1 flex-col gap-2">
                <div className="flex items-center justify-between gap-2 text-[11px] text-ink-faint">
                  <span>{t('raceAuditRolePromptLabel')}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={openPromptPicker}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-soft transition active:bg-bg-hover active:text-ink"
                    >
                      <Bookmark size={11} />
                      <span>{t('promptsTitle')}</span>
                    </button>
                    <span className="font-mono text-[10.5px] tabular-nums">
                      {ctrl.draft.focusPrompt.length}/{MAX_AUDIT_ROLE_PROMPT_CHARS}
                    </span>
                  </div>
                </div>
                <textarea
                  ref={promptInputRef}
                  rows={8}
                  maxLength={MAX_AUDIT_ROLE_PROMPT_CHARS}
                  value={ctrl.draft.focusPrompt}
                  aria-label={t('raceAuditRolePromptLabel')}
                  onChange={(e) => ctrl.patchDraft({ focusPrompt: e.target.value })}
                  placeholder={t('raceAuditRolePromptPlaceholder')}
                  className="min-h-[180px] w-full flex-1 resize-none bg-transparent text-[14px] leading-[1.8] text-ink outline-none placeholder:text-ink-faint/70"
                />
              </div>

              <div className="mt-4 border-t border-line/50 pt-2">
                <div className="flex items-center justify-between py-1">
                  <span className="text-[12.5px] text-ink-soft">{t('raceAuditRoleModelBindingLabel')}</span>
                  {boundEngine && (
                    <button
                      type="button"
                      onClick={() => ctrl.patchDraft({ defaultEngine: undefined, defaultModelId: '', defaultEffort: '' })}
                      className="text-[11px] text-ink-faint transition active:text-ink"
                    >
                      {t('raceAuditRoleClearModel')}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setModelPicker('engine')}
                  className="flex w-full items-center justify-between py-2 text-left text-[12.5px] active:bg-bg-hover/60"
                >
                  <span className="text-ink-faint">{t('engine')}</span>
                  <span className="flex items-center gap-1.5 font-normal text-ink">
                    {boundEngine && <EngineIcon engine={boundEngine} size={13} />}
                    <span>{boundState?.engineShortText || t('raceAuditRoleModelUnset')}</span>
                    <ChevronRight size={13} className="text-ink-faint" />
                  </span>
                </button>
                {boundEngine && (
                  <>
                    <button
                      type="button"
                      onClick={() => setModelPicker('model')}
                      className="flex w-full items-center justify-between py-2 text-left text-[12.5px] active:bg-bg-hover/60"
                    >
                      <span className="text-ink-faint">{t('model')}</span>
                      <span className="max-w-[65%] truncate font-mono text-[12px] font-normal text-ink">
                        {boundState?.modelShortText || t('raceFireModelEmpty')}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={boundState?.effortDisabled}
                      onClick={() => !boundState?.effortDisabled && setModelPicker('effort')}
                      className="flex w-full items-center justify-between py-2 text-left text-[12.5px] active:bg-bg-hover/60 disabled:opacity-40"
                    >
                      <span className="text-ink-faint">{t('thinking')}</span>
                      <span className="font-normal text-ink">
                        {boundState?.effectiveEffort ? effortLabel(boundState.effectiveEffort) : '—'}
                      </span>
                    </button>
                  </>
                )}
              </div>

              {ctrl.draft.builtin && (
                <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
                  {t('raceAuditRoleResetDefaultHint')}
                </p>
              )}
            </div>
          )}

          {view === 'prompt-picker' && (
            <div className="space-y-3 pt-1">
              <div className="flex items-center gap-2 rounded-xl bg-bg-panel px-3 py-2">
                <Search size={14} className="shrink-0 text-ink-faint" />
                <input
                  type="text"
                  value={promptQuery}
                  onChange={(e) => setPromptQuery(e.target.value)}
                  placeholder={t('promptsSearchPlaceholder')}
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-faint"
                />
              </div>
              {promptLoading && !promptLoaded ? (
                <div className="py-10 text-center text-[12px] text-ink-faint">{t('loading')}</div>
              ) : filteredPrompts.length === 0 ? (
                <div className="py-10 text-center text-[12px] text-ink-faint">
                  {t(promptQuery ? 'promptsNoMatches' : 'promptsEmptyTitle')}
                </div>
              ) : (
                <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                  {filteredPrompts.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => applyPromptItem(item.content, item.id)}
                      className="block w-full px-3.5 py-2.5 text-left transition active:bg-bg-hover"
                    >
                      <div className="truncate text-[13px] font-medium text-ink">{item.title}</div>
                      <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-normal text-ink-faint">
                        {item.content}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </Sheet>

      <EnginePickerSheet
        open={open && modelPicker === 'engine'}
        onClose={() => setModelPicker(null)}
        title={t('engine')}
        engines={engines}
        value={boundEngine ?? ''}
        onChange={handleEnginePick}
      />
      <SelectSheet
        open={open && modelPicker === 'model'}
        onClose={() => setModelPicker(null)}
        title={t('model')}
        value={boundState?.effectiveModelId ?? ''}
        options={boundState?.models ?? []}
        emptyText={t('raceFireModelEmpty')}
        listStyle="model"
        searchPlaceholder={t('modelSearchPlaceholder')}
        onChange={(modelId) => ctrl.patchDraft({ defaultModelId: modelId })}
      />
      <SelectSheet
        open={open && modelPicker === 'effort'}
        onClose={() => setModelPicker(null)}
        title={t('thinking')}
        value={boundState?.effectiveEffort ?? ''}
        options={boundState?.efforts ?? []}
        searchable={false}
        emptyText={t('raceFireEffortUnsupported')}
        onChange={(effort) => ctrl.patchDraft({ defaultEffort: effort })}
      />
    </>
  );
}
