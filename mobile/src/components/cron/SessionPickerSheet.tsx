/**
 * SessionPickerSheet — 定时任务「绑定对话」目标选择器（桌面 SessionPickerModal 的移动端同构）：
 * 搜索 + 按项目/聊天分组的复选会话列表。列表取自 remoteStore sessions
 * （服务端 isRemoteVisible 已过滤：已归档 / 赛马角色会话 / sidechat 分支天然不在其中）；
 * 已在目标列表里的会话打勾置灰（不可取消），新勾选的经底部「添加 N 个对话」一次性并入。
 * 含搜索输入 → 禁止点遮罩关闭（防误触丢选择），只允许 ✕ / 系统返回 / 确认按钮关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Folder, MessageSquare, Search, X } from 'lucide-react';

import type { SessionSummary } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { useT } from '../../i18n';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { haptics } from '../../services/haptics';
import { Sheet } from '../Sheet';
import { EngineIcon } from '../EngineIcon';

function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

interface SessionGroup {
  key: string;
  label: string;
  isChat: boolean;
  sessions: SessionSummary[];
}

export function SessionPickerSheet({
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
  const sessions = useRemoteStore((s) => s.sessions);
  const [query, setQuery] = useState('');
  const [checked, setChecked] = useState<Set<string>>(() => new Set(selectedIds));

  // 每次打开重置勾选集与搜索词（selectedIds 取打开瞬间快照即可）。
  useEffect(() => {
    if (!open) return;
    setChecked(new Set(selectedIds));
    setQuery('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useBackIntercept(open, onClose, { modal: 'cron-session-picker' });

  // 按项目/聊天分组（与首页 groupSessions 同口径：worktree 归源项目组，纯聊天归「聊天」组）；
  // 组序由最近活跃自然决定，组内按 updatedAt 倒序。
  const groups = useMemo<SessionGroup[]>(() => {
    const q = query.trim().toLowerCase();
    const sorted = sessions
      .filter((m) => !q || m.title.toLowerCase().includes(q))
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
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
  }, [sessions, query, t]);

  const preselected = new Set(selectedIds);
  const added = [...checked].filter((id) => !preselected.has(id));
  const toggle = (id: string): void => {
    if (preselected.has(id)) return;
    haptics.selection();
    setChecked((prev) => {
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

      {/* 会话列表（按项目/聊天分组） */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2">
        {groups.length === 0 ? (
          <div className="py-12 text-center text-[12.5px] text-ink-faint">{t('cronPickerEmpty')}</div>
        ) : (
          groups.map((g) => (
            <div key={g.key || '__chat__'} className="pb-1.5">
              <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2.5 text-[11px] font-medium text-ink-faint">
                {g.isChat ? <MessageSquare size={11} className="shrink-0 self-center" /> : <Folder size={11} className="shrink-0 self-center" />}
                <span className="truncate">{g.label}</span>
              </div>
              <div className="space-y-0.5">
                {g.sessions.map((m) => {
                  const isPre = preselected.has(m.id);
                  const on = checked.has(m.id);
                  return (
                    <div
                      key={m.id}
                      onClick={() => toggle(m.id)}
                      aria-disabled={isPre}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-1.5 py-2 text-left transition ${
                        isPre ? 'cursor-not-allowed opacity-50' : 'active:bg-bg-hover'
                      }`}
                    >
                      {/* checkbox 独立盲操区（与行点击解耦的自身热区） */}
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
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                        <EngineIcon engine={m.engine} size={14} />
                      </span>
                      <span className={`min-w-0 flex-1 truncate text-[13px] ${isPre ? 'text-ink-faint' : 'text-ink'}`}>{m.title}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {/* 底部金色通栏主按钮 */}
      <div className="shrink-0 px-4 pb-4 pt-2">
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
