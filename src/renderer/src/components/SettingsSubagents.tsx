import { useEffect, useState } from 'react';
import { Plus, RotateCcw, Settings2, X } from 'lucide-react';

import { ENGINE_LABELS, type EngineId, type SubagentRole } from '@shared/types';
import { CLAUDE_SUBAGENT_MODEL_SLUGS, isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import { BUILTIN_SUBAGENT_ROLES, mergedSubagentRoles, restoreClaudeSubagentPresets } from '@shared/subagentPresets';
import { useChatStore } from '../store/chatStore';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { useT, subagentInheritLabel } from '../i18n';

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
    if (engine === 'opencode') void loadOpencodeCatalog();
    if (engine === 'omp') void loadOmpCatalog();
  }, [engine, loadOpencodeCatalog, loadOmpCatalog]);
  const roles = settings?.subagentRoles?.[engine] ?? [];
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


  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('subagentRoleSettingsTitle')}</span>
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {t('subagentScopeEngineDefault')}
        </span>
      </div>
      <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('subagentRoleSettingsHint')}</p>
      {engine === 'omp' && <p className="mb-3 text-[10.5px] leading-4 text-warn">{t('ompSubagentRoleHint')}</p>}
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
            <div key={r.slug} className="flex items-center gap-2 rounded-lg border border-line/70 bg-bg-input/40 px-2.5 py-2">
              <span className="w-5 text-center text-[14px]">{r.icon ?? '·'}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="truncate text-ui font-medium text-ink">{r.displayName}</span>
                  <span className="font-mono text-[10px] text-ink-faint">{r.slug}</span>
                </div>
                <div className="truncate text-[10px] text-ink-faint">{r.description}</div>
              </div>
              <span className="shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-soft">{r.model === 'inherit' ? subagentInheritLabel(t, engine, r.slug) : r.model}</span>
              <button onClick={() => { setIsNew(false); setEditing(r); }} className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">{t('subagentRoleEdit')}</button>
              {confirmDelete === r.slug ? (
                <button onClick={() => remove(r.slug)} className="shrink-0 rounded-md bg-err/10 px-1.5 py-0.5 text-[10px] text-err">{t('subagentRoleConfirmDelete')}</button>
              ) : (
                <button onClick={() => setConfirmDelete(r.slug)} className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"><X size={13} /></button>
              )}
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
          // claude/opencode/codex/omp 渲染（kimi 走 KimiSubagentCard，dsh/agy 无此卡），
          // 故它不会被别的引擎走到。新引擎若接入本卡，**必须显式具名**加一支 ——
          // 落尾支等于「只给跟随主模型」（门禁的 fallback.settingsSubagents 面盯这条）。
          modelOptions={engine === 'claude' ? ['inherit', ...CLAUDE_SUBAGENT_MODEL_SLUGS, ...(claudeLabels.custom ? ['custom'] : [])] : engine === 'opencode' ? ['inherit', ...(ocCatalog?.models ?? []).map((m) => m.slug)] : engine === 'codex' ? ['inherit', ...(codexCatalog ?? []).map((m) => m.slug)] : engine === 'omp' ? ['inherit', ...(ompCatalog?.models ?? []).map((m) => m.slug)] : ['inherit']}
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


/** kimi KAP 统一子代理模型卡：全局作用域，force 与 models 互斥。 */
export function KimiSubagentCard(): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const applyPending = useChatStore((s) => s.subagentApply.kimi ?? 0);
  const applyDegraded = useChatStore((s) => s.subagentApplyDegraded.kimi === true);
  const cfg = settings?.kimiSubagentModel ?? { model: 'inherit', force: false };
  const patch = (p: Partial<{ model: string; force: boolean }>): void => {
    void saveSettings({ kimiSubagentModel: { ...cfg, ...p } });
  };
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('kimiSubagentCardTitle')}</span>
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {t('subagentScopeEngine')}
        </span>
      </div>
      <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('kimiSubagentCardHint')}</p>
      <div className="space-y-2.5">
        <label className="flex items-center gap-2">
          <span className="w-28 shrink-0 text-[12px] text-ink-soft">{t('subagentRoleModel')}</span>
          <select value={cfg.model} onChange={(e) => patch({ model: e.target.value })} className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none">
            <option value="inherit">{t('subagentFollowMain')}</option>
            {kimiModels.map((m) => <option key={m.alias} value={m.alias}>{m.alias}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={cfg.model === 'inherit'} checked={cfg.model !== 'inherit' && cfg.force} onChange={(e) => patch({ force: e.target.checked })} />
          <span className="text-[12px] text-ink-soft">{t('kimiSubagentForce')}</span>
        </label>
        {cfg.model !== 'inherit' && cfg.force && <p className="text-[10.5px] leading-4 text-warn">{t('kimiSubagentForceHint')}</p>}
        {/* 生效状态：还在跑的 kimi 会话会挡着 server 换代；外部实例接管则明确说未应用。 */}
        {applyPending > 0 && (
          <p className="flex items-center gap-1.5 text-[11px] leading-5 text-ink-faint">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
            {t('subagentApplyPending', { n: applyPending })}
          </p>
        )}
        {applyDegraded && <p className="text-[10.5px] leading-4 text-warn">{t('subagentKimiExternalNotApplied')}</p>}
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
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const modelOptions =
    engine === 'claude'
      ? ['inherit', ...CLAUDE_SUBAGENT_MODEL_SLUGS, ...(claudeLabels.custom ? ['custom'] : [])]
      : engine === 'opencode'
        ? ['inherit', ...(ocCatalog?.models ?? []).map((m) => m.slug)]
        : engine === 'codex'
          ? ['inherit', ...(codexCatalog ?? []).map((m) => m.slug)]
          : ['inherit', ...(ompCatalog?.models ?? []).map((m) => m.slug)];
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
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('subagentRoleSettingsTitle')}</span>
        {/* 作用域 chip：一眼区分「只影响本对话」与「影响整个引擎」。 */}
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {subagentScope === 'global' ? t('subagentScopeEngine') : t('subagentScopeEngineDefault')}
        </span>
      </div>
      <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('builtinSubagentHint')}</p>
      {/* omp 专属：@smol/@slow 档位语义，别的引擎不适用（勿无条件渲染）。 */}
      {engine === 'omp' && (
        <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('builtinSubagentOmpHint')}</p>
      )}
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
            <select
              value={r.model}
              onChange={(e) => setModel(r.slug, e.target.value)}
              className="shrink-0 rounded-lg border border-line bg-bg-input px-2 py-1 text-ui outline-none"
            >
              {modelOptions.map((m) => <option key={m} value={m}>{m === 'inherit' ? subagentInheritLabel(t, engine, r.slug) : m}</option>)}
            </select>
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
    <div className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
      <div className={`max-h-[86vh] w-[520px] overflow-y-auto rounded-[24px] bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}>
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
            <select value={draft.model} onChange={(e) => set({ model: e.target.value })} className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none">
              {models.map((m) => <option key={m} value={m}>{m === 'inherit' ? subagentInheritLabel(t, engine, draft.slug) : m}</option>)}
            </select>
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
