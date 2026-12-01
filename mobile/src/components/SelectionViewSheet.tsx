/**
 * SelectionViewSheet — 选区/批注魔法贴快照查看抽屉（桌面 SelectionViewerModal 同构）：
 *  - 代码/终端选区：行号对齐快照、单行/软换行切换、一键复制、超 MAX_SELECTION_CHARS
 *    截断黄色警示（与桌面底栏警示同口径）；
 *  - 页面批注：指令全文 + <browser-annotation> 结构化定位块（复制格式与发送同款，
 *    共享 selectionChips.serializeAnnotationSelection 单实现）；
 *  - 快照正文经 session.selectionSnapshot 按需拉取（消息投影只带 RemoteSelectionRef
 *    标记视图，快照不出主机直到用户点击查看）。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, FileCode2, Terminal, WrapText, X } from 'lucide-react';

import type { RemoteChatSelection, RemoteSelectionRef } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { rpcErrorMessage } from '../rpc/errors';
import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { MdShell } from './MdBody';
import { RaceHorse } from './RaceHorse';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useI18nStore, useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { isAnnotationSelection, isRaceArtifactSelection, isTerminalSelection, MAX_SELECTION_CHARS, selectionRangeLabel, serializeAnnotationSelection } from '@shared/selectionChips';

export interface SelectionViewTarget {
  messageId: string;
  ref: RemoteSelectionRef;
  /** 草稿胶囊本地预览直通（尚未发送的消息直接渲染本地快照，不走 session.selectionSnapshot）。 */
  localSelection?: RemoteChatSelection;
}

export function SelectionViewSheet({
  open,
  onClose,
  sessionId,
  target,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  target: SelectionViewTarget | null;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  useBackIntercept(open, onClose, { modal: 'selection-view' });

  const [sel, setSel] = useState<RemoteChatSelection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [wrap, setWrap] = useState(false);
  // 复制反馈统一走 useCopyFeedback（成功/失败都有触觉反馈、定时器随卸载清理）。
  const { isCopied, copy: copyToClipboard } = useCopyFeedback();
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!open || !target) return;
    if (target.localSelection) {
      setSel(target.localSelection);
      setError('');
      setLoading(false);
      return;
    }
    let alive = true;
    setSel(null);
    setError('');
    setLoading(true);
    client
      .call<{ selection: RemoteChatSelection }>(
        'session.selectionSnapshot',
        { sessionId, messageId: target.messageId, selectionId: target.ref.id },
        30_000,
      )
      .then((r) => {
        if (alive) setSel(r.selection);
      })
      .catch((err) => {
        if (alive) setError(rpcErrorMessage(err, t('selectionLoadFailed')));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, target, sessionId, reloadTick]);

  const isTerm = sel ? isTerminalSelection(sel) : false;
  const isAnn = sel ? isAnnotationSelection(sel) : false;
  const isRace = sel ? isRaceArtifactSelection(sel) : target?.ref.kind === 'race_artifact';
  const raceSel = sel && isRaceArtifactSelection(sel) ? sel : null;
  const selText = sel && 'text' in sel && typeof sel.text === 'string' ? sel.text : '';

  const lines = useMemo(() => {
    if (!selText) return [];
    const arr = selText.replace(/\r\n/g, '\n').split('\n');
    if (arr.length > 1 && arr[arr.length - 1] === '') arr.pop();
    return arr;
  }, [selText]);

  const startLine = isTerm ? 1 : sel && !isAnn && 'startLine' in sel ? sel.startLine : 1;
  const gutterDigits = Math.max(2, String(startLine + Math.max(0, lines.length - 1)).length);
  const willTruncate = !isAnn && selText.length > MAX_SELECTION_CHARS;
  const copyText = sel && isAnnotationSelection(sel) ? serializeAnnotationSelection(sel, locale) : selText;

  const doCopy = (): void => {
    if (!copyText) return;
    void copyToClipboard(copyText);
  };

  const headName = isAnn
    ? (sel as { instruction?: string })?.instruction || target?.ref.name || ''
    : raceSel
      ? raceSel.title
      : sel && 'fileName' in sel
        ? sel.fileName
        : target?.ref.name || '';
  const rangeLabel = isTerm
    ? t('selLineCount', { n: lines.length || 1 })
    : raceSel
      ? raceSel.roleLabel
        ? `(${raceSel.roleLabel})`
        : ''
      : sel && !isAnn && 'startLine' in sel
        ? selectionRangeLabel(sel)
        : target?.ref.rangeLabel?.trim() ?? '';

  return (
    <Sheet open={open} onClose={onClose} dock dismissable={false} cardClassName="h-[82vh]">
      {/* 头部：类型图标 + 名 + 行号副标签；右侧 换行/复制/关闭 */}
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center" style={{ color: 'var(--ink-soft)' }}>
          {isRace ? (
            <RaceHorse size={14} className="text-accent" />
          ) : isTerm ? (
            <Terminal size={14} />
          ) : isAnn ? (
            <span className="text-[13px] leading-none">🔖</span>
          ) : (
            <FileCode2 size={14} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
          {headName}
          {rangeLabel && (
            <span className="ml-1.5 font-mono text-[11px] font-normal" style={{ color: 'var(--ink-faint)' }}>
              {rangeLabel}
            </span>
          )}
        </span>
        {!isAnn && !isRace && !!selText && (
          <button
            type="button"
            onClick={() => {
              haptics.selection();
              setWrap((v) => !v);
            }}
            aria-label={t('selWrap')}
            aria-pressed={wrap}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover"
            style={{ color: wrap ? 'var(--accent)' : 'var(--ink-faint)' }}
          >
            <WrapText size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={doCopy}
          disabled={!copyText}
          aria-label={isCopied() ? t('copied') : t('copyCode')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover disabled:opacity-40"
          style={{ color: isCopied() ? 'var(--ok)' : 'var(--ink-faint)' }}
        >
          {isCopied() ? <Check size={14} /> : <Copy size={14} />}
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
        >
          <X size={16} />
        </button>
      </div>
      {/* 出处行 */}
      <div className="shrink-0 px-4 pb-2">
        <span className="block truncate font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          {isAnn ? (sel as { url?: string })?.url ?? target?.ref.path : target?.ref.path}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={13} color="var(--accent)" /> {t('selectionLoading')}
          </div>
        ) : error ? (
          <div className="py-8 text-center">
            <div className="mb-3 text-[12px]" style={{ color: 'var(--ink-faint)' }}>{error}</div>
            <button onClick={() => setReloadTick((n) => n + 1)} className="rounded-lg px-3 py-1.5 text-[12px]" style={{ border: '1px solid var(--line)' }}>
              {t('retry')}
            </button>
          </div>
        ) : isAnn ? (
          <pre className="whitespace-pre-wrap break-words rounded-xl bg-bg-panel p-3 font-mono text-[11.5px] leading-[18px]" style={{ color: 'var(--ink-soft)' }}>
            {copyText}
          </pre>
        ) : isRace ? (
          <div className="px-2 pt-1 pb-4">
            <MdShell text={selText} className="md-body text-[12.5px] leading-relaxed" />
          </div>
        ) : (
          <div className={wrap ? '' : 'overflow-x-auto no-scrollbar'}>
            <div className="flex font-mono text-[11.5px] leading-[18px]">
              <div
                className="sticky left-0 shrink-0 select-none pr-2.5 text-right"
                style={{ color: 'var(--ink-faint)', background: 'var(--bg)', minWidth: `${gutterDigits + 2}ch` }}
              >
                {lines.map((_, i) => (
                  <div key={i}>{startLine + i}</div>
                ))}
              </div>
              <div className={`min-w-0 flex-1 ${wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`} style={{ color: 'var(--ink)' }}>
                {lines.join('\n')}
              </div>
            </div>
          </div>
        )}
      </div>

      {willTruncate && (
        <div className="shrink-0 px-4 pb-3">
          <div className="rounded-xl bg-warn/10 px-3 py-1.5 text-[11px] text-warn">{t('selSnapshotTruncated')}</div>
        </div>
      )}
    </Sheet>
  );
}
