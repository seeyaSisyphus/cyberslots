/**
 * AttachmentDraftRow — 移动端输入面的附件草稿行与附件选择入口。
 *
 * 为什么外移：`SessionPage.tsx` 已超通用体量预算（契约 452 祖父基线），文档 chip 行、
 * 文件选择入口、隐藏 input 与图片/文件引用草稿行统一收口在此，页面只做接线。
 *
 * 几何契约（契约 70 / 85 / 38）：
 *  - 所有草稿行都在输入卡**内部顶端**、`overflow-x-auto no-scrollbar` 横向滚动；
 *  - 删除按钮一律内联（正向布局，不负坐标），不会被滚动容器裁掉；
 *  - 菜单行与「相册图片」严格同几何（`px-2.5 py-2` + `h-5` 插槽 = 36px 等高）。
 */

import type { RefObject } from 'react';
import { Paperclip, X } from 'lucide-react';

import { useT } from '../i18n';
import type { RaceArtifactSelection } from '@shared/types';
import type { DraftDocument, DraftFileRef, LocalImage } from '../store/remoteStore';
import AttachmentChip from './AttachmentChip';
import { RaceHorse } from './RaceHorse';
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

/** 赛马产物引用魔法贴草稿行（支持点击预览原文快照，移除只删引用不改输入框正文）。 */
export function SelectionChipDraftRow({
  chips,
  removeLabel,
  onOpen,
  onRemove,
}: {
  chips: readonly RaceArtifactSelection[];
  removeLabel: string;
  onOpen?: (sel: RaceArtifactSelection) => void;
  onRemove: (id: string) => void;
}): JSX.Element | null {
  if (chips.length === 0) return null;
  return (
    <div className="view-enter flex gap-1.5 overflow-x-auto px-3.5 pt-1.5 pb-0.5 no-scrollbar">
      {chips.map((sel) => (
        <span
          key={sel.id}
          className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-panel py-1 pl-1.5 pr-1 text-[11.5px]"
          style={{ color: 'var(--ink)' }}
        >
          {onOpen ? (
            <button
              type="button"
              onClick={() => onOpen(sel)}
              className="flex min-w-0 items-center gap-1 text-left transition active:opacity-70"
            >
              <RaceHorse size={12} className="shrink-0 text-accent" />
              <span className="max-w-[160px] truncate font-medium">{sel.title}</span>
              {sel.roleLabel && (
                <span className="max-w-[100px] shrink-0 truncate text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                  ({sel.roleLabel})
                </span>
              )}
            </button>
          ) : (
            <span className="flex min-w-0 items-center gap-1">
              <RaceHorse size={12} className="shrink-0 text-accent" />
              <span className="max-w-[160px] truncate font-medium">{sel.title}</span>
              {sel.roleLabel && (
                <span className="max-w-[100px] shrink-0 truncate text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                  ({sel.roleLabel})
                </span>
              )}
            </span>
          )}
          <button
            type="button"
            onClick={() => onRemove(sel.id)}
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
