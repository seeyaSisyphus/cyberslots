/**
 * MdPre — markdown 围栏代码块：顶部语言标签 + 一键复制 + 长代码折叠 +
 * diff 行着色。复制内容取 pre.textContent（对 diff 行着色同样成立）。
 * 供 MessageItem / PlanDocPanel 的 ReactMarkdown `pre` 覆写使用；
 * 结构样式见 index.css 的 .md-code-block。
 */

import { Children, createContext, Fragment, isValidElement, useContext, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, Eye } from 'lucide-react';
import { useT } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useChatStore } from '../store/chatStore';
import { classifyHtmlFence } from '@shared/htmlPreview';
import { codeCollapseMaxHeight, shouldRenderCodeBlockAsProse } from '@shared/mdFence';
import MdMermaid from './MdMermaid';
import { IconButton } from './IconButton';
import MdHtmlPreview from './MdHtmlPreview';
import { MdFenceUnclosedContext, MdStreamingContext } from '../mdFence';


/** true = 当前 code 组件渲染发生在 MdPre（块级围栏）内部。react-markdown v9
 *  的 code 覆写收不到行内/块级标记，className 也不可靠（裸 ``` 围栏没有
 *  language- 前缀），块级判定只能由本 context 权威下发 —— 行内 code 永远
 *  不会出现在 pre 内。MessageItem 的 MdCode 消费。 */
export const MdInPreContext = createContext(false);

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return 'md-diff-hunk';
  if (line.startsWith('+')) return 'md-diff-add';
  if (line.startsWith('-')) return 'md-diff-del';
  return '';
}

export default function MdPre({ children }: { children?: ReactNode }): JSX.Element | null {
  const t = useT();
  // 复制反馈统一走 useCopyFeedback（成功才变对勾、定时器随卸载清理）。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const [expanded, setExpanded] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  // react-markdown v9 中 code 可能被业务组件覆写（MessageItem 的 MdCode），
  // 因此不能按元素类型找子节点，统一取首个有效元素子节点，从其 props 取
  // language- className 与正文。注意：裸 ``` 围栏的 code 元素 className 是
  // undefined 而非字符串，绝不能按「className 是 string」筛选子节点——否则
  // 裸围栏探测失败 → rawText 恒空 → 整块被空代码块过滤吞掉（正文里路径
  // 凭空消失的 bug，2026-08-31）。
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
  const threshold = useChatStore((s) => s.settings?.codeCollapseThreshold ?? 20);
  const sourceUnclosed = useContext(MdFenceUnclosedContext);
  // 源文本存在未闭合围栏时，本消息会出现吞掉后续正文的伪巨型代码块
  // （阈值「失效」假象的根源）—— 禁用自动折叠，别把正文藏进折叠预览。
  const canCollapse = !sourceUnclosed && threshold > 0 && lines.length > threshold;
  // 消息级流式标志（MdStreamingContext）优先，其次看源文本围栏是否闭合；
  // HTML 预览据此区分「流式半截（脚本必禁）」与「收尾（可交互）」。
  const streamingCtx = useContext(MdStreamingContext);
  const streaming = streamingCtx || sourceUnclosed;
  const info = useMemo(() => classifyHtmlFence(rawText, lang, streaming), [rawText, lang, streaming]);
  const previewEnabled = useChatStore((s) => s.settings?.htmlPreviewEnabled ?? true);
  const [manualView, setManualView] = useState<'preview' | 'code' | null>(null);
  const previewable = previewEnabled && info.kind !== 'none' && !isDiff;
  /**
   * 兜底自检（防御纵深，与「围栏形态」无关）：块内容被判为**正文**、且语言不在豁免集时，
   * 降级为细边框文本段落（**只改外观、不改内容**）。
   *
   * 判据复用 `@shared/mdFence` 的同一纯函数（`shouldRenderCodeBlockAsProse`）——
   * 严禁在本层另写第二套启发式。归一（`MdRender` 壳）已把本次事故形态从源头摘除；
   * 这一层只兜「换一种包裹姿势」的漏网：真代码块带显式语言标签、且内容不含正文结构，
   * 本判据恒为 false，不受影响。
   *
   * 方向性取舍（写死，勿反转）：宁可「疑似正文的块少一层代码卡外观」，
   * 也不允许「正文被关进代码卡」。
   */
  const proseFallback = useMemo(() => shouldRenderCodeBlockAsProse(rawText, lang), [rawText, lang]);
  // 空代码块没有可读内容，直接隐藏（引擎裸 ``` 工具噪音的兜底）。
  if (!rawText.trim()) return null;

  // 兜底降级：细边框文本段落（保留全部内容与行号，只换外观）。
  // 不做 mermaid/html 预览 —— 已被判定为正文的块不该再走图表或预览通道。
  if (proseFallback) {
    return (
      <div
        data-md-prose-fallback=""
        className="my-2 border-l-2 border-line pl-3 text-[13px] leading-relaxed text-ink-soft"
      >
        {rawText.split('\n').map((line, index) => (
          <p key={index} className="whitespace-pre-wrap">
            {line || '\u00a0'}
          </p>
        ))}
      </div>
    );
  }

  // mermaid 围栏走图表渲染（解析失败/流式半截在组件内回退源码，流式期防抖渲染）
  if (lang.toLowerCase() === 'mermaid' && rawText) return <MdMermaid code={rawText} streaming={streaming} />;

  // HTML 围栏预览态：整体替换代码块（用户点「查看源码」切回代码态）。
  // 默认视图 = 完整文档进预览、片段留在代码态；manualView 一旦被点过就永久尊重。
  const defaultView = info.kind === 'document' ? 'preview' : 'code';
  if (previewable && (manualView ?? defaultView) === 'preview') {
    return (
      <MdHtmlPreview
        rawText={rawText}
        info={info}
        streaming={streaming}
        onShowSource={() => setManualView('code')}
      />
    );
  }

  const copy = (): void => {
    const text = preRef.current?.textContent ?? '';
    if (!text) return;
    void copyText(text);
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
      <div className="flex items-center gap-2 rounded-t-lg border border-b-0 border-line bg-bg-panel px-3 py-1">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-ink-faint">{lang || t('codeBlock')}</span>
        {previewable && (
          <IconButton
            bare
            label={t('htmlPreviewShowPreview')}
            onClick={() => setManualView('preview')}
            className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <Eye size={12} />
          </IconButton>
        )}
        {canCollapse && (
          <IconButton
            bare
            label={expanded ? t('codeCollapse') : t('codeExpand')}
            onClick={() => setExpanded((v) => !v)}
            className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </IconButton>
        )}
        <IconButton
          bare
          label={isCopied() ? t('copied') : t('copyCode')}
          onClick={copy}
          className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {isCopied() ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
        </IconButton>
      </div>
      <pre
        ref={preRef}
        style={canCollapse && !expanded ? { maxHeight: codeCollapseMaxHeight(threshold), overflowY: 'hidden' } : undefined}
      >
        <MdInPreContext.Provider value={true}>{codeBody}</MdInPreContext.Provider>
      </pre>
      {canCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-t-0 border-line bg-bg-panel px-3 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? t('codeCollapse') : t('codeMoreLines', { n: lines.length - threshold })}
        </button>
      )}
    </div>
  );
}
