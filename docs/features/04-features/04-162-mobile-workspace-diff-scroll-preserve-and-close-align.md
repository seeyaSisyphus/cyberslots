# 4.162 移动端变更对比在途状态保持 · 首个变更块单次定位 · 上下文折叠保留 · 右上角关闭按钮视觉对齐

> 对应更新：2026-09-12 追加 · 归属模块：手机端工作区 / 变更对照（ChangeDiffView）· 涉及端：移动端 PWA / 手机浏览器 · 模块编号：§4.162

## 一、背景与用户痛点

在移动端（PWA / 手机浏览器）深度使用工作区管理与多轮对话时，用户经常需要在会话中展开「工作区」面板，点击「变更」列表中的文件查看本次会话所产生的代码修改详情（`ChangeDiffView.tsx`，只读 diff 视图）。随着多任务在途与流式生成的深入，用户反馈了两个严重影响阅读与操作的体验问题：

1. **横向浏览长代码时，滚动位置被反复拉回最左侧，且展开的上下文段被意外折叠**：
   - 用户在手机小屏查看修改过的长代码行时，通常需要向右横滑视口聚焦改动细节；
   - 若此时后台 AI 正在执行自动化任务、调用工具或流式输出，会话状态与消息不断变化，导致 `workspaceRefreshKey` 频繁更新；
   - `ChangeDiffView` 监听 `refreshKey` 重新向服务端发起 `session.changesDiff` 请求获取最新 diff 数据；
   - 数据一旦拉回并触发重新渲染，原来的自动定位副作用依赖 `[data]` 依赖项，无差别再次执行 `document.querySelector('[data-first-hunk]')?.scrollIntoView({ block: 'nearest' })`；
   - 由于 `scrollIntoView` 默认 `inline: 'nearest'`，在用户已向右横滑的情况下，首个 hunk 元素的左边缘已处在视口左侧之外，浏览器立即将视口横向拉回最左侧（`scrollLeft = 0`）；
   - 同时，数据拉回回调中无条件执行 `setExpanded(new Set())`，将用户此前手动点击展开的代码上下文折叠块一并重置收起，导致阅读严重中断。
2. **头部增删统计（DiffStat）与外层右上角关闭按钮错位**：
   - 变更详情卡片外层顶栏配备了 28px（`h-7 w-7`）且居中 16px X 图标的关闭按钮，由于图标居中，X 图标的可见右边缘墨迹距卡片右边框约为 25px；
   - 而 `ChangeDiffView` 头部标题栏仅使用了默认内边距 `px-4`（16px），右侧的 `DiffStat`（`+N −N`）没有考虑关闭按钮的墨迹内缩，导致红色的 `−N`（删除行数）直接延伸到了右上角 X 图标的右侧；
   - 视觉上呈现出「统计数字突出悬空在关闭按钮右侧」的生硬参差感，违背了移动端右上角操作槽位绝对垂直贯通的设计规范。

---

## 二、根因分析与判据

### 1. 横滑位置重置与展开丢失：功能设计遗漏

在最初设计代码变更对比视图时，将「用户首次打开该文件时的首块定位」与「AI 在途执行时同文件的热刷新对账」混为一谈：
- **首次载入文件（换 path）**：属于导航动作，用户刚刚进入新文件，此时自动将首个修改块（`data-first-hunk`）滚动到视口内是正确的引导体验，同时清空上一文件的折叠展开缓存也是合理的；
- **同文件在途数据热刷新（同一 path，`refreshKey` 变动）**：属于静默数据同步，用户此时极大概率正在阅读、比对或已经横滑到某一行深处，或者已展开查看上下 10 行上下文代码。系统设计漏掉了对「同一文件热刷新时保持用户既有滚动位置与展开状态」的防护机制。

判据属于**功能设计遗漏收口**。

### 2. 统计行右边缘突出：设计规范与视觉基准对齐收口

移动端在将变更对比组件嵌入详情栏抽屉时，缺少对右上角关闭按钮内部居中墨迹的边距补偿。外层容器关闭按钮并非全宽直角贴边，而是带内边距的圆形/矩形轻量按钮，其内部 SVG 墨迹与外框边缘存在自然的几何间隙。子视图头部若仅使用通用 `px-4`，必然导致内容延伸越界。

判据属于**研发与设计规范收口**。

---

## 三、详细设计与实现

改动集中在 `mobile/src/components/workspace/ChangeDiffView.tsx`。

### 1. 双 Ref 状态守卫：数据归属确认与单次定位隔离

为了彻底解耦「首次加载定位」与「热刷新静默更新」，组件引入两组 Ref 状态：

```ts
// 当前已挂载 data 对应的 path：切换文件时旧 data 仍会短暂渲染，自动定位必须先确认数据归属
const loadedPathRef = useRef('');
// 已自动定位过第一个 hunk 的 path：AI 执行中的 refreshKey 重读不得再次触发滚动
const autoScrolledPathRef = useRef('');
```

- **数据归属守卫（`loadedPathRef`）**：在 `client.call('session.changesDiff')` 回包后，先将 `loadedPathRef.current = path`，再执行 `setData(d)`。在快速切换文件时，即使组件内旧数据尚未完全卸载，自动滚动 Effect 只要发现 `loadedPathRef.current !== path` 就会立即退出，杜绝切文件瞬间拿旧 DOM 误定位。
- **单次定位标记（`autoScrolledPathRef`）**：自动滚动 Effect 检查 `if (autoScrolledPathRef.current === path) return;`。只有当该文件从未定位过时才进入定位流程。

### 2. 首个 Hunk 单次平滑定位与 React StrictMode 兼容

在定位 Effect 中，通过 `requestAnimationFrame` 异步查询 DOM 节点：

```ts
useEffect(() => {
  if (!data || loadedPathRef.current !== path) return;
  if (autoScrolledPathRef.current === path) return;
  const id = requestAnimationFrame(() => {
    const el = document.querySelector('[data-first-hunk]');
    if (!el || loadedPathRef.current !== path || autoScrolledPathRef.current === path) return;
    autoScrolledPathRef.current = path;
    el.scrollIntoView({ block: 'nearest' });
  });
  return () => cancelAnimationFrame(id);
}, [data, path]);
```

- 将 `autoScrolledPathRef.current = path` 的写入时机严格后置到 `requestAnimationFrame` 回调内部、且在确认真实 DOM 节点（`el`）存在之后；
- 完美兼容 React 18+ 开发模式下 `StrictMode` 的组件双挂载/卸载时序，避免首个 Effect 被卸载但标记已置上导致真实挂载时漏滚；
- `refreshKey` 引发的 `setData` 虽然会更新 `data` 引用，但由于 `autoScrolledPathRef.current === path` 保持不变，后续所有刷新完全不会再触发 `scrollIntoView`，用户已滑动的水平 `scrollLeft` 与垂直 `scrollTop` 得到 100% 完整保留。

### 3. 热刷新保留用户手动展开的代码上下文（`firstLoad` 门控）

在数据拉取完成的处理回调中，将折叠状态的重置限定在真换文件时：

```ts
client
  .call<RemoteSessionChangeDiff>('session.changesDiff', { sessionId, path }, 30_000)
  .then((d) => {
    if (!alive) return;
    loadedPathRef.current = path;
    setData(d);
    if (firstLoad) setExpanded(new Set()); // 仅真换文件时重置展开，自动刷新时保留用户已展开的上下文段
  })
```

- 用户在比对代码时手动点击展开（`toggleGap`）的未改动上下文行，在 AI 执行或刷新期间不会被折叠；
- 用户只有在切换到另一个文件时，展开集合才会被干净清空，符合直觉。

### 4. 统计块 `mr-2.5` 墨迹补偿：与右上角关闭按钮严密对齐

在 `ChangeDiffView` 头部渲染 `DiffStat` 时，显式补充右外边距：

```tsx
<div className="flex shrink-0 items-center gap-2 px-4 py-2.5">
  <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium text-ink">
    {path.split(/[\\/]/).pop() ?? path}
  </span>
  {/* mr-2.5：上层详情栏 28px 关闭按钮内 16px X 图标的可见墨迹右缘距盒右约 9px，
      统计块同幅内缩与 X 墨迹右缘对齐，−N 不越过关闭按钮。 */}
  <DiffStat adds={adds} dels={dels} className="mr-2.5" />
</div>
```

- 外层详情栏关闭按钮为 28px 矩形盒，内嵌 16px 图标居中，左右留白各 6px，再加上图标自身边框的笔画间距，X 图标的可见墨迹右缘距外框右缘约 9px；
- 头部添加 `mr-2.5`（10px）将 `DiffStat` 整体内缩，使 `−N` 右边缘与 X 图标可见墨迹处于同一垂直线，消除参差。

---

## 四、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】增补沉淀第 97 条硬性契约：

> **97. 移动端变更对比在途状态保持与关闭按钮视觉对齐契约（强制）**：移动端工作区代码差异视图（`ChangeDiffView`）首次定位第一个 hunk（`data-first-hunk`）必须限定在首次载入且数据归属匹配时（`loadedPathRef.current === path` 且首次触达），在途数据刷新（AI 执行推进 `workspaceRefreshKey`）严禁重复触发 `scrollIntoView`，杜绝用户横向浏览时长代码被暴力拉回最左侧，且刷新期间必须保留用户已手动展开的代码折叠上下文；头部文件统计（`DiffStat`）必须按详情栏关闭按钮内居中图标的可见墨迹右缘（约 25px）做等幅内缩补偿（`mr-2.5`），确保 `−N` 墨迹绝对不越过右上角关闭按钮。

---

## 五、关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/components/workspace/ChangeDiffView.tsx` | 修改 | `loadedPathRef` 与 `autoScrolledPathRef` 双守卫防重复定位；`firstLoad` 门控保护展开状态；`DiffStat` 增加 `mr-2.5` 右边缘墨迹对齐补偿 |
| `docs/features/index.md` | 修改 | 顶部追加 2026-09-12 条目，更新最后更新时间与摘要 |
| `docs/features/00-changelog.md` | 修改 | 顶部追加 2026-09-12 平行变更记录条目 |
| `docs/features/04-features/04-162-mobile-workspace-diff-scroll-preserve-and-close-align.md` | 新增 | 本模块设计与实现文档 |
| `docs/features/04-features/README.md` | 修改 | 模块总表增补 4.162 条目并更新总数至 155 个 |
| `AGENTS.md` | 修改 | 增补第 97 条「移动端变更对比在途状态保持与关闭按钮视觉对齐契约（强制）」 |

---

## 六、验证记录

1. **类型检查**：
   在 mobile 工程目录下执行 TypeScript 类型检查：
   ```bash
   npx tsc --noEmit -p tsconfig.json
   ```
   输出 exit code 0，类型检查零错误。
2. **单元测试回归**：
   执行工作区文件列表与视图单元测试：
   ```bash
   npx vitest run --config vite.config.ts src/components/workspace/WorkspaceFilesSheet.test.tsx
   ```
   测试结果：3/3 测试用例全部 PASS。
3. **格式与规范自检**：
   执行 `git diff --check`，无任何空白字符、行尾换行或编码缺陷。
4. **场景真机验证**：
   - 场景 ①：打开任意有多行变更的文件 diff，向右横向滑动至行尾，等待或触发 AI 任务执行输出（`workspaceRefreshKey` 刷新），确认视口稳定保持在当前横向滚动位置，`scrollLeft` 不被重置回 0；
   - 场景 ②：在 diff 视图中手动点击未改动代码区展开上下文，等待刷新，确认已展开的上下文段完好保留、未被重置折叠；
   - 场景 ③：观察头部 `DiffStat` 的 `−N` 删除统计右侧与右上角 X 关闭按钮，确认垂直墨迹基准线贯通一致。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
