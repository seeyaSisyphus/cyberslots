/**
 * UserAttachments — 桌面用户气泡的图片附件区（缩略图 + 灯箱 + 读盘失败退化为文件 chip）。
 *
 * 为什么外移（契约 448/452）：`MessageItem.tsx` 停在祖父基线且零余量，本轮手机
 * 上传文档胶囊（`UserDocumentChips`）与并发会话的子代理卡改动叠加后越界；把这条
 * 本就自包含的「用户附件缩略图」整簇（缓存 / 缩略图 / 文件 chip / 受控灯箱）搬到
 * 叶子模块，宿主只留一处 JSX 调用，行为逐字保留。
 *
 * 与主进程 attachments.ts 的图片白名单一致：只有 provider 可内联的格式才走缩略图，
 * 其余（含 bmp 等）一律显示为文件 chip；白名单真源是 `chipMarkers.ATTACHMENT_IMAGE_RE`
 * （气泡渲染与复制打包共用，契约 202）。
 */

import { useCallback, useEffect, useState } from 'react';

import { ATTACHMENT_IMAGE_RE } from '../chipMarkers';
import { useT } from '../i18n';
import { guardComputerLightboxOpen, LIGHTBOX_FAILED, Lightbox, useComputerLightboxBlocked } from './attachments';
import { BrandSpinner } from './brand';
import { FileTypeIcon } from './FileTypeIcon';
import { Tip } from './Tip';

/** data URL 按路径有界 LRU 缓存：复用已读缩略图，同时按条数与字符预算封顶防内存泄漏。 */
const MAX_ATTACHMENT_CACHE_ENTRIES = 64;
const MAX_ATTACHMENT_CACHE_CHARS = 32 * 1024 * 1024;
const attachmentDataUrlCache = new Map<string, string>();
let attachmentDataUrlCacheChars = 0;

function getCachedAttachmentDataUrl(path: string): string | undefined {
  const hit = attachmentDataUrlCache.get(path);
  if (hit === undefined) return undefined;
  attachmentDataUrlCache.delete(path);
  attachmentDataUrlCache.set(path, hit);
  return hit;
}

function setCachedAttachmentDataUrl(path: string, data: string): void {
  const prev = attachmentDataUrlCache.get(path);
  if (prev !== undefined) {
    attachmentDataUrlCacheChars -= prev.length;
    attachmentDataUrlCache.delete(path);
  }
  attachmentDataUrlCache.set(path, data);
  attachmentDataUrlCacheChars += data.length;
  while (
    attachmentDataUrlCache.size > 1 &&
    (attachmentDataUrlCache.size > MAX_ATTACHMENT_CACHE_ENTRIES ||
      attachmentDataUrlCacheChars > MAX_ATTACHMENT_CACHE_CHARS)
  ) {
    const oldestKey = attachmentDataUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = attachmentDataUrlCache.get(oldestKey);
    attachmentDataUrlCache.delete(oldestKey);
    if (oldestVal !== undefined) attachmentDataUrlCacheChars -= oldestVal.length;
  }
}

/** 仅供单测观测/复位附件缓存状态。 */
export function attachmentDataUrlCacheStatsForTest(): { entries: number; chars: number } {
  return { entries: attachmentDataUrlCache.size, chars: attachmentDataUrlCacheChars };
}

export function clearAttachmentDataUrlCacheForTest(): void {
  attachmentDataUrlCache.clear();
  attachmentDataUrlCacheChars = 0;
}

/** 用户消息图片附件缩略图：点击灯箱放大；文件缺失时退化为文件 chip。 */
function AttachmentThumb({ path, blocked = false, onOpen, onLoaded, onFailed }: { path: string; blocked?: boolean; onOpen: () => void; onLoaded: (path: string, src: string) => void; onFailed: (path: string) => void }): JSX.Element {
  const name = path.split(/[\\/]/).pop() ?? path;
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const cached = getCachedAttachmentDataUrl(path);
    if (cached) {
      setSrc(cached);
      onLoaded(path, cached);
      return;
    }
    void window.cyberslots
      .attachmentDataUrl(path)
      .then((data) => {
        if (!alive) return;
        if (data) {
          setCachedAttachmentDataUrl(path, data);
          setSrc(data);
          onLoaded(path, data);
        } else {
          setFailed(true);
          onFailed(path);
        }
      })
      .catch(() => {
        if (!alive) return;
        setFailed(true);
        onFailed(path);
      });
    return () => {
      alive = false;
    };
  }, [path]);
  if (failed) return <AttachmentFileChip path={path} />;
  return (
    <Tip content={name}>
    <button
      type="button"
      onClick={() => { if (src) onOpen(); }}
      disabled={!src}
      aria-disabled={blocked || undefined}
      className={`flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-line bg-bg-panel transition hover:border-accent/50 disabled:cursor-default ${blocked ? 'cursor-not-allowed' : ''}`}
    >
      {src ? (
        <img src={src} alt={name} draggable={false} className="h-full w-full object-cover" />
      ) : (
        <BrandSpinner size={14} color="var(--accent)" />
      )}
    </button>
    </Tip>
  );
}

/** 非图片附件 chip：点击在文件管理器中定位，不丢原始路径上下文。 */
function AttachmentFileChip({ path }: { path: string }): JSX.Element {
  const t = useT();
  const name = path.split(/[\\/]/).pop() ?? path;
  return (
    <Tip content={`${path} — ${t('openInExplorer')}`}>
    <button
      type="button"
      onClick={() => void window.cyberslots.openIn('explorer', path)}
      className="inline-flex max-w-52 items-center gap-1.5 rounded-xl border border-line bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
    >
      <span className="inline-flex shrink-0 translate-y-px self-center"><FileTypeIcon name={name} size={12} /></span>
      <span className="truncate">{name}</span>
    </button>
    </Tip>
  );
}

/** 用户消息附件区：仅图片缩略图（点击灯箱预览）。文件引用已由
 *  UserBubble 内的 renderUserTextWithChips 行内渲染，不再独立显示。 */
export function UserAttachments({ attachments, bottomMarginClass = '' }: { attachments: string[]; bottomMarginClass?: string }): JSX.Element | null {
  const t = useT();
  // 受控画廊索引（null = 关闭）+ 已就绪 data URL 表（缩略图异步读盘回填，未就绪槽位在灯箱内显占位）。
  const [zoom, setZoom] = useState<number | null>(null);
  const [srcs, setSrcs] = useState<Record<string, string>>({});
  // 冗余防护（同 ImageThumb）：仅桌面控制真实执行期拦截点击放大并提示。
  const controlActing = useComputerLightboxBlocked();
  const rememberSrc = useCallback((path: string, src: string): void => {
    setSrcs((prev) => (prev[path] === src ? prev : { ...prev, [path]: src }));
  }, []);
  // 读盘失败的附件（缩略图已退化为文件 chip）在灯箱里显「不可用」，并让箭头切换自动跳过。
  const [failedPaths, setFailedPaths] = useState<string[]>([]);
  const rememberFailed = useCallback((path: string): void => {
    setFailedPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, []);
  const images = attachments.filter((p) => ATTACHMENT_IMAGE_RE.test(p));
  if (!images.length) return null;
  return (
    <div className={`flex flex-wrap items-center gap-1.5${bottomMarginClass ? ` ${bottomMarginClass}` : ''}`}>
      {images.map((path, i) => (
        <AttachmentThumb
          key={path}
          path={path}
          blocked={controlActing}
          onLoaded={rememberSrc}
          onFailed={rememberFailed}
          onOpen={() => guardComputerLightboxOpen(t, () => setZoom(i))}
        />
      ))}
      <Lightbox
        srcs={images.map((p) => (failedPaths.includes(p) ? LIGHTBOX_FAILED : srcs[p] ?? null))}
        index={zoom}
        onIndexChange={setZoom}
        onClose={() => setZoom(null)}
      />
    </div>
  );
}
