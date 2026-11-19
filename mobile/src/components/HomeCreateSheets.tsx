import { useLayoutEffect, useState, type ReactNode } from 'react';
import { Pin, X } from 'lucide-react';

import { useT } from '../i18n';
import type {
  EngineInfo,
  RemoteProjectEntry,
  RemoteWorkspaceEntry,
  SessionSummary,
} from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';
import { EnginePicker } from './EnginePicker';
import { StarGlyph, type GroupNewChatTarget } from './PositionGroupHeader';
import { SessionListRows } from './SessionListRows';
import { Sheet } from './Sheet';
import { Ic } from './TurnParts';
import { WorktreeToggle } from './WorktreeToggle';

export type DshPresetSummary = {
  id: string;
  label?: string;
  description?: string;
  isDefault?: true;
};

/** 分组内容折叠容器：grid-rows 0fr↔1fr 高度过渡，关闭时保留离场动画后再卸载。 */
export function CollapsibleGroup({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const id = setTimeout(() => setMounted(false), 240);
    return () => clearTimeout(id);
  }, [open]);
  return (
    <div className={`collapsible ${open && mounted ? 'open' : ''}`}>
      <div>{mounted ? children : null}</div>
    </div>
  );
}

/** 首页置顶对话区块：置顶会话从项目/聊天分组中提出，始终显示在列表最上方。 */
export function PinnedGroup({
  sessions,
  allSessions,
  collapsed,
  onToggle,
  collapsedBranches,
  onToggleBranch,
  label,
}: {
  sessions: SessionSummary[];
  allSessions: SessionSummary[];
  collapsed: boolean;
  onToggle: () => void;
  collapsedBranches: ReadonlySet<string>;
  onToggleBranch: (id: string) => void;
  label: string;
}): JSX.Element {
  return (
    <div className="overflow-hidden rounded-sheet">
      <button
        onClick={onToggle}
        title={label}
        className="flex w-full items-center gap-2 rounded-sheet px-2.5 py-2 text-left"
        style={{ background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)', color: 'var(--ink-soft)' }}
      >
        <Pin size={14} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
          {label}
        </span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          {sessions.length}
        </span>
        <span
          className="shrink-0 transition-transform duration-200"
          style={{ transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
        >
          <Ic name="chevR" size={13} />
        </span>
      </button>
      <CollapsibleGroup open={!collapsed}>
        <div className="mt-1.5 space-y-2 pl-1">
          <SessionListRows
            sessions={sessions}
            allSessions={allSessions}
            collapsedBranches={collapsedBranches}
            onToggleBranch={onToggleBranch}
          />
        </div>
      </CollapsibleGroup>
    </div>
  );
}

export interface CreateSessionTrustAsk {
  engine: string;
  cwd: string;
  opts: { cwd?: string; workspaceId?: string; worktree?: boolean };
  targetLabel?: string;
}

export interface CreatingTargetState {
  kind: 'chat' | 'project' | 'workspace';
  id?: string;
  name?: string;
}

/** 组头「在此新建对话」预置面板。 */
export function GroupNewChatSheet({
  groupNewChat,
  groupNewChatShown,
  onClose,
  engines,
  enginesLoading,
  engineId,
  onSelectEngine,
  effectiveAgentPreset,
  dshPresets,
  onSelectPreset,
  worktreeOn,
  onWorktreeToggle,
  trustAsk,
  onDismissTrustAsk,
  onConfirmTrustCreate,
  creating,
  creatingTarget,
  isZh,
  onCreateSession,
}: {
  groupNewChat: GroupNewChatTarget | null;
  groupNewChatShown: GroupNewChatTarget | null;
  onClose: () => void;
  engines: EngineInfo[];
  enginesLoading: boolean;
  engineId: string;
  onSelectEngine: (id: string) => void;
  effectiveAgentPreset: string | undefined;
  dshPresets: DshPresetSummary[];
  onSelectPreset: (slug: string) => void;
  worktreeOn: boolean;
  onWorktreeToggle: (v: boolean) => void;
  trustAsk: CreateSessionTrustAsk | null;
  onDismissTrustAsk: () => void;
  onConfirmTrustCreate: () => void;
  creating: boolean;
  creatingTarget: CreatingTargetState | null;
  isZh: boolean;
  onCreateSession: (opts: { cwd?: string; workspaceId?: string; worktree?: boolean }, label?: string) => void;
}): JSX.Element {
  const t = useT();
  return (
    <Sheet open={!!groupNewChat} onClose={onClose} dock>
      <div className="flex items-start justify-between px-4 pb-2 pt-3">
        <div className="min-w-0 flex-1 pr-2">
          <div className="flex items-center gap-1.5 text-[13px] font-medium">
            <span className="shrink-0 self-center" style={{ color: 'var(--accent)' }}>
              <StarGlyph size={13} />
            </span>
            <span className="min-w-0 truncate" style={{ color: 'var(--ink)' }}>
              {groupNewChatShown ? t('newChatIn', { name: groupNewChatShown.name }) : t('newChat')}
            </span>
          </div>
          {groupNewChatShown?.kind === 'project' ? (
            <div className="mt-0.5 truncate font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
              {groupNewChatShown.cwd}
            </div>
          ) : groupNewChatShown?.kind === 'workspace' ? (
            (() => {
              const folders = groupNewChatShown.folders && groupNewChatShown.folders.length > 0
                ? groupNewChatShown.folders
                : (groupNewChatShown.firstFolder ? [groupNewChatShown.firstFolder] : []);
              if (folders.length === 0) {
                return (
                  <div className="mt-0.5 truncate font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                    {t('newChatInWorkspaceHint', { first: '-', n: groupNewChatShown.folderCount })}
                  </div>
                );
              }
              const primary = folders[0];
              const rest = folders.slice(1);
              return (
                <div className="mt-1 flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 text-[10.5px]">
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                      color: 'var(--accent)',
                    }}
                    title={primary}
                  >
                    <span className="text-[9px] font-normal opacity-80">{t('workspacePrimaryFolder')} </span>
                    <span className="max-w-[120px] truncate">{primary}</span>
                  </span>
                  {rest.map((f, i) => (
                    <span
                      key={`${f}-${i}`}
                      className="inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-mono text-[10px]"
                      style={{
                        background: 'var(--bg-input)',
                        color: 'var(--ink-soft)',
                      }}
                      title={f}
                    >
                      <span className="max-w-[120px] truncate">{f}</span>
                    </span>
                  ))}
                  {groupNewChatShown.folderCount > 0 && (
                    <span className="shrink-0 font-mono text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                      {isZh ? `共 ${groupNewChatShown.folderCount} 个目录` : `${groupNewChatShown.folderCount} folders`}
                    </span>
                  )}
                </div>
              );
            })()
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <X size={16} />
        </button>
      </div>
      <div className="px-4 pb-3">
        {engines.length === 0 ? (
          <div
            className="flex items-center justify-center gap-2 rounded-xl px-3 py-3 text-[12px]"
            style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}
          >
            {enginesLoading && <BrandSpinner size={13} color="var(--accent)" />} {t('loadingEngines')}
          </div>
        ) : (
          <EnginePicker
            engines={engines}
            engineId={engineId}
            onSelect={onSelectEngine}
            agentPreset={effectiveAgentPreset}
            dshPresets={dshPresets}
            onSelectPreset={onSelectPreset}
          />
        )}
      </div>
      {groupNewChatShown?.kind !== 'chat' && (
        <div className="px-4 pb-3">
          <WorktreeToggle checked={worktreeOn} onChange={onWorktreeToggle} available={true} />
        </div>
      )}
      {trustAsk && (
        <div className="mx-4 mb-3 rounded-xl px-3 py-2.5" style={{ border: '1px solid var(--warn, #d97706)', background: 'var(--bg-input)' }}>
          <div className="text-[12px] font-medium">{t('folderNotTrusted')}</div>
          <div className="mb-2 mt-0.5 break-all font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            {trustAsk.cwd}
          </div>
          <div className="flex gap-2">
            <button
              onClick={onDismissTrustAsk}
              disabled={creating}
              className="flex-1 rounded-lg py-1.5 text-[12px]"
              style={{ border: '1px solid var(--line)' }}
            >
              {t('cancel')}
            </button>
            <button
              onClick={onConfirmTrustCreate}
              disabled={creating}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium text-white transition active:scale-[0.98]"
              style={{ background: 'var(--accent)', opacity: creating ? 0.85 : 1 }}
            >
              {creating ? <BrandSpinner size={13} color="#fff" /> : t('confirm')}
            </button>
          </div>
        </div>
      )}
      <div className="px-4 pb-4" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom, 0px))' }}>
        <button
          type="button"
          disabled={!engineId || creating}
          onClick={() => {
            const target = groupNewChat;
            if (!target) return;
            if (target.kind === 'workspace') {
              onCreateSession({ cwd: '', workspaceId: target.workspaceId, worktree: worktreeOn }, target.name);
            } else if (target.kind === 'chat') {
              onCreateSession({});
            } else {
              onCreateSession({ cwd: target.cwd, worktree: worktreeOn }, target.name);
            }
          }}
          className="flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-[13.5px] font-medium text-white shadow-sm transition active:scale-[0.98] disabled:opacity-50"
          style={{ background: 'var(--accent)' }}
        >
          {creating ? <BrandSpinner size={14} color="#fff" /> : <StarGlyph size={14} />}
          {creating
            ? (creatingTarget?.name ? t('creatingNamed', { name: creatingTarget.name }) : t('creating'))
            : t('startChat')}
        </button>
      </div>
    </Sheet>
  );
}

/** 首页「新建对话」贴底抽屉：引擎选择器 → Chat / Project / Workspace 三卡 + 已有项目与工作区列表。 */
export function HomeCreateSheet({
  open,
  onClose,
  engines,
  enginesLoading,
  engineId,
  onSelectEngine,
  effectiveAgentPreset,
  dshPresets,
  onSelectPreset,
  worktreeOn,
  onWorktreeToggle,
  creating,
  creatingTarget,
  onCreateSession,
  onOpenBrowser,
  onOpenWsCreate,
  projects,
  workspaces,
  trustAsk,
  onDismissTrustAsk,
  onConfirmTrustCreate,
}: {
  open: boolean;
  onClose: () => void;
  engines: EngineInfo[];
  enginesLoading: boolean;
  engineId: string;
  onSelectEngine: (id: string) => void;
  effectiveAgentPreset: string | undefined;
  dshPresets: DshPresetSummary[];
  onSelectPreset: (slug: string) => void;
  worktreeOn: boolean;
  onWorktreeToggle: (v: boolean) => void;
  creating: boolean;
  creatingTarget: CreatingTargetState | null;
  onCreateSession: (opts: { cwd?: string; workspaceId?: string; worktree?: boolean }, label?: string) => void;
  onOpenBrowser: () => void;
  onOpenWsCreate: () => void;
  projects: RemoteProjectEntry[];
  workspaces: RemoteWorkspaceEntry[];
  trustAsk: CreateSessionTrustAsk | null;
  onDismissTrustAsk: () => void;
  onConfirmTrustCreate: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <Sheet open={open} onClose={onClose} dock>
      <div className="flex items-center justify-between px-4 pb-2 pt-3 text-[13px] font-medium">
        <span>{t('newChat')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <X size={16} />
        </button>
      </div>
      <div className="px-4 pb-3">
        {engines.length === 0 ? (
          <div
            className="flex items-center justify-center gap-2 rounded-xl px-3 py-3 text-[12px]"
            style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}
          >
            {enginesLoading && <BrandSpinner size={13} color="var(--accent)" />} {t('loadingEngines')}
          </div>
        ) : (
          <EnginePicker
            engines={engines}
            engineId={engineId}
            onSelect={onSelectEngine}
            agentPreset={effectiveAgentPreset}
            dshPresets={dshPresets}
            onSelectPreset={onSelectPreset}
          />
        )}
      </div>
      <div className="px-4 pb-2">
        <WorktreeToggle
          checked={worktreeOn}
          onChange={onWorktreeToggle}
          available={true}
        />
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-5">
        <div className="grid grid-cols-3 gap-2">
          <button
            disabled={!engineId || creating}
            onClick={() => onCreateSession({})}
            className="flex h-full flex-col items-center gap-1.5 rounded-2xl px-2 py-4 shadow-sm transition active:scale-[0.98]"
            style={{
              border: creatingTarget?.kind === 'chat'
                ? '1px solid var(--accent)'
                : '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
              background: 'var(--bg-input)',
              opacity: !engineId ? 0.5 : (creating && creatingTarget?.kind !== 'chat' ? 0.6 : 1),
            }}
          >
            {creatingTarget?.kind === 'chat' ? (
              <BrandSpinner size={20} color="var(--accent)" />
            ) : (
              <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
              </svg>
            )}
            <span className="text-[13px] font-medium">Chat</span>
            <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
              {creatingTarget?.kind === 'chat' ? t('creating') : t('chatNoFolder')}
            </span>
          </button>
          <button
            disabled={!engineId || creating}
            onClick={onOpenBrowser}
            className="flex h-full flex-col items-center gap-1.5 rounded-2xl px-2 py-4 shadow-sm"
            style={{ border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
          >
            <Ic name="folder" size={20} />
            <span className="text-[13px] font-medium">Project</span>
            <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
              {t('browseProjectFolder')}
            </span>
          </button>
          <button
            disabled={!engineId || creating}
            onClick={onOpenWsCreate}
            className="flex h-full flex-col items-center gap-1.5 rounded-2xl px-2 py-4 shadow-sm"
            style={{ border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
          >
            <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
              <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
              <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
            </svg>
            <span className="text-[13px] font-medium">Workspace</span>
            <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
              {t('workspaceCardHint')}
            </span>
          </button>
        </div>

        <div>
          <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
            Projects
          </div>
          {projects.length === 0 ? (
            <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
              {t('noProjectsHint')}
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-1.5">
              {projects.map((p) => {
                const isThisCreating = creatingTarget?.kind === 'project' && creatingTarget.id === p.cwd;
                return (
                  <button
                    key={p.cwd}
                    disabled={!engineId || creating}
                    onClick={() => onCreateSession({ cwd: p.cwd, worktree: worktreeOn }, p.name)}
                    title={p.cwd}
                    className="inline-flex items-center justify-center gap-1.5 truncate rounded-xl border px-3 py-1.5 text-[12px] font-medium transition active:scale-[0.98]"
                    style={{
                      borderColor: isThisCreating ? 'var(--accent)' : 'var(--line)',
                      background: isThisCreating ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-input))' : 'var(--bg-input)',
                      color: isThisCreating ? 'var(--accent)' : 'var(--ink)',
                      opacity: !engineId ? 0.5 : (creating && !isThisCreating ? 0.5 : 1),
                    }}
                  >
                    {isThisCreating && <BrandSpinner size={12} color="var(--accent)" />}
                    <span className="truncate">{p.name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div>
          <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
            Workspaces
          </div>
          {workspaces.length === 0 ? (
            <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
              {t('workspaceEmptyHint')}
            </div>
          ) : (
            <div className="space-y-1.5">
              {workspaces.map((w) => {
                const isThisCreating = creatingTarget?.kind === 'workspace' && creatingTarget.id === w.id;
                return (
                  <button
                    key={w.id}
                    disabled={!engineId || creating}
                    onClick={() => onCreateSession({ cwd: '', workspaceId: w.id, worktree: worktreeOn }, w.name)}
                    className="flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition active:scale-[0.98]"
                    style={{
                      borderColor: isThisCreating ? 'var(--accent)' : 'var(--line)',
                      background: isThisCreating ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-input))' : 'var(--bg-input)',
                      opacity: !engineId ? 0.5 : (creating && !isThisCreating ? 0.5 : 1),
                    }}
                  >
                    <span className="shrink-0 self-center" style={{ color: 'var(--accent)' }}>
                      {isThisCreating ? <BrandSpinner size={14} color="var(--accent)" /> : <Ic name="folder" size={14} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: isThisCreating ? 'var(--accent)' : 'var(--ink)' }}>
                      {w.name}
                    </span>
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                      {isThisCreating ? t('creating') : t('workspaceFolderCount', { n: w.folderCount })}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {trustAsk && (
          <div className="view-enter rounded-xl px-3 py-2.5" style={{ border: '1px solid var(--warn, #d97706)', background: 'var(--bg-input)' }}>
            <div className="text-[12px] font-medium">{t('folderNotTrusted')}</div>
            <div className="mb-2 mt-0.5 break-all font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
              {trustAsk.cwd}
            </div>
            <div className="flex gap-2">
              <button
                onClick={onDismissTrustAsk}
                disabled={creating}
                className="flex-1 rounded-lg py-1.5 text-[12px]"
                style={{ border: '1px solid var(--line)' }}
              >
                {t('cancel')}
              </button>
              <button
                onClick={onConfirmTrustCreate}
                disabled={creating}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium text-white transition active:scale-[0.98]"
                style={{ background: 'var(--accent)', opacity: creating ? 0.85 : 1 }}
              >
                {creating ? <BrandSpinner size={13} color="#fff" /> : t('confirm')}
              </button>
            </div>
          </div>
        )}
      </div>
      {creating && (
        <div
          className="flex shrink-0 items-center justify-center gap-2 border-t px-4 py-2.5 text-[12.5px] font-medium"
          style={{
            borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)',
            background: 'color-mix(in srgb, var(--bg-panel) 92%, transparent)',
            color: 'var(--ink-soft)',
            paddingBottom: 'max(10px, env(safe-area-inset-bottom, 0px))',
          }}
        >
          <BrandSpinner size={13} color="var(--accent)" />{' '}
          <span className="truncate">
            {worktreeOn
              ? (creatingTarget?.name ? t('preparingWorktreeNamed', { name: creatingTarget.name }) : t('worktreePreparing'))
              : (creatingTarget?.name ? t('creatingNamed', { name: creatingTarget.name }) : t('creating'))}
          </span>
        </div>
      )}
    </Sheet>
  );
}
