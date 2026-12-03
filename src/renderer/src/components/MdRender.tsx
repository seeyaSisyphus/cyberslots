/**
 * MdRender — 桌面端 markdown **模型正文**的唯一渲染壳。
 *
 * 为什么要有这个壳（2026-09-30 根治）：此前「正文被误渲染成代码块」的修复靠各渲染
 * 站点**自觉接线**且不齐 —— 独立清点 19 个非测试 `ReactMarkdown` 站点，其中
 * `MessageItem.tsx` 的赛马结果卡完全裸渲染、6 处缺 `pre`、手机 3 张卡把**未归一**
 * 原文喂给 `MdFenceScope`。漏一处就破一处，且没有任何机制拦得住。
 *
 * 壳内固定三件事（**顺序不可换**）：
 *   ① `normalizeMarkdownForRender(text)`（memo 按 text 缓存）—— 判据唯一真源
 *      `@shared/mdFence`，渲染层**严禁**另写启发式或第二判据源；
 *   ② `MdFenceScope`（喂**归一后**文本）—— 折叠闸门据此判定，未配对开栏时禁用自动折叠；
 *   ③ `ReactMarkdown`，`pre` 固定为 `MdPre`（`MdCodeBlock`）。
 *
 * 只开放三处可选覆写（`a` / `code` / `img`）与 `streaming` 标志 —— 各站点现有覆写
 * 面本就只有这些（MdLink / MdCode / onImage / MobileMdLink 同构）。
 *
 * ⚠️ 新增站点一律走本壳；`scripts/check-reuse.mjs` 的 R4 规则会在构建期硬拦裸
 * `ReactMarkdown` 与 `pre:` 覆写（豁免只认显式注释 + 一句话理由）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';

import { normalizeMarkdownForRender, setMdFenceObserver, type MdFenceEvent } from '@shared/mdFence';
import { stripThinkTagResidue } from '@shared/thinkTagResidue';

import { defaultRehypePlugins, defaultRemarkPlugins, filePreviewRehypePlugins, markdownUrlTransform } from '../mdPlugins';
import { MdFenceScope } from '../mdFence';
import MdPre from './MdCodeBlock';
import { rlog } from '../log/logger';

/**
 * 观测接线（scope `md.fence`）：**只在归一发生动作或某轮被自证拒绝时**打点。
 *
 * 字段白名单（方案第 6 步）：`{ sessionId, messageId, 摘除数, 判定路径, 文本 hash, 字符数 }`。
 * **严禁正文** —— 事件里只有 hash，复发时用 `node scripts/md-corpus-audit.mjs --find <hash>`
 * 做**全量重扫反查**定位原文（hash 不可逆，「从 hash 直接取回原文」不成立）。
 *
 * 模块加载时接线一次（`setMdFenceObserver` 是纯函数侧单槽注入，不在渲染路径上
 * 每次新建函数对象，故不影响 memo 承重墙）。
 */
setMdFenceObserver((e: MdFenceEvent) => {
  // 事件对象本身就是字段白名单，直接透传即可（无正文可泄）。
  rlog.info('md.fence', e.action === 'normalize' ? 'fence normalized' : 'fence round rejected', {
    action: e.action,
    round: e.round,
    removed: e.removed,
    path: e.path,
    hash: e.hash,
    chars: e.chars,
    sessionId: e.sessionId,
    messageId: e.messageId,
  });
});

/** 壳对外开放的覆写面（其余插件 / urlTransform / `pre` 一律由壳固定）。 */
export type MdRenderComponents = Pick<Components, 'a' | 'code' | 'img' | 'p'>;

export interface MdRenderProps extends MdRenderComponents {
  /** markdown 源文本（模型产出原文；壳内部归一，调用方**不要**自行 repair）。 */
  text: string;
  /** 消息是否仍在流式生成（HTML 预览据此区分半截文档与可交互）。 */
  streaming?: boolean;
  /** 额外包裹层 class（如 `md-body`）。 */
  className?: string;
  /** 外层容器（缺省 `div`；传 `null` 表示不加容器）。 */
  as?: 'div' | 'span' | null;
  /** 归一调用点上下文（日志用，仅 id，无正文）。 */
  sessionId?: string;
  messageId?: string;
  /** 仅磁盘 .md 文件预览启用：经 rehype-raw + rehype-sanitize 解析安全内嵌 HTML（模型正文禁用）。 */
  allowRawHtml?: boolean;
}

/** 流式生成期 Markdown 全文重解析最小间隔（ms）：首帧与流式收尾零延迟直出，
 *  高频 60Hz token 突波合批为 ~16fps，避免长消息 O(N²) 解析吃满单核。 */
const STREAM_RENDER_INTERVAL_MS = 64;

/**
 * 唯一渲染壳。**所有**渲染模型 markdown 正文的桌面站点都必须走这里。
 */
export function MdRender({
  text,
  streaming = false,
  className,
  a,
  code,
  img,
  p,
  as = 'div',
  sessionId,
  messageId,
  allowRawHtml = false,
}: MdRenderProps): JSX.Element {
  const [renderedText, setRenderedText] = useState(text);
  const [prevStreaming, setPrevStreaming] = useState(streaming);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const lastCommittedAtRef = useRef(streaming ? Date.now() : 0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // streaming 状态切换（尤其是 false → true 复用同组件实例）在渲染期同步对齐，消除陈旧帧闪烁。
  if (streaming !== prevStreaming) {
    setPrevStreaming(streaming);
    if (streaming && renderedText !== text) {
      setRenderedText(text);
    }
  }

  useEffect(() => {
    if (!streaming) {
      if (throttleTimerRef.current !== undefined) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = undefined;
      }
      lastCommittedAtRef.current = 0;
      return;
    }
    if (text === renderedText) {
      if (throttleTimerRef.current !== undefined) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = undefined;
      }
      return;
    }
    if (throttleTimerRef.current !== undefined) return;
    const remaining = Math.max(0, STREAM_RENDER_INTERVAL_MS - (Date.now() - lastCommittedAtRef.current));
    if (remaining === 0) {
      lastCommittedAtRef.current = Date.now();
      setRenderedText(text);
      return;
    }
    throttleTimerRef.current = setTimeout(() => {
      throttleTimerRef.current = undefined;
      lastCommittedAtRef.current = Date.now();
      setRenderedText(latestTextRef.current);
    }, remaining);
  }, [text, streaming, renderedText]);

  useEffect(
    () => () => {
      if (throttleTimerRef.current !== undefined) clearTimeout(throttleTimerRef.current);
    },
    [],
  );

  const effectiveText = streaming ? (streaming !== prevStreaming ? text : renderedText) : text;

  // 归一结果按 effectiveText 缓存：流式节流帧变化 → 重算；refetch 用同值字符串替换消息
  // 对象时按值相等 → 命中缓存。
  // ⚠️ 依赖里绝不能放每次新建的对象（sessionId/messageId 是原始值，安全）。
  const source = useMemo(
    () => normalizeMarkdownForRender(stripThinkTagResidue(effectiveText), { sessionId, messageId }),
    [effectiveText, sessionId, messageId],
  );

  const components = useMemo<Components>(
    () => ({
      pre: MdPre,
      ...(a ? { a } : {}),
      ...(code ? { code } : {}),
      ...(img ? { img } : {}),
      ...(p ? { p } : {}),
    }),
    [a, code, img, p],
  );

  // ReactMarkdown 本身非 React.memo 组件，必须把子树结果一并 memo，
  // 才能在 64ms 节流窗口内真正跳过 remark/rehype/KaTeX 全文重解析。
  const body = useMemo(
    () => (
      <MdFenceScope text={source} streaming={streaming}>
        <ReactMarkdown
          remarkPlugins={defaultRemarkPlugins}
          urlTransform={markdownUrlTransform}
          rehypePlugins={allowRawHtml ? filePreviewRehypePlugins : defaultRehypePlugins}
          components={components}
        >
          {source}
        </ReactMarkdown>
      </MdFenceScope>
    ),
    [source, streaming, components, allowRawHtml],
  );

  if (as === null) return <>{body}</>;
  const Tag = as;
  return <Tag className={className}>{body}</Tag>;
}
