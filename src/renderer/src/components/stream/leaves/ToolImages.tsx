/**
 * ToolImages — 工具输出图片叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * generate_image / inspect_image 的卡内缩略图，点击灯箱预览（与输入框图片附件
 * 同一 `Lightbox`）。`ToolLine` 与 `TaskCard` 共用本件，故随 `ToolLine` 一并搬入
 * `stream/leaves`（设计 R15）。
 */
import { useState } from 'react';

import { useT } from '../../../i18n';
import { guardComputerLightboxOpen, Lightbox, useComputerLightboxBlocked } from '../../attachments';

export function ToolImages({ images }: { images?: string[] }): JSX.Element | null {
  const t = useT();
  const [zoom, setZoom] = useState<number | null>(null);
  // 冗余防护（同 ImageThumb）：仅桌面控制真实执行期拦截点击放大并提示。
  const controlActing = useComputerLightboxBlocked();
  if (!images?.length) return null;
  return (
    <div className="flex flex-wrap gap-2 border-t border-line px-3 py-2">
      {images.map((src, i) => (
        <img
          key={i}
          src={src}
          alt=""
          aria-disabled={controlActing || undefined}
          onClick={() => guardComputerLightboxOpen(t, () => setZoom(i))}
          className={`h-20 w-20 rounded-md border border-line object-cover ${controlActing ? 'cursor-not-allowed' : 'cursor-zoom-in'}`}
        />
      ))}
      <Lightbox srcs={images} index={zoom} onIndexChange={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}
