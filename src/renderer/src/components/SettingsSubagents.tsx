import { useEffect, useState } from 'react';
import { Pencil, Plus, RotateCcw, Settings2, X } from 'lucide-react';

import { ENGINE_LABELS, type CodexCatalogModel, type EngineConfigsSnapshot, type EngineId, type OmpCatalog, type OpencodeCatalog, type SubagentRole } from '@shared/types';
import { engineSubagentModelCatalog, type SubagentModelCatalogKind } from '@shared/engines';
import { CLAUDE_SUBAGENT_MODEL_SLUGS, isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import { BUILTIN_SUBAGENT_ROLES, builtinAgentSwitchKey, engineBuiltinAgents, mergedSubagentRoles, restoreClaudeSubagentPresets } from '@shared/subagentPresets';
import { hiddenModelSlugs, modelProviderLabel, withCurrent, type ModelOption } from '@shared/modelCatalog';
import { useChatStore } from '../store/chatStore';
import { useEscClose } from '../hooks/useEscClose';
import { Tip } from './Tip';
import { SettingInfoTip } from './SettingRow';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { useT, subagentInheritLabel } from '../i18n';
import { enumerateEngineModelOptions, modelDisplayLabel } from '@shared/engineModelCatalog';
import { Select } from './Select';

/** 子代理角色模型选项 = 可见模型（隐藏项剔除）+ **当前项保留**。
 *  当前项即使被隐藏也由共享 `withCurrent` 补回（哨兵 `inherit` 之后）：`Select` 的
 *  「选中项不在候选里」会原样显示 value，但用户在下拉里找不到它、无法改回；
 *  与模型选择器「当前模型恒保留」同口径。纯函数，便于直接钉「过滤 + 保留」两条规则。 */
const SUBAGENT_ROLE_SLUGS_BY_CATALOG: Record<
  SubagentModelCatalogKind,
  (c: {
    claudeLabels: Record<string, string>;
    ocCatalog: OpencodeCatalog | null | undefined;
    codexCatalog: readonly CodexCatalogModel[] | undefined;
    ompCatalog: OmpCatalog | null | undefined;
  }) => string[]
> = {
  claude: ({ claudeLabels }) => ['inherit', ...CLAUDE_SUBAGENT_MODEL_SLUGS, ...(claudeLabels.custom ? ['custom'] : [])],
  opencode: ({ ocCatalog }) => ['inherit', ...(ocCatalog?.models ?? []).map((m) => m.slug)],
  codex: ({ codexCatalog }) => ['inherit', ...(codexCatalog ?? []).map((m) => m.slug)],
  omp: ({ ompCatalog }) => ['inherit', ...(ompCatalog?.models ?? []).map((m) => m.slug)],
};

export function subagentModelOptions(
  base: readonly string[],
  hidden: readonly string[],
  current: string,
): string[] {
  const blocked = new Set(hidden);
  const visible = base.filter((m) => !blocked.has(m));
  return withCurrent(
    visible.map((value) => ({ value, label: value })),
    current,
    (value) => ({ value, label: value }),
    'inherit',
  ).map((o) => o.value);
}

interface SubagentLabelCtx {
  codexCatalog: CodexCatalogModel[] | null | undefined;
  ocCatalog: OpencodeCatalog | null | undefined;
  ompCatalog: OmpCatalog | null | undefined;
  claudeLabels: Record<string, string> | null | undefined;
  lang: 'zh' | 'en';
}

const SUBAGENT_MODEL_ITEMS: Partial<
  Record<EngineId, (value: string, label: string, ctx: SubagentLabelCtx) => ModelOption>
> = {
  opencode: (value, label, ctx) => {
    const entry = ctx.ocCatalog?.models.find((m) => m.slug === value);
    return entry ? { value, label, group: entry.providerID, groupLabel: entry.providerName } : { value, label };
  },
  omp: (value, label, ctx) => {
    const entry = ctx.ompCatalog?.models.find((m) => m.slug === value);
    return entry?.provider
      ? { value, label, group: entry.provider, groupLabel: modelProviderLabel(entry.provider) }
      : { value, label };
  },
};

const SUBAGENT_BUILTIN_MODEL_SOURCES: Partial<
  Record<
    EngineId,
    (c: {
      claudeLabels: Record<string, string>;
      ocCatalog: OpencodeCatalog | null | undefined;
      codexCatalog: CodexCatalogModel[] | null | undefined;
      ompCatalog: OmpCatalog | null | undefined;
    }) => string[]
  >
> = {
  claude: (c) => ['inherit', ...CLAUDE_SUBAGENT_MODEL_SLUGS, ...(c.claudeLabels.custom ? ['custom'] : [])],
  opencode: (c) => ['inherit', ...(c.ocCatalog?.models ?? []).map((m) => m.slug)],
  codex: (c) => ['inherit', ...(c.codexCatalog ?? []).map((m) => m.slug)],
  omp: (c) => ['inherit', ...(c.ompCatalog?.models ?? []).map((m) => m.slug)],
};

const SUBAGENT_BUILTIN_HAS_OMP_HINT: Partial<Record<EngineId, boolean>> = { omp: true };

/** 子代理模型选择项：短名 + provider 分组（omp/opencode 目录自带 provider）。 */
function subagentModelItem(engine: EngineId, value: string, ctx: SubagentLabelCtx): ModelOption {
  const label = modelDisplayLabel(engine, value, {
    codexCatalog: ctx.codexCatalog ?? undefined,
    ompCatalog: ctx.ompCatalog,
    opencodeCatalog: ctx.ocCatalog,
    claudeLabels: ctx.claudeLabels,
    lang: ctx.lang,
  });
  return SUBAGENT_MODEL_ITEMS[engine]?.(value, label, ctx) ?? { value, label };
}

/** 设置页「子代理角色」管理卡。当前仅 claude 实现逐角色下发。 */
export function SubagentRolesCard({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  useEffect(() => {
    const loaders: Partial<Record<EngineId, () => Promise<unknown>>> = {
      opencode: loadOpencodeCatalog,
      omp: loadOmpCatalog,
    };
    void loaders[engine]?.();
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
            <button onClick={() => patch(restoreClaudeSubagentPresets(roles))} className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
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
                  {r.model === 'inherit' ? subagentInheritLabel(t, engine, r.slug) : r.model}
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
            <button onClick={() => patch(restoreClaudeSubagentPresets(roles))} className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
              <RotateCcw size={13} /> {t('subagentRoleRestore')}
            </button>
          </div>
        </div>
      )}
      {editing && (
        <SubagentRoleEditor
          key={editing.slug || 'new'}
          role={editing}
          isNew={isNew}
          roles={roles}
          engine={engine}
          // 尾支 `['inherit']` 是**不可达兜底**：本卡只由 SettingsView 对
          // claude/opencode/codex/omp 渲染（kimi 走 KimiSubagentCard，dsh 无此卡），
          // 故它不会被别的引擎走到。新引擎若接入本卡，**必须显式具名**加一支 ——
          // 落尾支等于「只给跟随主模型」（门禁的 fallback.settingsSubagents 面盯这条）。
          modelOptions={subagentModelOptions(
            (() => {
              const catalogKind = engineSubagentModelCatalog(engine);
              return catalogKind
                ? SUBAGENT_ROLE_SLUGS_BY_CATALOG[catalogKind]({ claudeLabels, ocCatalog, codexCatalog, ompCatalog })
                : ['inherit'];
            })(),
            hidden,
            editing?.model ?? 'inherit',
          )}
          onClose={() => setEditing(null)}
          onSave={(role) => {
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
 *  `snap` 由设置页 `EnginePane` 传入（本页刚读到的引擎配置快照）—— kimi 的模型 id 是
 *  config.toml 的用户别名（可无 `/`，如 `GLM 5.3`），provider 只能来自 `[providers.<id>]`
 *  分组；没有快照就只能平铺别名（与对话内模型列表分叉，2026-10-28 用户实测报告）。 */
export function KimiSubagentCard({ snap }: { snap?: EngineConfigsSnapshot | null } = {}): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const applyPending = useChatStore((s) => s.subagentApply.kimi ?? 0);
  const applyDegraded = useChatStore((s) => s.subagentApplyDegraded.kimi);
  const cfg = settings?.kimiSubagentModel ?? { model: 'inherit', force: false };
  /** 条目派生走与赛马/引擎默认模型**同一份** `enumerateEngineModelOptions`（短名 + provider
   *  组头 + 隐藏过滤），不在本卡另写一份分组。快照未就绪（冷启动/读失败）时回落 store 的
   *  别名表 —— 与旧行为一致（只有别名，无组头），不至于把候选列表清空。 */
  const grouped = enumerateEngineModelOptions('kimi', {
    snap: snap ?? null,
    ocCatalog: null,
    ompCatalog: null,
    dshCatalog: null,
    piModels: [],
    antigravityModels: [],
    qoderModels: [],
    settings,
    lang,
  });
  const modelChoices: ModelOption[] = grouped.length
    ? grouped
    : kimiModels.map((m) => ({ value: m.alias, label: m.alias }));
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
          {/* 已存值必须**恒在候选项里**：目录为空/未加载完（引擎目录读失败、配置还没拉回来）
              时，受控值匹配不到任何行会静默显示成第一项，于是界面画出「引擎默认」而磁盘上
              其实存着具体模型 —— 用户读成「点了没反应，还是引擎默认」。共享 `withCurrent`
              负责把幽灵值补在哨兵之后。 */}
          <Select
            value={cfg.model}
            onChange={(v) => patch({ model: v })}
            items={withCurrent(
              [{ value: 'inherit', label: t('subagentFollowMain') }, ...modelChoices],
              cfg.model,
              (value) => ({ value, label: value }),
              'inherit',
            )}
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

/** 引擎编译期内置代理（��读展示）：模型解析被 CLI 硬编码（claude 内置 Explore
 *  实测固定落 opus 别名槽位，Plan 真跟随主模型），本应用既不注册也不覆盖 ——
 *  但必须如实说出来，否则设置页的「跟随主模型」与引擎实际行为相反即是静默谎言。
 *  可改写的引擎开关（escapeEnv）只提示不代写：那是引擎自己的配置面。 */
function EngineBuiltinAgentsBlock({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const agents = engineBuiltinAgents(engine);
  if (agents.length === 0) return null;
  const switches = settings?.builtinAgentSwitches ?? [];
  const takeovers = settings?.builtinAgentTakeovers ?? [];
  const storedRoles = settings?.subagentRoles?.[engine] ?? [];

  const escapeEnvs = agents.map((a) => a.escapeEnv?.name).filter((v): v is string => !!v);
  /** 开关写入（整体覆盖集合）：空集合会被 sanitize 收敛回 undefined = 不注入任何变量。 */
  /** 同名接管写入：只对台账登记了 takeover 的条目开放；来源角色缺失时 UI 禁用。 */
  const toggleTakeover = (key: string, on: boolean): void => {
    const next = on ? [...new Set([...takeovers, key])] : takeovers.filter((v) => v !== key);
    void saveSettings({ builtinAgentTakeovers: next });
  };
  const hasTakeover = agents.some((a) => !!a.takeover);
  const toggleSwitch = (key: string, on: boolean): void => {
    const next = on ? [...new Set([...switches, key])] : switches.filter((v) => v !== key);
    void saveSettings({ builtinAgentSwitches: next });
  };
  return (
    <div className="mb-3 rounded-lg border border-line/70 bg-bg-input/40 px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-[11.5px] font-medium text-ink-soft">{t('engineBuiltinAgentsTitle')}</span>
        <span className="ml-auto shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">{t('engineBuiltinAgentsReadonly')}</span>
      </div>
      <div className="space-y-1">
        {agents.map((a) => (
          <div key={a.id}>
            <div className="flex items-baseline gap-2 text-[11px] leading-5">
              <span className="shrink-0">{a.icon}</span>
              <span className="shrink-0 font-mono text-ink-soft">{a.id}</span>
              <Tip content={a.description}>
                <span className="min-w-0 flex-1 truncate text-ink-faint">{a.description}</span>
              </Tip>
              <span className="shrink-0 text-ink-soft">
                {a.modelPolicy.kind === 'inherit'
                  ? t('engineBuiltinAgentInherit')
                  : t('engineBuiltinAgentAliasCap', {
                      alias: a.modelPolicy.alias,
                      actual: claudeLabels[a.modelPolicy.alias] ?? a.modelPolicy.alias,
                    })}
              </span>
            </div>
            {/* 引擎侧开关（受控 env 注入）：本应用唯一能改写内置策略的口子 —— 值只做
                选择，环境变量名取自台账，用户值不可能携带任意 env 名（防注入）。 */}
            {a.escapeEnv && (
              <label className="mt-0.5 flex items-start gap-1.5 pl-5 text-[10.5px] leading-4 text-ink-faint">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={switches.includes(builtinAgentSwitchKey(engine, a.id))}
                  onChange={(e) => toggleSwitch(builtinAgentSwitchKey(engine, a.id), e.target.checked)}
                />
                <span className="min-w-0">{t('engineBuiltinAgentEscapeToggle', { env: a.escapeEnv.name })}</span>
              </label>
            )}
            {/* 同名接管：把来源角色的定义与模型顶到原生 agent 名上注册（默认关闭）。
                来源角色缺失时禁用并点名缺谁 —— 不猜、不造定义。 */}
            {a.takeover && (() => {
              const roleSlug = a.takeover.appRoleSlug;
              const roleReady = storedRoles.some((r) => r.slug === roleSlug);
              // 文案用角色显示名（用户看到的是「深度探索」）；角色缺失时回落 slug 并点名缺谁。
              const roleName = storedRoles.find((r) => r.slug === roleSlug)?.displayName ?? roleSlug;
              const on = takeovers.includes(builtinAgentSwitchKey(engine, a.id));
              return (
                <div className="mt-0.5 pl-5 text-[10.5px] leading-4 text-ink-faint">
                  <label className="flex items-start gap-1.5">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      disabled={!roleReady && !on}
                      checked={on}
                      onChange={(e) => toggleTakeover(builtinAgentSwitchKey(engine, a.id), e.target.checked)}
                    />
                    <span className="min-w-0">{t('engineBuiltinAgentTakeoverToggle', { agent: a.id, role: roleName })}</span>
                  </label>
                  {!roleReady && <p className="pl-5 text-warn">{t('engineBuiltinAgentTakeoverNeedsRole', { role: roleName })}</p>}
                </div>
              );
            })()}
          </div>
        ))}
      </div>
      {hasTakeover && <p className="mt-1 text-[10.5px] leading-4 text-ink-faint">{t('engineBuiltinAgentTakeoverHint')}</p>}
      {escapeEnvs.length > 0 && (
        <p className="mt-1.5 text-[10.5px] leading-4 text-ink-faint">{t('engineBuiltinAgentsHint', { env: escapeEnvs.join(' / ') })}</p>
      )}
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
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const modelOptions = (SUBAGENT_BUILTIN_MODEL_SOURCES[engine] ?? SUBAGENT_BUILTIN_MODEL_SOURCES.omp!)({
    claudeLabels,
    ocCatalog,
    codexCatalog,
    ompCatalog,
  });
  const builtinHint = SUBAGENT_BUILTIN_HAS_OMP_HINT[engine]
    ? `${t('builtinSubagentHint')} ${t('builtinSubagentOmpHint')}`
    : t('builtinSubagentHint');
  const hidden = hiddenModelSlugs(settings, engine);
  /** 选项 = 可见模型；**当前角色的模型即使被隐藏也保留**（否则 native select 会
   *  退到第一项 = 静默改模型；与模型选择器「当前模型恒保留」同口径）。 */
  const optionsFor = (current: string): string[] => subagentModelOptions(modelOptions, hidden, current);
  const stored = settings?.subagentRoles?.[engine] ?? [];
  const rows = mergedSubagentRoles(engine, stored);
  const subagentScope = subagentCapability(engine)?.scope;
  const applyPending = useChatStore((s) => s.subagentApply[engine] ?? 0);
  const setModel = (slug: string, model: string): void => {
    const nextRows = rows.map((r) => (r.slug === slug ? { ...r, model } : r)).filter((r) => r.model !== 'inherit');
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
              <div className="truncate text-[10px] text-ink-faint">{r.description}</div>
            </div>
            <Select
              value={r.model}
              onChange={(v) => setModel(r.slug, v)}
              items={optionsFor(r.model).map((m) =>
                m === 'inherit'
                  ? { value: m, label: subagentInheritLabel(t, engine, r.slug) }
                  : subagentModelItem(engine, m, { codexCatalog, ocCatalog, ompCatalog, claudeLabels, lang }),
              )}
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

function SubagentRoleEditor({ role, isNew, roles, engine, modelOptions, onClose, onSave }: {
  role: SubagentRole;
  isNew: boolean;
  roles: SubagentRole[];
  engine: EngineId;
  modelOptions: string[];
  onClose: () => void;
  onSave: (role: SubagentRole) => void;
}): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const [draft, setDraft] = useState<SubagentRole>(role);
  const [error, setError] = useState('');
  const { mounted, stage } = useOverlayTransition(true, MOTION_MODAL);
  useEscClose(true, onClose);
  useEffect(() => setDraft(role), [role]);
  const set = (p: Partial<SubagentRole>): void => setDraft((d) => ({ ...d, ...p }));
  const slugFromName = (name: string): string => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const submit = (): void => {
    const roleNext: SubagentRole = { ...draft, slug: draft.slug.trim(), displayName: draft.displayName.trim(), description: draft.description.trim(), prompt: draft.prompt, tools: draft.tools?.filter(Boolean) };
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(roleNext.slug)) return setError(t('subagentRoleSlugError'));
    if (!isNew && roleNext.slug !== role.slug) {
      /* slug 可编辑：交给主进程消毒并不好，这里显式阻止改名以保持会话覆盖可追踪 */
      return setError(t('subagentRoleSlugRenameBlocked'));
    }
    if (roles.some((r) => r.slug === roleNext.slug && r !== role)) return setError(t('subagentRoleDuplicate'));
    if (!roleNext.displayName || !roleNext.description || !roleNext.prompt.trim()) return setError(t('subagentRoleRequired'));
    if (!isValidSubagentModel(engine, roleNext.model)) return setError(t('subagentRoleModelError'));
    onSave(roleNext);
  };
  const models = modelOptions;
  if (!mounted) return <></>;
  return (
    <div data-airspace-safe="settings-view-overlay" className={`fixed inset-0 z-40 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
      <div className={`max-h-[86vh] w-[520px] overflow-y-auto rounded-modal bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}>
        <div className="mb-3 flex items-center justify-between">
          <span className="text-[14px] font-semibold">{isNew ? t('subagentRoleAdd') : t('subagentRoleEdit')}</span>
          <button onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"><X size={15} /></button>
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
              items={models.map((m) =>
                m === 'inherit'
                  ? { value: m, label: subagentInheritLabel(t, engine, draft.slug) }
                  : subagentModelItem(engine, m, { codexCatalog, ocCatalog, ompCatalog, claudeLabels, lang }),
              )}
              searchPlaceholder={t('ocSearchModel')}
              emptyText={t('ocNoMatch')}
              className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none"
            />
          </label>
          {error && <p className="text-[11px] text-err">{error}</p>}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">{t('cancel')}</button>
          <button onClick={submit} className="rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90">{t('save')}</button>
        </div>
      </div>
    </div>
  );
}
