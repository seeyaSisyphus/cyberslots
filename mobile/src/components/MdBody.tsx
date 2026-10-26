/**
 * MdBody — 移动端 markdown 正文渲染的**唯一壳**（自 MessageBubble 抽出：子代理卡的
 * 结果摘要段也要用同一条管线，而 TurnParts ↔ MessageBubble 互为依赖，就地复用会成环）。
 *
 * 口径与主对话正文一致：同一套 remark/rehype 插件、围栏作用域与流式上下文、
 * 行内代码分流 FileChip、本地文件链接、图片可在外部接灯箱。
 *
 * ⚠️ 本文件是移动端**唯一**允许出现 `<ReactMarkdown` 的地方（在 `MdShell` 内）。
 * 所有渲染模型 markdown 正文的站点（`Md` / `MdInline` / 审批卡 / 赛马工件与决策卡）
 * 一律走 `MdShell`；`scripts/check-reuse.mjs` 的 R4 规则会在构建期硬拦裸渲染。
 */
import { memo, useContext, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';

import { looksLikeFilePath } from '@shared/fileChips';
import { normalizeMarkdownForRender, setMdFenceObserver, type MdFenceEvent } from '@shared/mdFence';
import { stripThinkTagResidue } from '@shared/thinkTagResidue';

import { defaultRemarkPlugins, defaultRehypePlugins, markdownUrlTransform } from './mdPlugins';
import { MobileMdLink } from './MobileMdLink';
import { MdFenceScope, MdInPreContext, MdStreamingContext } from './mdFence';
import MdPre from './MdCodeBlock';
import FileIcon from './workspace/fileIcons';
import { mlog } from '../log/logger';

/**
 * 观测接线（scope `md.fence`）：**只在归一发生动作或某轮被自证拒绝时**打点。
 *
 * 字段白名单（方案第 6 步）：`{ sessionId, messageId, 摘除数, 判定路径, 文本 hash, 字符数 }`。
 * **严禁正文** —— 事件里只有 hash，复发时用
 * `node scripts/md-corpus-audit.mjs --find <hash>` 做**全量重扫反查**定位原文
 * （hash 不可逆，「从 hash 直接取回原文」不成立）。
 *
 * 模块加载时接线一次（不在渲染路径上每次新建函数对象，memo 承重墙不受影响）。
 */
setMdFenceObserver((e: MdFenceEvent) => {
  mlog.info('md.fence', e.action === 'normalize' ? 'fence normalized' : 'fence round rejected', {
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

/* ── 默认渲染器的**身份稳定**缓存（性能承重墙，勿删） ──────────────────────────
 * ReactMarkdown 按组件**类型身份**做协调：每次渲染新建 `(props) => …` 会让它把
 * 对应节点判成不同类型而卸载重建（代码块横向滚动位置归零、图片重挂载闪一下）。
 * 这里按回调引用缓存绑定后的组件，同一回调恒得同一类型。 */
let mdLinkCache = new WeakMap<object, NonNullable<Components['a']>>();
let mdImgCache = new WeakMap<object, NonNullable<Components['img']>>();
const MD_LINK_NO_CB = ((props: { href?: string; children?: ReactNode }) => (
  <MobileMdLink {...props} />
)) as NonNullable<Components['a']>;
const MD_IMG_NO_CB = ((props: Record<string, unknown>) => <img {...props} />) as NonNullable<Components['img']>;

/** 取绑定 `onOpenFile` 的链接渲染器（同回调 → 同组件身份）。 */
function boundMdLink(onOpenFile?: (path: string) => void): NonNullable<Components['a']> {
  if (!onOpenFile) return MD_LINK_NO_CB;
  const hit = mdLinkCache.get(onOpenFile);
  if (hit) return hit;
  const made = ((props: { href?: string; children?: ReactNode }) => (
    <MobileMdLink {...props} onOpenFile={onOpenFile} />
  )) as NonNullable<Components['a']>;
  mdLinkCache.set(onOpenFile, made);
  return made;
}

/** 取绑定 `onImage` 的图片渲染器（同回调 → 同组件身份）。 */
function boundMdImg(onImage?: (src: string) => void): NonNullable<Components['img']> {
  if (!onImage) return MD_IMG_NO_CB;
  const hit = mdImgCache.get(onImage);
  if (hit) return hit;
  const made = ((props: Record<string, unknown>) => (
    <img
      {...props}
      onClick={() => typeof props.src === 'string' && onImage(props.src)}
      className="max-w-full cursor-zoom-in rounded-xl"
      style={{ maxHeight: 320, objectFit: 'contain' }}
    />
  )) as NonNullable<Components['img']>;
  mdImgCache.set(onImage, made);
  return made;
}

/** 测试用：清空身份缓存（避免用例间回调复用造成的串扰）。 */
export function __resetMdShellCaches(): void {
  mdLinkCache = new WeakMap();
  mdImgCache = new WeakMap();
}

/**
 * 移动端 markdown 渲染**唯一壳**：壳内固定三件事（顺序不可换）——
 *   ① `normalizeMarkdownForRender(text)`（memo 按 text 缓存，判据唯一真源 `@shared/mdFence`，
 *      渲染层**严禁**另写启发式或第二判据源）；
 *   ② `MdFenceScope` 喂**归一后**文本（折叠闸门据此判定；未配对开栏时禁用自动折叠）；
 *   ③ `ReactMarkdown`，`pre` 固定为 `MdPre`。
 *
 * 只开放可选覆写（`code` / `a` / `img` / `p`）与 `streaming` 标志 —— 插件与
 * urlTransform 一律由壳固定，防止各站点口径漂移。
 */
export function MdShell({
  text,
  streaming = false,
  className = 'md-body',
  onImage,
  onOpenFile,
  onOpenFileRef,
  code,
  a,
  img,
  p,
  sessionId,
  messageId,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
  onImage?: (src: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenFileRef?: (path: string) => void;
  code?: Components['code'];
  a?: Components['a'];
  img?: Components['img'];
  p?: Components['p'];
  /** 归一调用点上下文（日志用，仅 id，无正文）。 */
  sessionId?: string;
  messageId?: string;
}): JSX.Element {
  // 归一按 text 缓存：流式增量时 text 变 → 重算；refetch 用同值字符串替换消息对象时
  // text 是原始字符串、Object.is 按值相等 → 命中缓存，ReactMarkdown 不重跑。
  // 引擎内联思考标签的残片行（整行只有 `<think>` / `</think>`）先摘掉，
  // 围栏代码块内与行内引用原样保留（`@shared/thinkTagResidue` 双端唯一真源）。
  const source = useMemo(
    () => normalizeMarkdownForRender(stripThinkTagResidue(text), { sessionId, messageId }),
    [text, sessionId, messageId],
  );

  // 覆写面按引用缓存：调用方传稳定引用（模块级常量 / useCallback）时组件身份恒定，
  // ReactMarkdown 不重挂载节点；传内联箭头时退化为旧口径（与收敛前一致，不回退）。
  const components = useMemo<Components>(
    () => ({
      pre: StableMdPre,
      // 行内代码像文件路径 → 可点击 FileChip（桌面 MessageItem MdCode 同契约）；
      // 围栏块内由 MdInPreContext 排除，路径代码块保持源码渲染。
      code: code ?? ((props) => <MdCodeChip {...props} onOpenFileRef={onOpenFileRef} />),
      a: a ?? boundMdLink(onOpenFile),
      img: img ?? boundMdImg(onImage),
      ...(p ? { p } : {}),
    }),
    [code, a, img, p, onOpenFile, onOpenFileRef, onImage],
  );

  return (
    <MdStreamingContext.Provider value={streaming}>
      <MdFenceScope text={source}>
        <div className={className}>
          <ReactMarkdown
            remarkPlugins={defaultRemarkPlugins}
            urlTransform={markdownUrlTransform}
            rehypePlugins={defaultRehypePlugins}
            components={components}
          >
            {source}
          </ReactMarkdown>
        </div>
      </MdFenceScope>
    </MdStreamingContext.Provider>
  );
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
  // 游离围栏归一走唯一壳 MdShell（@shared/mdFence 真源）：模型漏写开栏 / 开栏粘正文
  // 导致「正文被误渲染成代码块」的根治，折叠闸门与 pre 覆写由壳固定。
  // ⚠️ 这里传下去的全是原始值或调用方已稳定的引用，memo 承重墙不受影响。
  return (
    <MdShell
      text={text}
      streaming={streaming}
      onImage={onImage}
      // ⚠️ onOpenFileRef 是**单一入口**：既要喂行内代码 chip（onOpenFileRef），
      // 也要喂 markdown 本地文件链接（onOpenFile）。重构拆出 onOpenFile 后这里漏传，
      // 会让「正文里的 [配置](D:/x.ts) 点击无反应」—— 与 HEAD 语义对齐，两条都传。
      onOpenFileRef={onOpenFileRef}
      onOpenFile={onOpenFileRef}
    />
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
  // 段落降级为透明容器：行内片段不该继承块级段落的上下边距。模块级常量保证身份稳定。
  return (
    <MdShell
      text={text}
      className="md-body md-inline"
      onOpenFileRef={onOpenFileRef}
      onOpenFile={onOpenFileRef}
      p={MdInlineP}
    />
  );
}

/** MdInline 的段落覆写（模块级常量：身份稳定，避免 ReactMarkdown 重挂载）。 */
function MdInlineP({ children }: { children?: ReactNode }): JSX.Element {
  return <>{children}</>;
}
