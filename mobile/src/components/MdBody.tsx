/**
 * MdBody — 移动端 markdown 正文渲染的唯一实现（自 MessageBubble 抽出：子代理卡的
 * 结果摘要段也要用同一条管线，而 TurnParts ↔ MessageBubble 互为依赖，就地复用会成环）。
 *
 * 口径与主对话正文一致：同一套 remark/rehype 插件、围栏作用域与流式上下文、
 * 行内代码分流 FileChip、本地文件链接、图片可在外部接灯箱。
 */
import { memo, useContext, useMemo, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';

import { looksLikeFilePath } from '@shared/fileChips';
import { repairStrayFence } from '@shared/mdFence';

import { defaultRemarkPlugins, defaultRehypePlugins, markdownUrlTransform } from './mdPlugins';
import { MobileMdLink } from './MobileMdLink';
import { MdFenceScope, MdInPreContext, MdStreamingContext } from './mdFence';
import MdPre from './MdCodeBlock';
import FileIcon from './workspace/fileIcons';

/** 稳定的 pre 渲染器：流式更新/渐进前插导致父级重渲染时，ReactMarkdown 的
 *  inline components 若每次都是新函数，会被 React 当作不同类型而卸载重建 code
 *  节点，横向滚动位置随之归零。模块级常量保证同一代码块实例在重渲染中存活。 */
function StableMdPre({ children }: { children?: ReactNode }): JSX.Element {
  return <MdPre>{children}</MdPre>;
}

/** 文件引用胶囊（用户气泡魔法贴 + AI 正文行内代码 FileChip 共用）：视觉对齐
 *  桌面 FileChip（border-line 细边框 + mono 0.9em 全路径 + align-baseline，
 *  1px 光学下移由 .file-chip 承载）；onOpen 缺省时退化为纯展示（无按钮语义）。 */
export function FileRefChip({ path, onOpen }: { path: string; onOpen?: (path: string) => void }): JSX.Element {
  const base = path.split(/[\\/]/).pop() ?? path;
  const inner = (
    <>
      {/* 图标 -translate-y-px 光学校正与桌面 FileChip 同手法（items-center 几何居中
          后图标墨迹偏底部，上移 1px 与 mono 文字质量中心重合）。 */}
      <span className="inline-flex shrink-0 -translate-y-px self-center">
        <FileIcon name={base} size={12} />
      </span>
      <span className="truncate">{path}</span>
    </>
  );
  const cls = 'file-chip inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-px align-baseline font-mono text-[0.9em] text-ink-soft';
  if (!onOpen) return <span className={cls}>{inner}</span>;
  return (
    <button type="button" onClick={() => onOpen(path)} className={`${cls} transition active:bg-bg-hover active:text-ink`}>
      {inner}
    </button>
  );
}

/** AI 正文行内代码分流（桌面 MdCode 同契约）：非围栏块内且内容像文件路径
 *  （共享 looksLikeFilePath 单实现）→ 可点击 FileChip；onOpenFileRef 缺省
 *  （赛马泳道/分支对话等无文件预览通道场景）退化为普通行内代码。 */
function MdCodeChip({ className, children, onOpenFileRef }: { className?: string; children?: ReactNode; onOpenFileRef?: (path: string) => void }): JSX.Element {
  const inPre = useContext(MdInPreContext);
  const raw = typeof children === 'string' ? children : null;
  if (!inPre && raw && onOpenFileRef && looksLikeFilePath(raw)) {
    return <FileRefChip path={raw.trim()} onOpen={onOpenFileRef} />;
  }
  return <code className={className}>{children}</code>;
}

/** markdown 正文块。`onImage` 缺省 = 图片不可开（无灯箱通道的调用方）。
 *
 *  **memo 的浅比较是「refetch 不再全屏重解析」的承重墙**：尾窗 refetch 会用服务端新
 *  投影整体替换消息对象（`mergeTailWindow` 零结构共享），于是所有按消息身份的比较器
 *  都会 miss、气泡重渲染一轮；但 `text` 是**原始字符串**，`Object.is` 按值相等 ——
 *  正文没变时这里照常命中，ReactMarkdown 不重跑。改动本组件前先读这段：
 *  · 新增 prop 若是每次渲染新建的引用（内联箭头 / 字面量对象），memo 会**静默失效**，
 *    调用方必须传稳定引用（`useCallback` / 模块级常量）；
 *  · 不要把 `text` 改成 `string[]` 之类按引用比较的形状。
 *  性能回归的验收口径见 `probes/_mobile-scroll/`（流式 FPS 与长任务）。 */
export const Md = memo(function Md({ text, onImage, streaming = false, onOpenFileRef }: { text: string; onImage?: (src: string) => void; streaming?: boolean; onOpenFileRef?: (path: string) => void }): JSX.Element {
  // 游离围栏修复（@shared/mdFence）：模型漏写开栏只留闭栏时，那个 ``` 会被当成开栏
  // 把其后整篇正文吞进代码块（实测事故：ASCII 示意图 + 全篇对比表格整体变灰块）。
  const source = useMemo(() => repairStrayFence(text), [text]);
  return (
    <MdStreamingContext.Provider value={streaming}>
      <MdFenceScope text={source}>
        <div className="md-body">
          <ReactMarkdown
            remarkPlugins={defaultRemarkPlugins}
            urlTransform={markdownUrlTransform}
            rehypePlugins={defaultRehypePlugins}
            components={{
              pre: StableMdPre,
              // 行内代码像文件路径 → 可点击 FileChip（桌面 MessageItem MdCode 同契约）；
              // 围栏块内由 MdInPreContext 排除，路径代码块保持源码渲染。
              code: (props) => <MdCodeChip {...props} onOpenFileRef={onOpenFileRef} />,
              // 本地文件链接 → 调用方打开文件预览面板（手机端无浏览器入口）；
              // http(s) 与不认识的 href 保持默认锚点行为。
              a: (props) => <MobileMdLink {...props} onOpenFile={onOpenFileRef} />,
              img: (props) => (
                <img
                  {...props}
                  onClick={() => typeof props.src === 'string' && onImage?.(props.src)}
                  className={`max-w-full rounded-xl ${onImage ? 'cursor-zoom-in' : ''}`}
                  style={{ maxHeight: 320, objectFit: 'contain' }}
                />
              ),
            }}
          >
            {source}
          </ReactMarkdown>
        </div>
      </MdFenceScope>
    </MdStreamingContext.Provider>
  );
});

/** 单行 markdown 行内渲染（正文片段场景：审计问题条目、一行摘要等）。
 *
 *  与 Md 共用同一套插件 / 围栏作用域 / 代码分流 / 本地链接管线：
 *  - 仍挂 .md-body —— 行内代码胶囊、链接、列表等**子元素**样式全量复用，不再抄第二份；
 *  - 另挂 .md-inline —— 由 CSS 把整段正文的排版（14.5px / 1.78 行高 / ink 着色）让位给
 *    调用方父级，避免单行摘要被撑成一段（见 index.css .md-inline）；
 *  - 段落映射为 Fragment —— `p` 的 0.7em 上下边距会给每条问题额外撑出空行。
 *
 *  为什么必须走这条管线：审计问题条目是从审计正文列表项提取的 markdown 片段
 *  （`文件.tsx`、**加粗** 等），按纯文本直出会让用户看到裸反引号/星号。 */
export function MdInline({ text, onOpenFileRef }: { text: string; onOpenFileRef?: (path: string) => void }): JSX.Element {
  const source = useMemo(() => repairStrayFence(text), [text]);
  return (
    <MdFenceScope text={source}>
      <div className="md-body md-inline">
        <ReactMarkdown
          remarkPlugins={defaultRemarkPlugins}
          urlTransform={markdownUrlTransform}
          rehypePlugins={defaultRehypePlugins}
          components={{
            pre: StableMdPre,
            code: (props) => <MdCodeChip {...props} onOpenFileRef={onOpenFileRef} />,
            a: (props) => <MobileMdLink {...props} onOpenFile={onOpenFileRef} />,
            // 段落降级为透明容器：行内片段不该继承块级段落的上下边距。
            p: ({ children }) => <>{children}</>,
          }}
        >
          {source}
        </ReactMarkdown>
      </div>
    </MdFenceScope>
  );
}
