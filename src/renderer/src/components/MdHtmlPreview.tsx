/**
 * MdHtmlPreview — ```html 代码块的沙箱实时预览卡（桌面端 cs-preview:// 管道）。
 *
 * 数据流：MdPre 判定出 document / fragment 后渲染本组件 → 本组件把原始文本
 * 按 600ms 节流 publish 给主进程（PreviewProtocol 落条目 + 由主进程生成响应头
 * CSP）→ iframe 指向 cs-preview://doc/<id>?r=<revision>。iframe 恒为不透明源
 * （sandbox="allow-scripts"，绝无 allow-same-origin），因此预览文档读不到宿主
 * localStorage / window.cyberslots / parent.document —— 模型产出的 HTML 即使
 * 带恶意脚本也只是在自己的沙箱里打转。
 *
 * 流式契约：streaming 期主进程只放行量高 runtime（作者脚本全禁，半截代码不会
 * 产生副作用）；streaming true→false 时立即重发 final 版本，交互脚本才生效。
 * 同一 revision 幂等覆盖，只认最新一次发布结果（乱序返回不会顶掉新文档）。
 *
 * 内存/性能：IntersectionObserver 懒挂载（不可见只留占位，不挂 iframe），卸载
 * 时 release 主进程条目；超大文本按 shared 上限闸门拒绝发布（流式 256KB /
 * 收尾 2MB）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Download, ExternalLink, Globe, Maximize2, RotateCw } from 'lucide-react';

import { HTML_PREVIEW_LIMITS, type HtmlFenceInfo, type HtmlPreviewTheme } from '@shared/htmlPreview';
import type { HtmlPreviewActionResult, HtmlPreviewPublishRequest, HtmlPreviewPublishResult } from '@shared/ipc';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import HtmlPreviewZoom from './HtmlPreviewZoom';

/** 发布节流：流式每帧都在变，600ms 跟手且不打爆主进程重建。 */
const PUBLISH_THROTTLE_MS = 600;

/** 预览帧量高上限占比：文档再高也不超过视口 70%（外层再夹 720px 硬顶）。 */
const VIEWPORT_HEIGHT_RATIO = 0.7;

/** 预览 IPC 桥的子集（preload 经 contextBridge 注入；测试/旧包可能缺项）。 */
interface HtmlPreviewBridge {
  htmlPreviewPublish(req: HtmlPreviewPublishRequest): Promise<HtmlPreviewPublishResult>;
  htmlPreviewRelease(id: string): Promise<void>;
  htmlPreviewOpenExternal(id: string): Promise<HtmlPreviewActionResult>;
  htmlPreviewSave(id: string): Promise<HtmlPreviewActionResult>;
}

/** 读取桥：一律可选调用，缺项时 UI 降级为「当前环境不支持预览」。 */
function previewBridge(): Partial<HtmlPreviewBridge> {
  const holder = window as unknown as { cyberslots?: Partial<HtmlPreviewBridge> };
  return holder.cyberslots ?? {};
}

/** 条目 id（主进程白名单 ^[A-Za-z0-9_-]{8,64}$）：UUID 优先，老环境随机兜底。 */
function createPreviewId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
  } catch {
    /* 无 crypto.randomUUID 的环境走随机兜底 */
  }
  return 'p-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/** 预览文档主题：跟随 <html data-mode> 与当前主题变量（取不到就由主进程回落缺省）。 */
function readPreviewTheme(): HtmlPreviewTheme {
  const root = document.documentElement;
  const mode: 'dark' | 'light' = root.dataset.mode === 'dark' ? 'dark' : 'light';
  let background: string | undefined;
  let foreground: string | undefined;
  try {
    const style = getComputedStyle(root);
    background = style.getPropertyValue('--bg').trim() || undefined;
    foreground = style.getPropertyValue('--ink').trim() || undefined;
  } catch {
    /* jsdom / 极端环境下不传色，主进程按 mode 回落缺省 */
  }
  return { mode, background, foreground };
}

export default function MdHtmlPreview({
  rawText,
  info,
  streaming,
  onShowSource,
}: {
  rawText: string;
  info: HtmlFenceInfo;
  streaming: boolean;
  onShowSource: () => void;
}): JSX.Element {
  const t = useT();
  const externalDefault = useChatStore((s) => s.settings?.htmlPreviewExternalResources ?? false);

  const [allowExternal, setAllowExternal] = useState(externalDefault);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver !== 'function');
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [rawHeight, setRawHeight] = useState(HTML_PREVIEW_LIMITS.minHeightPx);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight || 800);

  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const idRef = useRef<string | null>(null);
  if (idRef.current === null) idRef.current = createPreviewId();
  const previewId = idRef.current;
  const revisionRef = useRef(0);
  const urlRef = useRef<string | null>(null);
  const lastStreamingRef = useRef<boolean | null>(null);

  const tooLargeLive = streaming && rawText.length > HTML_PREVIEW_LIMITS.liveMaxBytes;
  const tooLargeFinal = !streaming && rawText.length > HTML_PREVIEW_LIMITS.maxBytes;
  const blocked = tooLargeLive || tooLargeFinal;

  /** 无作者脚本（或仍在流式生成）时，整帧覆盖一层「点击放大」，保帧内不可交互。 */
  const tapToZoom = !info.needs.inlineScripts || streaming;

  const badge = info.kind === 'fragment' ? t('htmlPreviewFragment') : t('htmlPreviewDoc');
  const blockedExternal = info.needs.externalRefs > 0 && !allowExternal;

  /** 发布当前文本（override 供「允许外部资源」开关同帧生效，避免等下一轮渲染）。 */
  const publishNow = (override?: { external?: boolean }): void => {
    const publish = previewBridge().htmlPreviewPublish;
    if (!publish) {
      setUnsupported(true);
      return;
    }
    const external = override?.external ?? allowExternal;
    const revision = (revisionRef.current += 1);
    const req: HtmlPreviewPublishRequest = {
      id: previewId,
      raw: rawText,
      lang: info.lang,
      streaming,
      revision,
      policy: { scripts: streaming ? 'block' : 'run', external: external ? 'allow' : 'block' },
      theme: readPreviewTheme(),
    };
    void publish(req)
      .then((res) => {
        // 只认最新一次发布：节流/收尾竞态下旧结果不得顶掉新文档。
        if (revision !== revisionRef.current) return;
        if (res.ok) {
          urlRef.current = res.url;
          setUrl(res.url);
          setFailed(null);
          setUnsupported(false);
          setRuntimeError(null);
          setLoaded(false);
        } else {
          urlRef.current = null;
          setUrl(null);
          setFailed(res.error);
        }
      })
      .catch(() => {
        if (revision !== revisionRef.current) return;
        urlRef.current = null;
        setUrl(null);
        setFailed(t('htmlPreviewFailed'));
      });
  };
  const publishRef = useRef(publishNow);
  // 计时器/监听器可能跑在两次渲染之间，每次渲染后刷新最新闭包。
  useEffect(() => {
    publishRef.current = publishNow;
  });

  // 懒挂载：不可见的预览卡不挂 iframe（一屏历史 HTML 不把内存打爆）。
  useEffect(() => {
    if (typeof IntersectionObserver !== 'function') return;
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setVisible(entry.isIntersecting);
      },
      { rootMargin: '300px', threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 发布闸门：首次进入视口立即发；内容变化 600ms 尾随节流；收尾立即重发。
  useEffect(() => {
    if (!visible || blocked) return;
    const wasStreaming = lastStreamingRef.current;
    lastStreamingRef.current = streaming;
    if (urlRef.current === null || (wasStreaming === true && !streaming)) {
      publishRef.current();
      return;
    }
    const timer = setTimeout(() => publishRef.current(), PUBLISH_THROTTLE_MS);
    return () => clearTimeout(timer);
  }, [rawText, streaming, visible, blocked]);

  // 帧内量高/报错/就绪：只接受自己 iframe 的带 source 标记消息。
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as { source?: unknown; type?: unknown; height?: unknown; message?: unknown } | null;
      if (!data || data.source !== 'cs-preview') return;
      if (data.type === 'height') {
        const value = typeof data.height === 'number' && Number.isFinite(data.height) ? data.height : 0;
        setRawHeight(Math.max(value, HTML_PREVIEW_LIMITS.minHeightPx));
      } else if (data.type === 'ready') {
        setLoaded(true);
      } else if (data.type === 'error') {
        setRuntimeError(typeof data.message === 'string' ? data.message : 'runtime error');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // 视口高度参与量高夹紧（0.7 × innerHeight），窗口缩放时重算。
  useEffect(() => {
    const onResize = (): void => setViewportHeight(window.innerHeight || 800);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 卸载即释放主进程条目（fire-and-forget，失败不影响卸载）。
  useEffect(() => {
    const id = previewId;
    return () => {
      try {
        const releasing = previewBridge().htmlPreviewRelease?.(id);
        if (releasing) void releasing.catch(() => undefined);
      } catch {
        /* 卸载期释放失败：主进程 TTL/LRU 兜底 */
      }
    };
  }, [previewId]);

  const capHeight = useMemo(
    () => Math.min(HTML_PREVIEW_LIMITS.maxHeightPx, viewportHeight * VIEWPORT_HEIGHT_RATIO),
    [viewportHeight],
  );
  const frameHeight = Math.min(Math.max(rawHeight, HTML_PREVIEW_LIMITS.minHeightPx), capHeight);

  const runAction = (action?: (id: string) => Promise<HtmlPreviewActionResult>): void => {
    if (!action) {
      setUnsupported(true);
      return;
    }
    setActionError(null);
    void action(previewId)
      .then((res) => {
        if (res?.ok || res?.canceled) return;
        setActionError(res?.error ?? t('htmlPreviewFailed'));
      })
      .catch(() => setActionError(t('htmlPreviewFailed')));
  };

  /** 弹窗内触发的出口动作：先关弹窗（focus 回卡片），再复用卡片同一条桥接出口。 */
  const runFromZoom = (action?: (id: string) => Promise<HtmlPreviewActionResult>): void => {
    setZoomOpen(false);
    runAction(action);
  };

  const toggleExternal = (): void => {
    const next = !allowExternal;
    setAllowExternal(next);
    publishNow({ external: next });
  };

  const iconBtn = 'flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink';
  const note = actionError ?? (streaming && !blocked && !unsupported ? t('htmlPreviewStaticNotice') : null);

  let body: JSX.Element;
  if (unsupported) {
    body = <div className="md-html-preview-status">{t('htmlPreviewUnsupported')}</div>;
  } else if (tooLargeLive) {
    body = <div className="md-html-preview-status">{t('htmlPreviewTooLarge')}</div>;
  } else if (tooLargeFinal || failed) {
    body = (
      <div className="md-html-preview-status">
        <span>{t('htmlPreviewFailed')}</span>
        <button
          type="button"
          onClick={() => publishNow()}
          title={t('htmlPreviewRefresh')}
          aria-label={t('htmlPreviewRefresh')}
          className="md-html-preview-retry"
        >
          <RotateCw size={12} />
        </button>
      </div>
    );
  } else if (!visible) {
    body = (
      <div className="md-html-preview-status">
        <button type="button" onClick={() => setVisible(true)} className="md-html-preview-show">
          {t('htmlPreviewShowPreview')}
        </button>
      </div>
    );
  } else {
    body = (
      <div className="md-html-preview-body">
        {url !== null && (
          <iframe
            ref={frameRef}
            className="md-html-preview-frame"
            title={badge}
            src={url}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            allow=""
            style={{ height: frameHeight }}
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(t('htmlPreviewFailed'))}
          />
        )}
        {tapToZoom && (
          <button
            type="button"
            className="md-html-preview-tap"
            title={t('htmlPreviewTapToZoom')}
            aria-label={t('htmlPreviewTapToZoom')}
            onClick={() => setZoomOpen(true)}
          />
        )}
        {!loaded && (
          <div className="md-html-preview-loading">
            <BrandSpinner size={14} color="var(--accent)" />
            <span>{streaming ? t('htmlPreviewGenerating') : t('htmlPreviewShowPreview')}</span>
          </div>
        )}
        {url !== null && (
          <button
            type="button"
            className="md-html-preview-zoom-fab"
            title={t('htmlPreviewZoomOpen')}
            aria-label={t('htmlPreviewZoomOpen')}
            onClick={() => setZoomOpen(true)}
          >
            <Maximize2 size={13} />
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={'md-code-block md-html-preview' + (note ? ' has-note' : '')}
      data-kind={info.kind}
    >
      <div className="flex items-center gap-2 rounded-t-lg border border-b-0 border-line bg-bg-panel px-3 py-1">
        <span className="min-w-0 flex-1 truncate text-[11px] leading-4 text-ink-faint">
          {badge}
          {streaming ? ' · ' + t('htmlPreviewGenerating') : ''}
          {blockedExternal ? ' · ' + t('htmlPreviewBlockedExternal', { n: info.needs.externalRefs }) : ''}
        </span>
        <button
          type="button"
          onClick={() => {
            setZoomOpen(false);
            onShowSource();
          }}
          title={t('htmlPreviewShowSource')}
          aria-label={t('htmlPreviewShowSource')}
          className={iconBtn}
        >
          <Code2 size={12} />
        </button>
        <button
          type="button"
          onClick={() => setZoomOpen(true)}
          disabled={url === null || blocked}
          title={t('htmlPreviewZoomOpen')}
          aria-label={t('htmlPreviewZoomOpen')}
          className={iconBtn + ' disabled:cursor-default disabled:opacity-40'}
        >
          <Maximize2 size={12} />
        </button>
        <button
          type="button"
          onClick={() => publishNow()}
          disabled={streaming}
          title={t('htmlPreviewRefresh')}
          aria-label={t('htmlPreviewRefresh')}
          className={iconBtn + ' disabled:cursor-default disabled:opacity-40'}
        >
          <RotateCw size={12} />
        </button>
        {info.needs.externalRefs > 0 && (
          <button
            type="button"
            onClick={toggleExternal}
            title={t('htmlPreviewAllowExternal')}
            aria-label={t('htmlPreviewAllowExternal')}
            className={iconBtn + (allowExternal ? ' text-accent' : '')}
          >
            <Globe size={12} />
          </button>
        )}
        <button
          type="button"
          onClick={() => runAction(previewBridge().htmlPreviewOpenExternal)}
          title={t('htmlPreviewOpenBrowser')}
          aria-label={t('htmlPreviewOpenBrowser')}
          className={iconBtn}
        >
          <ExternalLink size={12} />
        </button>
        <button
          type="button"
          onClick={() => runAction(previewBridge().htmlPreviewSave)}
          title={t('htmlPreviewSave')}
          aria-label={t('htmlPreviewSave')}
          className={iconBtn}
        >
          <Download size={12} />
        </button>
      </div>
      {body}
      {note && <div className="md-html-preview-note">{note}</div>}
      {runtimeError && !failed && <div className="md-html-preview-note">{runtimeError}</div>}
      {zoomOpen && url !== null && !blocked && (
        <HtmlPreviewZoom
          url={url}
          title={badge}
          interactiveDoc={info.needs.inlineScripts}
          onClose={() => setZoomOpen(false)}
          onOpenExternal={() => runFromZoom(previewBridge().htmlPreviewOpenExternal)}
          onSave={() => runFromZoom(previewBridge().htmlPreviewSave)}
        />
      )}
    </div>
  );
}
