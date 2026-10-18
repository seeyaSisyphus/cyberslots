/**
 * PastedImageTray — 粘贴图缩略图行（「要发给 Agent」的输入框共用视觉单元）。
 * 只渲染已落盘的图；✕ 移除即同时撤销附件（不做看不见的夹带）。
 */

import { X } from 'lucide-react';

import type { PastedImage } from '../hooks/usePasteImages';

export function PastedImageTray({ images, onRemove, className = '', removeLabel }: {
  images: PastedImage[];
  onRemove: (id: string) => void;
  className?: string;
  /** ✕ 按钮的无障碍名称（键盘/读屏用）。opacity 方案让按钮可被 Tab 聚焦并显形 ——
   *  旧的 `hidden` 方案下按钮不可聚焦，纯粹只能鼠标悬停发现。 */
  removeLabel?: string;
}): JSX.Element | null {
  if (!images.length) return null;
  return (
    <div className={'flex flex-wrap gap-1.5 ' + className}>
      {images.map((img) => (
        <div key={img.id} className="group/paste relative">
          {img.preview ? (
            <img src={img.preview} alt="" className="h-10 w-10 rounded-md border border-line object-cover" />
          ) : (
            <div className="h-10 w-10 rounded-md border border-line bg-bg-input" />
          )}
          <button
            type="button"
            aria-label={removeLabel}
            className="absolute -right-1 -top-1 rounded-full bg-err p-0.5 text-white opacity-0 transition group-hover/paste:opacity-100 focus-visible:opacity-100"
            onClick={() => onRemove(img.id)}
          >
            <X size={10} />
          </button>
        </div>
      ))}
    </div>
  );
}
