/**
 * MdMermaid — 移动端 language-mermaid 围栏代码块的图表渲染。
 * 桌面端 MdMermaid 的移动移植：mermaid 保持动态 import（独立 chunk，
 * 不占首屏体积），主题跟随移动端 light/dark；解析失败（含流式期间
 * 未闭合围栏的半截语法）回退为普通源码展示。图表就绪后支持导出
 * PNG（2x 光栅化）与 SVG 矢量文件，并可放大查看 —— 复用全屏图片灯箱
 * Lightbox（双指捏合缩放 + 双击 2.5x/还原 + 放大态单指平移），svg 注入
 * --bg-panel 底色后作 data URL 传入（@shared/mermaidSvg），透明底不瞎主题。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, FileCode2, ImageDown, Maximize2 } from 'lucide-react';
import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';
import { useThemeStore } from '../theme';
import { findParseableMermaidSource } from '@shared/mermaidRepair';
import { mermaidLightboxDataUrl, standaloneSvg } from '@shared/mermaidSvg';
import { Lightbox } from './Lightbox';
import { haptics } from '../services/haptics';
import { isJumpLockActiveForSession } from '../services/jumpLockSignal';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useSessionId } from './sessionScope';

type MermaidApi = (typeof import('mermaid'))['default'];
type MermaidTheme = 'default' | 'dark';

let mermaidPromise: Promise<MermaidApi> | null = null;

/** htmlLabels 关闭：标签走纯 SVG text —— foreignObject 无法经 <img> 光栅化，
 *  开着会导致 PNG 导出丢文字；SVG 文本导出后在其他工具里也更通用。 */
const MERMAID_BASE_CONFIG = {
  startOnLoad: false,
  securityLevel: 'strict',
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  class: { htmlLabels: false },
} as const;

function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then((m) => {
    m.default.initialize({ ...MERMAID_BASE_CONFIG });
    return m.default;
  });
  return mermaidPromise;
}

function themeForMode(mode: 'light' | 'dark'): MermaidTheme {
  return mode === 'dark' ? 'dark' : 'default';
}

/** 失败渲染可能在 body 残留临时节点（id 与 d 前缀错误容器），兜底清扫。 */
function sweepTempNodes(id: string): void {
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}

/** 从源码首 token 推导导出文件名：flowchart → mermaid-flowchart.png */
function deriveExportName(code: string): string {
  const kind = /^\s*([A-Za-z][\w-]*)/.exec(code)?.[1]?.toLowerCase() ?? 'diagram';
  return `mermaid-${kind}`;
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  // iOS Safari 对未挂载到文档的 <a> 不触发下载，挂载后点击并移除。
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export default function MdMermaid({ code }: { code: string }): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  /** 异步 SVG 渲染前后用于补偿父滚动位置的尺寸快照。 */
  const shiftRef = useRef<{ height: number; top: number; wasAtBottom: boolean } | null>(null);
  const t = useT();
  const sessionId = useSessionId();
  const mode = useThemeStore((s) => s.effectiveTheme);
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  // 复制反馈统一走 useCopyFeedback（成功/失败都有触觉反馈、定时器随卸载清理）。
  const { isCopied, copy: copyToClipboard } = useCopyFeedback();

  useEffect(() => {
    let cancelled = false;
    const captureShift = (): void => {
      const root = rootRef.current;
      const scroller = root?.closest<HTMLElement>('.session-scroll');
      if (!root || !scroller) return;
      shiftRef.current = {
        height: root.offsetHeight,
        top: root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
        wasAtBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80,
      };
    };
    setSvg(null);
    setFailed(false);
    void (async () => {
      const id = `mmd-${Math.random().toString(36).slice(2, 10)}`;
      try {
        const mermaid = await loadMermaid();
        // initialize 可重复调用：换肤时以新主题重初始化，render 按当前配置出图
        mermaid.initialize({ ...MERMAID_BASE_CONFIG, theme: themeForMode(mode) });
          const parsed = await findParseableMermaidSource(mermaid, code);
        if (!parsed) {
          if (!cancelled) {
            captureShift();
            setFailed(true);
          }
          return;
        }
        const { svg: out } = await mermaid.render(id, parsed.source);
        if (!cancelled) {
          captureShift();
          setSvg(out);
        }
        } catch {
        if (!cancelled) {
          captureShift();
          setFailed(true);
        }
      } finally {
        sweepTempNodes(id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, mode]);

  useLayoutEffect(() => {
    const shift = shiftRef.current;
    shiftRef.current = null;
    if (!shift || shift.wasAtBottom) return;
    const root = rootRef.current;
    const scroller = root?.closest<HTMLElement>('.session-scroll');
    if (!root || !scroller) return;
    const delta = root.offsetHeight - shift.height;
    if (delta <= 0) return;
    // 定位事务（吸顶提问胶囊 / 搜索定位）飞行期间，滚动容器写入权归事务独占：
    // 这里的 scrollTop 补偿会腰斩在途 smooth scroll（正是「只滑一半」的根因）。
    // 让位即可 —— 图表撑高的高度变化会触发 RO，事务的 assertJumpPosition 会按
    // 目标内容坐标重新对齐落点，观感不丢补偿。
    if (isJumpLockActiveForSession(sessionId)) return;
    // 图表在视口上方长高时，把 scroller 向下补同样高度，保持当前可见内容不动。
    const topAfter = root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const growthAbove = Math.max(0, Math.min(delta, scroller.scrollTop - topAfter));
    if (growthAbove > 0) scroller.scrollTop += growthAbove;
  }, [svg, failed]);

  const exportName = useMemo(() => deriveExportName(code), [code]);

  // 灯箱源：svg 换主题重渲染时同步重建（--bg-panel 随主题变化，注入色必须当帧取）。
  const lightboxSrc = useMemo(() => {
    if (!svg) return null;
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-panel').trim() || '#ffffff';
    return mermaidLightboxDataUrl(svg, bg);
  }, [svg]);
  const lightboxSrcs = useMemo(() => (lightboxSrc ? [lightboxSrc] : []), [lightboxSrc]);

  const openZoom = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    setZoomOpen(true);
  };

  const copy = (e: React.MouseEvent): void => {
    e.stopPropagation();
    void copyToClipboard(code);
  };

  const exportSvgFile = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (!svg) return;
    download(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${exportName}.svg`);
  };

  const exportPngFile = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (!svg) return;
    void (async () => {
      try {
        const { text, width, height } = standaloneSvg(svg);
        // data URL 不污染 canvas，可安全 toBlob
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('svg image decode failed'));
          img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
        });
        const scale = 2; // 2x 光栅化，高 DPI 下清晰
        const canvas = document.createElement('canvas');
        canvas.width = width * scale;
        canvas.height = height * scale;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('canvas 2d context unavailable');
        // 铺当前主题面板底色：暗肤下透明底导出的浅色字在白底查看器里不可读
        const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-panel').trim() || '#ffffff';
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('canvas toBlob returned null');
        download(blob, `${exportName}.png`);
      } catch (err) {
        console.error('[mermaid] PNG export failed', err);
      }
    })();
  };

  const iconBtn =
    'flex shrink-0 items-center rounded-md p-1 transition active:scale-95';

  return (
      <div className="md-code-block" ref={rootRef}>
      <div
        className="flex items-center gap-2 rounded-t-lg border border-b-0 px-3 py-1"
        style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          mermaid
        </span>
        {svg && (
          <>
            <button
              type="button"
              onClick={openZoom}
              title={t('mermaidZoomOpen')}
              aria-label={t('mermaidZoomOpen')}
              className={iconBtn}
              style={{ color: 'var(--ink-faint)' }}
            >
              <Maximize2 size={12} />
            </button>
            <button
              type="button"
              onClick={exportPngFile}
              title={t('mermaidExportPng')}
              aria-label={t('mermaidExportPng')}
              className={iconBtn}
              style={{ color: 'var(--ink-faint)' }}
            >
              <ImageDown size={12} />
            </button>
            <button
              type="button"
              onClick={exportSvgFile}
              title={t('mermaidExportSvg')}
              aria-label={t('mermaidExportSvg')}
              className={iconBtn}
              style={{ color: 'var(--ink-faint)' }}
            >
              <FileCode2 size={12} />
            </button>
          </>
        )}
        <button
          type="button"
          onClick={copy}
          title={isCopied() ? t('copied') : t('copyCode')}
          aria-label={isCopied() ? t('copied') : t('copyCode')}
          className={iconBtn}
          style={{ color: isCopied() ? 'var(--ok)' : 'var(--ink-faint)' }}
        >
          {isCopied() ? <Check size={12} style={{ color: 'var(--ok)' }} /> : <Copy size={12} />}
        </button>
      </div>
      {failed ? (
        <div className="md-mermaid-status md-mermaid-failed">
          <span>{t('mermaidInvalid')}</span>
          <pre>{code}</pre>
        </div>
      ) : svg ? (
        // securityLevel: 'strict' 已对 mermaid 输出做净化
        <div className="md-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <div className="md-mermaid-status">
          <BrandSpinner size={14} color="var(--accent)" />
          <span>{t('mermaidRendering')}</span>
        </div>
      )}
      {/* 放大查看：复用全屏图片灯箱（捏合缩放 + 双击 2.5x/还原 + 平移 + 返回键关闭）。
          单图无切换，onIndexChange 不会被触发（箭头/滑动手势在 count=1 时一律锁住）。 */}
      <Lightbox
        srcs={lightboxSrcs}
        index={zoomOpen && lightboxSrc ? 0 : null}
        onIndexChange={() => {}}
        onClose={() => setZoomOpen(false)}
      />
    </div>
  );
}
