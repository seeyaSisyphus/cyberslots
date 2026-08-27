/**
 * MdPre — markdown 围栏代码块：顶部语言标签 + 一键复制 + 长代码折叠 +
 * diff 行着色。复制内容取 pre.textContent（对 diff 行着色同样成立）。
 * 供 MessageItem / PlanDocPanel 的 ReactMarkdown `pre` 覆写使用；
 * 结构样式见 index.css 的 .md-code-block。
 */

import { Children, Fragment, isValidElement, useContext, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import MdMermaid from './MdMermaid';
import { MdFenceUnclosedContext } from '../mdFence';

/** 折叠后展示的行数（视觉预览行数，非阈值本身）。 */
const PREVIEW_LINES = 4;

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

  // react-markdown v9 中 code 可能被业务组件覆写（MessageItem 的 MdCode），
  // 因此不能按元素类型找子节点，统一从子元素的 language- className 取语言。
  const codeChild = Children.toArray(children).find(
    (c): c is ReactElement => isValidElement(c) && typeof (c.props as { className?: unknown } | undefined)?.className === 'string',
  ) as ReactElement | undefined;
  const cls = (codeChild?.props as { className?: string } | undefined)?.className ?? '';
  const lang = /language-([\w-]+)/.exec(cls)?.[1] ?? '';
  const isDiff = lang.toLowerCase() === 'diff';
  const rawText = useMemo(() => {
    const value = (codeChild?.props as { children?: unknown } | undefined)?.children;
    return typeof value === 'string' ? value.replace(/\n$/, '') : '';
  }, [codeChild]);
  const lines = useMemo(() => rawText.split('\n'), [rawText]);
  const threshold = useChatStore((s) => s.settings?.codeCollapseThreshold ?? 20);
  const sourceUnclosed = useContext(MdFenceUnclosedContext);
  // 源文本存在未闭合围栏时，本消息会出现吞掉后续正文的伪巨型代码块
  // （阈值「失效」假象的根源）—— 禁用自动折叠，别把正文藏进 4 行预览。
  const canCollapse = !sourceUnclosed && threshold > 0 && lines.length > threshold;
    // 空代码块没有可读内容，直接隐藏（引擎裸 ``` 工具噪音的兜底）。
    if (!rawText.trim()) return null;

  // mermaid 围栏走图表渲染（解析失败/流式半截在组件内回退源码）
  if (lang.toLowerCase() === 'mermaid' && rawText) return <MdMermaid code={rawText} />;

  const copy = (): void => {
    const text = preRef.current?.textContent ?? '';
    if (!text) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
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
    <div className="md-code-block">
      <div className="flex items-center gap-2 rounded-t-lg border border-b-0 border-line bg-bg-panel px-3 py-1">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-ink-faint">{lang || t('codeBlock')}</span>
        {canCollapse && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? t('codeCollapse') : t('codeExpand')}
            className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        )}
        <button
          type="button"
          onClick={copy}
          title={copied ? t('copied') : t('copyCode')}
          className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
        </button>
      </div>
      <pre
        ref={preRef}
        style={canCollapse && !expanded ? { maxHeight: `${PREVIEW_LINES * 1.55 * 12.5}px`, overflowY: 'hidden' } : undefined}
      >
        {codeBody}
      </pre>
      {canCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-t-0 border-line bg-bg-panel px-3 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? t('codeCollapse') : t('codeMoreLines', { n: lines.length - PREVIEW_LINES })}
        </button>
      )}
    </div>
  );
}
