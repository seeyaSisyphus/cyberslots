/**
 * SessionPickerSheet — 定时任务「绑定对话」目标选择器（桌面 SessionPickerModal 的移动端同构）：
 * 搜索 + 时间筛选（创建/更新字段 × 范围预设）+ 按项目/聊天分组的复选会话列表。列表取自
 * remoteStore sessions（服务端 isRemoteVisible 已过滤：已归档 / 赛马角色会话 / sidechat
 * 分支天然不在其中）；双向管理——已在目标列表里的会话照常打勾且可取消勾选，确认回调
 * 返回勾选全集由父级整体替换目标集（非并集合并）。组头三态全选作用于「搜索 + 时间
 * 筛选后的当前可见子集」（含已绑定行）。含搜索输入 → 禁止点遮罩关闭（防误触丢选择），
 * 只允许 ✕ / 系统返回 / 确认按钮关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, Folder, MessageSquare, Minus, Search, X } from 'lucide-react';

import { rangeMinTs, type TimeRange } from '@shared/dates';
import { baseName, timeAgo } from '@shared/format';
import { arrangeSessions, filterCollapsedBranches, mergeSessionUniverse, computeMobileRailProps } from '../sessionTree';

import type { SessionSummary } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { useI18nStore, useT } from '../../i18n';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { haptics } from '../../services/haptics';
import { Sheet } from '../Sheet';
import { EngineIcon } from '../EngineIcon';
import { Segmented } from '../Segmented';

type TimeField = 'created' | 'updated';
// TimeRange 与 rangeMinTs 已下沉 @shared/dates（与桌面端 SessionPickerModal 同一口径）。

/** 所选字段的时间戳：createdAt 为可选投影，旧桌面不下发时回退 updatedAt（规则 75）。 */
function tsOf(m: SessionSummary, field: TimeField): number {
  return field === 'created' ? (m.createdAt ?? m.updatedAt) : m.updatedAt;
}

interface SessionGroup {
  key: string;
  label: string;
  isChat: boolean;
  sessions: SessionSummary[];
}

/** 移动端会话选择器单行导轨组件（1.5px 极简半透明圆角引线，与父级 Checkbox 中心绝对同轴贯通） */
function PickerBranchRail({
  depth,
  isLastChild,
  hasAncestorSibling = false,
}: {
  depth: number;
  isLastChild: boolean;
  hasAncestorSibling?: boolean;
}): JSX.Element {
  const isDepth2 = depth >= 2;
  // depth=1 导轨干线钉在 left: 24px（对齐上一级 depth=0 Checkbox 中心 24px）；
  // depth=2 钉在 left: 44px（对齐上一级 depth=1 Checkbox 中心 44px）
  const trunkLeft = isDepth2 ? 44 : 24;
  const lineColor = 'color-mix(in srgb, var(--ink) 12%, transparent)';
  return (
    <div
      className="pointer-events-none absolute -top-0.5 bottom-0 left-0 overflow-visible"
      aria-hidden="true"
    >
      {/* 祖先层级穿透线：当 depth >= 2 且一级兄弟分支在后续仍有存活，在 left: 24px 处整行贯穿 */}
      {isDepth2 && hasAncestorSibling && (
        <span
          className="absolute bottom-0 top-0 w-[1.5px]"
          style={{ left: 24, background: lineColor }}
        />
      )}
      {/* 顶部进线：自上一行底边无缝垂下至拐角弧线顶端 */}
      <span
        className="absolute top-0 w-[1.5px]"
        style={{ left: trunkLeft, height: 'calc(50% - 7px)', background: lineColor }}
      />
      {/* 拐角横向弧线：高 8px 底边锁定在 50% 轴线，以 8px 饱满圆角平滑拐向右侧 12px 严密贴合 Checkbox 方块左边框 */}
      <span
        className="absolute rounded-bl-[8px]"
        style={{
          left: trunkLeft,
          top: 'calc(50% - 8px)',
          width: 12,
          height: 8,
          borderLeft: `1.5px solid ${lineColor}`,
          borderBottom: `1.5px solid ${lineColor}`,
        }}
      />
      {/* 若非末尾兄弟，主干轴自 50% 拐弯处向下贯通至本行底部（bottom: 0），末尾兄弟绝无任何多余下延线 */}
      {!isLastChild && (
        <span
          className="absolute bottom-0 w-[1.5px]"
          style={{ left: trunkLeft, top: '50%', background: lineColor }}
        />
      )}
    </div>
  );
}

export function SessionPickerSheet({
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
  const sessions = useRemoteStore((s) => s.sessions);
  const archivedSessions = useRemoteStore((s) => s.archivedSessions);
  // 树形宇宙含归档成员：父级归档后子会话仍沿 parentId 链挂靠最近存活祖先。
  const treeUniverse = useMemo(
    () => mergeSessionUniverse(sessions, archivedSessions),
    [sessions, archivedSessions],
  );
  const [query, setQuery] = useState('');
  const [timeField, setTimeField] = useState<TimeField>('updated');
  const [timeRange, setTimeRange] = useState<TimeRange>('all');
  const [checked, setChecked] = useState<Set<string>>(() => new Set(selectedIds));
  const [collapsedBranchIds, setCollapsedBranchIds] = useState<Set<string>>(() => new Set());

  // 每次打开重置勾选集、搜索词与时间筛选（selectedIds 取打开瞬间快照即可）。
  useEffect(() => {
    if (!open) return;
    setChecked(new Set(selectedIds));
    setQuery('');
    setTimeField('updated');
    setTimeRange('all');
    setCollapsedBranchIds(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useBackIntercept(open, onClose, { modal: 'cron-session-picker' });

  // 按项目/聊天分组（与首页 groupSessions 同口径：worktree 归源项目组，纯聊天归「聊天」组）；
  // 搜索 + 时间筛选叠加后按所选字段倒序，组序由首次出现顺序（组内最近活跃）自然决定。
  const groups = useMemo<SessionGroup[]>(() => {
    const q = query.trim().toLowerCase();
    const minTs = rangeMinTs(timeRange);
    const sorted = sessions
      .filter((m) => !q || m.title.toLowerCase().includes(q))
      .filter((m) => tsOf(m, timeField) >= minTs)
      .slice()
      .sort((a, b) => tsOf(b, timeField) - tsOf(a, timeField));
    const map = new Map<string, SessionSummary[]>();
    for (const m of sorted) {
      const key = m.chatMode === 'work' && (m.worktreeSource ?? m.cwd) ? (m.worktreeSource ?? m.cwd)! : '';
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

  const preselected = new Set(selectedIds);
  const added = [...checked].filter((id) => !preselected.has(id));
  const removed = [...preselected].filter((id) => !checked.has(id));
  const dirty = added.length > 0 || removed.length > 0;
  const toggle = (id: string): void => {
    haptics.selection();
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  /** 组头全选：非全选 → 勾上组内当前可见行；全选 → 移除这些行。 */
  const toggleGroup = (rows: SessionSummary[], allOn: boolean): void => {
    if (rows.length === 0) return;
    haptics.selection();
    setChecked((prev) => {
      const next = new Set(prev);
      for (const m of rows) {
        if (allOn) next.delete(m.id);
        else next.add(m.id);
      }
      return next;
    });
  };

  const toggleCollapse = (id: string, e: React.MouseEvent): void => {
    e.stopPropagation();
    setCollapsedBranchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <Sheet open={open} onClose={onClose} dock high portal dismissable={false} cardClassName="flex flex-col">
      {/* 吸顶毛玻璃 Header（无 border-b 硬线，双重圆角保护） */}
      <div
        className="flex shrink-0 items-center justify-between px-4 py-3 select-none z-10 rounded-t-sheet"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <span className="text-[15px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
          {t('cronPickerTitle')}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('close')}
        >
          <X size={17} />
        </button>
      </div>

      {/* 搜索框（rounded-[14px] 圆角矩形 + pt-3 pb-2 留白） */}
      <div className="shrink-0 px-4 pb-2 pt-3">
        <div className="relative flex items-center">
          <Search size={14} className="pointer-events-none absolute left-3 text-ink-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('cronPickerSearch')}
            className="w-full rounded-[14px] border border-line bg-bg-input py-2 pl-9 pr-8 text-[12.5px] text-ink outline-none transition focus:border-accent"
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              className="absolute right-2.5 flex h-5 w-5 items-center justify-center rounded-full text-ink-faint"
              aria-label={t('close')}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* 时间筛选：字段分段 + 范围预设 chips（单行放不下横向静默滚动） */}
      <div className="flex shrink-0 items-center gap-2 px-4 pb-1.5">
        <Segmented
          value={timeField}
          options={[
            { id: 'created', label: t('cronPickerFieldCreated') },
            { id: 'updated', label: t('cronPickerFieldUpdated') },
          ]}
          onChange={(id) => setTimeField(id as TimeField)}
          className="shrink-0"
        />
        <div className="scroll-quiet -mx-1 flex min-w-0 flex-1 gap-1.5 overflow-x-auto px-1 py-0.5">
          {(['all', 'today', 'd3', 'd7', 'd30'] as TimeRange[]).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => {
                haptics.selection();
                setTimeRange(r);
              }}
              className="shrink-0 whitespace-nowrap rounded-xl px-2.5 py-1 text-[12px] font-medium transition active:scale-[0.97]"
              style={{
                background: timeRange === r ? 'var(--accent-soft)' : 'var(--bg-panel)',
                color: timeRange === r ? 'var(--accent)' : 'var(--ink-soft)',
              }}
            >
              {r === 'all'
                ? t('cronPickerRangeAll')
                : r === 'today'
                  ? t('cronPickerRangeToday')
                  : r === 'd3'
                    ? t('cronPickerRange3d')
                    : r === 'd7'
                      ? t('cronPickerRange7d')
                      : t('cronPickerRange30d')}
            </button>
          ))}
        </div>
      </div>

      {/* 会话列表（按项目/聊天分组） */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2">
        {groups.length === 0 ? (
          <div className="py-12 text-center text-[12.5px] text-ink-faint">{t('cronPickerEmpty')}</div>
        ) : (
          groups.map((g, gIdx) => {
            // 组头三态统计当前可见（搜索+时间筛选后）的全部行（含已绑定行）。
            const rows = g.sessions;
            const onCount = rows.filter((m) => checked.has(m.id)).length;
            const tri: 'all' | 'some' | 'none' = rows.length > 0 && onCount === rows.length ? 'all' : onCount > 0 ? 'some' : 'none';
            return (
              <div key={g.key || '__chat__'} className={gIdx === 0 ? 'pb-2' : 'pt-2.5 pb-2'}>
                {/* 组头整行热区：三态全选（作用于当前筛选结果）；独立圆角底衬 Section Header，消除与旗下对话混淆 */}
                <div
                  onClick={() => toggleGroup(rows, tri === 'all')}
                  aria-label={rows.length > 0 ? t('cronPickerGroupToggle') : undefined}
                  className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition active:scale-[0.99] select-none"
                  style={{
                    background: 'var(--bg-hover)',
                    color: 'var(--ink)',
                  }}
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center self-center">
                    {rows.length > 0 && (
                      <span
                        className={`flex h-4 w-4 items-center justify-center rounded border transition ${
                          tri === 'none' ? 'border-line bg-bg-input' : 'border-accent bg-accent text-white'
                        }`}
                      >
                        {tri === 'all' && <Check size={11} strokeWidth={2.5} />}
                        {tri === 'some' && <Minus size={11} strokeWidth={2.5} />}
                      </span>
                    )}
                  </span>
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center self-center">
                    {g.isChat ? (
                      <MessageSquare size={13} className="text-ink-soft" />
                    ) : (
                      <Folder size={13} style={{ color: 'var(--accent)' }} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
                    {g.label}
                  </span>
                  {rows.length > 0 && (
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-mono tabular-nums transition ${
                        onCount > 0
                          ? 'bg-accent-soft text-accent font-semibold'
                          : 'bg-bg-active text-ink-faint'
                      }`}
                    >
                      {t('cronPickerSelCount', { n: onCount, total: rows.length })}
                    </span>
                  )}
                </div>
                <div className="mt-1 space-y-0.5">
                  {(() => {
                    const arranged = arrangeSessions(g.sessions, treeUniverse);
                    const visibleRows = filterCollapsedBranches(arranged, collapsedBranchIds);
                    const railProps = computeMobileRailProps(visibleRows);
                    const lineColor = 'color-mix(in srgb, var(--ink) 12%, transparent)';
                    return visibleRows.map((row, idx) => {
                      const m = row.session;
                      const on = checked.has(m.id);
                      const isSwitched = Boolean(row.isBranch && row.parentEngine && row.parentEngine !== m.engine);

                      return (
                        <div
                          key={m.id}
                          onClick={() => toggle(m.id)}
                          className="relative flex w-full items-center gap-2 rounded-xl py-2 pr-1.5 text-left transition active:bg-bg-hover"
                          style={{
                            paddingLeft: row.depth === 1 ? '28px' : row.depth >= 2 ? '48px' : '8px',
                          }}
                        >
                          {/* 分支导轨引线 */}
                          {row.isBranch && (
                            <PickerBranchRail
                              depth={row.depth}
                              isLastChild={railProps[idx]?.isLastChild ?? row.isLastChild}
                              hasAncestorSibling={railProps[idx]?.hasAncestorSibling ?? false}
                            />
                          )}

                          {/* 父节点有展开的子分支时，从 Checkbox 底边向下引出垂直垂线贯通接续下一行 */}
                          {row.hasChildren && !row.childrenCollapsed && (
                            <span
                              className="pointer-events-none absolute w-[1.5px]"
                              style={{
                                left: row.depth === 0 ? 24 : 44,
                                top: 'calc(50% + 8px)',
                                bottom: 0,
                                background: lineColor,
                              }}
                            />
                          )}

                          {/* checkbox 独立盲操区（与行点击解耦的自身热区，规则 63） */}
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggle(m.id);
                            }}
                            aria-label={m.title}
                            className="flex h-8 w-8 shrink-0 items-center justify-center self-center"
                          >
                            <span
                              className={`flex h-4 w-4 items-center justify-center rounded border transition ${
                                on ? 'border-accent bg-accent text-white' : 'border-line bg-bg-input'
                              }`}
                            >
                              {on && <Check size={11} />}
                            </span>
                          </button>

                          {/* 引擎图标 + 切引擎微标（仅跨引擎派生时呈现 ⇄，普通分支已由左侧导轨线完整表达，严禁重复渲染 ↳ 造成分叉） */}
                          <span className="flex shrink-0 items-center gap-1 self-center">
                            {isSwitched && (
                              <span className="text-[10px] font-semibold text-accent">⇄</span>
                            )}
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                              <EngineIcon engine={m.engine} size={14} />
                            </span>
                          </span>

                          {/* 标题 */}
                          <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{m.title}</span>

                          {/* 有子分支时折叠手风琴按钮 */}
                          {row.hasChildren && (
                            <button
                              type="button"
                              tabIndex={-1}
                              onClick={(e) => toggleCollapse(m.id, e)}
                              aria-label={row.childrenCollapsed ? '展开分支' : '折叠分支'}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition active:bg-bg-hover active:text-ink"
                            >
                              <ChevronRight
                                size={12}
                                className={`transition-transform duration-150 ${row.childrenCollapsed ? '' : 'rotate-90'}`}
                              />
                            </button>
                          )}

                          {/* 时间 */}
                          <span className="shrink-0 whitespace-nowrap text-right text-[10px] tabular-nums text-ink-faint">
                            {timeAgo(tsOf(m, timeField), useI18nStore.getState().locale)}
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

      {/* 底部金色通栏主按钮 */}
      <div className="shrink-0 px-4 pb-4 pt-2">
        <button
          type="button"
          disabled={!dirty}
          onClick={() => {
            haptics.impact('light');
            onConfirm([...checked]);
          }}
          className="w-full rounded-xl py-2.5 text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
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
    </Sheet>
  );
}
