import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CornerDownRight, ImagePlus, MessageCircle, Paperclip, X, Zap } from 'lucide-react';
import { raceInterventionModes, type RaceInterventionMode } from '@shared/race';
import { useT } from '../i18n';
import type { DraftDocument, LocalImage } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { triggerImagePicker } from '../services/images';
import { DRAFT_DOCUMENT_ACCEPT, triggerDocumentPicker } from '../services/attachments';
import AttachmentChip from './AttachmentChip';
import { HiddenAttachmentInput } from './AttachmentDraftRow';
import { BrandSpinner } from './BrandSpinner';
import { RAIL_PRESS } from './RailRow';

export interface MobileRaceInterventionDockProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  steerNative: boolean;
  options?: readonly RaceInterventionMode[];
  mode: RaceInterventionMode;
  onModeChange: (mode: RaceInterventionMode) => void;
  text: string;
  onTextChange: (text: string) => void;
  images: readonly LocalImage[];
  docs: readonly DraftDocument[];
  hasKeptAttachments: boolean;
  keptAttachmentCount: number;
  sending: boolean;
  canSubmit?: boolean;
  touch: boolean;
  fileInputRef: RefObject<HTMLInputElement>;
  docInputRef: RefObject<HTMLInputElement>;
  onAddImages: (files: FileList | File[]) => void;
  onRemoveImage: (previewUrl: string) => void;
  onAddDocs: (files: FileList | File[]) => void;
  onRemoveDoc: (key: string) => void;
  onSubmit: () => void;
}

interface ModeOption {
  id: RaceInterventionMode;
  label: string;
  shortLabel: string;
  icon: 'zap' | 'queue';
  warn?: boolean;
}

/**
 * 移动端泳道抽屉底部一体式介入坞（Unified Intervention Dock）：
 * - 紧贴抽屉底部并适配安全区（pb-[max(0.625rem,env(safe-area-inset-bottom))]）
 * - 收起态：极简 40px 底部触发条 + 当前默认模式微标
 * - 展开态：单层圆角焦点容器 + 无框自适应 textarea + 纯图标附件入口 + 实测滑动分段胶囊
 */
export default function RaceInterventionDock({
  open,
  onOpenChange,
  steerNative,
  options: modeOptionsProp,
  mode,
  onModeChange,
  text,
  onTextChange,
  images,
  docs,
  hasKeptAttachments,
  keptAttachmentCount,
  sending,
  canSubmit: canSubmitProp,
  touch,
  fileInputRef,
  docInputRef,
  onAddImages,
  onRemoveImage,
  onAddDocs,
  onRemoveDoc,
  onSubmit,
}: MobileRaceInterventionDockProps): JSX.Element {
  const t = useT();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const segBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  const allowedModes = modeOptionsProp ?? raceInterventionModes(steerNative);
  const options = useMemo<ModeOption[]>(
    () =>
      allowedModes.map((id) =>
        id === 'steer'
          ? { id: 'steer', label: t('raceSteerModeNow'), shortLabel: t('raceSteerModeNowShort'), icon: 'zap' }
          : id === 'after_turn'
            ? {
                id: 'after_turn',
                label: t('raceSteerModeAfterTurn'),
                shortLabel: t('raceSteerModeAfterTurnShort'),
                icon: 'queue',
              }
            : {
                id: 'interrupt',
                label: t('raceSteerModeInterrupt'),
                shortLabel: t('raceSteerModeInterruptShort'),
                icon: 'zap',
                warn: true,
              },
      ),
    [allowedModes, t],
  );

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

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !open) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 116)}px`;
  }, [text, open]);

  const isInterrupt = mode === 'interrupt';
  const canSubmit =
    canSubmitProp ?? (!sending && (Boolean(text.trim()) || images.length > 0 || docs.length > 0 || hasKeptAttachments));
  const placeholder =
    mode === 'after_turn'
      ? t('raceSteerPlaceholderAfterTurn')
      : mode === 'interrupt'
        ? t('raceSteerPlaceholderInterrupt')
        : t('raceLaneSteerPlaceholder');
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
        className="shrink-0 border-t px-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2"
        style={{
          borderColor: 'color-mix(in srgb, var(--line) 65%, transparent)',
          background: 'var(--bg-surface)',
        }}
      >
        <button
          type="button"
          data-race-steer-dock-trigger=""
          aria-label={t('raceSteerDockOpen')}
          onClick={() => {
            haptics.impact('light');
            onOpenChange(true);
          }}
          className={`flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-left ${RAIL_PRESS}`}
          style={{
            borderColor: 'color-mix(in srgb, var(--line) 75%, transparent)',
            background: 'var(--bg-input)',
          }}
        >
          <MessageCircle size={14} className="shrink-0" style={{ color: 'var(--ink-faint)' }} />
          <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
            {text.trim() ? text.trim() : t('raceSteerDockHint')}
          </span>
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium"
            style={{
              background: activeOption.warn
                ? 'color-mix(in srgb, var(--warn) 14%, transparent)'
                : 'var(--accent-soft)',
              color: activeOption.warn ? 'var(--warn)' : 'var(--accent)',
            }}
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
      data-race-steer-dock=""
      className="shrink-0 border-t px-3 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-2"
      style={{
        borderColor: 'color-mix(in srgb, var(--line) 65%, transparent)',
        background: 'var(--bg-surface)',
      }}
    >
      <div
        className="rounded-2xl border transition-colors"
        style={{
          borderColor: isInterrupt
            ? 'color-mix(in srgb, var(--warn) 60%, transparent)'
            : 'color-mix(in srgb, var(--accent) 45%, var(--line))',
          background: 'var(--bg-input)',
        }}
      >
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !touch) {
              e.preventDefault();
              onSubmit();
            } else if (e.key === 'Escape') {
              onOpenChange(false);
            }
          }}
          placeholder={placeholder}
          rows={2}
          autoFocus
          enterKeyHint={touch ? 'enter' : 'send'}
          className="no-scrollbar block max-h-[116px] min-h-[44px] w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink-faint"
        />

        {images.length > 0 && (
          <div className="no-scrollbar flex gap-1.5 overflow-x-auto px-2.5 py-1">
            {images.map((im) => (
              <div key={im.previewUrl} className="relative shrink-0 pr-1.5 pt-1.5">
                <img
                  src={im.previewUrl}
                  alt=""
                  className="h-11 w-11 rounded-lg object-cover"
                  style={{ border: '1px solid var(--line)' }}
                />
                <button
                  type="button"
                  onClick={() => onRemoveImage(im.previewUrl)}
                  className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full text-white shadow-sm transition active:scale-90"
                  style={{ background: 'var(--err)' }}
                  aria-label={t('raceLaneSteerRemoveImage')}
                >
                  <X size={10} strokeWidth={2.5} />
                </button>
              </div>
            ))}
          </div>
        )}

        {docs.length > 0 && (
          <div className="no-scrollbar flex gap-1.5 overflow-x-auto px-2.5 py-1">
            {docs.map((doc) => (
              <AttachmentChip
                key={doc.key}
                name={doc.name}
                mime={doc.mime}
                size={doc.size}
                compact
                onRemove={() => onRemoveDoc(doc.key)}
              />
            ))}
          </div>
        )}

        {hasKeptAttachments && (
          <div className="px-3 pb-1 text-[11px]" style={{ color: 'var(--warn)' }}>
            {t('raceSteerEditKeepAttachments', { n: keptAttachmentCount })}
          </div>
        )}

        <HiddenAttachmentInput
          inputRef={fileInputRef}
          accept="image/*"
          onFiles={(files) => {
            if (files) onAddImages(files);
          }}
        />
        <HiddenAttachmentInput
          inputRef={docInputRef}
          accept={DRAFT_DOCUMENT_ACCEPT}
          onFiles={(files) => {
            if (files) onAddDocs(files);
          }}
        />

        <div className="flex flex-wrap items-center gap-1.5 px-2 pb-2 pt-1">
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              triggerImagePicker(fileInputRef.current);
            }}
            aria-label={t('addImage')}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-ink-soft ${RAIL_PRESS}`}
            style={{ background: 'color-mix(in srgb, var(--ink) 5%, transparent)' }}
          >
            <ImagePlus size={15} />
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              triggerDocumentPicker(docInputRef.current);
            }}
            aria-label={t('addFile')}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-ink-soft ${RAIL_PRESS}`}
            style={{ background: 'color-mix(in srgb, var(--ink) 5%, transparent)' }}
          >
            <Paperclip size={15} />
          </button>

          {/* 严格同心圆角分段胶囊：外层 rounded-xl p-0.5 + 内层 rounded-[10px] */}
          <div
            role="radiogroup"
            aria-label={t('raceLaneSteer')}
            className="relative isolate inline-flex items-center gap-0.5 rounded-xl p-0.5 select-none"
            style={{
              background: 'color-mix(in srgb, var(--ink) 5%, transparent)',
              border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
            }}
          >
            {pill && (
              <div
                className="pointer-events-none absolute rounded-[10px] transition-all duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]"
                style={{
                  left: pill.left,
                  top: pill.top,
                  width: pill.width,
                  height: pill.height,
                  background: isInterrupt
                    ? 'color-mix(in srgb, var(--warn) 18%, var(--bg))'
                    : 'var(--bg)',
                  border: isInterrupt
                    ? '1px solid color-mix(in srgb, var(--warn) 38%, transparent)'
                    : '1px solid color-mix(in srgb, var(--line) 55%, transparent)',
                }}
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
                  aria-label={opt.label}
                  data-steer-mode={opt.id}
                  ref={(el) => {
                    segBtnRefs.current[opt.id] = el;
                  }}
                  onClick={() => {
                    haptics.selection();
                    onModeChange(opt.id);
                  }}
                  className={`relative z-10 inline-flex items-center gap-1 rounded-[10px] px-2 py-1 text-[11px] transition active:scale-[0.98] ${
                    active ? 'font-semibold' : 'font-medium'
                  }`}
                  style={{
                    color: active
                      ? opt.warn
                        ? 'var(--warn)'
                        : 'var(--ink)'
                      : 'var(--ink-faint)',
                  }}
                >
                  {opt.icon === 'zap' ? (
                    <Zap
                      size={11}
                      style={{ color: active && !opt.warn ? 'var(--accent)' : undefined }}
                    />
                  ) : (
                    <CornerDownRight
                      size={11}
                      style={{ color: active ? 'var(--accent)' : undefined }}
                    />
                  )}
                  <span className="whitespace-nowrap">{opt.shortLabel}</span>
                </button>
              );
            })}
          </div>

          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                onOpenChange(false);
              }}
              aria-label={t('raceSteerDockClose')}
              className={`flex h-8 w-8 items-center justify-center rounded-xl text-ink-faint ${RAIL_PRESS}`}
            >
              <X size={14} />
            </button>
            <button
              type="button"
              data-race-steer-submit=""
              onClick={() => {
                haptics.impact('light');
                onSubmit();
              }}
              disabled={!canSubmit}
              className={`inline-flex h-8 items-center gap-1 rounded-xl px-3 text-[12px] font-semibold text-white transition active:scale-95 disabled:opacity-40`}
              style={{ background: isInterrupt ? 'var(--warn)' : 'var(--accent)' }}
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
