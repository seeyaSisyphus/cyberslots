/**
 * AuditRoleManagerDialog — 桌面端审计角色预设管理弹窗（Notion 文档画布风）。
 *
 * 视觉与契约：
 *  - `DialogFrame` + `DialogHeader`/`DialogFooter`（`scrollDivider` 语义，D3 / 契约 491）；
 *  - 左侧列表定宽 20px 首槽全员严格共轴（A4），以组头「内置 · N / 自定义 · N」替代逐行徽标；
 *  - 右侧文档画布：无框大标题 + 无框副标题 + 纯净提示词画布 + 底栏单行默认模型绑定（未绑定时收起）；
 *  - 层级 `z="z-[55]"` 高于发令弹窗（`z-40`）与调参弹窗（`z-50`）；
 *  - 删除走 3s 武装原地确认，主进程原子摘除 default/remembered 引用。
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, RotateCcw, Shield, Trash2, X } from 'lucide-react';

import {
  MAX_AUDIT_ROLE_DESC_CHARS,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  isAuditRolePresetComplete,
  type AuditLang,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import { effortLabel } from '@shared/format';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import type { EngineId, PartialEngineMap } from '@shared/types';
import {
  useRaceAuditRolePresetController,
  type AuditRolePresetCommitPatch,
} from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { useT } from '../../i18n';
import DialogFrame, { DialogFooter, DialogHeader } from '../DialogFrame';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from '../EngineIcon';
import { IconButton } from '../IconButton';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { PromptTextInsertButton } from '../composer/PromptTextInsertButton';

export interface AuditRoleManagerDialogProps {
  open: boolean;
  onClose: () => void;
  rawPresets?: readonly RaceAuditRolePreset[];
  lang: AuditLang;
  availability?: PartialEngineMap<boolean> | null;
  initialPresetId?: string | null;
  onCommit: (patch: AuditRolePresetCommitPatch) => void;
}

export default function AuditRoleManagerDialog({
  open,
  onClose,
  rawPresets,
  lang,
  availability,
  initialPresetId,
  onCommit,
}: AuditRoleManagerDialogProps): JSX.Element {
  const t = useT();
  const engineOrder = useEngineOrder();
  const bindingEngineId = useId();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [bindingExpanded, setBindingExpanded] = useState(false);

  const ctrl = useRaceAuditRolePresetController({
    rawPresets,
    lang,
    onCommit,
  });

  const watchedEngines = useMemo(
    () => (ctrl.draft.defaultEngine ? [ctrl.draft.defaultEngine] : []),
    [ctrl.draft.defaultEngine],
  );
  const { effectiveModelOptions, resolveTarget } = useEngineRoleSelection({
    enabled: open,
    engines: watchedEngines,
  });

  const deleteConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: 'two-step-3s',
    resetKey: ctrl.draft.id,
    disabled: ctrl.draft.builtin,
    onConfirm: () => {
      ctrl.deleteCustom(ctrl.draft.id);
    },
  });

  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      ctrl.resetAll(initialPresetId ?? undefined);
      setBindingExpanded(false);
    } else if (!open && prevOpenRef.current) {
      ctrl.flushPending();
    }
    prevOpenRef.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPresetId]);

  const handleClose = (): void => {
    ctrl.flushPending();
    onClose();
  };

  useEffect(() => {
    setBindingExpanded(Boolean(ctrl.draft.defaultEngine));
  }, [ctrl.draft.id, ctrl.draft.defaultEngine]);

  const builtinPresets = ctrl.presets.filter((p) => p.builtin);
  const customPresets = ctrl.presets.filter((p) => !p.builtin);

  const boundEngine = ctrl.draft.defaultEngine;
  const resolvedBound = boundEngine
    ? resolveTarget(boundEngine, {
        modelId: ctrl.draft.defaultModelId,
        effort: ctrl.draft.defaultEffort,
      })
    : undefined;
  const modelItems = boundEngine
    ? [...effectiveModelOptions(boundEngine, { current: resolvedBound?.effectiveModelId })]
    : [];
  const effortOpts = resolvedBound?.efforts ?? [];

  const handleEngineChange = (value: string): void => {
    if (!value) {
      ctrl.patchDraft({ defaultEngine: undefined, defaultModelId: '', defaultEffort: '' });
      setBindingExpanded(false);
      return;
    }
    const nextEngine = value as EngineId;
    const sameEngine = nextEngine === ctrl.draft.defaultEngine;
    ctrl.patchDraft({
      defaultEngine: nextEngine,
      defaultModelId: sameEngine ? ctrl.draft.defaultModelId : '',
      defaultEffort: sameEngine ? ctrl.draft.defaultEffort : '',
    });
    setBindingExpanded(true);
  };

  const renderEngineOptionIcon = (value: string): JSX.Element | null =>
    value ? <EngineIcon engine={value as EngineId} size={13} /> : null;

  const renderItem = (p: (typeof ctrl.presets)[number]): JSX.Element => {
    const active = ctrl.selectedId === p.id;
    const incomplete = !isAuditRolePresetComplete(p);
    return (
      <button
        key={p.id}
        type="button"
        data-audit-preset-item={p.id}
        onClick={() => ctrl.selectPreset(p.id)}
        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition ${
          active ? 'bg-bg-hover/90 font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover/55 hover:text-ink'
        }`}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
          {p.defaultEngine ? <EngineIcon engine={p.defaultEngine} size={13} /> : <Shield size={12} strokeWidth={1.7} />}
        </span>
        <span className={`min-w-0 flex-1 truncate ${p.name.trim() ? '' : 'text-ink-faint'}`}>
          {p.name.trim() || t('raceAuditRoleUnnamed')}
        </span>
        {incomplete && (
          <span
            data-audit-preset-incomplete=""
            className="shrink-0 whitespace-nowrap rounded-full bg-warn/10 px-1.5 py-0.5 text-[10px] font-medium text-warn"
          >
            {t('raceAuditRoleIncompleteBadge')}
          </span>
        )}
      </button>
    );
  };

  return (
    <DialogFrame
      open={open}
      onClose={handleClose}
      mode="window"
      z="z-[55]"
      source="race.auditRoleManager"
      ariaLabel={t('raceAuditRoleManagerTitle')}
      className="flex h-[min(640px,84vh)] w-[780px] max-w-[94vw] flex-col overflow-hidden rounded-[22px] border border-line bg-bg shadow-2xl"
    >
      <DialogHeader scrollDivider className="justify-between gap-2 px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13.5px] font-semibold text-ink">{t('raceAuditRoleManagerTitle')}</span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-faint">
            {t('raceAuditRoleCustomCount', { n: ctrl.customCount, max: ctrl.maxCustom })}
          </span>
        </div>
        <IconButton
          bare
          label={t('close')}
          onClick={handleClose}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <X size={15} />
        </IconButton>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧预设列表（定宽 20px 首槽全员共轴，组头替代重复徽标） */}
        <div className="flex w-[224px] shrink-0 flex-col border-r border-line/50 bg-bg-panel/35">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 py-3">
            <div className="space-y-0.5">
              <div className="px-2 pb-1 text-[10.5px] font-semibold tracking-wide text-ink-faint">
                {t('raceAuditRoleGroupBuiltin', { n: builtinPresets.length })}
              </div>
              {builtinPresets.map(renderItem)}
            </div>
            {customPresets.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2 pb-1 text-[10.5px] font-semibold tracking-wide text-ink-faint">
                  {t('raceAuditRoleGroupCustom', { n: customPresets.length })}
                </div>
                {customPresets.map(renderItem)}
              </div>
            )}
          </div>
          <div className="shrink-0 px-2.5 pb-3 pt-1">
            <Tip content={ctrl.canCreate ? undefined : t('raceAuditRoleCustomLimit', { max: ctrl.maxCustom })}>
              <button
                type="button"
                disabled={!ctrl.canCreate}
                onClick={() => ctrl.startCreate()}
                data-audit-preset-create=""
                className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-bg-hover/55 text-[11.5px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
              >
                <Plus size={12} />
                <span>{t('raceAuditRoleNewCustom')}</span>
              </button>
            </Tip>
          </div>
        </div>

        {/* 右侧文档画布：无框大标题 + 无框副标题 + 纯净提示词编辑区 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-7 pb-4 pt-6">
          <div className="flex items-start justify-between gap-3">
            <input
              type="text"
              maxLength={MAX_AUDIT_ROLE_NAME_CHARS}
              value={ctrl.draft.name}
              aria-label={t('raceAuditRoleNameLabel')}
              onChange={(e) => ctrl.patchDraft({ name: e.target.value })}
              placeholder={t('raceAuditRoleNamePlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[20px] font-semibold tracking-tight text-ink outline-none placeholder:text-ink-faint/60"
            />
            <div className="flex shrink-0 items-center gap-1 pt-1">
              {ctrl.draft.builtin && (
                <Tip content={t('raceAuditRoleResetDefaultHint')}>
                  <button
                    type="button"
                    disabled={!ctrl.selectedPreset?.hasCopyOverride}
                    onClick={() => ctrl.resetCopy(ctrl.draft.id)}
                    data-audit-preset-reset=""
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-35"
                  >
                    <RotateCcw size={11} />
                    <span>{t('raceAuditRoleResetDefault')}</span>
                  </button>
                </Tip>
              )}
              {!ctrl.draft.builtin && (
                <button
                  type="button"
                  onClick={() => deleteConfirm.trigger()}
                  data-audit-preset-delete=""
                  className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] transition ${
                    deleteConfirm.armed
                      ? 'bg-err/12 font-medium text-err'
                      : 'text-ink-faint hover:bg-bg-hover hover:text-err'
                  }`}
                >
                  <Trash2 size={11} />
                  <span>{deleteConfirm.armed ? t('raceAuditRoleDeleteArmed') : t('raceAuditRoleDelete')}</span>
                </button>
              )}
            </div>
          </div>

          <input
            type="text"
            maxLength={MAX_AUDIT_ROLE_DESC_CHARS}
            value={ctrl.draft.description}
            aria-label={t('raceAuditRoleDescLabel')}
            onChange={(e) => ctrl.patchDraft({ description: e.target.value })}
            placeholder={t('raceAuditRoleDescPlaceholder')}
            className="mt-1.5 w-full bg-transparent text-[12.5px] text-ink-soft outline-none placeholder:text-ink-faint/70"
          />

          <div className="my-4 h-px bg-line/50" />

          {!ctrl.activeDraftComplete && (
            <div
              data-audit-preset-incomplete-hint=""
              className="mb-3 shrink-0 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] leading-relaxed text-warn"
            >
              {t('raceAuditRoleIncompleteHint')}
            </div>
          )}

          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex items-center justify-between gap-2 text-[11px] text-ink-faint">
              <span>{t('raceAuditRolePromptLabel')}</span>
              <div className="flex items-center gap-2">
                <PromptTextInsertButton
                  value={ctrl.draft.focusPrompt}
                  targetRef={promptRef}
                  onChange={(focusPrompt) => ctrl.patchDraft({ focusPrompt })}
                  allowManage={false}
                />
                <span className="font-mono text-[10.5px] tabular-nums">
                  {ctrl.draft.focusPrompt.length}/{MAX_AUDIT_ROLE_PROMPT_CHARS}
                </span>
              </div>
            </div>
            <textarea
              ref={promptRef}
              maxLength={MAX_AUDIT_ROLE_PROMPT_CHARS}
              value={ctrl.draft.focusPrompt}
              aria-label={t('raceAuditRolePromptLabel')}
              onChange={(e) => ctrl.patchDraft({ focusPrompt: e.target.value })}
              placeholder={t('raceAuditRolePromptPlaceholder')}
              className="no-scrollbar min-h-[160px] w-full flex-1 resize-none bg-transparent text-[13.5px] leading-[1.75] text-ink outline-none placeholder:text-ink-faint/70"
            />
          </div>

          {/* 默认模型绑定：未绑定时整行可点（点左侧标签/空白处/右侧胶囊均可直接选引擎），选定后原地展开模型与思考档 */}
          <div className={`mt-4 border-t border-line/50 ${!boundEngine && !bindingExpanded ? 'pt-2' : 'pt-3'}`}>
            {!boundEngine && !bindingExpanded ? (
              <div
                data-audit-preset-binding-row=""
                className="group -mx-2 flex items-center rounded-lg pr-2 transition hover:bg-bg-hover/55"
              >
                <label
                  htmlFor={bindingEngineId}
                  className="flex h-9 min-w-0 flex-1 cursor-pointer items-center pl-2 pr-3 text-[11.5px] text-ink-soft transition group-hover:text-ink"
                >
                  <span className="truncate">{t('raceAuditRoleModelBindingLabel')}</span>
                </label>
                <Select
                  id={bindingEngineId}
                  value=""
                  optionIcon={renderEngineOptionIcon}
                  onChange={handleEngineChange}
                  className="my-1 h-7 shrink-0 rounded-lg bg-bg-hover/65 px-2.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink group-hover:bg-bg-hover group-hover:text-ink"
                >
                  <option value="">{t('raceAuditRoleModelUnset')}</option>
                  {engineOrder.map((eng) => (
                    <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                      {ENGINE_LABELS[eng]}
                      {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                    </option>
                  ))}
                </Select>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[11.5px] text-ink-soft">{t('raceAuditRoleModelBindingLabel')}</span>
                  <button
                    type="button"
                    onClick={() => {
                      ctrl.patchDraft({ defaultEngine: undefined, defaultModelId: '', defaultEffort: '' });
                      setBindingExpanded(false);
                    }}
                    className="text-[11px] text-ink-faint transition hover:text-ink"
                  >
                    {t('raceAuditRoleClearModel')}
                  </button>
                </div>
                <div className="mt-2 grid grid-cols-[minmax(160px,1.1fr)_minmax(0,1.4fr)_88px] gap-2">
                  <Select
                    value={boundEngine ?? ''}
                    optionIcon={renderEngineOptionIcon}
                    triggerContent={
                      boundEngine ? (
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <EngineIcon engine={boundEngine} size={13} className="shrink-0" />
                          <span className="truncate">{ENGINE_LABELS[boundEngine]}</span>
                        </span>
                      ) : undefined
                    }
                    onChange={handleEngineChange}
                    className="min-w-0 rounded-lg bg-bg-panel/70 px-2 py-1.5 text-[12px] text-ink-soft outline-none transition hover:bg-bg-hover"
                  >
                    <option value="">{t('raceAuditRoleModelUnset')}</option>
                    {engineOrder.map((eng) => (
                      <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                        {ENGINE_LABELS[eng]}
                        {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                      </option>
                    ))}
                  </Select>
                  <Select
                    value={resolvedBound?.effectiveModelId ?? ''}
                    onChange={(v) => ctrl.patchDraft({ defaultModelId: v })}
                    disabled={!boundEngine || modelItems.length === 0}
                    items={modelItems.length > 0 ? modelItems : [{ value: '', label: '—', disabled: true }]}
                    searchPlaceholder={t('ocSearchModel')}
                    emptyText={t('ocNoMatch')}
                    className="min-w-0 rounded-lg bg-bg-panel/70 px-2 py-1.5 font-mono text-[12px] text-ink outline-none transition hover:bg-bg-hover disabled:opacity-50"
                  />
                  <Select
                    value={resolvedBound?.effectiveEffort ?? ''}
                    onChange={(v) => ctrl.patchDraft({ defaultEffort: v })}
                    disabled={!boundEngine || effortOpts.length === 0}
                    className="min-w-0 rounded-lg bg-bg-panel/70 px-2 py-1.5 text-[12px] text-ink-soft outline-none transition hover:bg-bg-hover disabled:opacity-50"
                  >
                    {!boundEngine || effortOpts.length === 0 ? (
                      <option value="">—</option>
                    ) : (
                      effortOpts.map((ef) => (
                        <option key={ef} value={ef}>
                          {effortLabel(ef)}
                        </option>
                      ))
                    )}
                  </Select>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <DialogFooter scrollDivider className="justify-between gap-3 px-5 py-3">
        <span className="min-w-0 truncate text-[11px] text-ink-faint">{t('raceAuditRoleSaveHint')}</span>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={handleClose}
            className="rounded-xl px-3.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('close')}
          </button>
        </div>
      </DialogFooter>
    </DialogFrame>
  );
}
