/**
 * HtmlFilePreview — 手机端 HTML 文件预览（工作区「文件查看器」形态，非代码块卡片）。
 *
 * 与 MdHtmlPreview（聊天区代码块卡片）同一条管线、同一套安全边界，唯一差异是壳形态：
 *   - 分类 / CSP / 脚手架唯一真源：@shared/htmlPreview 的 classifyHtmlFence /
 *     buildPreviewDocument（HTML_PREVIEW_LIMITS 同源）；主题取色与字节数复用
 *     MdHtmlPreview 导出的 readPreviewTheme / byteLength —— 本文件不另写任何
 *     CSP / 分类 / 主题逻辑，两端策略必然一致；
 *   - 安全边界（勿放宽）：iframe 恒定 sandbox="allow-scripts"，绝不加
 *     allow-same-origin（预览文档必须落在不透明源，否则能读同源 localStorage 里的
 *     deviceToken）；作者脚本只在沙箱探测（probeSandboxEnforced，模块级缓存）通过时
 *     放行，探针未决 / 失败一律降级为 scripts='block' 的静态快照并在底部提示；
 *     外部资源沿用 settings.htmlPreviewExternalResources 同一开关（默认关）；
 *   - 查看器形态：撑满容器可用高度（iframe h-full，文档内部自行滚动），刻意不做
 *     代码块那套量高 / 夹紧（不用 HTML_PREVIEW_LIMITS.minHeightPx/maxHeightPx，
 *     也不听 postMessage 量高）；iframe 元素底色跟随预览主题，杜绝深色文档右侧
 *     露出白色滚动条槽；
 *   - 超限（UTF-8 字节 > maxBytes）不挂 iframe，居中提示。
 */
import { useEffect, useMemo, useState } from 'react';

import { HTML_PREVIEW_LIMITS, buildPreviewDocument, classifyHtmlFence } from '@shared/htmlPreview';
import { useT } from '../../i18n';
import { useThemeStore } from '../../theme';
import { useRemoteStore } from '../../store/remoteStore';
import { probeSandboxEnforced } from '../htmlPreviewSandbox';
import { byteLength, readPreviewTheme, type HtmlPreviewSettings } from '../MdHtmlPreview';

export interface HtmlFilePreviewProps {
  /** 文件全文（可能被上层截断；超限由本组件按 maxBytes 兜底）。 */
  text: string;
  /** 文件路径：iframe title 用（同一路径不同内容不共用帧）。 */
  path: string;
}

export default function HtmlFilePreview({ text, path }: HtmlFilePreviewProps): JSX.Element | null {
  const t = useT();
  const themeMode = useThemeStore((s) => s.effectiveTheme);
  const externalResources = useRemoteStore(
    (s) => (s.settings as HtmlPreviewSettings | null)?.htmlPreviewExternalResources ?? false,
  );

  const [sandboxOk, setSandboxOk] = useState(false);
  const [probed, setProbed] = useState(false);

  // 沙箱探测（模块级缓存，整页一次）：未决 / 失败恒为 false = 作者脚本不放行。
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

  const info = useMemo(() => classifyHtmlFence(text, 'html', false), [text]);
  const theme = useMemo(() => readPreviewTheme(themeMode), [themeMode]);
  const tooLarge = useMemo(() => byteLength(text) > HTML_PREVIEW_LIMITS.maxBytes, [text]);

  /** srcdoc：文本 / 沙箱结论 / 外链开关 / 主题任一变化即重建（final 模式，不流式）。 */
  const html = useMemo<string | null>(() => {
    if (info.kind === 'none' || tooLarge) return null;
    try {
      return buildPreviewDocument({
        raw: text,
        info,
        mode: 'final',
        policy: {
          scripts: sandboxOk ? 'run' : 'block',
          external: externalResources ? 'allow' : 'block',
          eval: false,
        },
        theme,
      }).html;
    } catch {
      return null;
    }
  }, [text, info, tooLarge, sandboxOk, externalResources, theme]);

  // 理论兜底：lang='html' 不会判出 none，真出现就返回 null 交给上层（源码视图）。
  if (info.kind === 'none') return null;

  if (tooLarge) {
    return (
      <div
        className="flex h-full items-center justify-center px-6 text-center text-[12px]"
        style={{ color: 'var(--ink-faint)' }}
      >
        {t('htmlPreviewTooLarge')}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {html !== null && (
        <iframe
          // flex-1 + min-h-0：静态降级提示条占位时帧高度自动让位，绝不溢出容器。
          className="min-h-0 w-full flex-1 border-0"
          // 深色文档右缘的滚动条槽不属于文档体：帧元素底色必须跟随预览主题。
          style={{ background: theme.background ?? 'var(--bg)' }}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          allow=""
          title={path}
          srcDoc={html}
        />
      )}
      {probed && !sandboxOk && (
        <div className="shrink-0 px-4 py-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          {t('htmlPreviewStaticNotice')}
        </div>
      )}
    </div>
  );
}
