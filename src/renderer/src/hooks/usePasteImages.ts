/**
 * usePasteImages — 给「要发给 Agent」的输入框补上 Ctrl+V 贴图 / 选图能力（与输入框/复核层同源管线）。
 *
 * 剪贴板里的图片没有磁盘路径：`attachmentSaveTemp` 落 `userData/pasted/` 拿绝对路径，
 * 预览用 objectURL（随组件卸载统一回收，含仍在落盘中的 in-flight 预览）。
 * 调用方把 `paths` 作为附件传给发送管线即可 —— 不做隐式夹带：只有真正渲染出缩略图的
 * 图才会出现在 paths 里（与 Composer「胶囊可见才发送」同一口径）；`addFiles` 供文件
 * 选择器复用同一管线；`saving` > 0 时禁用发送（in-flight 的图尚未进 paths）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { extractClipboardImageFiles, saveClipboardImageFiles } from './useAttachmentDraftPipeline';
import {
  appendSavedWebPasteImage,
  beginPasteSave,
  bumpPasteDraftEpoch,
  endPasteSave,
  isPasteSaveValid,
  isPasteSavingForOwner,
  makeWebPasteOwnerKey,
  notifyWebSignalChanged,
  useRightPanelMemoryStore,
  type WebPasteSurface,
} from '../store/rightPanelMemoryStore';

export interface PastedImage {
  id: string;
  path: string;
  preview?: string;
}

export interface UsePasteImages {
  images: PastedImage[];
  /** 已落盘的绝对路径（发送时作为 attachments）。 */
  paths: string[];
  /** 仍有图片在落盘（paths 尚未收录）——为 true 时发送会静默漏附件，调用方应禁用发送。 */
  saving: boolean;
  /** 直接挂到 textarea/input 的 onPaste；只在确实吃到图片时 preventDefault。 */
  paste: (e: { clipboardData: DataTransfer | null; preventDefault: () => void }) => void;
  /** 文件选择器等通道：把 File 列表按同一管线（attachmentSaveTemp 落盘 + objectURL 预览）并入附件。 */
  addFiles: (files: File[]) => void;
  remove: (id: string) => void;
  clear: () => void;
  /** 从外部已落盘路径列表（如退回 steer 编辑回填）补充恢复图片附件；按 path 去重。 */
  restorePaths: (paths: string[]) => void;
}

export interface UsePasteImagesOwnerBinding {
  sessionId: string;
  epoch: number;
  tabId: string;
  surface: WebPasteSurface;
  getPaths: () => string[];
  setPaths: (next: string[]) => void;
}

export interface UsePasteImagesOptions {
  /** 单张图落盘（attachmentSaveTemp）失败时回调；缺省静默丢弃。 */
  onFileError?: (file: File) => void;
  /** 可选 Tier A/C 归属绑定：跨卸载/切 tab 保留在途粘贴结果、放弃/关 tab 时靠 epoch 丢弃迟到回写。 */
  owner?: UsePasteImagesOwnerBinding | null;
}

export function usePasteImages(options: UsePasteImagesOptions = {}): UsePasteImages {
  const owner = options.owner ?? null;
  const ownerKey = owner && owner.epoch > 0 && owner.tabId
    ? makeWebPasteOwnerKey(owner.epoch, owner.tabId, owner.surface)
    : '';
  const ownerIdentity = owner && ownerKey ? `${owner.sessionId}\0${ownerKey}` : '';
  const webSignalRev = useRightPanelMemoryStore((s) =>
    owner ? (s.webSignalRev[owner.sessionId] ?? 0) : 0,
  );
  const pasteSignalRev = useRightPanelMemoryStore((s) =>
    owner ? (s.pasteSignalRev[owner.sessionId] ?? 0) : 0,
  );

  const [images, setImages] = useState<PastedImage[]>(() => {
    if (!owner || !ownerKey) return [];
    return owner.getPaths().map((p, i) => ({ id: `restored-${i}-${p}`, path: p }));
  });
  // 落盘中计数：>0 时调用方禁发，否则 in-flight 的图会漏出本次发送（可见缩略图 = 会发送）。
  const [savingCount, setSavingCount] = useState(0);
  // StrictMode 开发态会 setup→cleanup→setup 复跑：alive 必须在 setup 里复位。
  const aliveRef = useRef(true);
  const inFlight = useRef<Set<string>>(new Set());
  const imagesRef = useRef<PastedImage[]>([]);
  imagesRef.current = images;
  const ownerIdentityRef = useRef(ownerIdentity);
  ownerIdentityRef.current = ownerIdentity;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      for (const x of imagesRef.current) {
        if (x.preview && !x.preview.startsWith('data:')) URL.revokeObjectURL(x.preview);
      }
      for (const p of inFlight.current) URL.revokeObjectURL(p);
      inFlight.current.clear();
    };
  }, []);

  // 从已绑定的 Tier A 归属路径同步，并在 owner 切换时重置未绑定本地 savingCount，防止跨 tab 卡死。
  useEffect(() => {
    if (ownerIdentity) setSavingCount(0);
    if (!owner || !ownerKey) {
      if (ownerIdentityRef.current === '') return;
      return;
    }
    const targetPaths = owner.getPaths().filter((p) => typeof p === 'string' && p.length > 0);
    setImages((prev) => {
      const byPath = new Map(prev.map((x) => [x.path, x]));
      if (
        prev.length === targetPaths.length &&
        targetPaths.every((p, idx) => prev[idx]?.path === p)
      ) {
        return prev;
      }
      return targetPaths.map((p) => byPath.get(p) ?? { id: `restored-${Math.random().toString(36).slice(2)}`, path: p });
    });
  }, [ownerIdentity, webSignalRev, pasteSignalRev]); // eslint-disable-line react-hooks/exhaustive-deps

  // 从内存路径重建缩略图时按需经 attachmentDataUrl 回填预览，避免卸载重挂后只剩空占位方块。
  const missingPreviewKey = images.filter((x) => !x.preview && x.path).map((x) => x.path).join('\0');
  useEffect(() => {
    if (!missingPreviewKey || typeof window === 'undefined') return;
    const fetchPreview = window.cyberslots?.attachmentDataUrl;
    if (typeof fetchPreview !== 'function') return;
    const capturedIdentity = ownerIdentityRef.current;
    for (const p of missingPreviewKey.split('\0').filter(Boolean)) {
      void Promise.resolve(fetchPreview(p))
        .then((dataUrl) => {
          if (!dataUrl || !aliveRef.current || ownerIdentityRef.current !== capturedIdentity) return;
          setImages((prev) =>
            prev.some((x) => x.path === p && !x.preview)
              ? prev.map((x) => (x.path === p && !x.preview ? { ...x, preview: dataUrl } : x))
              : prev,
          );
        })
        .catch(() => undefined);
    }
  }, [missingPreviewKey]);

  const saveFiles = (files: File[]): void => {
    const pickedImages = files.filter((f) => f.type.startsWith('image/'));
    if (!pickedImages.length) return;
    const boundOwner = ownerRef.current;
    const capturedSession = boundOwner?.sessionId ?? '';
    const capturedEpoch = boundOwner?.epoch ?? 0;
    const capturedTabId = boundOwner?.tabId ?? '';
    const capturedSurface = boundOwner?.surface;
    const capturedOwnerKey =
      boundOwner && capturedEpoch > 0 && capturedTabId && capturedSurface
        ? makeWebPasteOwnerKey(capturedEpoch, capturedTabId, capturedSurface)
        : '';
    const capturedIdentity = capturedSession && capturedOwnerKey ? `${capturedSession}\0${capturedOwnerKey}` : '';
    const token = capturedIdentity ? crypto.randomUUID() : '';
    const pasteEpoch = capturedIdentity
      ? beginPasteSave(capturedSession, capturedOwnerKey, token)
      : null;
    let remainingFiles = pickedImages.length;

    saveClipboardImageFiles(pickedImages, {
      isAlive: () => {
        if (capturedIdentity) {
          if (pasteEpoch === null) return false;
          return isPasteSaveValid(capturedSession, capturedOwnerKey, pasteEpoch);
        }
        return aliveRef.current;
      },
      onStart: (count) => {
        if (!capturedIdentity) setSavingCount((c) => c + count);
      },
      onSettled: () => {
        remainingFiles -= 1;
        if (capturedIdentity && remainingFiles <= 0) {
          endPasteSave(capturedSession, capturedOwnerKey, token);
          notifyWebSignalChanged(capturedSession);
        }
        if (!capturedIdentity && aliveRef.current) {
          setSavingCount((c) => Math.max(0, c - 1));
        }
      },
      onTrackInFlight: (preview, active) => {
        if (active) inFlight.current.add(preview);
        else inFlight.current.delete(preview);
      },
      onSaved: ({ path, preview }) => {
        if (capturedIdentity && capturedSurface) {
          if (pasteEpoch === null || !isPasteSaveValid(capturedSession, capturedOwnerKey, pasteEpoch)) {
            URL.revokeObjectURL(preview);
            return;
          }
          const ok = appendSavedWebPasteImage(
            capturedSession,
            capturedEpoch,
            capturedTabId,
            capturedSurface,
            pasteEpoch,
            path,
          );
          if (!ok) {
            URL.revokeObjectURL(preview);
            return;
          }
          notifyWebSignalChanged(capturedSession);
          if (!aliveRef.current || ownerIdentityRef.current !== capturedIdentity) {
            URL.revokeObjectURL(preview);
            return;
          }
        }
        setImages((prev) =>
          prev.some((x) => x.path === path) ? prev : [...prev, { id: crypto.randomUUID(), path, preview }],
        );
      },
      onFileError: options.onFileError,
    });
  };

  const paste: UsePasteImages['paste'] = (e) => {
    const files = extractClipboardImageFiles(e.clipboardData?.items);
    if (!files.length) return; // 纯文本粘贴走默认行为
    e.preventDefault();
    saveFiles(files);
  };

  const addFiles = (files: File[]): void => saveFiles(files);

  const remove = (id: string): void => {
    setImages((prev) => {
      const hit = prev.find((x) => x.id === id);
      if (hit?.preview && !hit.preview.startsWith('data:')) URL.revokeObjectURL(hit.preview);
      const next = prev.filter((x) => x.id !== id);
      if (ownerRef.current) ownerRef.current.setPaths(next.map((x) => x.path));
      return next;
    });
  };

  const clear = (): void => {
    const bound = ownerRef.current;
    if (bound && ownerKey) {
      bumpPasteDraftEpoch(bound.sessionId, ownerKey);
      bound.setPaths([]);
    }
    setImages((prev) => {
      // 幂等：已空必须返回**同一个数组**，否则「依赖 hook 对象的 effect」会在
      // 每拍 clear 出新引用 → 无限重渲染（对话框关层 effect 实测会踩）。
      if (!prev.length) return prev;
      for (const x of prev) if (x.preview && !x.preview.startsWith('data:')) URL.revokeObjectURL(x.preview);
      return [];
    });
  };

  const restorePaths = (nextPaths: string[]): void => {
    const clean = nextPaths.filter((p) => typeof p === 'string' && p.length > 0);
    if (!clean.length) return;
    setImages((prev) => {
      const seen = new Set(prev.map((x) => x.path));
      const added: PastedImage[] = [];
      for (const p of clean) {
        if (seen.has(p)) continue;
        seen.add(p);
        added.push({ id: `restored-${Math.random().toString(36).slice(2)}`, path: p });
      }
      const next = added.length ? [...prev, ...added] : prev;
      if (added.length && ownerRef.current) ownerRef.current.setPaths(next.map((x) => x.path));
      return next;
    });
  };

  const paths = useMemo(() => images.map((x) => x.path), [images]);
  const ownerSaving = Boolean(owner && ownerKey && isPasteSavingForOwner(owner.sessionId, ownerKey));

  return { images, paths, saving: savingCount > 0 || ownerSaving, paste, addFiles, remove, clear, restorePaths };
}
