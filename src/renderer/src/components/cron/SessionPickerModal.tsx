/**
 * SessionPickerModal — 定时任务「绑定对话」目标选择器：搜索 + 时间筛选 + 工作区/项目/聊天
 * 分组的树形复选会话列表（与左侧栏 Sidebar 及移动端 SessionPickerSheet 同口径）。
 * 列表取自 chatStore sessions，排除已归档 / 赛马角色会话 / sidechat 分支；双向管理——
 * 已在目标列表里的会话照常打勾且可取消勾选，确认回调返回勾选全集由父级整体替换目标集。
 * 含搜索输入 → 禁止 click-outside 关闭（防误触丢选择），只允许 Esc / 取消 / 确认按钮关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, GitBranch, Minus, Search, X } from 'lucide-react';

import { isBackgroundRunning } from '@shared/boardSessions';
import { rangeMinTs, type TimeRange } from '@shared/dates';
import { timeAgo } from '@shared/format';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useBackgroundRunningIds } from '../../hooks/useBackgroundRunningIds';
import { useT } from '../../i18n';
import { useLayerTransition } from '../../layers/useLayerTransition';
import { MOTION_MODAL } from '../../lib/motionTokens';
import { EngineIcon } from '../EngineIcon';
import { PlanetOrbit } from '../PlanetOrbit';
import { Tip } from '../Tip';
import OverlaySurface from '../OverlaySurface';
import { SlideTabs } from '../SlideTabs';
import { formatSidebarSessionTitle } from '../Sidebar';
import { buildCronTreeGroups, CronGroupIcon, CronSessionRowFrame } from './CronSessionTreeRows';

/** 可选会话：未归档、非赛马角色会话、非 sidechat 分支。 */
function pickable(m: SessionMeta): boolean {
  return !m.archived && !m.raceId && !m.sidechat;
}

type TimeField = 'created' | 'updated';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];

export function SessionPickerModal({
  open,
  selectedIds,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** 已在目标列表中的会话（初始打勾，可取消勾选）。 */
  selectedIds: string[];
  /** 确认回调：返回勾选全集，由父级整体替换目标集（非并集合并）。 */
  onConfirm: (ids: string[]) => void;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  const dispatching = useChatStore((s) => s.dispatching);
  const backgroundRunningIds = useBackgroundRunningIds();
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const language = useChatStore((s) => s.settings?.language ?? 'zh');
  const [query, setQuery] = useState('');
  const [timeField, setTimeField] = useState<TimeField>('updated');
  const [timeRange, setTimeRange] = useState<TimeRange>('all');
  const [checked, setChecked] = useState<Set<string>>(() => new Set(selectedIds));
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  // 每次打开重置勾选集、搜索词与时间筛选（selectedIds 取打开瞬间快照即可）。
  useEffect(() => {
    if (!open) return;
    setChecked(new Set(selectedIds));
    setQuery('');
    setTimeField('updated');
    setTimeRange('all');
    setCollapsedIds(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);

  // 搜索 + 时间筛选叠加 → 按所选字段倒序 → 复用 @shared/sessionTree 位置分组与树形导轨编排。
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const minTs = rangeMinTs(timeRange);
    const tsOf = (m: SessionMeta): number => (timeField === 'created' ? m.createdAt : m.updatedAt);
    const sorted = sessions
      .filter(pickable)
      .filter((m) => !q || m.title.toLowerCase().includes(q))
      .filter((m) => tsOf(m) >= minTs)
      .slice()
      .sort((a, b) => tsOf(b) - tsOf(a));
    return buildCronTreeGroups(sorted, sessions, workspaces, t('cronPickerChats'), collapsedIds);
  }, [sessions, workspaces, query, timeField, timeRange, collapsedIds, t]);

  if (!mounted) return null;

  const preselected = new Set(selectedIds);
  const added = [...checked].filter((id) => !preselected.has(id));
  const removed = [...preselected].filter((id) => !checked.has(id));
  const dirty = added.length > 0 || removed.length > 0;
  const toggle = (id: string): void => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleCollapse = (id: string, e: React.MouseEvent): void => {
    e.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  /** 组头全选：非全选 → 勾上组内当前可见行；全选 → 移除这些行。 */
  const toggleGroup = (rows: SessionMeta[], allOn: boolean): void => {
    setChecked((prev) => {
      const next = new Set(prev);
      for (const m of rows) {
        if (allOn) next.delete(m.id);
        else next.add(m.id);
      }
      return next;
    });
  };

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      airspaceKind="view"
      source="cron.sessionPicker"
      onEscape={onClose}
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        className={`flex max-h-[80vh] w-[520px] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <span className="text-sm font-semibold">{t('cronPickerTitle')}</span>
          <button
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 pt-3">
          <div className="flex items-center gap-2 rounded-lg border border-line bg-bg-input px-2.5 py-1.5">
            <Search size={13} className="shrink-0 text-ink-faint" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('cronPickerSearch')}
              autoFocus
              className="w-full bg-transparent text-ui outline-none placeholder:text-ink-faint"
            />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <SlideTabs
              small
              value={timeField}
              options={[
                { id: 'created', label: t('cronPickerFieldCreated') },
                { id: 'updated', label: t('cronPickerFieldUpdated') },
              ]}
              onChange={(id) => setTimeField(id as TimeField)}
            />
            <SlideTabs
              small
              scrollable
              className="min-w-0 flex-1"
              value={timeRange}
              options={[
                { id: 'all', label: t('cronPickerRangeAll') },
                { id: 'today', label: t('cronPickerRangeToday') },
                { id: 'd3', label: t('cronPickerRange3d') },
                { id: 'd7', label: t('cronPickerRange7d') },
                { id: 'd30', label: t('cronPickerRange30d') },
              ]}
              onChange={(id) => setTimeRange(id as TimeRange)}
            />
          </div>
        </div>

        <div className="mt-2 flex-1 overflow-y-auto scroll-quiet px-5 pb-2">
          {groups.length === 0 ? (
            <div className="py-10 text-center text-ui text-ink-faint">{t('cronPickerEmpty')}</div>
          ) : (
            groups.map((g) => {
              const rows = g.sessions;
              const onCount = rows.filter((m) => checked.has(m.id)).length;
              const tri: 'all' | 'some' | 'none' =
                rows.length > 0 && onCount === rows.length ? 'all' : onCount > 0 ? 'some' : 'none';
              return (
                <div key={g.key || '__chat__'}>
                  <button
                    onClick={() => toggleGroup(rows, tri === 'all')}
                    aria-label={t('cronPickerGroupToggle')}
                    className="flex w-full items-center gap-2 rounded-lg px-2 pb-1 pt-2.5 text-left text-[11px] font-medium text-ink-faint transition hover:bg-bg-hover"
                  >
                    {rows.length > 0 && (
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                          tri === 'none' ? 'border-line bg-bg-input' : 'border-accent bg-accent text-white'
                        }`}
                      >
                        {tri === 'all' && <Check size={11} />}
                        {tri === 'some' && <Minus size={11} />}
                      </span>
                    )}
                    <span className="flex w-[13px] shrink-0 items-center justify-center self-center">
                      <CronGroupIcon kind={g.kind} className={g.kind === 'workspace' ? 'text-accent' : ''} />
                    </span>
                    <Tip content={g.label} onlyOverflow>
                      <span className="min-w-0 flex-1 truncate">{g.label}</span>
                    </Tip>
                    {rows.length > 0 && (
                      <span className="shrink-0 tabular-nums">
                        {t('cronPickerSelCount', { n: onCount, total: rows.length })}
                      </span>
                    )}
                  </button>
                  <div className="space-y-0">
                    {g.visibleRows.map(({ node, railLines, hasChildRowBelow, childrenCollapsed }) => {
                      const m = node.item;
                      const on = checked.has(m.id);
                      const isDispatching = Boolean(dispatching[m.id]);
                      const running =
                        m.status === 'running' ||
                        isDispatching ||
                        isBackgroundRunning(m.status, undefined, isDispatching, backgroundRunningIds.has(m.id));
                      const isSwitched = Boolean(
                        node.isBranch && node.parentEngine && node.parentEngine !== m.engine,
                      );
                      const branchFamily = [m.id, ...node.childrenIds];
                      const allBranchOn =
                        branchFamily.length > 0 && branchFamily.every((id) => checked.has(id));

                      const toggleBranch = (e: React.MouseEvent): void => {
                        e.stopPropagation();
                        setChecked((prev) => {
                          const next = new Set(prev);
                          for (const id of branchFamily) {
                            if (allBranchOn) next.delete(id);
                            else next.add(id);
                          }
                          return next;
                        });
                      };

                      return (
                        <CronSessionRowFrame
                          key={m.id}
                          node={node}
                          railLines={railLines}
                          hasChildRowBelow={hasChildRowBelow}
                          childrenCollapsed={childrenCollapsed}
                          onToggleCollapse={(e) => toggleCollapse(m.id, e)}
                          onClick={() => toggle(m.id)}
                          cardClassName="group relative flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-bg-hover"
                        >
                          {/* Checkbox */}
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                              on ? 'border-accent bg-accent text-white' : 'border-line bg-bg-input'
                            }`}
                          >
                            {on && <Check size={11} />}
                          </span>

                          {/* 切引擎徽标 + 引擎图标（同引擎仅由树形导轨表达，不渲染 ↳） */}
                          <span className="flex shrink-0 items-center gap-1 self-center">
                            {isSwitched && (
                              <Tip content={t('cronPickerSwitched', { engine: node.parentEngine ?? '' })}>
                                <span className="text-[10px] font-semibold text-accent">⇄</span>
                              </Tip>
                            )}
                            <span className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center">
                              <EngineIcon engine={m.engine} size={13} className="text-ink-faint" />
                              {running && (
                                <PlanetOrbit targetSize={14} orbitRadius={10} starSizes={[2.1, 1.7, 1.4]} />
                              )}
                            </span>
                          </span>

                          {/* 标题（剥除尾随括号路径噪声，Tip 保留全量原标题） */}
                          <Tip content={m.title} onlyOverflow>
                            <span className="min-w-0 flex-1 truncate text-[13px] leading-[20px] text-ink">
                              {formatSidebarSessionTitle(m.title)}
                            </span>
                          </Tip>

                          {/* 父节点有子分支时：全选本分支快捷按钮 */}
                          {node.hasChildren && branchFamily.length > 1 && (
                            <Tip
                              content={
                                allBranchOn ? t('cronPickerDeselectBranch') : t('cronPickerSelectBranch')
                              }
                            >
                              <button
                                type="button"
                                onClick={toggleBranch}
                                className="flex shrink-0 items-center gap-1 rounded bg-bg-active/80 px-1.5 py-0.5 text-[10px] text-ink-soft opacity-0 transition group-hover:opacity-100 hover:bg-bg-hover hover:text-ink"
                              >
                                <GitBranch size={10} />
                                <span className="tabular-nums">
                                  {branchFamily.filter((id) => checked.has(id)).length}/{branchFamily.length}
                                </span>
                              </button>
                            </Tip>
                          )}

                          {/* 时间 */}
                          <span className="shrink-0 whitespace-nowrap text-right text-[10px] tabular-nums text-ink-faint">
                            {timeAgo(timeField === 'created' ? m.createdAt : m.updatedAt, language)}
                          </span>
                        </CronSessionRowFrame>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button
            onClick={onClose}
            className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft hover:bg-bg-hover"
          >
            {t('cancel')}
          </button>
          <button
            disabled={!dirty}
            onClick={() => onConfirm([...checked])}
            className="rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white hover:opacity-90 disabled:opacity-60"
          >
            {added.length > 0 && removed.length > 0
              ? t('cronPickerConfirmMixed', { a: added.length, r: removed.length })
              : removed.length > 0
                ? t('cronPickerConfirmRemove', { n: removed.length })
                : added.length > 0
                  ? t('cronPickerConfirm', { n: added.length })
                  : t('cronPickerConfirmDone')}
          </button>
        </div>
      </div>
    </OverlaySurface>
  );
}
