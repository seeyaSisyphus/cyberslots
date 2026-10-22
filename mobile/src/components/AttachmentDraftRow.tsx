/**
 * AttachmentDraftRow — 移动端输入面的附件草稿行、附件入口与长文放大输入框。
 *
 * 为什么外移：`SessionPage.tsx` 已超通用体量预算（契约 452 祖父基线），新增的
 * 文档 chip 行、文件选择入口、隐藏 input 全部收在这里；同时把原本内联在页面里的
 * 图片缩略图行 / 文件引用胶囊行 / 长文放大输入框一并搬来，让页面只留接线。
 *
 * 几何契约（契约 70 / 85 / 38）：
 *  - 所有草稿行都在输入卡**内部顶端**、`overflow-x-auto no-scrollbar` 横向滚动；
 *  - 删除按钮一律内联（正向布局，不负坐标），不会被滚动容器裁掉；
 *  - 菜单行与「相册图片」严格同几何（`px-2.5 py-2` + `h-5` 插槽 = 36px 等高）。
 */

import type { Ref, RefObject } from 'react';
import { Image as ImageIcon, Mic, Paperclip, Square, X } from 'lucide-react';

import { useT } from '../i18n';
import type { DraftDocument, DraftFileRef, LocalImage } from '../store/remoteStore';
import AttachmentChip from './AttachmentChip';
import { BrandSpinner } from './BrandSpinner';
import { Sheet } from './Sheet';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import FileIcon from './workspace/fileIcons';

/** 图片草稿缩略图行（主输入卡与长文放大框共用同一份几何）。 */
export function ImageDraftRow({
  images,
  onOpen,
  onRemove,
  className = '',
}: {
  images: readonly LocalImage[];
  /** 点缩略图 → 打开灯箱（索引即该行序号）。 */
  onOpen?: (index: number) => void;
  /** 移除单张草稿（撤销 blob URL 由调用方统一处理）。 */
  onRemove: (previewUrl: string) => void;
  className?: string;
}): JSX.Element | null {
  const t = useT();
  if (images.length === 0) return null;
  return (
    <div className={`view-enter flex gap-2 overflow-x-auto px-3.5 pt-2.5 pb-0.5 no-scrollbar${className ? ` ${className}` : ''}`}>
      {images.map((im, i) => (
        <div key={im.previewUrl} className="relative shrink-0 pt-1 pr-1">
          <img
            src={im.previewUrl}
            alt=""
            onClick={() => onOpen?.(i)}
            className="h-11 w-11 cursor-zoom-in rounded-lg object-cover active:opacity-70"
            style={{ border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)' }}
          />
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(im.previewUrl);
            }}
            className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white shadow-sm backdrop-blur-md transition active:scale-90"
            aria-label={t('removeImage')}
          >
            <X size={9} strokeWidth={2.5} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** 文件引用魔法贴胶囊行（`name(path)` 标记随正文发送，路径走 fileAttachments）。 */
export function FileChipDraftRow({
  chips,
  removeLabel,
  onRemove,
}: {
  chips: readonly DraftFileRef[];
  removeLabel: string;
  onRemove: (index: number) => void;
}): JSX.Element | null {
  if (chips.length === 0) return null;
  return (
    <div className="view-enter flex gap-1.5 overflow-x-auto px-3.5 pt-1.5 pb-0.5 no-scrollbar">
      {chips.map((c, i) => (
        <span
          key={`${c.path}#${i}`}
          className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-panel py-1 pl-1.5 pr-1 text-[11.5px]"
          style={{ color: 'var(--ink)' }}
        >
          <FileIcon name={c.name} size={12} className="shrink-0" />
          <span className="max-w-[140px] truncate">{c.name}</span>
          <button
            type="button"
            onClick={() => onRemove(i)}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
            aria-label={removeLabel}
          >
            <X size={10} strokeWidth={2.5} />
          </button>
        </span>
      ))}
    </div>
  );
}

/** 非图片附件草稿行（PDF / Office / 文本 / 代码）；无草稿时整行不渲染。 */
export function DocumentDraftRow({
  docs,
  onRemove,
  className = '',
}: {
  docs: readonly DraftDocument[] | undefined;
  /** 提供时每个 chip 带删除按钮；缺省为只读展示。 */
  onRemove?: (key: string) => void;
  className?: string;
}): JSX.Element | null {
  if (!docs?.length) return null;
  return (
    <div className={`view-enter flex gap-1.5 overflow-x-auto px-3.5 pt-1.5 pb-0.5 no-scrollbar${className ? ` ${className}` : ''}`}>
      {docs.map((doc) => (
        <AttachmentChip
          key={doc.key}
          compact
          name={doc.name}
          mime={doc.mime}
          size={doc.size}
          onRemove={onRemove ? () => onRemove(doc.key) : undefined}
        />
      ))}
    </div>
  );
}

/**
 * 隐藏的附件选择 input：`type=file` 在手机浏览器/PWA 上直接唤起系统选择器。
 * 必须用屏幕外脱离流样式（`position:fixed` + `opacity:0`）而不是 `display:none`
 * —— iOS WebKit 对 `display:none` 的 input 会静默拦截脚本 `click()`（契约 358）。
 */
export function HiddenAttachmentInput({
  inputRef,
  accept,
  onFiles,
}: {
  inputRef: RefObject<HTMLInputElement>;
  accept: string;
  onFiles: (files: FileList | null) => void;
}): JSX.Element {
  return (
    <input
      ref={inputRef}
      type="file"
      accept={accept}
      multiple
      tabIndex={-1}
      aria-hidden="true"
      style={{
        position: 'fixed',
        top: '-9999px',
        left: '-9999px',
        opacity: 0,
        width: '1px',
        height: '1px',
        pointerEvents: 'none',
      }}
      onChange={(e) => {
        onFiles(e.target.files);
        e.target.value = ''; // 允许连续选择同一个文件
      }}
    />
  );
}

/** ＋ 菜单「添加文件」行：与「相册图片」严格同几何（契约 38 等高 36px）。
 *
 *  `onClick` 必须包一层零参闭包：React 会把 MouseEvent 作为首个实参交给 `onPick`，
 *  而调用方常把它继续传给 `triggerDocumentPicker(input, onAfterTrigger)` —— 后者
 *  用 `setTimeout(onAfterTrigger, 30)` 执行，收到事件对象会在浏览器里被当代码求值
 *  （未捕获 SyntaxError），jsdom 里则同步抛 TypeError。契约 358 的「派发后延迟
 *  状态变更」通道只接受零参回调。 */
export function AddFileMenuItem({ onPick }: { onPick: () => void }): JSX.Element {
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => onPick()}
      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
        <Paperclip size={14} className="text-ink-soft" />
      </span>
      <span className="min-w-0 flex-1 text-ink">{t('addFile')}</span>
    </button>
  );
}

/** 长文放大框底栏的文件按钮（与相册按钮同 36px 幽灵圆钮几何）。
 *  零参闭包原因同 `AddFileMenuItem`：事件对象绝不能漏进 `triggerDocumentPicker`。 */
export function DocumentPickButton({ onPick }: { onPick: () => void }): JSX.Element {
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => onPick()}
      aria-label={t('addFile')}
      className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition-all duration-150 active:scale-90"
      style={{ background: 'var(--bg-panel)' }}
    >
      <Paperclip size={15} />
    </button>
  );
}

/**
 * ExpandedInputSheet — 长文放大输入框（原在 SessionPage 底部）。
 *
 * 搬到这里只为兑现契约 452（SessionPage 体量不得上涨）：组件本身早已是纯 props
 * 驱动，与主输入卡共用同一份草稿 state；外移后页面只剩一处 JSX 接线。
 */
export function ExpandedInputSheet({
  open,
  value,
  onChange,
  sending,
  onClose,
  tailLoaded = true,
  onSend,
  hasImages,
  hasFiles,
  images = [],
  onOpenImage,
  onRemoveImage,
  documents = [],
  onRemoveDocument,
  onPickDocuments,
  onPasteImages,
  sttAvailable,
  sttActive,
  sttReady,
  sttVolume,
  sttLiveText,
  onToggleVoice,
  onStopVoice,
  textareaRef,
  onRecordSelection,
  onPickImages,
}: {
  open: boolean;
  value: string;
  onChange: (value: string) => void;
  sending: boolean;
  onClose: () => void;
  tailLoaded?: boolean;
  onSend: () => void;
  hasImages: boolean;
  hasFiles?: boolean;
  /** 图片草稿（长文抽屉内就地呈现缩略图行；与主输入卡同一份 state）。 */
  images?: LocalImage[];
  /** 点缩略图 → 打开灯箱（索引即该行序号，多图可左右切换）。 */
  onOpenImage?: (index: number) => void;
  /** 移除单张草稿（撤销 blob URL 与出列由调用方统一处理）。 */
  onRemoveImage?: (previewUrl: string) => void;
  /** 非图片附件草稿（长文抽屉内就地呈现 chip 行；与主输入卡同一份 state）。 */
  documents?: DraftDocument[];
  /** 移除单个文档草稿（与主输入卡共用同一个 handler）。 */
  onRemoveDocument?: (key: string) => void;
  /** 唤起系统文件选择器（底栏文件按钮）。 */
  onPickDocuments?: () => void;
  onPasteImages?: (files: File[]) => void;
  sttAvailable?: boolean;
  sttActive?: boolean;
  sttReady?: boolean;
  sttVolume?: number;
  sttLiveText?: string;
  onToggleVoice?: () => void;
  onStopVoice?: () => void;
  textareaRef?: Ref<HTMLTextAreaElement>;
  onRecordSelection?: (el: HTMLTextAreaElement) => void;
  onPickImages?: () => void;
}): JSX.Element {
  const t = useT();
  const canSend = Boolean(tailLoaded && (value.trim() || sttActive || hasImages || hasFiles || documents.length > 0));
  return (
    <Sheet open={open} onClose={onClose} dock fullHeight dismissable={false} cardClassName="h-[100dvh] flex flex-col">
      <div className="flex h-full min-h-0 flex-1 flex-col px-4 pb-4 pt-3.5">
        {/* 顶部标题栏 */}
        <div className="mb-2.5 flex shrink-0 items-center justify-between select-none">
          <span className="text-[15px] font-semibold text-[var(--ink)]">{t('longInputTitle')}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('collapse')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-faint)] transition active:scale-90 active:bg-[var(--bg-hover)] active:text-ink"
          >
            <X size={17} />
          </button>
        </div>
        {/* 实时语音输入灵动微抽屉（放大输入框内） */}
        {sttActive && (
          <div className="mb-2 shrink-0">
            <VoiceInputOverlay
              active={sttActive}
              ready={sttReady ?? false}
              interimText={sttLiveText ?? ''}
              volume={sttVolume ?? 0}
              onComplete={onStopVoice}
            />
          </div>
        )}

        {/* 编辑区卡片：草稿行钉在卡片内部顶端（契约 70：与主输入卡同构，缩略图
            44px + 横向滚动 + 角标内联不负坐标），textarea 铺满卡片剩余高度。 */}
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px] transition focus-within:ring-1 focus-within:ring-[var(--accent)]"
          style={{ background: 'var(--bg-panel)' }}
        >
          {/* 草稿行与主输入卡同构（契约 70）：图片 / 文档 chip 钉在卡片内部顶端。 */}
          <ImageDraftRow
            images={images}
            onOpen={onOpenImage}
            onRemove={(url) => onRemoveImage?.(url)}
            className="shrink-0"
          />
          <DocumentDraftRow docs={documents} onRemove={onRemoveDocument} className="shrink-0" />

          {/* 长文输入 textarea：撑满卡片剩余高度，支持自动聚焦与换行，无生硬边框 */}
          <textarea
            ref={textareaRef}
            autoFocus
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onSelect={(e) => onRecordSelection?.(e.currentTarget)}
            onClick={(e) => onRecordSelection?.(e.currentTarget)}
            onKeyUp={(e) => onRecordSelection?.(e.currentTarget)}
            className={`no-scrollbar min-h-0 w-full flex-1 resize-none bg-transparent px-3.5 pb-3.5 text-[15px] leading-relaxed outline-none ${images.length > 0 || documents.length > 0 ? 'pt-1.5' : 'pt-3.5'}`}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItems = items.filter((it) => it.type.startsWith('image/'));
              if (imageItems.length > 0) {
                e.preventDefault();
                const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
                onPasteImages?.(files);
              }
            }}
            placeholder={t('inputPlaceholder')}
            enterKeyHint="enter"
            style={{ color: 'var(--ink)' }}
          />
        </div>

        {/* 底部操作区：收起 / 文件 / 相册 / 语音 / 发送 —— shrink-0：键盘避让压缩
            抽屉高度时该行必须留在可视区 */}
        <div className="mt-3 flex shrink-0 items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 items-center justify-center rounded-full px-4 text-[13px] font-medium text-[var(--ink)] transition active:scale-[0.98]"
            style={{ background: 'var(--bg-panel)' }}
          >
            {t('collapse')}
          </button>
          <div className="flex items-center gap-2">
            {onPickDocuments && <DocumentPickButton onPick={onPickDocuments} />}
            {onPickImages && (
              <button
                type="button"
                onClick={onPickImages}
                aria-label={t('addImage')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition-all duration-150 active:scale-90"
                style={{ background: 'var(--bg-panel)' }}
              >
                <ImageIcon size={15} />
              </button>
            )}
            {sttAvailable && onToggleVoice && (
              <button
                type="button"
                onClick={onToggleVoice}
                aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                aria-pressed={sttActive}
                className={`relative flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 ${
                  sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                }`}
                style={{
                  background: sttActive ? 'var(--err)' : 'var(--bg-panel)',
                  boxShadow: sttActive ? '0 0 14px rgba(220, 38, 38, 0.35)' : 'none',
                }}
              >
                {sttActive ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
              </button>
            )}
            <button
              type="button"
              className="flex h-9 items-center justify-center gap-1.5 rounded-full px-5 text-[13px] font-medium text-white shadow-sm transition active:scale-[0.98] disabled:opacity-40"
              onClick={onSend}
              disabled={!canSend || sending}
              style={{
                background: 'var(--accent)',
                opacity: !canSend || sending ? 0.4 : 1,
              }}
            >
              {sending ? <BrandSpinner size={13} color="#fff" /> : null}
              {t('send')}
            </button>
          </div>
        </div>
      </div>
    </Sheet>
  );
}
