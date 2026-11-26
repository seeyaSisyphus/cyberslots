import { type ChangeEvent, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CornerDownRight, ImagePlus, MessageCircle, Paperclip, X, Zap } from 'lucide-react';
import { raceInterventionModes, type RaceInterventionMode } from '@shared/race';
import { MOBILE_DOCUMENT_EXTENSIONS } from '@shared/mobileAttachmentPolicy';
import { useT } from '../../i18n';
import type { DraftAttachment } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { IconButton } from '../IconButton';
import { FileTypeIcon } from '../MessageItem';
import { PastedImageTray } from '../PastedImageTray';
import { Tip } from '../Tip';

const DESKTOP_DOC_ACCEPT = MOBILE_DOCUMENT_EXTENSIONS.map((ext) => `.${ext}`).join(',');

export interface RaceInterventionDockProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  steerNative: boolean;
  options?: readonly RaceInterventionMode[];
  mode: RaceInterventionMode;
  onModeChange: (mode: RaceInterventionMode) => void;
  text: string;
  onTextChange: (text: string) => void;
  attachments: readonly DraftAttachment[];
  attachmentsSaving: boolean;
  canSubmit?: boolean;
  onPaste: (e: React.ClipboardEvent) => void;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (path: string) => void;
  sending: boolean;
  borderless?: boolean;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: () => void;
}

interface ModeOption {
  id: RaceInterventionMode;
  label: string;
  icon: 'zap' | 'queue';
  warn?: boolean;
}

/**
 * 桌面端泳道底部一体式介入坞（Unified Intervention Dock）：
 * - 收起态：贴底 36px 极简引导条，点击原地展开，同时展示当前引擎默认模式微标
 * - 展开态：单层圆角焦点容器（零嵌套边框）+ 无框自适应 textarea + 实测 DOM 滑动分段胶囊
 */
export default function RaceInterventionDock({
  open,
  onOpenChange,
  steerNative,
  options: optionsProp,
  mode,
  onModeChange,
  text,
  onTextChange,
  attachments,
  attachmentsSaving,
  canSubmit: canSubmitProp,
  onPaste,
  onAddFiles,
  onRemoveAttachment,
  sending,
  borderless = false,
  onKeyDown,
  onSubmit,
}: RaceInterventionDockProps): JSX.Element {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const docFileRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const segBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  const allowedModes = optionsProp ?? raceInterventionModes(steerNative);
  const options = useMemo<ModeOption[]>(
    () =>
      allowedModes.map((id) =>
        id === 'steer'
          ? { id: 'steer', label: t('raceSteerModeNow'), icon: 'zap' }
          : id === 'after_turn'
            ? { id: 'after_turn', label: t('raceSteerModeAfterTurn'), icon: 'queue' }
            : { id: 'interrupt', label: t('raceSteerModeInterrupt'), icon: 'zap', warn: true },
      ),
    [allowedModes, t],
  );

  // 滑动分段胶囊实测几何定位（遵循 ui.md 滑动高亮胶囊几何与宽度同构规范）
  useLayoutEffect(() => {
    if (!open) return;
    const el = segBtnRefs.current[mode];
    if (!el) return;
    const sync = (): void => {
      const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      setPill((prev) =>
        prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
          ? prev
          : next,
      );
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, mode, options]);

  // 自适应 textarea 高度（1–4 行平滑撑开）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !open) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 112)}px`;
  }, [text, open]);

  const pickFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length) onAddFiles(files);
  };

  const imageAtts = useMemo(
    () => attachments.filter((a) => a.isImage).map((a) => ({ id: a.path, path: a.path, preview: a.preview })),
    [attachments],
  );
  const docAtts = useMemo(() => attachments.filter((a) => !a.isImage), [attachments]);

  const isInterrupt = mode === 'interrupt';
  const canSubmit = canSubmitProp ?? ((Boolean(text.trim()) || attachments.length > 0) && !sending && !attachmentsSaving);
  const placeholder =
    mode === 'after_turn'
      ? t('raceSteerPlaceholderAfterTurn')
      : mode === 'interrupt'
        ? t('raceSteerPlaceholderInterrupt')
        : t('raceSteerPlaceholderLive');
  const submitLabel =
    mode === 'after_turn'
      ? t('raceSteerQueueSendAction')
      : mode === 'interrupt'
        ? t('raceSteerInterruptSendAction')
        : t('send');
  const activeOption = options.find((o) => o.id === mode) ?? options[0]!;

  if (!open) {
    return (
      <div
        className={
          borderless
            ? 'mt-2 shrink-0'
            : 'shrink-0 border-t border-line/70 bg-bg-surface/40 px-2.5 py-1.5'
        }
      >
        <button
          type="button"
          data-race-steer-dock-trigger=""
          aria-label={t('raceSteerDockOpen')}
          onClick={() => onOpenChange(true)}
          className={`group flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
            borderless
              ? 'border border-line/70 bg-bg-input/60 hover:border-accent/40 hover:bg-bg-input'
              : 'hover:bg-bg-hover/70'
          }`}
        >
          <MessageCircle size={13} className="shrink-0 text-ink-faint transition group-hover:text-accent" />
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink-faint group-hover:text-ink-soft">
            {text.trim() ? text.trim() : t('raceSteerDockHint')}
          </span>
          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
              activeOption.warn
                ? 'bg-warn/12 text-warn'
                : 'bg-accent-soft/80 text-accent'
            }`}
          >
            {activeOption.icon === 'zap' ? <Zap size={10} /> : <CornerDownRight size={10} />}
            <span>{activeOption.label}</span>
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-label={t('raceSteeringLabel')}
      data-race-steer-dock=""
      className={
        borderless
          ? 'mt-2 shrink-0'
          : 'shrink-0 border-t border-line/70 bg-bg-surface/45 px-2.5 py-2'
      }
    >
      <div
        className={`rounded-xl border bg-bg-input/90 transition-all ${
          isInterrupt
            ? 'border-warn/55 focus-within:border-warn focus-within:ring-2 focus-within:ring-warn/15'
            : 'border-line focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/12'
        }`}
      >
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onPaste={onPaste}
          placeholder={placeholder}
          aria-label={t('raceSteeringLabel')}
          rows={2}
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          onKeyDown={onKeyDown}
          className="block max-h-[112px] min-h-[40px] w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[12.5px] leading-relaxed text-ink outline-none placeholder:text-ink-faint"
        />
        {imageAtts.length > 0 && (
          <PastedImageTray
            images={imageAtts}
            onRemove={onRemoveAttachment}
            removeLabel={t('raceSteerRemoveImage')}
            className="px-2.5 pb-1"
          />
        )}
        {docAtts.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2.5 pb-1">
            {docAtts.map((doc) => (
              <Tip key={doc.path} content={doc.path}>
                <span className="inline-flex max-w-52 items-center gap-1 rounded-lg border border-line bg-bg-panel px-2 py-0.5 text-[11px] text-ink-soft">
                  <FileTypeIcon name={doc.name} size={11} />
                  <span className="truncate">{doc.name}</span>
                  <IconButton
                    bare
                    label={t('removeAttachment')}
                    onClick={() => onRemoveAttachment(doc.path)}
                    className="flex shrink-0 items-center justify-center rounded-full p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    <X size={10} />
                  </IconButton>
                </span>
              </Tip>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1.5 px-2 pb-1.5 pt-1">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={pickFiles}
          />
          <input
            ref={docFileRef}
            type="file"
            accept={DESKTOP_DOC_ACCEPT}
            multiple
            className="hidden"
            onChange={pickFiles}
          />
          <IconButton
            label={t('addImage')}
            onClick={() => fileRef.current?.click()}
            disabled={sending}
          >
            <ImagePlus size={14} />
          </IconButton>
          <IconButton
            label={t('addFiles')}
            onClick={() => docFileRef.current?.click()}
            disabled={sending}
          >
            <Paperclip size={14} />
          </IconButton>

          {/* 两档滑动分段胶囊：外层 rounded-lg p-0.5 + 内层 rounded-[6px] 严格同心 */}
          <div
            role="radiogroup"
            aria-label={t('raceSteeringLabel')}
            className="relative inline-flex items-center gap-0.5 rounded-lg bg-bg-panel/80 p-0.5 ring-1 ring-inset ring-line/70"
          >
            {pill && (
              <div
                className={`pointer-events-none absolute rounded-[6px] shadow-xs transition-all duration-200 ease-spring ${
                  isInterrupt ? 'bg-warn/18 ring-1 ring-inset ring-warn/35' : 'bg-bg ring-1 ring-inset ring-line/60'
                }`}
                style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height }}
              />
            )}
            {options.map((opt) => {
              const active = opt.id === mode;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-steer-mode={opt.id}
                  ref={(el) => {
                    segBtnRefs.current[opt.id] = el;
                  }}
                  onClick={() => onModeChange(opt.id)}
                  className={`relative z-10 inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11px] transition ${
                    active
                      ? opt.warn
                        ? 'font-semibold text-warn'
                        : 'font-semibold text-ink'
                      : 'text-ink-faint hover:text-ink-soft'
                  }`}
                >
                  {opt.icon === 'zap' ? (
                    <Zap size={10.5} className={active && !opt.warn ? 'text-accent' : undefined} />
                  ) : (
                    <CornerDownRight size={10.5} className={active ? 'text-accent' : undefined} />
                  )}
                  <span className="grid">
                    <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">
                      {opt.label}
                    </span>
                    <span className="whitespace-nowrap [grid-area:1/1]">{opt.label}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {attachmentsSaving && (
            <span className="flex items-center gap-1 text-[11px] text-ink-faint">
              <BrandSpinner size={10} color="var(--accent)" />
              <span>{t('raceSteeringUploading')}</span>
            </span>
          )}

          <div className="ml-auto flex items-center gap-1">
            <Tip content={t('raceSteerDockClose')}>
              <button
                type="button"
                aria-label={t('raceSteerDockClose')}
                onClick={() => onOpenChange(false)}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <X size={13} />
              </button>
            </Tip>
            <button
              type="button"
              onClick={onSubmit}
              disabled={!canSubmit}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-semibold text-white transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 ${
                isInterrupt ? 'bg-warn hover:opacity-90' : 'bg-accent hover:opacity-90'
              }`}
            >
              {sending ? (
                <BrandSpinner size={10} color="#fff" />
              ) : mode === 'after_turn' ? (
                <CornerDownRight size={11} />
              ) : (
                <Zap size={11} />
              )}
              <span>{submitLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
