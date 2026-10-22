/**
 * AttachmentChip — 移动端非图片附件（文档 / 文本 / 代码）的统一展示胶囊。
 *
 * 五个入口（主对话、长文放大、自动任务、赛马发令、赛马泳道、Sidechat）共用：
 * 名称去落盘 uuid 前缀、类型图标走 `workspace/fileIcons` 的共享图标表、体积统一
 * `formatAttachmentBytes`。删除按钮内联在胶囊内（正向布局，不使用负坐标角标，
 * 满足契约 85 的横向滚动容器防裁剪要求）。
 */

import { X } from 'lucide-react';

import { displayAttachmentName, formatAttachmentBytes } from '@shared/mobileAttachmentPolicy';
import { useT } from '../i18n';
import FileIcon from './workspace/fileIcons';

export interface AttachmentChipProps {
  /** 文件名或落盘路径；展示时自动去目录与 uuid 前缀。 */
  name: string;
  /** 原始 MIME（仅用于选择 FileIcon 的扩展名判定时优先用 name）。 */
  mime?: string;
  /** 原始字节数；缺省不展示体积。 */
  size?: number;
  /** 提供时渲染删除按钮；不提供则为只读展示（消息气泡）。 */
  onRemove?: () => void;
  /** 紧凑档：用于输入框草稿行 / 队列行（h-7 / 11.5px）。 */
  compact?: boolean;
  /** muted：消息气泡内的只读弱化底色。 */
  tone?: 'default' | 'muted';
  className?: string;
}

export default function AttachmentChip({
  name,
  size,
  onRemove,
  compact = false,
  tone = 'default',
  className = '',
}: AttachmentChipProps): JSX.Element {
  const t = useT();
  const display = displayAttachmentName(name);
  const muted = tone === 'muted';
  return (
    <span
      className={`flex shrink-0 items-center gap-1.5 rounded-lg ${
        compact ? 'h-7 py-1 pl-1.5 pr-1 text-[11.5px]' : 'h-8 py-1.5 pl-2 pr-1.5 text-[12px]'
      } ${muted ? 'border border-line/60 bg-bg-panel' : 'bg-bg-panel'} ${className}`}
      style={{ color: 'var(--ink)' }}
      title={display}
    >
      <FileIcon name={display} size={compact ? 12 : 14} className="shrink-0" />
      <span className={`min-w-0 truncate ${compact ? 'max-w-[140px]' : 'max-w-[180px]'}`}>{display}</span>
      {size !== undefined && size > 0 && (
        <span className="shrink-0 text-[10px] text-ink-faint">{formatAttachmentBytes(size)}</span>
      )}
      {onRemove && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
          aria-label={`${t('removeAttachment')} ${display}`}
        >
          <X size={10} strokeWidth={2.5} />
        </button>
      )}
    </span>
  );
}
