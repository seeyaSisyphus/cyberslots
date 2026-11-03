/**
 * MdHtmlPreview — 手机端 HTML 代码块的实时预览（PWA / iframe srcdoc 管道）。
 *
 * 与桌面端的载体差异（刻意为之）：桌面走 cs-preview:// 自定义协议 + 响应头 CSP，
 * 手机端是纯 PWA（relay 静态服务不下发任何响应头），只能走 iframe srcdoc +
 * 文档自带的 <meta http-equiv="Content-Security-Policy">。两条管道唯一的共同
 * 真源是 shared 的 classifyHtmlFence / buildPreviewDocument / buildHtmlExport
 * （分类、CSP、脚手架、导出逐字一致）；本文件只管壳逻辑：什么时候重建文档、
 * 什么时候允许脚本、量高、导出。
 *
 * 安全边界（勿放宽）：
 *   - iframe 恒定 sandbox="allow-scripts"，绝不加 allow-same-origin：预览文档必须
 *     落在不透明源，否则模型产出的 HTML 能直接读同源 localStorage（含 deviceToken）。
 *     同样不加 popups / forms / modals / downloads / top-navigation。
 *   - 作者脚本放行（final + scripts=run）的唯一前提是沙箱探测通过
 *     （htmlPreviewSandbox.probeSandboxEnforced）；探测失败 / 超时一律降级为
 *     「脚本禁止」的静态快照，并在卡片上显式提示。
 *   - 流式期间恒为 script-src 'nonce-…'：只有我们注入的量高 runtime 能跑，
 *     半截作者脚本永远不会在流式过程中产生副作用。
 *   - 外部资源默认关闭（settings.htmlPreviewExternalResources ?? false），开启也只
 *     放行 https:（http:// / ws:// 永不放行，防内网探测）。
 *   - 超大文档：流式超 liveMaxBytes 不做跟随（占位），收尾超 maxBytes 直接不渲染。
 *   - 离屏懒挂载：IntersectionObserver 首次入视口才挂 iframe，之后保持文档，
 *     避免上下滚动时反复卸载重载；未看过的历史预览仍只占轻量占位。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Download, Globe, Maximize2, RotateCw } from 'lucide-react';

import {
  HTML_PREVIEW_LIMITS,
  buildHtmlExport,
  buildPreviewDocument,
  suggestHtmlFilename,
  type HtmlFenceInfo,
  type HtmlPreviewTheme,
} from '@shared/htmlPreview';
import { useT } from '../i18n';
import { useThemeStore } from '../theme';
import { useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import type { PublicSettings } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';
import HtmlPreviewZoom from './HtmlPreviewZoom';
import { probeSandboxEnforced } from './htmlPreviewSandbox';
import HtmlPreviewTitle from './HtmlPreviewTitle';

/** iframe → 父窗口的量高协议标记（与 shared runtime 里的 SOURCE 常量逐字一致）。 */
const RUNTIME_SOURCE = 'cs-preview';

/** 流式 srcDoc 重建节流窗口（ms）：窗口内只保留最新文本，到点提交一次。 */
const STREAM_THROTTLE_MS = 800;

/** onLoad 迟迟不来（老内核 / 被策略拦）→ 判定环境不支持 iframe 预览并给出提示。 */
const UNSUPPORTED_AFTER_MS = 6000;

/** 设置投影可能来自旧桌面（字段缺失）：按契约默认值兜底，不因缺字段整卡降级。 */
export type HtmlPreviewSettings = PublicSettings & {
  htmlPreviewEnabled?: boolean;
  htmlPreviewExternalResources?: boolean;
};

export function byteLength(text: string): number {
  try {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
  } catch {
    /* 极端环境无 TextEncoder：退化为字符数近似 */
  }
  return text.length;
}

/** 预览主题：读当前主题 CSS 变量（与聊天区同底色，重建时零白闪）。 */
export function readPreviewTheme(mode: 'dark' | 'light'): HtmlPreviewTheme {
  let background = '';
  let foreground = '';
  try {
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(document.documentElement);
      background = cs.getPropertyValue('--bg').trim();
      foreground = cs.getPropertyValue('--ink').trim();
    }
  } catch {
    /* 读不到就交给 shared 的缺省主题 */
  }
  const theme: HtmlPreviewTheme = { mode };
  if (background) theme.background = background;
  if (foreground) theme.foreground = foreground;
  return theme;
}

/** 下载 File：iOS Safari 必须把 <a> 挂进文档再 click，随后延迟回收 objectURL。 */
function downloadFile(file: File, filename: string): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export interface MdHtmlPreviewProps {
  rawText: string;
  info: HtmlFenceInfo;
  streaming: boolean;
  onShowSource: () => void;
}

const ICON_BTN = 'flex shrink-0 items-center rounded-md p-1 transition active:scale-95';

export default function MdHtmlPreview({ rawText, info, streaming, onShowSource }: MdHtmlPreviewProps): JSX.Element | null {
  const t = useT();
  const themeMode = useThemeStore((s) => s.effectiveTheme);
  const externalFromSettings = useRemoteStore(
    (s) => (s.settings as HtmlPreviewSettings | null)?.htmlPreviewExternalResources ?? false,
  );

  const [allowExternal, setAllowExternal] = useState(externalFromSettings);
  const [sandboxOk, setSandboxOk] = useState(false);
  const [probed, setProbed] = useState(false);
  const [rev, setRev] = useState(0);
  const [visible, setVisible] = useState(false);
  const [frameHeight, setFrameHeight] = useState(HTML_PREVIEW_LIMITS.minHeightPx);
  const [runtimeError, setRuntimeError] = useState('');
  const [loadedDoc, setLoadedDoc] = useState('');
  const [stalled, setStalled] = useState(false);
  const [liveHtml, setLiveHtml] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const externalTouchedRef = useRef(false);
  const firstCommitRef = useRef(true);
  const forceCommitRef = useRef(false);
  const pendingRef = useRef<string | null>(null);
  const committedRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 设置可能晚于首帧水合：用户没手动切过外链开关时跟随设置，切过以手动值为准。
  useEffect(() => {
    if (!externalTouchedRef.current) setAllowExternal(externalFromSettings);
  }, [externalFromSettings]);

  // 沙箱探测（模块级缓存，整页一次）：失败 → 作者脚本恒不放行，只做静态快照。
  useEffect(() => {
    let cancelled = false;
    void probeSandboxEnforced().then(
      (ok) => {
        if (cancelled) return;
        setSandboxOk(ok);
        setProbed(true);
      },
      () => {
        if (cancelled) return;
        setSandboxOk(false);
        setProbed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const theme = useMemo(() => readPreviewTheme(themeMode), [themeMode]);
  const bytes = useMemo(() => byteLength(rawText), [rawText]);
  const tooLargeLive = streaming && bytes > HTML_PREVIEW_LIMITS.liveMaxBytes;
  const tooLargeFinal = !streaming && bytes > HTML_PREVIEW_LIMITS.maxBytes;
  const blockedBySize = info.kind !== 'none' && (tooLargeLive || tooLargeFinal);

  /**
   * 目标文档：文本 / 策略 / 主题任一变化即重建（nonce 模式每次全新，天然绕开
   * 缓存）。流式期恒 scripts=block —— 只有注入的 runtime 能跑。刷新按钮另经
   * rev 触发 iframe 重挂（文档整份重新加载，不改内容只重来一遍）。
   */
  const target = useMemo<string | null>(() => {
    if (info.kind === 'none' || blockedBySize) return null;
    try {
      return buildPreviewDocument({
        raw: rawText,
        info,
        mode: streaming ? 'streaming' : 'final',
        policy: {
          scripts: streaming || !sandboxOk ? 'block' : 'run',
          external: allowExternal ? 'allow' : 'block',
          eval: false,
        },
        theme,
      }).html;
    } catch {
      return null;
    }
  }, [rawText, info, streaming, sandboxOk, allowExternal, theme, blockedBySize, rev]);

  const commitNow = useCallback((): void => {
    const next = pendingRef.current;
    if (next === committedRef.current) return;
    // 后台不重建（弱端省内存）：pending 保留最新文本，回前台补一次。
    if (typeof document !== 'undefined' && document.hidden) return;
    committedRef.current = next;
    setLiveHtml(next);
  }, []);

  // 提交节流：首帧 / 收口 / 用户显式操作立即提交；流式期间 800ms 一个窗口。
  useEffect(() => {
    pendingRef.current = target;
    const immediate = firstCommitRef.current || forceCommitRef.current || !streaming;
    firstCommitRef.current = false;
    forceCommitRef.current = false;
    if (immediate) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      commitNow();
      return;
    }
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      commitNow();
    }, STREAM_THROTTLE_MS);
  }, [target, streaming, commitNow]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  // 回前台补一次：后台期间被跳过的重建在这里收口。
  useEffect(() => {
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.hidden) return;
      commitNow();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [commitNow]);

  // 首次进入预取范围即挂载并保持，滚动往返不卸载 iframe、不重载文档。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (typeof IntersectionObserver !== 'function') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          setVisible(true);
          observer.disconnect();
          break;
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 量高 / 运行时报错消息：必须来自本帧 contentWindow，杜绝外部消息伪造高度。
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const data = event.data as { source?: unknown; type?: unknown; height?: unknown; message?: unknown } | null;
      if (!data || typeof data !== 'object' || data.source !== RUNTIME_SOURCE) return;
      if (data.type === 'height') {
        const raw = typeof data.height === 'number' && Number.isFinite(data.height) ? data.height : 0;
        const viewportCap = Math.round(window.innerHeight * 0.7);
        const max = Math.min(HTML_PREVIEW_LIMITS.maxHeightPx, Math.max(HTML_PREVIEW_LIMITS.minHeightPx, viewportCap));
        setFrameHeight(Math.round(Math.max(HTML_PREVIEW_LIMITS.minHeightPx, Math.min(max, raw))));
        return;
      }
      if (data.type === 'error' && typeof data.message === 'string' && data.message) setRuntimeError(data.message);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // onLoad 长期不来 → 环境不支持 iframe 预览（老内核 / 被策略拦），显式提示不装死。
  useEffect(() => {
    if (!visible || !liveHtml || loadedDoc === liveHtml) return;
    const timer = setTimeout(() => setStalled(true), UNSUPPORTED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [visible, liveHtml, loadedDoc]);

  const showSource = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    // 切源码会整块换成代码块，弹窗必须先收掉（否则残留在 body 上）
    setZoomOpen(false);
    onShowSource();
  };

  /** 打开「放大查看」弹窗（卡片头部图标 / 帧区浮动图标 / 点击放大层三处共用）。 */
  const openZoom = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    setZoomOpen(true);
  };

  const refresh = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    forceCommitRef.current = true;
    setRuntimeError('');
    setStalled(false);
    setLoadedDoc('');
    setFrameHeight(HTML_PREVIEW_LIMITS.minHeightPx);
    setRev((v) => v + 1);
  };

  const toggleExternal = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    externalTouchedRef.current = true;
    forceCommitRef.current = true;
    setAllowExternal((v) => !v);
  };

  /** 导出完整 HTML：卡片工具条与放大弹窗共用同一实现（弹窗不传事件）。 */
  const exportHtml = (): void => {
    void (async () => {
      try {
        const filename = suggestHtmlFilename(rawText, info, 'html-preview');
        const file = new File([buildHtmlExport(rawText, info, { theme })], filename, { type: 'text/html' });
        const nav = navigator as Navigator & {
          canShare?: (data?: { files?: File[] }) => boolean;
          share?: (data?: { files?: File[]; title?: string }) => Promise<void>;
        };
        let shareable = typeof nav.share === 'function';
        if (shareable && typeof nav.canShare === 'function') {
          try {
            shareable = nav.canShare({ files: [file] });
          } catch {
            shareable = false;
          }
        }
        if (shareable && nav.share) {
          try {
            await nav.share({ files: [file], title: filename });
            haptics.notification('success');
            return;
          } catch (err) {
            // 用户在系统分享面板取消：静默返回，不误报失败、也不改走下载
            if ((err as { name?: string } | null)?.name === 'AbortError') return;
          }
        }
        downloadFile(file, filename);
        haptics.notification('success');
      } catch {
        haptics.notification('error');
      }
    })();
  };

  const saveFile = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    exportHtml();
  };

  const onFrameLoad = (): void => {
    setLoadedDoc(liveHtml ?? '');
    setStalled(false);
  };

  if (info.kind === 'none') return null;

  const kindLabel = info.kind === 'fragment' ? t('htmlPreviewFragment') : t('htmlPreviewDoc');
  const showBlockedExternal = info.needs.externalRefs > 0 && !allowExternal;
  const framePx = Math.round(
    Math.max(HTML_PREVIEW_LIMITS.minHeightPx, Math.min(HTML_PREVIEW_LIMITS.maxHeightPx, frameHeight)),
  );
  // 放大入口：文档已生成且未超限才给（超限/未生成时没有可看的文档）
  const canZoom = liveHtml !== null && !blockedBySize;
  // 点击放大层：帧内没有可交互脚本时（无脚本 / 流式半截 / 沙箱降级）才铺满帧区，
  // 含脚本的收尾文档保留帧内交互，改由右下角浮动按钮进放大。
  const tapToZoom = !info.needs.inlineScripts || streaming || (probed && !sandboxOk);
  const zoomInteractive = info.needs.inlineScripts && !streaming && sandboxOk;
  const notice = probed && !sandboxOk
    ? t('htmlPreviewStaticNotice')
    : stalled
      ? t('htmlPreviewUnsupported')
      : runtimeError
        ? t('htmlPreviewFailed') + ': ' + runtimeError
        : '';
  const panelStyle: React.CSSProperties = {
    border: '1px solid var(--line)',
    borderTop: 'none',
    borderRadius: '0 0 8px 8px',
    background: 'var(--bg-panel)',
    color: 'var(--ink-faint)',
  };

  return (
    <>
      <div className="md-code-block" ref={containerRef}>
        <div
          className="flex items-center gap-2 rounded-t-lg border border-b-0 px-3 py-1"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
        >
          <HtmlPreviewTitle
            badge={kindLabel}
            streaming={streaming}
            blockedExternal={showBlockedExternal}
            blockedExternalCount={info.needs.externalRefs}
          />
          {canZoom ? (
            <button
              type="button"
              onClick={openZoom}
              title={t('htmlPreviewZoomOpen')}
              aria-label={t('htmlPreviewZoomOpen')}
              className={ICON_BTN}
              style={{ color: 'var(--ink-faint)' }}
            >
              <Maximize2 size={12} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={showSource}
            title={t('htmlPreviewShowSource')}
            aria-label={t('htmlPreviewShowSource')}
            className={ICON_BTN}
            style={{ color: 'var(--ink-faint)' }}
          >
            <Code2 size={12} />
          </button>
          <button
            type="button"
            onClick={refresh}
            title={t('htmlPreviewRefresh')}
            aria-label={t('htmlPreviewRefresh')}
            className={ICON_BTN}
            style={{ color: 'var(--ink-faint)' }}
          >
            <RotateCw size={12} />
          </button>
          {info.needs.externalRefs > 0 && (
            <button
              type="button"
              onClick={toggleExternal}
              title={t('htmlPreviewAllowExternal')}
              aria-label={t('htmlPreviewAllowExternal')}
              className={ICON_BTN}
              style={{ color: allowExternal ? 'var(--accent)' : 'var(--ink-faint)' }}
            >
              <Globe size={12} />
            </button>
          )}
          <button
            type="button"
            onClick={saveFile}
            title={t('htmlPreviewSave')}
            aria-label={t('htmlPreviewSave')}
            className={ICON_BTN}
            style={{ color: 'var(--ink-faint)' }}
          >
            <Download size={12} />
          </button>
        </div>

        {blockedBySize || !target ? (
          <div
            className="flex flex-col items-center justify-center gap-1.5 px-3 py-4 text-center text-[11px] leading-4"
            style={{ ...panelStyle, minHeight: HTML_PREVIEW_LIMITS.minHeightPx + 'px' }}
          >
            <span>{tooLargeLive ? t('htmlPreviewTooLarge') : t('htmlPreviewFailed')}</span>
            <button
              type="button"
              onClick={refresh}
              title={t('htmlPreviewRefresh')}
              aria-label={t('htmlPreviewRefresh')}
              className={ICON_BTN}
              style={{ color: 'var(--ink-faint)' }}
            >
              <RotateCw size={12} />
            </button>
          </div>
        ) : !visible || liveHtml === null ? (
          <div
            className="flex flex-col items-center justify-center gap-1.5 px-3 py-4 text-[11px] leading-4"
            style={{ ...panelStyle, minHeight: HTML_PREVIEW_LIMITS.minHeightPx + 'px' }}
          >
            <BrandSpinner size={14} color="var(--accent)" />
            <span>{t('loading')}</span>
          </div>
        ) : (
          <>
            <div className="relative">
              <iframe
                key={rev}
                ref={iframeRef}
                title={kindLabel}
                sandbox="allow-scripts"
                srcDoc={liveHtml}
                referrerPolicy="no-referrer"
                allow=""
                onLoad={onFrameLoad}
                style={{
                  display: 'block',
                  width: '100%',
                  height: framePx + 'px',
                  border: '1px solid var(--line)',
                  borderTop: 'none',
                  borderRadius: notice ? '0' : '0 0 8px 8px',
                  background: theme.background ?? 'transparent',
                }}
              />
              {tapToZoom && canZoom ? (
                <button
                  type="button"
                  onClick={openZoom}
                  title={t('htmlPreviewTapToZoom')}
                  aria-label={t('htmlPreviewTapToZoom')}
                  className="absolute inset-0 h-full w-full"
                  style={{ background: 'transparent', border: 'none', touchAction: 'pan-y' }}
                />
              ) : null}
              {canZoom ? (
                <button
                  type="button"
                  onClick={openZoom}
                  title={t('htmlPreviewZoomOpen')}
                  aria-label={t('htmlPreviewZoomOpen')}
                  className="absolute flex items-center justify-center rounded-md transition active:scale-95"
                  style={{
                    right: 8,
                    bottom: 8,
                    width: 28,
                    height: 28,
                    border: 'none',
                    background: 'rgba(0,0,0,0.42)',
                    color: '#fff',
                    backdropFilter: 'blur(6px)',
                  }}
                >
                  <Maximize2 size={14} />
                </button>
              ) : null}
            </div>
            {notice ? (
              <div className="flex items-start gap-2 px-3 py-1 text-[11px] leading-4" style={panelStyle}>
                <span className="min-w-0 flex-1 break-words">{notice}</span>
              </div>
            ) : null}
          </>
        )}
      </div>
      {zoomOpen && liveHtml ? (
        <HtmlPreviewZoom
          html={liveHtml}
          title={kindLabel}
          interactiveDoc={zoomInteractive}
          onClose={() => setZoomOpen(false)}
          onSave={exportHtml}
        />
      ) : null}
    </>
  );
}
