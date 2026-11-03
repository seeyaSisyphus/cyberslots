/**
 * ToolImages — 工具输出图片叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * generate_image / inspect_image 的卡内缩略图，点击灯箱预览（与输入框图片附件
 * 同一 `Lightbox`）。`ToolLine` 与 `TaskCard` 共用本件，故随 `ToolLine` 一并搬入
 * `stream/leaves`（设计 R15）。
 */
import { useState } from 'react';

import { Lightbox } from '../../attachments';
import { useChatStore } from '../../../store/chatStore';

export function ToolImages({ images }: { images?: string[] }): JSX.Element | null {
  const [zoom, setZoom] = useState<number | null>(null);
  // 冗余防护（同 ImageThumb）：桌面控制占用期禁用点击放大，防 agent 误触灯箱。
  const controlActive = useChatStore((s) => !!s.computer.ownerSessionId);
  if (!images?.length) return null;
  return (
    <div className="flex flex-wrap gap-2 border-t border-line px-3 py-2">
      {images.map((src, i) => (
        <img
          key={i}
          src={src}
          alt=""
          onClick={() => { if (!controlActive) setZoom(i); }}
          className="h-20 w-20 cursor-zoom-in rounded-md border border-line object-cover"
        />
      ))}
      <Lightbox srcs={images} index={zoom} onIndexChange={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}
