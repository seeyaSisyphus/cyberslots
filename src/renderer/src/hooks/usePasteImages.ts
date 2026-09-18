/**
 * usePasteImages — 给「要发给 Agent」的输入框补上 Ctrl+V 贴图能力（与输入框/复核层同源管线）。
 *
 * 剪贴板里的图片没有磁盘路径：`attachmentSaveTemp` 落 `userData/pasted/` 拿绝对路径，
 * 预览用 objectURL（随组件卸载统一回收，含仍在落盘中的 in-flight 预览）。
 * 调用方把 `paths` 作为附件传给发送管线即可 —— 不做隐式夹带：只有真正渲染出缩略图的
 * 图才会出现在 paths 里（与 Composer「胶囊可见才发送」同一口径）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

export interface PastedImage {
  id: string;
  path: string;
  preview?: string;
}

export interface UsePasteImages {
  images: PastedImage[];
  /** 已落盘的绝对路径（发送时作为 attachments）。 */
  paths: string[];
  /** 直接挂到 textarea/input 的 onPaste；只在确实吃到图片时 preventDefault。 */
  paste: (e: { clipboardData: DataTransfer | null; preventDefault: () => void }) => void;
  remove: (id: string) => void;
  clear: () => void;
}

export function usePasteImages(): UsePasteImages {
  const [images, setImages] = useState<PastedImage[]>([]);
  // StrictMode 开发态会 setup→cleanup→setup 复跑：alive 必须在 setup 里复位。
  const aliveRef = useRef(true);
  const inFlight = useRef<Set<string>>(new Set());
  const imagesRef = useRef<PastedImage[]>([]);
  imagesRef.current = images;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      for (const x of imagesRef.current) if (x.preview) URL.revokeObjectURL(x.preview);
      for (const p of inFlight.current) URL.revokeObjectURL(p);
      inFlight.current.clear();
    };
  }, []);

  const paste: UsePasteImages['paste'] = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) continue;
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    if (!files.length) return; // 纯文本粘贴走默认行为
    e.preventDefault();
    for (const file of files) {
      const preview = URL.createObjectURL(file);
      inFlight.current.add(preview);
      void file
        .arrayBuffer()
        .then(async (buf) => {
          const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
          const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
          inFlight.current.delete(preview);
          if (!aliveRef.current) {
            URL.revokeObjectURL(preview);
            return;
          }
          setImages((prev) =>
            prev.some((x) => x.path === path) ? prev : [...prev, { id: crypto.randomUUID(), path, preview }],
          );
        })
        .catch(() => {
          inFlight.current.delete(preview);
          URL.revokeObjectURL(preview);
        });
    }
  };

  const remove = (id: string): void => {
    setImages((prev) => {
      const hit = prev.find((x) => x.id === id);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((x) => x.id !== id);
    });
  };

  const clear = (): void => {
    setImages((prev) => {
      // 幂等：已空必须返回**同一个数组**，否则「依赖 hook 对象的 effect」会在
      // 每拍 clear 出新引用 → 无限重渲染（对话框关层 effect 实测会踩）。
      if (!prev.length) return prev;
      for (const x of prev) if (x.preview) URL.revokeObjectURL(x.preview);
      return [];
    });
  };

  const paths = useMemo(() => images.map((x) => x.path), [images]);

  return { images, paths, paste, remove, clear };
}
