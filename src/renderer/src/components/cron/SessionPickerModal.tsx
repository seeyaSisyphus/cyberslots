/**
 * SessionPickerModal — 定时任务「绑定对话」目标选择器：搜索 + 时间筛选 + 按项目/聊天
 * 分组的复选会话列表（与移动端 SessionPickerSheet 同口径同排序）。列表取自 chatStore
 * sessions，排除已归档 / 赛马角色会话 / sidechat 分支；已在目标列表里的会话打勾置灰
 * （不可取消），新勾选的经底部「添加 N 个对话」一次性并入。组头三态全选作用于
 * 「搜索 + 时间筛选后的当前可见子集」，preselected 行不参与。含搜索输入 → 禁止
 * click-outside 关闭（防误触丢选择），只允许 Esc / 取消 / 确认按钮关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, Folder, GitBranch, MessageSquare, Minus, Search, X } from 'lucide-react';

import type { EngineId, SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition } from '../../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../../lib/motionTokens';
import { worktreeDisplayRoot } from '../../workspaceContext';
import { EngineIcon } from '../EngineIcon';
import { Tip } from '../Tip';
import { SlideTabs } from '../SlideTabs';

/** 相对时间短格式（与侧栏 timeAgo 同口径：刚刚 / Nm / Nh / Nd）。 */
function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  if (diff < 60_000) return lang === 'zh' ? '刚刚' : 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

/** 可选会话：未归档、非赛马角色会话、非 sidechat 分支。 */
function pickable(m: SessionMeta): boolean {
  return !m.archived && !m.raceId && !m.sidechat;
}

/** 路径基名（正反斜杠与尾斜杠归一，与移动端 baseName 同口径）。 */
function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

type TimeField = 'created' | 'updated';
type TimeRange = 'all' | 'today' | 'd3' | 'd7' | 'd30';

/** 范围预设的起始时间戳：今天 = 自然日 00:00 起；近 N 天 = now - N*86400_000；全部 = 0。 */
function rangeMinTs(range: TimeRange): number {
  switch (range) {
    case 'today':
      return new Date().setHours(0, 0, 0, 0);
    case 'd3':
      return Date.now() - 3 * 86_400_000;
    case 'd7':
      return Date.now() - 7 * 86_400_000;
    case 'd30':
      return Date.now() - 30 * 86_400_000;
    default:
      return 0;
  }
}

interface SessionGroup {
  key: string;
  label: string;
  isChat: boolean;
  sessions: SessionMeta[];
}

export interface ArrangedModalRow {
  meta: SessionMeta;
  depth: number;
  isBranch: boolean;
  isLastChild: boolean;
  hasChildren: boolean;
  childrenIds: string[];
  parentEngine?: EngineId;
}

/** 将组内会话沿 parentId 编排为带层级深度的树形展开序列。 */
export function arrangeModalSessions(
  sessions: SessionMeta[],
  allSessions: SessionMeta[],
): ArrangedModalRow[] {
  const ids = new Set(sessions.map((s) => s.id));
  const byId = new Map(allSessions.map((s) => [s.id, s]));
  const byParent = new Map<string, SessionMeta[]>();
  const roots: SessionMeta[] = [];

  /** 寻找在当前展示集 sessions 中的最近存活祖先；防环检测 */
  const nearestAncestor = (s: SessionMeta): string | null => {
    let cur: string | undefined = s.parentId;
    const chain: string[] = [];
    const seen = new Set<string>([s.id]);
    while (cur) {
      if (seen.has(cur)) return null; // 环检测防御：命中环则降级为 root
      seen.add(cur);
      chain.push(cur);
      cur = byId.get(cur)?.parentId;
    }
    for (const id of chain) {
      if (ids.has(id)) return id;
    }
    return null;
  };

  for (const s of sessions) {
    const anchor = nearestAncestor(s);
    if (anchor) {
      const list = byParent.get(anchor) ?? [];
      list.push(s);
      byParent.set(anchor, list);
    } else {
      roots.push(s);
    }
  }

  // 获取以某节点为根的全部后代（包含间接后代）ID
  const collectDescendantIds = (rootId: string): string[] => {
    const result: string[] = [];
    const q = [...(byParent.get(rootId) ?? [])];
    const visited = new Set<string>();
    while (q.length > 0) {
      const curr = q.shift()!;
      if (visited.has(curr.id)) continue;
      visited.add(curr.id);
      result.push(curr.id);
      const kids = byParent.get(curr.id);
      if (kids) q.push(...kids);
    }
    return result;
  };

  const out: ArrangedModalRow[] = [];
  const globalVisited = new Set<string>();
  const walk = (meta: SessionMeta, depth: number, stack: Set<string>, isLastChild: boolean): void => {
    if (stack.has(meta.id) || globalVisited.has(meta.id)) return;
    stack.add(meta.id);
    globalVisited.add(meta.id);

    const children = byParent.get(meta.id) ?? [];
    const directParent = meta.parentId ? byId.get(meta.parentId) : undefined;

    out.push({
      meta,
      depth,
      isBranch: depth > 0,
      isLastChild,
      hasChildren: children.length > 0,
      childrenIds: collectDescendantIds(meta.id),
      parentEngine: directParent?.engine,
    });

    children.forEach((child, index) => {
      walk(child, Math.min(depth + 1, 3), stack, index === children.length - 1);
    });

    stack.delete(meta.id);
  };

  for (const r of roots) {
    walk(r, 0, new Set(), false);
  }

  // 兜底：若存在孤岛未遍历，将未访问的节点作为 root 补全，确保零漏单
  if (out.length < sessions.length) {
    for (const s of sessions) {
      if (!globalVisited.has(s.id)) {
        walk(s, 0, new Set(), false);
      }
    }
  }
  return out;
}

/** 沿深度栈过滤被折叠的子分支 */
function filterCollapsedRows(
  rows: ArrangedModalRow[],
  collapsedIds: ReadonlySet<string>,
): Array<ArrangedModalRow & { childrenCollapsed: boolean }> {
  const stack: { depth: number; collapsed: boolean }[] = [];
  const result: Array<ArrangedModalRow & { childrenCollapsed: boolean }> = [];

  for (const row of rows) {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top || top.depth < row.depth) break;
      stack.pop();
    }
    const hidden = stack.some((e) => e.collapsed);
    const childrenCollapsed = collapsedIds.has(row.meta.id);

    if (!hidden) {
      result.push({
        ...row,
        childrenCollapsed,
      });
    }

    stack.push({ depth: row.depth, collapsed: childrenCollapsed });
  }

  return result;
}

/** 桌面端单行导轨组件 */
function ModalBranchRail({ depth, isLastChild }: { depth: number; isLastChild: boolean }): JSX.Element {
  const trunkLeft = (depth - 1) * 18 + 14;
  return (
    <div className="pointer-events-none absolute bottom-0 left-0 top-0 overflow-visible" aria-hidden="true">
      {/* 顶部垂线下拉 */}
      <span
        className="absolute top-0 w-[1.5px] bg-line/60"
        style={{ left: trunkLeft, height: '50%' }}
      />
      {/* 拐角横向引线 */}
      <span
        className="absolute rounded-bl-[6px] border-b-[1.5px] border-l-[1.5px] border-line/60"
        style={{
          left: trunkLeft,
          top: 'calc(50% - 6px)',
          width: 10,
          height: 6,
        }}
      />
      {/* 向下贯通至下一个兄弟 */}
      {!isLastChild && (
        <span
          className="absolute bottom-0 w-[1.5px] bg-line/60"
          style={{ left: trunkLeft, top: '50%' }}
        />
      )}
    </div>
  );
}

export function SessionPickerModal({
  open,
  selectedIds,
  maxSelectable,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** 已在目标列表中的会话（行内打勾置灰，不可取消）。 */
  selectedIds: string[];
  /** 可选总数上限（含已置灰项；并行任务传 CRON_PARALLEL_MAX_TARGETS，串行不传=不限）。
   *  达上限后未勾行不可再选，组头/分支全选只补到上限为止。 */
  maxSelectable?: number;
  /** 确认回调：返回勾选全集（含已置灰项），由父级并表去重。 */
  onConfirm: (ids: string[]) => void;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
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

  useEscClose(open, onClose);
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);

  // 搜索 + 时间筛选叠加 → 按所选字段倒序 → 按首次出现顺序建组（组序由组内最近
  // 活跃自然决定，与移动端同口径）；排序与行内 timeAgo 均跟随所选时间字段。
  const groups = useMemo<SessionGroup[]>(() => {
    const q = query.trim().toLowerCase();
    const minTs = rangeMinTs(timeRange);
    const tsOf = (m: SessionMeta): number => (timeField === 'created' ? m.createdAt : m.updatedAt);
    const sorted = sessions
      .filter(pickable)
      .filter((m) => !q || m.title.toLowerCase().includes(q))
      .filter((m) => tsOf(m) >= minTs)
      .slice()
      .sort((a, b) => tsOf(b) - tsOf(a));
    const map = new Map<string, SessionMeta[]>();
    for (const m of sorted) {
      const source = worktreeDisplayRoot(m.worktree, m.cwd);
      const key = m.chatMode === 'work' && source ? source : '';
      const list = map.get(key);
      if (list) list.push(m);
      else map.set(key, [m]);
    }
    return [...map.entries()].map(([key, list]) => ({
      key,
      label: key ? baseName(key) : t('cronPickerChats'),
      isChat: !key,
      sessions: list,
    }));
  }, [sessions, query, timeField, timeRange, t]);

  if (!mounted) return null;

  const preselected = new Set(selectedIds);
  const added = [...checked].filter((id) => !preselected.has(id));
  /** 达上限后新增勾选被拦截（取消已有勾选不受限）。 */
  const capped = maxSelectable !== undefined && checked.size >= maxSelectable;
  const toggle = (id: string): void => {
    if (preselected.has(id)) return;
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (maxSelectable === undefined || next.size < maxSelectable) next.add(id);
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
  /** 组头全选：非全选 → 勾上组内当前可见的非 preselected 行（上限内能勾多少勾多少）；
   *  全选 → 移除这些行。 */
  const toggleGroup = (rows: SessionMeta[], allOn: boolean): void => {
    setChecked((prev) => {
      const next = new Set(prev);
      for (const m of rows) {
        if (allOn) next.delete(m.id);
        else if (maxSelectable === undefined || next.size < maxSelectable) next.add(m.id);
      }
      return next;
    });
  };

  return (
    <div className={`fixed inset-0 z-50 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
      <div
        className={`flex max-h-[80vh] w-[520px] flex-col overflow-hidden rounded-[24px] border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <span className="text-sm font-semibold">{t('cronPickerTitle')}</span>
          <button onClick={onClose} className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-ink">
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
              // 组头三态只统计当前可见（搜索+时间筛选后）的非 preselected 行。
              const rows = g.sessions.filter((m) => !preselected.has(m.id));
              const onCount = rows.filter((m) => checked.has(m.id)).length;
              const tri: 'all' | 'some' | 'none' = rows.length > 0 && onCount === rows.length ? 'all' : onCount > 0 ? 'some' : 'none';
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
                      {g.isChat ? <MessageSquare size={11} /> : <Folder size={11} />}
                    </span>
                    <Tip content={g.label} onlyOverflow>
                      <span className="min-w-0 flex-1 truncate">{g.label}</span>
                    </Tip>
                    {rows.length > 0 && (
                      <span className="shrink-0 tabular-nums">{t('cronPickerSelCount', { n: onCount, total: rows.length })}</span>
                    )}
                  </button>
                  <div className="space-y-0.5">
                    {(() => {
                      const arranged = arrangeModalSessions(g.sessions, sessions);
                      const visibleRows = filterCollapsedRows(arranged, collapsedIds);
                      return visibleRows.map((row) => {
                        const m = row.meta;
                        const isPre = preselected.has(m.id);
                        const on = checked.has(m.id);
                        const isSwitched = Boolean(row.isBranch && row.parentEngine && row.parentEngine !== m.engine);
                        const branchFamily = [m.id, ...row.childrenIds].filter((id) => !preselected.has(id));
                        const allBranchOn = branchFamily.length > 0 && branchFamily.every((id) => checked.has(id));

                        const toggleBranch = (e: React.MouseEvent): void => {
                          e.stopPropagation();
                          setChecked((prev) => {
                            const next = new Set(prev);
                            for (const id of branchFamily) {
                              if (allBranchOn) next.delete(id);
                              else if (maxSelectable === undefined || next.size < maxSelectable) next.add(id);
                            }
                            return next;
                          });
                        };

                        // 达上限后未勾行置灰不可选（已勾行可正常取消）。
                        const blocked = !isPre && !on && capped;

                        return (
                          <div
                            key={m.id}
                            onClick={() => toggle(m.id)}
                            aria-disabled={isPre || blocked}
                            className={`group relative flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left transition ${
                              isPre || blocked ? 'cursor-not-allowed opacity-50' : 'hover:bg-bg-hover'
                            }`}
                            style={{ paddingLeft: `${row.depth * 18 + 8}px` }}
                          >
                            {/* 分支拐角导轨引线 */}
                            {row.isBranch && <ModalBranchRail depth={row.depth} isLastChild={row.isLastChild} />}

                            {/* 折叠/展开微型插槽或占位 */}
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                              {row.hasChildren ? (
                                <button
                                  type="button"
                                  tabIndex={-1}
                                  onClick={(e) => toggleCollapse(m.id, e)}
                                  aria-label={row.childrenCollapsed ? '展开分支' : '折叠分支'}
                                  className="flex h-3.5 w-3.5 items-center justify-center text-ink-faint transition hover:text-ink"
                                >
                                  <ChevronRight
                                    size={11}
                                    className={`transition-transform duration-150 ${row.childrenCollapsed ? '' : 'rotate-90'}`}
                                  />
                                </button>
                              ) : null}
                            </span>

                            {/* Checkbox */}
                            <span
                              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                                on ? (isPre ? 'border-line bg-bg-active text-ink-faint' : 'border-accent bg-accent text-white') : 'border-line bg-bg-input'
                              }`}
                            >
                              {on && <Check size={11} />}
                            </span>

                            {/* 引擎图标 + 切引擎/分支微标 */}
                            <span className="flex shrink-0 items-center gap-1 self-center">
                              {isSwitched ? (
                                <Tip content={t('cronPickerSwitched', { engine: row.parentEngine ?? '' })}>
                                  <span className="text-[10px] font-semibold text-accent">⇄</span>
                                </Tip>
                              ) : row.isBranch ? (
                                <Tip content={t('cronPickerBranch')}>
                                  <span className="text-[10px] text-ink-faint">↳</span>
                                </Tip>
                              ) : null}
                              <EngineIcon engine={m.engine} size={13} className="text-ink-faint" />
                            </span>

                            {/* 标题 */}
                            <Tip content={m.title} onlyOverflow>
                              <span className={`min-w-0 flex-1 truncate text-[13px] ${isPre ? 'text-ink-faint' : 'text-ink'}`}>{m.title}</span>
                            </Tip>

                            {/* 父节点有子分支时：全选本分支快捷按钮 */}
                            {row.hasChildren && branchFamily.length > 1 && !isPre && (
                              <Tip content={allBranchOn ? t('cronPickerDeselectBranch') : t('cronPickerSelectBranch')}>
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
                              {timeAgo(timeField === 'created' ? m.createdAt : m.updatedAt)}
                            </span>
                          </div>
                        );
                      });
                    })()}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          {maxSelectable !== undefined && capped && (
            <span className="mr-auto text-[11px] text-warn">{t('cronPickerCapHint', { n: maxSelectable })}</span>
          )}
          <button onClick={onClose} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button
            disabled={added.length === 0}
            onClick={() => onConfirm([...checked])}
            className="rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white hover:opacity-90 disabled:opacity-60"
          >
            {t('cronPickerConfirm', { n: added.length })}
          </button>
        </div>
      </div>
    </div>
  );
}
