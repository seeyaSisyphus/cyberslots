/**
 * CronSessionTreeRows — 桌面端定时任务共用会话树分组与行渲染组件（SSOT）。
 *
 * 将左侧栏 `Sidebar`（SessionTreeRowShell / SessionBranchChevron / SidebarLeadSlot /
 * CollapsibleGroup / projectWorkspaceName / formatSidebarSessionTitle）与 `@shared/sessionTree`
 * （groupSessionsByPosition / arrangeSessionTree / filterCollapsedTree / computeTreeRailLines）
 * 统一接入 `SessionPickerModal` 与 `ScheduledView`（TaskForm 已绑定目标列表）：
 *  - 同口径位置分组：命名工作区 → cwd 项目（worktree 归源）→ 聊天；
 *  - 同口径树形导轨：外层透明轨槽 + 缩进卡片 + 卡内 Connector，悬停不挡线、多层祖先穿透不断线；
 *  - 彻底根除 `↳`，仅在跨引擎接续时展示 `⇄`。
 */

import { useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronRight, Folder, Layers, MessageSquare, X } from 'lucide-react';

import { computeFamilyTimestamps } from '@shared/sessionFamily';
import {
  arrangeSessionTree,
  computeTreeRailLines,
  filterCollapsedTree,
  groupSessionsByPosition,
  mergeSessionUniverse,
  type ArrangedTreeNode,
  type PositionGroupKind,
  type RailLine,
} from '@shared/sessionTree';
import type { EngineId, SessionMeta, WorkspaceInfo } from '@shared/types';
import { useT } from '../../i18n';
import { useSessionActivityMap } from '../../hooks/useSessionActivity';
import { sessionProjectKey } from '../../workspaceContext';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { EngineIcon } from '../EngineIcon';
import { PlanetOrbit } from '../PlanetOrbit';
import {
  SessionBranchChevron,
  SessionTreeRowShell,
  SidebarLeadSlot,
  formatSidebarSessionTitle,
  projectWorkspaceName,
} from '../Sidebar';
import { Tip } from '../Tip';

export interface PreparedCronTreeRow<T extends SessionMeta = SessionMeta> {
  node: ArrangedTreeNode<T>;
  railLines: RailLine[];
  hasChildRowBelow: boolean;
  childrenCollapsed: boolean;
}

export interface PreparedCronTreeGroup<T extends SessionMeta = SessionMeta> {
  key: string;
  kind: PositionGroupKind;
  label: string;
  folderCount?: number;
  sessions: T[];
  visibleRows: PreparedCronTreeRow<T>[];
}

/** 构造定时任务位置分组 + 组内树形导轨数据（`SessionPickerModal` 与 `CronBoundTargetsTree` 共用）。 */
export function buildCronTreeGroups<T extends SessionMeta>(
  sortedSessions: readonly T[],
  allSessions: readonly T[],
  workspaces: ReadonlyArray<WorkspaceInfo>,
  chatLabel: string,
  collapsedBranchIds: ReadonlySet<string>,
): PreparedCronTreeGroup<T>[] {
  const rawGroups = groupSessionsByPosition(sortedSessions, workspaces, {
    chatLabel,
    projectKeyOf: sessionProjectKey,
    workspaceLabelOf: (w) => projectWorkspaceName(w).main,
  });

  return rawGroups.map((g) => {
    const arranged = arrangeSessionTree(g.sessions, allSessions, { maxDepth: 3 });
    const visible = filterCollapsedTree(arranged, collapsedBranchIds);
    const railLinesList = computeTreeRailLines(
      visible.map((v) => ({ row: { depth: v.depth } })),
    );
    const visibleRows: PreparedCronTreeRow<T>[] = visible.map((node, i) => ({
      node,
      railLines: railLinesList[i] ?? [],
      hasChildRowBelow: (visible[i + 1]?.depth ?? 0) > node.depth,
      childrenCollapsed: node.childrenCollapsed,
    }));
    return {
      key: g.key,
      kind: g.kind,
      label: g.label,
      folderCount: g.folderCount,
      sessions: g.sessions,
      visibleRows,
    };
  });
}

/** 位置组图标：工作区 Layers / 项目 Folder / 聊天 MessageSquare（与侧栏同源）。 */
export function CronGroupIcon({
  kind,
  className = '',
}: {
  kind: PositionGroupKind;
  className?: string;
}): JSX.Element {
  if (kind === 'workspace') return <Layers size={11} className={className} />;
  if (kind === 'project') return <Folder size={11} className={className} />;
  return <MessageSquare size={11} className={className} />;
}

/** 通用可折叠位置组头（工作区/项目/聊天图标 + 名称 + 可选尾标 + 数量胶囊），供定时任务与对话选择器共用。 */
export function CronSessionGroupHeader({
  kind,
  label,
  count,
  collapsed,
  onToggle,
  badge,
  className = 'flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft',
}: {
  kind: PositionGroupKind;
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  badge?: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className={className}
    >
      <ChevronRight
        size={11}
        className={`shrink-0 transition-transform duration-150 ${collapsed ? '' : 'rotate-90'}`}
      />
      <span className="flex w-[13px] shrink-0 items-center justify-center self-center">
        <CronGroupIcon kind={kind} className={kind === 'workspace' ? 'text-accent' : ''} />
      </span>
      <Tip content={label} onlyOverflow>
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </Tip>
      {badge}
      <span className="shrink-0 rounded-full bg-bg-hover px-1.5 py-0.5 text-[10px] tabular-nums text-ink-faint">
        {count}
      </span>
    </button>
  );
}

/** 切引擎徽标（⇄）+ 引擎图标 + 运行中星轨动效（CronSessionTreeRows / SessionPickerModal / AtSessionMenu 共用）。 */
export function CronSessionEngineBadge({
  engine,
  running = false,
  isSwitched = false,
  parentEngine,
}: {
  engine: EngineId;
  running?: boolean;
  isSwitched?: boolean;
  parentEngine?: EngineId;
}): JSX.Element {
  const t = useT();
  return (
    <span
      data-running={running ? 'true' : undefined}
      className="flex shrink-0 items-center gap-1 self-center"
    >
      {isSwitched && (
        <Tip content={t('cronPickerSwitched', { engine: parentEngine ?? '' })}>
          <span className="text-[10px] font-semibold text-accent">⇄</span>
        </Tip>
      )}
      <span className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center">
        <EngineIcon engine={engine} size={13} className="text-ink-faint" />
        {running && (
          <PlanetOrbit targetSize={14} orbitRadius={10} starSizes={[2.1, 1.7, 1.4]} />
        )}
      </span>
    </span>
  );
}

/**
 * 定时任务会话树通用单行骨架：直接复用 Sidebar `SessionTreeRowShell` +
 * `SessionBranchChevron` + `SidebarLeadSlot`，保持零像素对齐与 24px 步进。
 */
export function CronSessionRowFrame({
  node,
  railLines,
  hasChildRowBelow,
  childrenCollapsed,
  onToggleCollapse,
  onClick,
  cardClassName,
  children,
}: {
  node: ArrangedTreeNode<SessionMeta>;
  railLines: RailLine[];
  hasChildRowBelow: boolean;
  childrenCollapsed: boolean;
  onToggleCollapse: (e: MouseEvent<HTMLButtonElement>) => void;
  onClick?: () => void;
  cardClassName: string;
  children: ReactNode;
}): JSX.Element {
  const t = useT();
  return (
    <SessionTreeRowShell
      sessionId={node.item.id}
      depth={node.depth}
      railLines={railLines}
      hasChildren={node.hasChildren}
      childrenCollapsed={childrenCollapsed}
      hasChildRowBelow={hasChildRowBelow}
      onClick={onClick}
      cardClassName={cardClassName}
    >
      {node.hasChildren ? (
        <SessionBranchChevron
          collapsed={childrenCollapsed}
          ariaLabel={childrenCollapsed ? t('expandBranches') : t('collapseBranches')}
          tip={childrenCollapsed ? t('branchExpand') : t('branchCollapse')}
          onToggle={onToggleCollapse}
        />
      ) : !node.isBranch ? (
        <SidebarLeadSlot />
      ) : null}
      {children}
    </SessionTreeRowShell>
  );
}

function makeFallbackMeta(id: string, fallbackEngine: EngineId): SessionMeta {
  return {
    id,
    engine: fallbackEngine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  };
}

/**
 * ScheduledView `TaskForm` 已绑定目标树（工作区/项目/聊天轻量分组 + parentId 树形导轨缩进）。
 */
export function CronBoundTargetsTree({
  targetIds,
  sessions,
  workspaces,
  fallbackEngine,
  onRemove,
}: {
  targetIds: readonly string[];
  sessions: readonly SessionMeta[];
  workspaces: ReadonlyArray<WorkspaceInfo>;
  fallbackEngine: EngineId;
  onRemove: (id: string) => void;
}): JSX.Element | null {
  const t = useT();
  const activityMap = useSessionActivityMap();
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  const groups = useMemo(() => {
    if (targetIds.length === 0) return [];
    const byId = new Map(sessions.map((m) => [m.id, m] as const));
    const orderIndex = new Map<string, number>();
    const resolved = targetIds.map((id, idx) => {
      orderIndex.set(id, idx);
      return byId.get(id) ?? makeFallbackMeta(id, fallbackEngine);
    });
    // 全量宇宙包含未绑定的祖先节点，保障穿过中间层追溯到最近已绑定祖先（契约 183）
    const universe = mergeSessionUniverse(resolved, sessions);
    const familyTimes = computeFamilyTimestamps(universe);
    const sortedTargets = resolved.slice().sort(
      (a, b) =>
        (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt) ||
        b.updatedAt - a.updatedAt ||
        (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0),
    );
    return buildCronTreeGroups(
      sortedTargets,
      universe,
      workspaces,
      t('cronPickerChats'),
      collapsedBranches,
    );
  }, [targetIds, sessions, workspaces, fallbackEngine, collapsedBranches, t]);

  if (targetIds.length === 0) return null;

  const toggleBranch = (id: string, e: MouseEvent): void => {
    e.stopPropagation();
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroup = (groupKey: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  return (
    <div className="space-y-1.5 rounded-xl border border-line/70 bg-bg-panel/60 p-1.5">
      {groups.map((g) => {
        const gKey = g.key || '__chat__';
        const groupCollapsed = collapsedGroups.has(gKey);
        return (
          <div key={gKey} className="space-y-0.5">
            <CronSessionGroupHeader
              kind={g.kind}
              label={g.label}
              count={g.sessions.length}
              collapsed={groupCollapsed}
              onToggle={() => toggleGroup(gKey)}
            />
            <CollapsibleGroup expanded={!groupCollapsed}>
              <div className="space-y-0">
                {g.visibleRows.map(({ node, railLines, hasChildRowBelow, childrenCollapsed }) => {
                  const m = node.item;
                  const running = activityMap.get(m.id)?.isRunning ?? false;
                  const isSwitched = Boolean(
                    node.isBranch && node.parentEngine && node.parentEngine !== m.engine,
                  );
                  return (
                    <CronSessionRowFrame
                      key={m.id}
                      node={node}
                      railLines={railLines}
                      hasChildRowBelow={hasChildRowBelow}
                      childrenCollapsed={childrenCollapsed}
                      onToggleCollapse={(e) => toggleBranch(m.id, e)}
                      cardClassName="group relative flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-bg-hover"
                    >
                      <CronSessionEngineBadge
                        engine={m.engine}
                        running={running}
                        isSwitched={isSwitched}
                        parentEngine={node.parentEngine}
                      />
                      <Tip content={m.title} onlyOverflow>
                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium leading-[20px] text-ink">
                          {formatSidebarSessionTitle(m.title)}
                        </span>
                      </Tip>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemove(m.id);
                        }}
                        aria-label={t('removeAttachment')}
                        className="shrink-0 rounded p-0.5 text-ink-faint transition hover:text-err"
                      >
                        <X size={11} />
                      </button>
                    </CronSessionRowFrame>
                  );
                })}
              </div>
            </CollapsibleGroup>
          </div>
        );
      })}
    </div>
  );
}
