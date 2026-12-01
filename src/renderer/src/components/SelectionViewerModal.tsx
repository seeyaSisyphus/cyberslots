import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy, FileCode2, Folder, Terminal, WrapText, X } from 'lucide-react';

import type { AnnotationSelection, ChatSelection, CodeSelection, RaceArtifactSelection, TerminalSelection } from '@shared/types';
import { isAnnotationSelection, isCodeSelection, isRaceArtifactSelection, isTerminalSelection, MAX_SELECTION_CHARS, selectionRangeLabel, serializeAnnotationSelection } from '../selections';
 import { useT } from '../i18n';
import { useI18nLang } from '../i18nLang';
import { useEscClose } from '../hooks/useEscClose';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { MODAL_DURATION, useOverlayTransition } from '../hooks/useOverlayTransition';
import { Tip } from './Tip';
import { BrandHero } from './brand';
import OverlaySurface from './OverlaySurface';

export interface SelectionViewerModalProps {
  open: boolean;
  onClose: () => void;
  /** 一次展示一个选区；传入多个（如排队消息 / 多条批注）时头部提供左右切换。 */
  selections?: ChatSelection[] | null;
  /** 多选区打开时的起始定位索引（默认 0）。 */
  initialIndex?: number;
}

/**
 * 选区原始内容查看模态弹窗（Selection Lightbox）。
 * 覆盖三种选区：代码选区快照（CodeSelection）、终端输出快照（TerminalSelection）、
 * 浏览器页面批注（AnnotationSelection = 指令全文 + 元素截图 + 定位信息）。
 * 代码/终端：行号对齐、单行/软换行切换、一键全量复制、资源管理器定位；
 * 快照超 MAX_SELECTION_CHARS 时底栏给出「发送时截断」警示（与 SelectionChip 徽标同口径）。
 * 批注：复制与发送同款的 <browser-annotation> 结构化块。
 */
export default function SelectionViewerModal({
  open,
  onClose,
  selections,
  initialIndex = 0,
}: SelectionViewerModalProps): JSX.Element | null {
  const t = useT();
  const lang = useI18nLang();
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
  useEscClose(open, onClose);

  // 离场动画期间 selections 可能被置空，用 ref 缓存最后一次内容防闪白
  const lastListRef = useRef<ChatSelection[]>([]);
  if (selections?.length) lastListRef.current = selections;
  const list = selections?.length ? selections : lastListRef.current;

  // 多选区列表的当前位次：每次打开按 initialIndex 定位；列表缩短时钳位防越界。
  const [idx, setIdx] = useState(0);
  useEffect(() => {
    if (open) {
      const max = Math.max(0, (selections?.length ?? 1) - 1);
      setIdx(Math.max(0, Math.min(initialIndex, max)));
    }
  }, [open, initialIndex, selections?.length]);
  const cur = Math.min(idx, Math.max(0, list.length - 1));
  const sel = list[cur] ?? null;

  const [wrap, setWrap] = useState(false);
  // 复制反馈统一走 useCopyFeedback（成功才变对勾、定时器随卸载清理）。
  const { isCopied, copy } = useCopyFeedback();

  const isTerm = sel ? isTerminalSelection(sel) : false;
  const isCode = sel ? isCodeSelection(sel) : false;
  const isAnn = sel ? isAnnotationSelection(sel) : false;
  const isRace = sel ? isRaceArtifactSelection(sel) : false;
  const ann = isAnn ? (sel as AnnotationSelection) : null;
  const raceSel = isRace ? (sel as RaceArtifactSelection) : null;

  const selText = sel && 'text' in sel && typeof sel.text === 'string' ? sel.text : '';
  const titleName = isAnn
    ? (ann?.instruction || t('dbgAnnotation'))
    : isRace
      ? (raceSel?.title || '')
      : sel && 'fileName' in sel && typeof sel.fileName === 'string'
        ? sel.fileName
        : '';
  const sourcePath = isTerm
    ? (sel as TerminalSelection).cwd
    : isCode
      ? (sel as CodeSelection).path
      : isRace
        ? `race:${raceSel?.raceId}:${raceSel?.artifactKind}`
        : ann
          ? ann.url
          : '';
  // 批注元素裁剪图 + 粘贴图（全部附件路径 → data URL；已清理附件静默跳过）。
  const annImagePathsKey = useMemo(() => {
    const paths = ann?.attachmentPaths?.length
      ? ann.attachmentPaths
      : ann?.attachmentPath
        ? [ann.attachmentPath]
        : [];
    return paths.join('\0');
  }, [ann?.attachmentPath, ann?.attachmentPaths]);
  const [shotUrls, setShotUrls] = useState<string[]>([]);
  useEffect(() => {
    setShotUrls([]);
    if (!annImagePathsKey) return;
    const paths = annImagePathsKey.split('\0').filter(Boolean);
    if (!paths.length) return;
    let alive = true;
    void Promise.all(
      paths.map((p) => window.cyberslots.attachmentDataUrl(p).catch(() => null)),
    ).then((urls) => {
      if (!alive) return;
      setShotUrls(urls.filter((u): u is string => !!u));
    });
    return () => {
      alive = false;
    };
  }, [annImagePathsKey]);

  const lines: string[] = useMemo(() => {
    if (!selText) return [];
    const text = selText.replace(/\r\n/g, '\n');
    const arr = text.split('\n');
    // 去掉最后一个无意义换行带来的尾随空行，保留中间全部真实空行
    if (arr.length > 1 && arr[arr.length - 1] === '') {
      arr.pop();
    }
    return arr;
  }, [selText]);

  const totalLines = lines.length;
  const charCount = selText.length;
  const startLine = isTerm ? 1 : isCode ? (sel as CodeSelection).startLine || 1 : 1;
  const maxLine = startLine + Math.max(0, totalLines - 1);
  const gutterDigits = Math.max(2, String(maxLine).length);

  const rangeLabel = isTerm
    ? t('selLineCount', { n: totalLines || 1 })
    : isCode
      ? selectionRangeLabel(sel as CodeSelection)
      : '';

  /** 复制内容：批注复制与发送同款的结构化块，代码/终端复制快照原文。 */
  const copyText = ann ? serializeAnnotationSelection(ann, lang) : selText;
  /** 发送时将被截断（快照超注入上限）→ 底栏警示，与 SelectionChip 截断徽标同口径。 */
  const willTruncate = (isTerm || isCode) && selText.length > MAX_SELECTION_CHARS;

  const handleCopy = (): void => {
    if (!copyText) return;
    // 失败静默（不弹错），但也不会假报「已复制」。
    void copy(copyText);
  };

  const handleOpenExplorer = (): void => {
    // 仅文件系统路径（代码/终端选区）支持资源管理器定位；批注出处是 URL 不打开。
    if (!isAnn && sourcePath && typeof window.cyberslots?.openIn === 'function') {
      void window.cyberslots.openIn('explorer', sourcePath);
    }
  };

  if (!mounted) return null;

  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      source="selection.viewer"
      onClick={onClose}
      className={`flex items-center justify-center modal-backdrop ${backdropCls}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-[640px] max-h-[85vh] w-[780px] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
      >
        {/* 顶部标题栏 */}
        <div className="flex items-center justify-between border-b border-line bg-bg px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
              {isAnn ? <span className="text-[14px] leading-none">🔖</span> : isRace ? <span className="text-[14px] leading-none">🏇</span> : isTerm ? <Terminal size={16} /> : <FileCode2 size={16} />}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-ui font-semibold text-ink">
                  {titleName || (isTerm ? t('termSelTitle') : t('codeSelTitle'))}
                </span>
                {rangeLabel && (
                  <span className="shrink-0 rounded-md border border-accent/25 bg-accent/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-accent">
                    {rangeLabel}
                  </span>
                )}
                <span className="shrink-0 rounded-md border border-line/60 bg-bg-panel px-1.5 py-0.5 text-[10.5px] font-medium text-ink-faint">
                  {isAnn ? t('dbgAnnotation') : isRace ? 'RACE' : isTerm ? t('termSel') : isCode ? (sel as CodeSelection).ext?.toUpperCase() : t('selRefs')}
                </span>
              </div>
              {sourcePath && (
                <div className="flex items-center gap-1.5 pt-0.5">
                  <Tip content={sourcePath} onlyOverflow>
                    <span className="block max-w-[360px] truncate font-mono text-[11px] text-ink-faint/80">
                      {sourcePath}
                    </span>
                  </Tip>
                  {!isAnn && !isRace && typeof window.cyberslots?.openIn === 'function' && (
                    <Tip content={t('openInExplorer')}>
                      <button
                        type="button"
                        onClick={handleOpenExplorer}
                        className="rounded p-0.5 text-ink-faint/60 transition hover:bg-bg-hover hover:text-ink active:scale-95"
                      >
                        <Folder size={12} />
                      </button>
                    </Tip>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 右侧动作工具栏 */}
          <div className="flex items-center gap-1.5">
            {list.length > 1 && (
              <div className="flex items-center gap-0.5">
                <Tip content={t('selPrev')}>
                  <button
                    type="button"
                    onClick={() => setIdx((i) => Math.max(0, i - 1))}
                    disabled={cur === 0}
                    className="flex size-7 items-center justify-center rounded-lg text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:opacity-35"
                    aria-label={t('selPrev')}
                  >
                    <ChevronLeft size={14} />
                  </button>
                </Tip>
                <span className="min-w-[3ch] text-center font-mono text-[11px] text-ink-faint">
                  {cur + 1}/{list.length}
                </span>
                <Tip content={t('selNext')}>
                  <button
                    type="button"
                    onClick={() => setIdx((i) => Math.min(list.length - 1, i + 1))}
                    disabled={cur >= list.length - 1}
                    className="flex size-7 items-center justify-center rounded-lg text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:opacity-35"
                    aria-label={t('selNext')}
                  >
                    <ChevronRight size={14} />
                  </button>
                </Tip>
              </div>
            )}
            {!isAnn && (
              <Tip content={wrap ? t('selUnwrapToggle') : t('selWrapToggle')}>
                <button
                  type="button"
                  onClick={() => setWrap((v) => !v)}
                  className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] transition active:scale-95 ${
                    wrap
                      ? 'border border-accent/40 bg-accent/10 font-medium text-accent'
                      : 'border border-line/80 bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink'
                  }`}
                  aria-label={wrap ? t('selUnwrapToggle') : t('selWrapToggle')}
                >
                  <WrapText size={13} />
                  <span>{wrap ? t('selWrapToggle') : t('selUnwrapToggle')}</span>
                </button>
              </Tip>
            )}

            <Tip content={isCopied() ? t('selCopied') : t('selCopyOriginal')}>
              <button
                type="button"
                onClick={handleCopy}
                disabled={!copyText}
                className="flex h-7 items-center gap-1.5 rounded-lg border border-line/80 bg-bg-panel px-2.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label={t('selCopyOriginal')}
              >
                {isCopied() ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
                <span className={isCopied() ? 'font-medium text-ok' : ''}>
                  {isCopied() ? t('selCopied') : t('selCopyOriginal')}
                </span>
              </button>
            </Tip>

            <div className="mx-1 h-3.5 w-px bg-line" />

            <Tip content={t('close')}>
              <button
                type="button"
                onClick={onClose}
                className="flex size-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                aria-label={t('close')}
              >
                <X size={15} />
              </button>
            </Tip>
          </div>
        </div>

        {/* 内容主体查看区 */}
        <div className="min-h-0 flex-1 overflow-auto bg-bg-input p-2 scroll-quiet">
          {ann ? (
            <AnnotationBody ann={ann} shotUrls={shotUrls} />
          ) : lines.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 py-16 text-center text-ink-faint">
              <BrandHero size={48} />
              <div className="text-ui font-medium">{t('selEmpty')}</div>
            </div>
          ) : (
            <div className="min-w-fit font-mono text-[12px] leading-[1.6]">
              {lines.map((line: string, idx: number) => (
                <div
                  key={idx}
                  className="group/line flex items-start rounded px-1 transition-colors hover:bg-bg-hover/40"
                >
                  <span
                    className="shrink-0 select-none pr-3 text-right font-mono text-[11px] text-ink-faint/40 group-hover/line:text-ink-faint/70"
                    style={{ minWidth: `${gutterDigits + 1}ch` }}
                  >
                    {startLine + idx}
                  </span>
                  <span
                    className={`flex-1 select-text font-mono text-ink ${
                      wrap ? 'break-all whitespace-pre-wrap' : 'whitespace-pre'
                    }`}
                  >
                    {line || '\u00A0'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 底部信息状态条 */}
        <div className="flex select-none items-center justify-between border-t border-line bg-bg px-4 py-2 text-[11px] text-ink-faint">
          <div className="flex items-center gap-2">
            <span>{ann ? t('annSnapshotTip') : t('selSnapshotTip')}</span>
            <span className="opacity-40">·</span>
            <span>
              {ann
                ? t('annCharCount', { n: ann.instruction.length })
                : t('selLinesAndChars', { lines: totalLines, chars: charCount })}
            </span>
            {willTruncate && (
              <>
                <span className="opacity-40">·</span>
                <span className="font-medium text-warn">{t('selTruncateNote')}</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-3">
            <span>{t('escClose')}</span>
          </div>
        </div>
      </div>
    </OverlaySurface>
  );
}

/** 批注详情主体：指令全文 + 元素截图/粘贴图 + 结构化定位信息（目标/组件/源码/页面/区域）。 */
function AnnotationBody({ ann, shotUrls }: { ann: AnnotationSelection; shotUrls: string[] }): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-3 p-2">
      <section>
        <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('annInstruction')}</div>
        <div className="select-text whitespace-pre-wrap break-words rounded-xl border border-line bg-bg-panel px-3 py-2 text-[12.5px] leading-relaxed text-ink">
          {ann.instruction}
        </div>
      </section>

      {shotUrls.length > 0 && (
        <section>
          <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('annScreenshot')}</div>
          <div className="flex flex-wrap justify-center gap-2 rounded-xl border border-line bg-bg-panel p-2">
            {shotUrls.map((url, idx) => (
              <img key={idx} src={url} alt="" draggable={false} className="max-h-[300px] max-w-full select-none rounded-lg" />
            ))}
          </div>
        </section>
      )}

      <section>
        <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('annMetaTitle')}</div>
        <div className="space-y-1.5 rounded-xl border border-line bg-bg-panel px-3 py-2.5">
          {ann.stale && <MetaRow label="DOM" value={t('webAnnStaleDom')} />}
          {ann.frameStale && <MetaRow label="HMR" value={t('webAnnStale')} />}
          {ann.selector && <MetaRow label={t('annMetaTarget')} value={ann.selector} />}
          {ann.componentPath && <MetaRow label={t('annMetaComponent')} value={ann.componentPath} />}
          {ann.framePath?.length ? <MetaRow label={t('annMetaFrame')} value={ann.framePath.join(' > ')} /> : null}
          {ann.shadowPath?.length ? <MetaRow label={t('annMetaShadow')} value={ann.shadowPath.join(' > ')} /> : null}
          {ann.componentSource && <MetaRow label={t('annMetaSource')} value={ann.componentSource} />}
          {ann.microApp && (ann.microApp.name || ann.microApp.url) && (
            <MetaRow label={t('annMetaMicroApp')} value={`${ann.microApp.name} (${ann.microApp.url})`} />
          )}
          <MetaRow label={t('annMetaPage')} value={ann.title ? `${ann.title} — ${ann.url}` : ann.url} />
          {ann.box && (
            <MetaRow
              label={t('annMetaBox')}
              value={`${Math.round(ann.box.x)},${Math.round(ann.box.y)} ${Math.round(ann.box.width)}×${Math.round(ann.box.height)}`}
            />
          )}
          {ann.viewport && (
            <MetaRow
              label={t('annMetaViewport')}
              value={`${ann.viewport.width}×${ann.viewport.height} @${ann.viewport.dpr}x`}
            />
          )}
          {ann.elementText && <MetaRow label={t('annMetaText')} value={ann.elementText} />}
          {ann.styleSummary && <MetaRow label={t('annMetaStyle')} value={ann.styleSummary} />}
          {ann.consoleErrors?.length ? <MetaRow label={t('annMetaConsole')} value={ann.consoleErrors.join('\n')} /> : null}
        </div>
      </section>

      {ann.html && (
        <section className="rounded-xl border border-line/80 bg-bg-panel p-3">
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px] font-medium text-ink-faint">
            <span>{t('annMetaHtml')}</span>
            {ann.htmlTruncated && <span className="text-warn">{t('selTruncateNote')}</span>}
          </div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-input p-2.5 font-mono text-[11.5px] leading-relaxed text-ink scroll-quiet select-text">
            {ann.html}
          </pre>
        </section>
      )}
    </div>
  );
}

/** 批注定位信息行：左标签右值（mono 全文可换行选中，不截断）。 */
function MetaRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-baseline gap-2.5 text-[11.5px] leading-5">
      <span className="w-[4.5rem] shrink-0 select-none text-right text-ink-faint">{label}</span>
      <span className="min-w-0 flex-1 select-text break-all font-mono text-ink-soft">{value}</span>
    </div>
  );
}
