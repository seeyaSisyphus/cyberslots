/**
 * MdPre — 手机端 markdown 围栏代码块（桌面端 MdCodeBlock 像素级移植）：
 * 顶部语言标签 + 一键复制 + 超长代码折叠 + diff 行着色 + mermaid 图表渲染
 * + html 实时预览（完整文档默认进预览、片段默认代码 + Eye 图标按钮切预览）。
 */

import { Children, Fragment, isValidElement, useContext, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, Eye } from 'lucide-react';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { MdFenceUnclosedContext, MdStreamingContext, MdInPreContext } from './mdFence';
import MdMermaid from './MdMermaid';
import MdHtmlPreview, { type HtmlPreviewSettings } from './MdHtmlPreview';
import { classifyHtmlFence } from '@shared/htmlPreview';
import { haptics } from '../services/haptics';


function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return 'md-diff-hunk';
  if (line.startsWith('+')) return 'md-diff-add';
  if (line.startsWith('-')) return 'md-diff-del';
  return '';
}

export default function MdPre({ children }: { children?: ReactNode }): JSX.Element | null {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  // react-markdown 中 code 可能被覆写，统一从首个有效元素子节点的 props 取
  // language- className 与正文。注意：裸 ``` 围栏的 code 元素 className 是
  // undefined 而非字符串，绝不能按「className 是 string」筛选子节点——否则
  // 裸围栏探测失败 → rawText 恒空 → 整块被空代码块过滤吞掉（同桌面端
  // 2026-08-31 修复，正文里代码块凭空消失的 bug）。
  const codeChild = Children.toArray(children).find(
    (c): c is ReactElement => isValidElement(c),
  ) as ReactElement | undefined;
  const clsRaw = (codeChild?.props as { className?: unknown } | undefined)?.className;
  const lang = /language-([\w-]+)/.exec(typeof clsRaw === 'string' ? clsRaw : '')?.[1] ?? '';
  const isDiff = lang.toLowerCase() === 'diff';
  const rawText = useMemo(() => {
    const value = (codeChild?.props as { children?: unknown } | undefined)?.children;
    return typeof value === 'string' ? value.replace(/\n$/, '') : '';
  }, [codeChild]);
  const lines = useMemo(() => rawText.split('\n'), [rawText]);
    const threshold = useRemoteStore((s) => s.settings?.codeCollapseThreshold ?? 20);
    const sourceUnclosed = useContext(MdFenceUnclosedContext);
    const streaming = useContext(MdStreamingContext);
    // 折叠能力在首帧冻结：流式期不自动折叠，流式结束后也不补折；只有首帧
    // 就是已完成消息时才按阈值折叠。这样不会在行数越过阈值/设置水合时高度突变。
    const collapseAllowedRef = useRef(!streaming);
    // 源文本存在未闭合围栏时禁用自动折叠，避免把伪巨型代码块藏进折叠预览
    const canCollapse =
      collapseAllowedRef.current && !sourceUnclosed && threshold > 0 && lines.length > threshold;

  // HTML 实时预览（mobile/src/components/MdHtmlPreview.tsx）：分类走 shared 唯一真源
  // （完整文档 / 片段 / 非 HTML 三态）。完整文档默认直接进预览，片段默认仍看代码
  // ——头部 Eye 图标按钮一键切预览；预览卡片头部 Code2 图标切回源码。
  const isStreaming = streaming || sourceUnclosed;
  const htmlInfo = useMemo(() => classifyHtmlFence(rawText, lang, isStreaming), [rawText, lang, isStreaming]);
  const previewEnabled = useRemoteStore(
    (s) => (s.settings as HtmlPreviewSettings | null)?.htmlPreviewEnabled ?? true,
  );
  const [manualView, setManualView] = useState<'code' | 'preview' | null>(null);
  const previewable = previewEnabled && htmlInfo.kind !== 'none' && !isDiff;
  const view = manualView ?? (htmlInfo.kind === 'document' ? 'preview' : 'code');

  // 空代码块没有可读内容，直接隐藏（引擎裸 ``` 工具噪音的兜底）
  if (!rawText.trim()) return null;

  // mermaid 围栏走图表渲染（解析失败/流式半截在组件内回退源码）
  if (lang.toLowerCase() === 'mermaid' && rawText) return <MdMermaid code={rawText} />;

  // HTML 预览态：整块换成预览卡片（卡片头部自带「切源码」图标按钮）
  if (previewable && view === 'preview') {
    return (
      <MdHtmlPreview
        rawText={rawText}
        info={htmlInfo}
        streaming={isStreaming}
        onShowSource={() => setManualView('code')}
      />
    );
  }

  const copy = (e: React.MouseEvent): void => {
    e.stopPropagation();
    const text = preRef.current?.textContent ?? rawText;
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      haptics.notification('success');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {
      haptics.notification('error');
    });
  };

  const codeBody =
    isDiff && rawText
      ? lines.map((line, index) => (
          <Fragment key={index}>
            <span className={diffLineClass(line)}>{line}</span>
            {index < lines.length - 1 ? '\n' : ''}
          </Fragment>
        ))
      : children;

  return (
    <div className={`md-code-block${canCollapse ? ' can-collapse' : ''}`}>
      <div
        className="flex items-center gap-2 rounded-t-lg border border-b-0 px-3 py-1"
        style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          {lang || t('codeBlock')}
        </span>
        {previewable && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              haptics.impact('light');
              setManualView('preview');
            }}
            title={t('htmlPreviewShowPreview')}
            aria-label={t('htmlPreviewShowPreview')}
            className="flex shrink-0 items-center rounded-md p-1 transition active:scale-95"
            style={{ color: 'var(--ink-faint)' }}
          >
            <Eye size={12} />
          </button>
        )}
        {canCollapse && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              haptics.impact('light');
              setExpanded((v) => !v);
            }}
            title={expanded ? t('codeCollapse') : t('codeExpand')}
            className="flex shrink-0 items-center rounded-md p-1 transition active:scale-95"
            style={{ color: 'var(--ink-faint)' }}
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        )}
        <button
          type="button"
          onClick={copy}
          title={copied ? t('copied') : t('copyCode')}
          className="flex shrink-0 items-center rounded-md p-1 transition active:scale-95"
          style={{ color: copied ? 'var(--ok)' : 'var(--ink-faint)' }}
        >
          {copied ? <Check size={12} style={{ color: 'var(--ok)' }} /> : <Copy size={12} />}
        </button>
      </div>
      <pre
        ref={preRef}
        style={canCollapse && !expanded ? { maxHeight: `${threshold * 1.55 * 12 + 10}px`, overflowY: 'hidden' } : undefined}
      >
        <MdInPreContext.Provider value={true}>{codeBody}</MdInPreContext.Provider>
      </pre>
      {canCollapse && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            haptics.impact('light');
            setExpanded((v) => !v);
          }}
          className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-t-0 px-3 py-1 text-[11px] transition active:opacity-70"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-faint)' }}
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? t('codeCollapse') : t('codeMoreLines', { n: lines.length - threshold })}
        </button>
      )}
    </div>
  );
}
