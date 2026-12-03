/**
 * MdPreviewImgView — 跨端共享的 Markdown 文件预览 `<img>` 表现组件（唯一真源）。
 *
 * 解决桌面 Electron 与手机 PWA 预览 README.md 等磁盘文档时，相对图片路径
 * （`resources/icon.png`、`docs/images/...`）落到应用 origin 404 的问题：
 *  - 远端 http(s): / blob: 直接透传原生 `<img>`；
 *  - 本地/相对路径先解析为规范本地路径，再通过端内注入的 `loadLocalImage` 读取内联
 *    data URL（在解析就绪前只渲染占位符，绝不先发出破图 404 请求）；
 *  - 使用模块级有界缓存去重同图多处引用与重渲染请求。
 */
import { memo, useEffect, useState, type CSSProperties, type ImgHTMLAttributes } from 'react';

import { createBoundedAsyncCache, resolveMdImageSource } from '@shared/localLinks';

export interface MdPreviewImgViewProps extends ImgHTMLAttributes<HTMLImageElement> {
  node?: unknown;
  docPath: string;
  cacheScope: string;
  loadLocalImage: (localPath: string, rawSrc: string) => Promise<string | null>;
}

let imageCache: ReturnType<typeof createBoundedAsyncCache<string | null>> | null = null;

function getImageCache(): ReturnType<typeof createBoundedAsyncCache<string | null>> {
  return (imageCache ??= createBoundedAsyncCache<string | null>(64));
}

export function clearMdPreviewImgCache(): void {
  imageCache?.clear();
}

function normalizeDim(v: string | number | undefined): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return `${v}px`;
  if (typeof v === 'string' && v.trim()) {
    const t = v.trim();
    return /^\d+(?:\.\d+)?$/.test(t) ? `${t}px` : t;
  }
  return undefined;
}

function placeholderStyle(width: string | number | undefined, height: string | number | undefined): CSSProperties {
  return {
    width: normalizeDim(width) ?? '120px',
    height: normalizeDim(height) ?? '48px',
    maxWidth: '100%',
  };
}

export const MdPreviewImgView = memo(function MdPreviewImgView({
  node: _node,
  src,
  alt,
  docPath,
  cacheScope,
  loadLocalImage,
  ...rest
}: MdPreviewImgViewProps): JSX.Element | null {
  const resolution = resolveMdImageSource(docPath, src);
  const cacheKey = resolution.kind === 'local' ? `${cacheScope}|${resolution.url}` : '';

  const [state, setState] = useState<{
    key: string;
    status: 'loading' | 'ready' | 'error';
    url: string | null;
  }>({ key: cacheKey, status: 'loading', url: null });

  useEffect(() => {
    if (resolution.kind !== 'local' || !cacheKey) return;
    let alive = true;
    setState({ key: cacheKey, status: 'loading', url: null });
    void getImageCache()
      .getOrLoad(cacheKey, () => loadLocalImage(resolution.url, src ?? ''))
      .then((dataUrl) => {
        if (!alive) return;
        setState(
          dataUrl
            ? { key: cacheKey, status: 'ready', url: dataUrl }
            : { key: cacheKey, status: 'error', url: null },
        );
      })
      .catch(() => {
        if (!alive) return;
        setState({ key: cacheKey, status: 'error', url: null });
      });
    return () => {
      alive = false;
    };
  }, [resolution.kind, resolution.url, cacheKey, loadLocalImage, src]);

  if (resolution.kind === 'blocked') {
    return alt ? (
      <span className="inline-block rounded bg-bg-panel px-1.5 py-0.5 align-middle text-[11px] text-ink-faint">
        {alt}
      </span>
    ) : null;
  }

  if (resolution.kind === 'remote') {
    return <img {...rest} src={resolution.url} alt={alt ?? ''} />;
  }

  const active = state.key === cacheKey ? state : { key: cacheKey, status: 'loading' as const, url: null };

  if (active.status === 'ready' && active.url) {
    return <img {...rest} src={active.url} alt={alt ?? ''} />;
  }

  if (active.status === 'error') {
    return (
      <span
        role="img"
        aria-label={alt ?? resolution.url}
        className="inline-block rounded bg-bg-panel px-1.5 py-0.5 align-middle text-[11px] text-ink-faint"
      >
        {alt || resolution.url}
      </span>
    );
  }

  return (
    <span
      role="img"
      aria-label={alt ?? ''}
      className="inline-block rounded-lg bg-bg-panel align-middle"
      style={placeholderStyle(rest.width, rest.height)}
    />
  );
});

export default MdPreviewImgView;
