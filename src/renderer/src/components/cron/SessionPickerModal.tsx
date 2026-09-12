/**
 * SessionPickerModal — 定时任务「绑定对话」目标选择器：搜索 + 时间筛选 + 按项目/聊天
 * 分组的复选会话列表（与移动端 SessionPickerSheet 同口径同排序）。列表取自 chatStore
 * sessions，排除已归档 / 赛马角色会话 / sidechat 分支；已在目标列表里的会话打勾置灰
 * （不可取消），新勾选的经底部「添加 N 个对话」一次性并入。组头三态全选作用于
 * 「搜索 + 时间筛选后的当前可见子集」，preselected 行不参与。含搜索输入 → 禁止
 * click-outside 关闭（防误触丢选择），只允许 Esc / 取消 / 确认按钮关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Folder, MessageSquare, Minus, Search, X } from 'lucide-react';

import type { SessionMeta } from '@shared/types';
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

export function SessionPickerModal({
  open,
  selectedIds,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** 已在目标列表中的会话（行内打勾置灰，不可取消）。 */
  selectedIds: string[];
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

  // 每次打开重置勾选集、搜索词与时间筛选（selectedIds 取打开瞬间快照即可）。
  useEffect(() => {
    if (!open) return;
    setChecked(new Set(selectedIds));
    setQuery('');
    setTimeField('updated');
    setTimeRange('all');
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
  const toggle = (id: string): void => {
    if (preselected.has(id)) return;
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  /** 组头全选：非全选 → 勾上组内当前可见的非 preselected 行；全选 → 移除这些行。 */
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
                    {g.sessions.map((m) => {
                      const isPre = preselected.has(m.id);
                      const on = checked.has(m.id);
                      return (
                        <button
                          key={m.id}
                          onClick={() => toggle(m.id)}
                          aria-disabled={isPre}
                          className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                            isPre ? 'cursor-not-allowed opacity-50' : 'hover:bg-bg-hover'
                          }`}
                        >
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                              on ? (isPre ? 'border-line bg-bg-active text-ink-faint' : 'border-accent bg-accent text-white') : 'border-line bg-bg-input'
                            }`}
                          >
                            {on && <Check size={11} />}
                          </span>
                          <EngineIcon engine={m.engine} size={13} className="shrink-0 self-center text-ink-faint" />
                          <Tip content={m.title} onlyOverflow>
                            <span className={`min-w-0 flex-1 truncate text-[13px] ${isPre ? 'text-ink-faint' : 'text-ink'}`}>{m.title}</span>
                          </Tip>
                          <span className="shrink-0 whitespace-nowrap text-right text-[10px] tabular-nums text-ink-faint">
                            {timeAgo(timeField === 'created' ? m.createdAt : m.updatedAt)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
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
