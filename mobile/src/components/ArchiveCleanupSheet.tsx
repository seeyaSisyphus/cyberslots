/**
 * ArchiveCleanupSheet — 移动端已归档会话按天批量清理抽屉。
 * 对应桌面端 ArchivedView 中的按天清理逻辑，支持预设天数/自定义天数、实时匹配计数、预览与批量删除。
 */
import { useMemo, useState } from 'react';
import { CalendarX2, Check, Eye, Trash2, X } from 'lucide-react';

import {
  ARCHIVE_CLEANUP_PRESET_DAYS,
  clampArchiveCleanupDays,
  computeArchiveCleanupCutoff,
  DEFAULT_ARCHIVE_CLEANUP_DAYS,
  filterExpiredArchivedSessions,
} from '@shared/archiveModel';
import { Sheet } from './Sheet';
import { useT, useI18nStore } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';
import type { SessionSummary } from '../rpc/protocol';

export interface ArchiveCleanupSheetProps {
  open: boolean;
  onClose: () => void;
  sessions: SessionSummary[];
  days: number;
  onDaysChange: (days: number) => void;
  onPreview: () => void;
  onRunCleanup: () => void;
  onClearAll: () => void;
  /** 批量删除在途：抽屉整体只读（不可关、不可再触发破坏性动作）。 */
  busy?: boolean;
}

export function ArchiveCleanupSheet({
  open,
  onClose,
  sessions,
  days,
  onDaysChange,
  onPreview,
  onRunCleanup,
  onClearAll,
  busy = false,
}: ArchiveCleanupSheetProps): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const zh = locale === 'zh';
  const [customInputOpen, setCustomInputOpen] = useState(false);
  const [customDays, setCustomDays] = useState(String(days));

  useBackIntercept(open, () => { if (!busy) onClose(); }, { modal: 'archive-cleanup' });

  const isPreset = (ARCHIVE_CLEANUP_PRESET_DAYS as readonly number[]).includes(days);

  const cutoff = useMemo(() => computeArchiveCleanupCutoff(days), [days]);
  const matchCount = useMemo(
    () => filterExpiredArchivedSessions(sessions, cutoff).length,
    [sessions, cutoff],
  );

  const formatCutoff = (ts: number): string => {
    return new Date(ts).toLocaleDateString(zh ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    });
  };

  const handleSelectDays = (d: number): void => {
    haptics.selection();
    onDaysChange(d);
    setCustomInputOpen(false);
  };

  const handleApplyCustom = (): void => {
    const val = clampArchiveCleanupDays(customDays, DEFAULT_ARCHIVE_CLEANUP_DAYS);
    onDaysChange(val);
    setCustomInputOpen(false);
    haptics.selection();
  };

  return (
    <Sheet open={open} onClose={onClose} dock dismissable={!busy} cardClassName="p-4">
      {/* 头部标题与关闭按钮 */}
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-accent/15 text-accent">
            <CalendarX2 size={15} />
          </span>
          <span className="text-[15px] font-semibold text-ink">{t('archivedCleanup')}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label={t('close')}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
        >
          <X size={16} />
        </button>
      </div>

      {/* 说明文案 */}
      <div className="mb-3 text-[12px] leading-relaxed text-ink-faint">
        {zh
          ? '手动清理长期未活跃的归档会话以释放存储空间。归档数据默认永久保留，绝不会自动删除。'
          : 'Manually clean up inactive archived sessions to free storage. Archived data is kept forever by default and is never deleted automatically.'}
      </div>

      {/* 快捷天数分段胶囊 */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {ARCHIVE_CLEANUP_PRESET_DAYS.map((d) => {
          const active = !customInputOpen && days === d;
          return (
            <button
              key={d}
              type="button"
              onClick={() => handleSelectDays(d)}
              disabled={busy}
              className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-medium transition active:scale-95 disabled:opacity-50"
              style={
                active
                  ? { background: 'var(--accent)', color: '#fff', boxShadow: '0 2px 6px color-mix(in srgb, var(--accent) 30%, transparent)' }
                  : { background: 'color-mix(in srgb, var(--bg-panel) 80%, transparent)', border: '1px solid color-mix(in srgb, var(--line) 50%, transparent)', color: 'var(--ink-soft)' }
              }
            >
              {active && <Check size={12} strokeWidth={2.5} />}
              <span>{d} {t('archivedCleanupDays')}</span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={() => {
            haptics.selection();
            setCustomInputOpen((v) => !v);
          }}
          disabled={busy}
          className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-medium transition active:scale-95 disabled:opacity-50"
          style={
            customInputOpen || !isPreset
              ? { background: 'var(--accent)', color: '#fff', boxShadow: '0 2px 6px color-mix(in srgb, var(--accent) 30%, transparent)' }
              : { background: 'color-mix(in srgb, var(--bg-panel) 80%, transparent)', border: '1px solid color-mix(in srgb, var(--line) 50%, transparent)', color: 'var(--ink-soft)' }
          }
        >
          <span>{zh ? '自定义' : 'Custom'}</span>
          {!isPreset && !customInputOpen && <span className="text-[11px] opacity-80">({days}d)</span>}
        </button>
      </div>

      {/* 自定义天数输入框展开 */}
      {customInputOpen && (
        <div className="mb-3 flex items-center gap-2 rounded-xl bg-bg-panel p-2 border border-line/60">
          <span className="text-[12px] text-ink-soft">{zh ? '删除超过' : 'Older than'}</span>
          <input
            type="number"
            min={1}
            max={3650}
            autoFocus
            value={customDays}
            onChange={(e) => setCustomDays(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleApplyCustom(); }}
            className="w-16 rounded-lg border border-line bg-bg px-2 py-1 text-center font-mono text-[13px] text-ink outline-none focus:border-accent"
          />
          <span className="text-[12px] text-ink-soft">{zh ? '天的会话' : 'days'}</span>
          <button
            type="button"
            onClick={handleApplyCustom}
            disabled={busy}
            className="ml-auto rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-white shadow-xs transition active:scale-95 disabled:opacity-50"
          >
            {zh ? '确定' : 'Apply'}
          </button>
        </div>
      )}

      {/* 实时匹配结果提示卡片 */}
      <div
        className="mb-4 rounded-2xl p-3"
        style={{ background: 'color-mix(in srgb, var(--bg-panel) 80%, transparent)', border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)' }}
      >
        <div className="flex items-center justify-between text-[12.5px]">
          <span className="text-ink-soft">{zh ? '符合条件的会话' : 'Matching sessions'}</span>
          <span className={`font-semibold tabular-nums ${matchCount > 0 ? 'text-accent' : 'text-ink-faint'}`}>
            {t('archivedCleanupMatch', { n: matchCount })}
          </span>
        </div>
        <div className="mt-1 flex items-center justify-between text-[11px] text-ink-faint">
          <span>{t('archivedCleanupCutoff', { cutoff: formatCutoff(cutoff) })}</span>
          <span>{zh ? `总归档: ${sessions.length}` : `Total: ${sessions.length}`}</span>
        </div>
      </div>

      {/* 核心操作按钮 */}
      <div className="space-y-2">
        {matchCount > 0 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                onClose();
                onPreview();
              }}
              disabled={busy}
              className="flex h-10 items-center justify-center gap-1.5 rounded-xl text-[12.5px] font-medium transition active:scale-[0.98] disabled:opacity-50"
              style={{
                background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                border: '1px solid color-mix(in srgb, var(--line) 55%, transparent)',
                color: 'var(--ink)',
              }}
            >
              <Eye size={14} className="text-ink-soft" />
              <span>{t('archivedCleanupPreview', { n: matchCount })}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                haptics.impact('medium');
                onClose();
                onRunCleanup();
              }}
              disabled={busy}
              className="flex h-10 items-center justify-center gap-1.5 rounded-xl bg-err text-[12.5px] font-medium text-white shadow-sm transition active:scale-[0.98] disabled:opacity-50"
            >
              <Trash2 size={14} />
              <span>{t('archivedCleanupRun', { n: matchCount })}</span>
            </button>
          </div>
        )}

        {/* 高危管理卡片：彻底清空全部归档会话 */}
        {sessions.length > 0 && (
          <div
            className="mt-3 rounded-2xl p-3"
            style={{
              background: 'color-mix(in srgb, var(--err) 6%, transparent)',
              border: '1px solid color-mix(in srgb, var(--err) 20%, transparent)',
            }}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-err">
                  <Trash2 size={13} className="shrink-0" />
                  <span>{t('archivedClearAll')}</span>
                  <span
                    className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-mono"
                    style={{ background: 'color-mix(in srgb, var(--err) 15%, transparent)', color: 'var(--err)' }}
                  >
                    {sessions.length}
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] leading-4 text-ink-faint">
                  {zh
                    ? '彻底抹除所有已归档会话与记录，操作不可撤销'
                    : 'Permanently erase all archived chats and files'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  haptics.impact('medium');
                  onClose();
                  onClearAll();
                }}
                disabled={busy}
                className="shrink-0 rounded-full px-3 py-1.5 text-[11.5px] font-semibold text-err shadow-xs transition active:scale-95 disabled:opacity-50"
                style={{
                  background: 'var(--bg)',
                  border: '1px solid color-mix(in srgb, var(--err) 35%, transparent)',
                }}
              >
                {zh ? '清空全部' : 'Clear All'}
              </button>
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}
