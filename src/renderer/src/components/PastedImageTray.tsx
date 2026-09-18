/**
 * PastedImageTray — 粘贴图缩略图行（「要发给 Agent」的输入框共用视觉单元）。
 * 只渲染已落盘的图；✕ 移除即同时撤销附件（不做看不见的夹带）。
 */

import { X } from 'lucide-react';

import type { PastedImage } from '../hooks/usePasteImages';

export function PastedImageTray({ images, onRemove, className = '' }: {
  images: PastedImage[];
  onRemove: (id: string) => void;
  className?: string;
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
            className="absolute -right-1 -top-1 hidden rounded-full bg-err p-0.5 text-white group-hover/paste:block"
            onClick={() => onRemove(img.id)}
          >
            <X size={10} />
          </button>
        </div>
      ))}
    </div>
  );
}
