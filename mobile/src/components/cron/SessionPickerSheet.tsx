/**
 * SessionPickerSheet — 定时任务「绑定对话」目标选择器（桌面 SessionPickerModal 的移动端同构）：
 * 搜索 + 时间筛选（创建/更新字段 × 范围预设）+ 按项目/聊天分组的复选会话列表。列表取自
 * remoteStore sessions（服务端 isRemoteVisible 已过滤：已归档 / 赛马角色会话 / sidechat
 * 分支天然不在其中）；已在目标列表里的会话打勾置灰（不可取消），新勾选的经底部
 * 「添加 N 个对话」一次性并入。组头三态全选作用于「搜索 + 时间筛选后的当前可见子集」，
 * preselected 行不参与。含搜索输入 → 禁止点遮罩关闭（防误触丢选择），只允许 ✕ /
 * 系统返回 / 确认按钮关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, Folder, MessageSquare, Minus, Search, X } from 'lucide-react';

import { arrangeSessions, filterCollapsedBranches } from '../sessionTree';

import type { SessionSummary } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { useI18nStore, useT } from '../../i18n';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { haptics } from '../../services/haptics';
import { Sheet } from '../Sheet';
import { EngineIcon } from '../EngineIcon';
import { Segmented } from '../Segmented';

function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

/** 相对时间短格式（与 CronSheet timeAgo 同口径：刚刚 / Nm / Nh / Nd）。 */
function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const isZh = useI18nStore.getState().locale === 'zh';
  if (diff < 60_000) return isZh ? '刚刚' : 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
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

/** 移动端会话选择器单行导轨组件（1.5px 极简半透明圆角引线） */
function PickerBranchRail({ depth, isLastChild }: { depth: number; isLastChild: boolean }): JSX.Element {
  const isDepth2 = depth >= 2;
  const trunkLeft = isDepth2 ? 22 : 8;
  const lineColor = 'color-mix(in srgb, var(--ink) 12%, transparent)';
  return (
    <div className="pointer-events-none absolute bottom-0 left-0 top-0 overflow-visible" aria-hidden="true">
      {/* 顶部进线 */}
      <span
        className="absolute top-0 w-[1.5px]"
        style={{ left: trunkLeft, height: '50%', background: lineColor }}
      />
      {/* 拐角横向弧线 */}
      <span
        className="absolute rounded-bl-[10px]"
        style={{
          left: trunkLeft,
          top: 'calc(50% - 10px)',
          width: 14,
          height: 10,
          borderLeft: `1.5px solid ${lineColor}`,
          borderBottom: `1.5px solid ${lineColor}`,
        }}
      />
      {/* 若非末尾兄弟，向下延展 */}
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
  maxSelectable,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** 已在目标列表中的会话（行内打勾置灰，不可取消）。 */
  selectedIds: string[];
  /** 可选总数上限（含已置灰项；并行任务传 CRON_PARALLEL_MAX_TARGETS，串行不传=不限）。
   *  达上限后未勾行不可再选，组头全选只补到上限为止。 */
  maxSelectable?: number;
  /** 确认回调：返回勾选全集（含已置灰项），由父级并表去重。 */
  onConfirm: (ids: string[]) => void;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const sessions = useRemoteStore((s) => s.sessions);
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
  /** 达上限后新增勾选被拦截（取消已有勾选不受限）。 */
  const capped = maxSelectable !== undefined && checked.size >= maxSelectable;
  const toggle = (id: string): void => {
    if (preselected.has(id)) return;
    if (!checked.has(id) && capped) return;
    haptics.selection();
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (maxSelectable === undefined || next.size < maxSelectable) next.add(id);
      return next;
    });
  };
  /** 组头全选：非全选 → 勾上组内当前可见的非 preselected 行（上限内能勾多少勾多少）；
   *  全选 → 移除这些行。 */
  const toggleGroup = (rows: SessionSummary[], allOn: boolean): void => {
    if (rows.length === 0) return;
    haptics.selection();
    setChecked((prev) => {
      const next = new Set(prev);
      for (const m of rows) {
        if (allOn) next.delete(m.id);
        else if (maxSelectable === undefined || next.size < maxSelectable) next.add(m.id);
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
    <Sheet open={open} onClose={onClose} dock portal dismissable={false} cardClassName="h-[85vh] max-h-[88vh] flex flex-col">
      {/* 吸顶毛玻璃 Header（无 border-b 硬线） */}
      <div
        className="flex shrink-0 items-center justify-between px-4 py-3 select-none z-10"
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
          groups.map((g) => {
            // 组头三态只统计当前可见（搜索+时间筛选后）的非 preselected 行。
            const rows = g.sessions.filter((m) => !preselected.has(m.id));
            const onCount = rows.filter((m) => checked.has(m.id)).length;
            const tri: 'all' | 'some' | 'none' = rows.length > 0 && onCount === rows.length ? 'all' : onCount > 0 ? 'some' : 'none';
            return (
              <div key={g.key || '__chat__'} className="pb-1.5">
                {/* 组头整行热区：三态全选（作用于当前筛选结果）；图标槽与行同轴、文字起始列贯通 */}
                <div
                  onClick={() => toggleGroup(rows, tri === 'all')}
                  aria-label={rows.length > 0 ? t('cronPickerGroupToggle') : undefined}
                  className="flex w-full items-center gap-2.5 rounded-xl px-1.5 py-1 text-left text-[11px] font-medium text-ink-faint transition active:bg-bg-hover"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center self-center">
                    {rows.length > 0 && (
                      <span
                        className={`flex h-4 w-4 items-center justify-center rounded border transition ${
                          tri === 'none' ? 'border-line bg-bg-input' : 'border-accent bg-accent text-white'
                        }`}
                      >
                        {tri === 'all' && <Check size={11} />}
                        {tri === 'some' && <Minus size={11} />}
                      </span>
                    )}
                  </span>
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                    {g.isChat ? <MessageSquare size={13} /> : <Folder size={13} />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{g.label}</span>
                  {rows.length > 0 && (
                    <span className="shrink-0 tabular-nums">{t('cronPickerSelCount', { n: onCount, total: rows.length })}</span>
                  )}
                </div>
                <div className="space-y-0.5">
                  {(() => {
                    const arranged = arrangeSessions(g.sessions, sessions);
                    const visibleRows = filterCollapsedBranches(arranged, collapsedBranchIds);
                    return visibleRows.map((row) => {
                      const m = row.session;
                      const isPre = preselected.has(m.id);
                      const on = checked.has(m.id);
                      const isSwitched = Boolean(row.isBranch && row.parentEngine && row.parentEngine !== m.engine);
                      // 达上限后未勾行置灰不可选（已勾行可正常取消）。
                      const blocked = !isPre && !on && capped;

                      return (
                        <div
                          key={m.id}
                          onClick={() => toggle(m.id)}
                          aria-disabled={isPre || blocked}
                          className={`relative flex w-full items-center gap-2 rounded-xl py-2 pr-1.5 text-left transition ${
                            isPre || blocked ? 'cursor-not-allowed opacity-50' : 'active:bg-bg-hover'
                          }`}
                          style={{
                            paddingLeft: row.depth === 1 ? '22px' : row.depth >= 2 ? '38px' : '6px',
                          }}
                        >
                          {/* 分支导轨引线 */}
                          {row.isBranch && <PickerBranchRail depth={row.depth} isLastChild={row.isLastChild} />}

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
                                on ? (isPre ? 'border-line bg-bg-active text-ink-faint' : 'border-accent bg-accent text-white') : 'border-line bg-bg-input'
                              }`}
                            >
                              {on && <Check size={11} />}
                            </span>
                          </button>

                          {/* 引擎图标 + 切引擎/分支微标 */}
                          <span className="flex shrink-0 items-center gap-1 self-center">
                            {isSwitched ? (
                              <span className="text-[10px] font-semibold text-accent">⇄</span>
                            ) : row.isBranch ? (
                              <span className="text-[10px] text-ink-faint">↳</span>
                            ) : null}
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                              <EngineIcon engine={m.engine} size={14} />
                            </span>
                          </span>

                          {/* 标题 */}
                          <span className={`min-w-0 flex-1 truncate text-[13px] ${isPre ? 'text-ink-faint' : 'text-ink'}`}>{m.title}</span>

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
                            {timeAgo(tsOf(m, timeField))}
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

      {/* 底部金色通栏主按钮（达上限时上方给出提示） */}
      <div className="shrink-0 px-4 pb-4 pt-2">
        {maxSelectable !== undefined && capped && (
          <div className="pb-1.5 text-center text-[11px] text-warn">{t('cronPickerCapHint', { n: maxSelectable })}</div>
        )}
        <button
          type="button"
          disabled={added.length === 0}
          onClick={() => {
            haptics.impact('light');
            onConfirm([...checked]);
          }}
          className="w-full rounded-xl py-2.5 text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
        >
          {t('cronPickerConfirm', { n: added.length })}
        </button>
      </div>
    </Sheet>
  );
}
