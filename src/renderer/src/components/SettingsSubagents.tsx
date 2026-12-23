import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pencil, Plus, RotateCcw, Settings2, X } from 'lucide-react';

import { ENGINE_LABELS, type CodexCatalogModel, type EngineConfigsSnapshot, type EngineId, type KimiCatalogModel, type KimiConfigModel, type OmpCatalog, type OpencodeCatalog, type SubagentRole } from '@shared/types';
import { engineSubagentModelCatalog, type SubagentModelCatalogKind } from '@shared/engines';
import type { CodexProviderCatalog } from '@shared/codexProvider';
import { isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import {
  BUILTIN_SUBAGENT_ROLES,
  builtinAgentSwitchKey,
  engineBuiltinAgents,
  localizedBuiltinRoleDescription,
  mergedSubagentRoles,
  restoreClaudeSubagentPresets,
} from '@shared/subagentPresets';
import {
  buildEffectiveModelOptions,
  formatSelectedModelLabel,
  hiddenModelSlugs,
  summarizeModelProviders,
  type ModelOption,
} from '@shared/modelCatalog';
import { useChatStore } from '../store/chatStore';
import { useCodexProviderCatalogs, useKimiRuntimeCatalog } from '../hooks/useEngineCatalogs';
import OverlaySurface from './OverlaySurface';
import { Tip } from './Tip';
import { SettingInfoTip } from './SettingRow';
import { useLayerTransition } from '../layers/useLayerTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { useLang, useT, subagentInheritLabel } from '../i18n';
import {
  createEngineModelGroupResolver,
  engineSharesOmpRuntimeCatalog,
  enumerateRawEngineModelOptions,
  modelDisplayLabel,
} from '@shared/engineModelCatalog';
import { Select } from './Select';
import { EngineBuiltinAgentsBlock } from './EngineBuiltinAgentsBlock';

/** 子代理角色模型选项 = 可见模型（隐藏项剔除）+ **当前项保留**（保留原导出供单测兼容）。 */
export function subagentModelOptions(
  base: readonly string[],
  hidden: readonly string[],
  current: string,
): string[] {
  return buildEffectiveModelOptions({
    fullOptions: base.map((value) => ({ value, label: value })),
    hidden,
    current,
    sentinel: { value: 'inherit', label: 'inherit' },
  }).map((o) => o.value);
}

interface SubagentLabelCtx {
  codexCatalog: CodexCatalogModel[] | null | undefined;
  ocCatalog: OpencodeCatalog | null | undefined;
  ompCatalog: OmpCatalog | null | undefined;
  claudeLabels: Record<string, string> | null | undefined;
  lang: 'zh' | 'en';
}

/** 统一经 `@shared/engineModelCatalog` 构造子代理完整（未过滤）候选选项，保留 `isValidSubagentModel` 合法槽位过滤。 */
function buildSubagentEffectiveOptions(
  engine: EngineId,
  ctx: SubagentLabelCtx & {
    hidden: readonly string[];
    current: string;
    inheritLabel: string;
    kimiCatalog?: readonly KimiCatalogModel[];
    codexProviderCatalogs?: readonly CodexProviderCatalog[];
    kimiProviders?: readonly { id: string; models: readonly KimiConfigModel[] }[];
  },
): ModelOption[] {
  const raw = enumerateRawEngineModelOptions(engine, {
    snap: {
      claude: { modelLabels: ctx.claudeLabels ?? undefined },
      codex: { catalogModels: ctx.codexCatalog ?? [] },
      kimi: { providers: ctx.kimiProviders ?? [] },
    } as EngineConfigsSnapshot,
    ocCatalog: ctx.ocCatalog ?? null,
    ompCatalog: ctx.ompCatalog ?? null,
    dshCatalog: null,
    piModels: [],
    antigravityModels: [],
    kimiCatalog: ctx.kimiCatalog,
    codexProviderCatalogs: ctx.codexProviderCatalogs,
    settings: undefined,
    lang: ctx.lang,
  }).filter((o) => o.value !== 'inherit' && isValidSubagentModel(engine, o.value));
  const codexCatalogForLabels = ctx.codexCatalog || ctx.codexProviderCatalogs?.length
    ? [...(ctx.codexCatalog ?? []), ...(ctx.codexProviderCatalogs ?? []).flatMap((c) => c.models)]
    : undefined;
  const groupOf = createEngineModelGroupResolver({
    engine,
    ompCatalog: ctx.ompCatalog ?? null,
    opencodeCatalog: ctx.ocCatalog ?? null,
    kimiCatalog: ctx.kimiCatalog,
    kimiProviders: ctx.kimiProviders,
  });
  return buildEffectiveModelOptions({
    fullOptions: raw,
    hidden: ctx.hidden,
    current: ctx.current,
    sentinel: { value: 'inherit', label: ctx.inheritLabel },
    makeGhost: (value) => {
      const { group, groupLabel } = groupOf(value);
      return {
        value,
        label: modelDisplayLabel(engine, value, {
          codexCatalog: codexCatalogForLabels,
          ompCatalog: ctx.ompCatalog,
          opencodeCatalog: ctx.ocCatalog,
          kimiCatalog: ctx.kimiCatalog ? [...ctx.kimiCatalog] : undefined,
          kimiModels: ctx.kimiProviders?.flatMap((p) => p.models),
          claudeLabels: ctx.claudeLabels,
          lang: ctx.lang,
        }),
        ...(group ? { group, groupLabel } : {}),
      };
    },
  });
}

/** 设置页「子代理角色」管理卡。当前仅 claude 实现逐角色下发。 */
export function SubagentRolesCard({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const lang = useLang();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const codexProviderCatalogs = useCodexProviderCatalogs();
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  useEffect(() => {
    const loaders: Partial<Record<SubagentModelCatalogKind, () => Promise<unknown>>> = {
      opencode: loadOpencodeCatalog,
      omp: loadOmpCatalog,
    };
    const catalogKind = engineSubagentModelCatalog(engine);
    if (catalogKind) void loaders[catalogKind]?.();
  }, [engine, loadOpencodeCatalog, loadOmpCatalog]);
  const roles = settings?.subagentRoles?.[engine] ?? [];
  const evidence = useChatStore((s) => s.subagentApplyEvidence?.[engine]);
  /** 该角色是否是某条已启用接管的来源（是则它不再单独注册，卡面改用原生名）。 */
  const takeoverNativeFor = (roleSlug: string): string | undefined => {
    const enabled = settings?.builtinAgentTakeovers ?? [];
    return engineBuiltinAgents(engine).find(
      (a) => a.takeover?.appRoleSlug === roleSlug && enabled.includes(builtinAgentSwitchKey(engine, a.id)),
    )?.id;
  };

  const [editing, setEditing] = useState<SubagentRole | null>(null);
  const [isNew, setIsNew] = useState(false);
  const lastEditingRef = useRef<SubagentRole | null>(null);
  const lastIsNewRef = useRef(false);
  if (editing) {
    lastEditingRef.current = editing;
    lastIsNewRef.current = isNew;
  }
  const activeEditorRole = editing ?? lastEditingRef.current;
  const activeEditorIsNew = editing ? isNew : lastIsNewRef.current;
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  /** 只提交被改引擎那一条：服务端按引擎增量合并（mergeSubagentRolesPatch）——
   *  整表 spread 回写会把另一端刚调好的其它引擎角色连根洗掉（跨端并发写回滚）。 */
  const patch = (next: SubagentRole[]): void => {
    void saveSettings({ subagentRoles: { [engine]: next } });
  };
  const remove = (slug: string): void => {
    patch(roles.filter((r) => r.slug !== slug));
    setConfirmDelete(null);
  };
  const builtins = engine ? (BUILTIN_SUBAGENT_ROLES[engine] ?? []) : [];
  if (builtins.length > 0) {
    return <BuiltinSubagentModelsCard engine={engine} />;
  }

  // 自定义角色编辑器（当前只有 claude 走到这里）：模型列表同样跟随展示黑名单；
  // 正在编辑的角色模型即使被隐藏也保留（否则 native select 会退到第一项）。
  // 三元链**必须内联在 modelOptions 属性窗口内**：engineParity 的
  // `fallback.settingsSubagents` 探针按「每个引擎名都在锚点 ±12 行」证明没有落到别家
  // 目录；提到独立 const 会让探针看不到引擎名（2026-10-17 实测 5 家全红）。
  const hidden = hiddenModelSlugs(settings, engine);

  return (
    <div data-settings-row data-settings-hint={t('subagentRoleSettingsHint')} className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-2 flex items-center gap-1.5">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('subagentRoleSettingsTitle')}</span>
        <SettingInfoTip content={t('subagentRoleSettingsHint')} />
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {t('subagentScopeEngineDefault')}
        </span>
      </div>
      <EngineBuiltinAgentsBlock engine={engine} />
      {/* 下发证据档：ack = 引擎回执（确认生效），assumed = 未回执/被拒（按投递处理）。
          没有档位就不渲染（未下发过 vs 引擎不支持回执，不编造）。 */}
      {evidence && (
        <p className="mb-3 flex items-center gap-1.5 text-[11px] leading-5 text-ink-faint">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${evidence === 'ack' ? 'bg-accent' : 'bg-warn'}`} />
          {t(evidence === 'ack' ? 'subagentEvidenceAck' : 'subagentEvidenceAssumed')}
        </p>
      )}
      {roles.length === 0 ? (
        <div className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[12px] text-ink-faint">
          {t('subagentRoleEmpty')}
          <div className="mt-2 flex justify-center gap-2">
            <button onClick={() => { setIsNew(true); setEditing(emptyRole()); }} className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-accent transition hover:bg-bg-hover">
              <Plus size={13} /> {t('subagentRoleAdd')}
            </button>
            <button onClick={() => patch(restoreClaudeSubagentPresets(roles, lang))} className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
              <RotateCcw size={13} /> {t('subagentRoleRestore')}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          {roles.map((r) => (
            <div
              key={r.slug}
              onClick={() => {
                setIsNew(false);
                setEditing(r);
              }}
              onMouseLeave={() => {
                if (confirmDelete === r.slug) setConfirmDelete(null);
              }}
              className="group flex cursor-pointer items-center gap-2.5 rounded-lg border border-line/70 bg-bg-input/40 px-3 py-2 transition hover:border-line hover:bg-bg-hover/60"
            >
              <span className="w-5 shrink-0 text-center text-[14px]">{r.icon ?? '·'}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="truncate text-ui font-medium text-ink transition-colors group-hover:text-ink">{r.displayName}</span>
                  <span className="font-mono text-[10px] text-ink-faint">{r.slug}</span>
                  {takeoverNativeFor(r.slug) && (
                    <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                      {t('subagentRoleTakenOver', { agent: takeoverNativeFor(r.slug) ?? '' })}
                    </span>
                  )}
                </div>
                <div className="truncate text-[10.5px] text-ink-faint">{r.description}</div>
              </div>
              <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                <span className="rounded bg-bg-hover/80 px-2 py-0.5 font-mono text-[10.5px] text-ink-soft">
                  {r.model === 'inherit'
                    ? subagentInheritLabel(t, engine, r.slug)
                    : (() => {
                        const opts = buildSubagentEffectiveOptions(engine, {
                          codexCatalog,
                          codexProviderCatalogs,
                          ocCatalog,
                          ompCatalog,
                          claudeLabels,
                          lang,
                          hidden,
                          current: r.model,
                          inheritLabel: subagentInheritLabel(t, engine, r.slug),
                        });
                        return formatSelectedModelLabel(opts, r.model, summarizeModelProviders(opts).isMultiProvider, r.model);
                      })()}
                </span>
                <Tip content={t('subagentRoleEdit')}>
                  <button
                    type="button"
                    onClick={() => {
                      setIsNew(false);
                      setEditing(r);
                    }}
                    aria-label={t('subagentRoleEdit')}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                  >
                    <Pencil size={13} />
                  </button>
                </Tip>
                {confirmDelete === r.slug ? (
                  <button
                    type="button"
                    onClick={() => remove(r.slug)}
                    className="rounded-md bg-err/15 px-2 py-1 text-[10px] font-medium text-err transition hover:bg-err/25 active:scale-95"
                  >
                    {t('subagentRoleConfirmDelete')}
                  </button>
                ) : (
                  <Tip content={t('remove')}>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(r.slug)}
                      aria-label={t('remove')}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint opacity-0 transition-opacity hover:bg-bg-hover hover:text-err active:scale-95 group-hover:opacity-100 focus-visible:opacity-100 pointer-events-none group-hover:pointer-events-auto focus-visible:pointer-events-auto"
                    >
                      <X size={13} />
                    </button>
                  </Tip>
                )}
              </div>
            </div>
          ))}
          <div className="flex items-center justify-between pt-1">
            <button onClick={() => { setIsNew(true); setEditing(emptyRole()); }} className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-accent transition hover:bg-bg-hover">
              <Plus size={13} /> {t('subagentRoleAdd')}
            </button>
            <button onClick={() => patch(restoreClaudeSubagentPresets(roles, lang))} className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
              <RotateCcw size={13} /> {t('subagentRoleRestore')}
            </button>
          </div>
        </div>
      )}
      {activeEditorRole && (
        <SubagentRoleEditor
          key={activeEditorRole.slug || 'new'}
          open={Boolean(editing)}
          role={activeEditorRole}
          isNew={activeEditorIsNew}
          roles={roles}
          engine={engine}
          hidden={hidden}
          onClose={() => setEditing(null)}
          onSave={(role) => {
            if (!editing) return;
            const next = isNew ? [...roles, role] : roles.map((r) => (r.slug === editing.slug ? role : r));
            patch(next);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

/** kimi KAP 统一子代理模型卡：全局作用域，force 与 models 互斥。
 *  `snap` 由设置页 `EnginePane` 传入（本页刚读到的引擎配置快照）。Kimi 候选合并
 *  config.toml 用户别名与 KAP 运行时目录；provider 来自 config 分组或 KAP 权威字段，
 *  config 别名展示语义优先，隐藏过滤与当前值保留走同一共享实现。 */
export function KimiSubagentCard({ snap }: { snap?: EngineConfigsSnapshot | null } = {}): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const kimiCatalog = useKimiRuntimeCatalog();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const applyPending = useChatStore((s) => s.subagentApply.kimi ?? 0);
  const applyDegraded = useChatStore((s) => s.subagentApplyDegraded.kimi);
  const cfg = settings?.kimiSubagentModel ?? { model: 'inherit', force: false };
  const modelChoices: ModelOption[] = buildSubagentEffectiveOptions('kimi', {
    codexCatalog: undefined,
    ocCatalog: undefined,
    ompCatalog: undefined,
    claudeLabels: undefined,
    lang,
    hidden: hiddenModelSlugs(settings, 'kimi'),
    current: cfg.model,
    inheritLabel: t('subagentFollowMain'),
    kimiCatalog,
    kimiProviders: snap?.kimi.providers?.length
      ? snap.kimi.providers
      : kimiModels.length
        ? [{ id: '', models: kimiModels }]
        : [],
  });
  const patch = (p: Partial<{ model: string; force: boolean }>): void => {
    void saveSettings({ kimiSubagentModel: { ...cfg, ...p } });
  };
  return (
    <div data-settings-row data-settings-hint={t('kimiSubagentCardHint')} className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-2.5 flex items-center gap-1.5">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('kimiSubagentCardTitle')}</span>
        <SettingInfoTip content={t('kimiSubagentCardHint')} />
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {t('subagentScopeEngine')}
        </span>
      </div>
      <div className="space-y-2.5">
        <label className="flex items-center gap-2">
          <span className="w-28 shrink-0 text-[12px] text-ink-soft">{t('subagentRoleModel')}</span>
          <Select
            value={cfg.model}
            onChange={(v) => patch({ model: v })}
            items={modelChoices}
            searchPlaceholder={t('ocSearchModel')}
            emptyText={t('ocNoMatch')}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none"
          />
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={cfg.model === 'inherit'} checked={cfg.model !== 'inherit' && cfg.force} onChange={(e) => patch({ force: e.target.checked })} />
          <span className="text-[12px] text-ink-soft">{t('kimiSubagentForce')}</span>
        </label>
        {/* 生效状态：还在跑的 kimi 会话会挡着 server 换代；外部实例接管则明确说未应用。 */}
        {applyPending > 0 && (
          <p className="flex items-center gap-1.5 text-[11px] leading-5 text-ink-faint">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
            {t('subagentApplyPending', { n: applyPending })}
          </p>
        )}
        {applyDegraded && (
          <p className="text-[10.5px] leading-4 text-warn">
            {t(applyDegraded === 'residual' ? 'subagentKimiResidualNotCleared' : 'subagentKimiExternalNotApplied')}
          </p>
        )}
      </div>
    </div>
  );
}


/** 内置角色卡：引擎已有这些角色，这里只设置每个内置角色的模型。 */
function BuiltinSubagentModelsCard({ engine }: { engine: EngineId }): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const codexProviderCatalogs = useCodexProviderCatalogs();
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const builtinHint = engineSharesOmpRuntimeCatalog(engine)
    ? `${t('builtinSubagentHint')} ${t('builtinSubagentOmpHint')}`
    : t('builtinSubagentHint');
  const hidden = hiddenModelSlugs(settings, engine);
  const stored = settings?.subagentRoles?.[engine] ?? [];
  const rows = mergedSubagentRoles(engine, stored);
  const subagentScope = subagentCapability(engine)?.scope;
  const applyPending = useChatStore((s) => s.subagentApply[engine] ?? 0);
  const setModel = (slug: string, model: string): void => {
    const builtinSlugs = new Set((BUILTIN_SUBAGENT_ROLES[engine] ?? []).map((r) => r.slug));
    const nextRows = rows
      .map((r) => (r.slug === slug ? { ...r, model } : r))
      .filter((r) => !builtinSlugs.has(r.slug) || r.model !== 'inherit');
    // 同上：只提交被改引擎 —— 整表回写会把手机端/另一窗口刚改的其它引擎角色回滚。
    void saveSettings({ subagentRoles: { [engine]: nextRows } });
  };
  return (
    <div
      data-settings-row
      data-settings-hint={builtinHint}
      className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3"
    >
      <div className="mb-2.5 flex items-center gap-1.5">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('subagentRoleSettingsTitle')}</span>
        <SettingInfoTip content={builtinHint} />
        {/* 作用域 chip：一眼区分「只影响本对话」与「影响整个引擎」。 */}
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {subagentScope === 'global' ? t('subagentScopeEngine') : t('subagentScopeEngineDefault')}
        </span>
      </div>
      {/* 引擎级作用域警示：仅 scope='global' 的引擎（opencode）渲染 —— codex/omp 是
          会话作用域，改动只影响本对话，文案不适用。 */}
      {subagentCapability(engine)?.scope === 'global' && (
        <p className="mb-3 text-[11px] leading-5 text-warn">
          {t('subagentGlobalScopeHint', { engine: ENGINE_LABELS[engine] })}
        </p>
      )}
      <div className="space-y-1.5">
        {rows.map((r) => (
          <div key={r.slug} className="flex items-center gap-2 rounded-lg border border-line/70 bg-bg-input/40 px-2.5 py-2">
            <span className="w-5 text-center text-[14px]">{r.icon ?? '·'}</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="truncate text-ui font-medium text-ink">{r.displayName}</span>
                <span className="font-mono text-[10px] text-ink-faint">{r.slug}</span>
              </div>
              <div className="truncate text-[10px] text-ink-faint">
                {localizedBuiltinRoleDescription(engine, r.slug, r.description, lang)}
              </div>
            </div>
            <Select
              value={r.model}
              onChange={(v) => setModel(r.slug, v)}
              items={buildSubagentEffectiveOptions(engine, {
                codexCatalog,
                codexProviderCatalogs,
                ocCatalog,
                ompCatalog,
                claudeLabels,
                lang,
                hidden,
                current: r.model,
                inheritLabel: subagentInheritLabel(t, engine, r.slug),
              })}
              searchPlaceholder={t('ocSearchModel')}
              emptyText={t('ocNoMatch')}
              className="shrink-0 rounded-lg border border-line bg-bg-input px-2 py-1 text-ui outline-none"
            />
          </div>
        ))}
      </div>
      {/* 生效状态一行：仅「还在跑、挂起后才生效」时出现（空闲改动即已生效，
          无需告知）。给的是「要等什么」，不是状态机，也没有手动重启按钮。 */}
      {applyPending > 0 && (
        <p className="mt-2.5 flex items-center gap-1.5 text-[11px] leading-5 text-ink-faint">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
          {t('subagentApplyPending', { n: applyPending })}
        </p>
      )}
    </div>
  );
}

function emptyRole(): SubagentRole {
  return { slug: '', displayName: '', icon: '', description: '', prompt: '', tools: [], model: 'inherit' };
}

function SubagentRoleEditor({ open, role, isNew, roles, engine, hidden, onClose, onSave }: {
  open: boolean;
  role: SubagentRole;
  isNew: boolean;
  roles: SubagentRole[];
  engine: EngineId;
  hidden: readonly string[];
  onClose: () => void;
  onSave: (role: SubagentRole) => void;
}): JSX.Element | null {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const codexProviderCatalogs = useCodexProviderCatalogs();
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const [draft, setDraft] = useState<SubagentRole>(role);
  const [error, setError] = useState('');
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  const prevOpenRef = useRef(false);
  useLayoutEffect(() => {
    if (open && !prevOpenRef.current) {
      setDraft(role);
      setError('');
    }
    prevOpenRef.current = open;
  }, [open, role]);
  const set = (p: Partial<SubagentRole>): void => setDraft((d) => ({ ...d, ...p }));
  const slugFromName = (name: string): string => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const submit = (): void => {
    if (!open) return;
    const roleNext: SubagentRole = { ...draft, slug: draft.slug.trim(), displayName: draft.displayName.trim(), description: draft.description.trim(), prompt: draft.prompt, tools: draft.tools?.filter(Boolean) };
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(roleNext.slug)) return setError(t('subagentRoleSlugError'));
    if (!isNew && roleNext.slug !== role.slug) {
      /* slug 可编辑：交给主进程消毒并不好，这里显式阻止改名以保持会话覆盖可追踪 */
      return setError(t('subagentRoleSlugRenameBlocked'));
    }
    if (roles.some((r) => r.slug === roleNext.slug && (isNew || r.slug !== role.slug))) return setError(t('subagentRoleDuplicate'));
    if (!roleNext.displayName || !roleNext.description || !roleNext.prompt.trim()) return setError(t('subagentRoleRequired'));
    if (!isValidSubagentModel(engine, roleNext.model)) return setError(t('subagentRoleModelError'));
    onSave(roleNext);
  };
  if (!mounted) return null;
  const editorItems = buildSubagentEffectiveOptions(engine, {
    codexCatalog,
    codexProviderCatalogs,
    ocCatalog,
    ompCatalog,
    claudeLabels,
    lang,
    hidden,
    current: draft.model,
    inheritLabel: subagentInheritLabel(t, engine, draft.slug),
  });
  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      airspaceKind="view"
      source="settings.subagentEdit"
      onEscape={onClose}
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div className={`max-h-[86vh] w-[520px] overflow-y-auto rounded-modal bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}>
        <div className="mb-3 flex items-center justify-between">
          <span className="text-[14px] font-semibold">{isNew ? t('subagentRoleAdd') : t('subagentRoleEdit')}</span>
          <button disabled={!open} onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"><X size={15} /></button>
        </div>
        <div className="space-y-2.5">
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">{t('subagentRoleDisplayName')}</span>
            <input value={draft.displayName} onChange={(e) => { const name = e.target.value; setDraft((d) => ({ ...d, displayName: name, ...(isNew ? { slug: slugFromName(name) } : {}) })); }} className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">slug</span>
            <input value={draft.slug} onChange={(e) => set({ slug: e.target.value })} className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">{t('subagentRoleIcon')}</span>
            <input value={draft.icon ?? ''} onChange={(e) => set({ icon: e.target.value })} className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">{t('subagentRoleDescription')}</span>
            <textarea value={draft.description} onChange={(e) => set({ description: e.target.value })} rows={2} className="w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">{t('subagentRolePrompt')}</span>
            <textarea value={draft.prompt} onChange={(e) => set({ prompt: e.target.value })} rows={6} className="w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] outline-none" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">{t('subagentRoleTools')}</span>
            <input value={(draft.tools ?? []).join(', ')} onChange={(e) => set({ tools: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} placeholder="Read, Grep, Glob" className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] outline-none" />
            <span className="mt-1 block text-[10px] text-ink-faint">{t('subagentRoleToolsHint')}</span>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-ink-soft">{t('subagentRoleModel')}</span>
            <Select
              value={draft.model}
              onChange={(v) => set({ model: v })}
              items={editorItems}
              searchPlaceholder={t('ocSearchModel')}
              emptyText={t('ocNoMatch')}
              className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none"
            />
          </label>
          {error && <p className="text-[11px] text-err">{error}</p>}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button disabled={!open} onClick={onClose} className="rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-40">{t('cancel')}</button>
          <button disabled={!open} onClick={submit} className="rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40">{t('save')}</button>
        </div>
      </div>
    </OverlaySurface>
  );
}
