# 4.158 移动端会话列表树形血统导轨架构重构 · 彻底解决间隙断裂与变色 · 16px 大圆角与主卡左缘共线贯通 · 折叠态金色品牌高亮与去悬空孤立线

> 状态：✅ 已上线 · 2026-09-12
> 涉及端：移动端（`mobile/src/components/sessionTree.tsx` / `mobile/src/components/SessionCard.tsx` / `mobile/src/pages/HomePage.tsx`）
> 影响范围：移动端首页会话列表（`HomePage`）、会话树形血统导轨（`BranchRail`）、父子分支折叠与展开状态机、卡片标题排版
> 对应单测：`mobile/src/components/SessionCard.branch.test.tsx`、`mobile/src/components/sessionTree.test.ts`、`mobile/src/components/SessionCard.swipe.test.tsx`

---

## 1. 背景与用户反馈

移动端会话列表支持按 `parentId` 编排为树形拓扑结构，展示由主会话 Fork 或切引擎派生的子分支。在前期实现与用户实际使用过程中，用户针对分支连线、折叠交互及视觉排版提出了多项明确体验问题与痛点反馈（含实拍截图）：

1. **右上角冗余血统徽标杂乱**：
   - 早期为了标示切引擎派生关系，在子会话卡片标题右侧渲染了「引擎 A ⇄ 引擎 B」的接续徽标；
   - 用户反馈子会话卡片左侧头像已有其生效引擎的完整官方图标，标题右侧再显示一个双向箭头徽标不仅信息重复，且挤占了窄屏下本来就紧张的标题空间，使正文过早出现省略号截断。
2. **左侧分支引线“中间断裂且颜色有变化”**：
   - 用户在多张分支卡片连续排列时指出，左侧的灰色竖向引线在卡片与卡片之间的 8px 间隙处出现断节；
   - 且间隙处的线条颜色明显比卡片内部的线条颜色深，整条引线呈现出深浅交替、一节节断开的“斑马条”破碎感。
3. **主对话与分支线未对齐，缩进偏大致使子卡片偏窄**：
   - 旧版引线主轴位置靠右（$x = 10\text{px} \sim 26\text{px}$），未能与父卡片的左侧外边框共线贯通；
   - 导致子分支需要施加过大的内边距缩进（22px 以上），子卡片横向可用宽度被大幅挤压，右侧标题与元数据拥挤。
4. **转角圆角弧度生硬脱节**：
   - 用户明确要求：**「分支线转角的圆角弧度要符合本项目的整体圆角」**；
   - 此前转角使用 8px 小圆角，直角感过重，与全工程统一的卡片 `rounded-2xl`（16px）及 `rounded-[20px]` 大圆角视觉语言脱节。
5. **子分支折叠后主对话缺乏视觉高亮反馈**：
   - 用户提问：**「子分支折叠起来后，主对话那个折叠图标怎么高亮下呢」**；
   - 子分支收拢后，主对话标题旁的折叠计数角标若仍保持普通的灰色弱化样式，用户在快速扫视列表时极易忽略“当前主对话下方收录了多条历史分支”。
6. **多级分支左侧出现孤立悬空的贯穿竖线（附图实测）**：
   - 用户在包含多级子分支（`depth >= 2`）的会话列表中实测并附图指出：**「这种多级的，左侧那个孤立的竖线有必要吗？」**；
   - 经核查，最左侧贯穿轴线在二级分支后方已无同级兄弟时，仍向下一路悬空延伸，直接刺入下方毫无血统关联的根会话顶部，形成突兀的孤立断头悬空线。
7. **分支导轨线条颜色偏深抢眼**：
   - 用户提请：**「分支线尽量淡化颜色」**；
   - 22% 墨色的导轨线在白底卡片流中过于具象，需要进一步向背景沉退。

经研判，上述一系列交互与视觉问题属于**移动端会话列表树形血统导轨功能设计遗漏与视觉规范收口**。

---

## 2. 根因分析与架构重构

### ① 间隙断裂与斑马条变色的技术根因
- **边界裁切（Clipping）**：`SessionCard` 最外层封装了手势滑动与展开容器 `.collapsible`，其 CSS 样式规则 `.collapsible > div` 声明了硬性的 **`overflow: hidden`**。此前引线组件 `BranchRail` 被放置在卡片内部（`rootRef` 内），当引线试图通过 `-top-2`（-8px）向上跨越卡片间隙连接上一张卡片时，被宿主的 `overflow: hidden` **硬生生截断**；
- **半透明颜色叠加**：此前为了弥补断开，让上一张卡片在 `bottom: -8px` 向下延展，下一张卡片又在 `top: -8px` 向上延展，两者在卡片外间隙区域物理重叠；半透明墨色在重叠区域叠加为约双倍浓度，造成“卡片内 22% 浅灰、间隙处 39% 深灰”的斑马条纹与断开错觉。

### ② 架构收口方案：移至外层无缝导轨架构
彻底废弃“在卡片内部绘制外延线条”的错误做法，将 `BranchRail` 提升至 `HomePage.tsx` 的行级包装容器（`SessionListRows` 的每行 wrapper，在 `overflow: hidden` 之外）持有：
- 引线从上一个卡片的底边（`top: -8px`）无缝垂直垂下；
- 到本卡片底部（`bottom: 0`）精准截断，下一个卡片行容器以 `top: -8px` 零重叠接力；
- 彻底根除边界裁剪与双重重叠，整条导轨在深浅模式下色彩浓度 100% 恒定一致。

---

## 3. 核心改动与落地细节

### ① 外层无缝导轨容器与最大宽度保全（`mobile/src/pages/HomePage.tsx`）
在 `HomePage.tsx` 的 `SessionListRows` 渲染逻辑中，将 `BranchRail` 移出卡片内层，挂载于外层 wrapper：
```tsx
{visibleRows.map((r) => (
  <div
    key={r.session.id}
    className={`relative ${r.depth === 1 ? 'pl-[18px]' : r.depth >= 2 ? 'pl-[34px]' : ''}`}
  >
    {r.depth > 0 && <BranchRail depth={r.depth} isLastChild={r.isLastChild} />}
    <SessionCard
      session={r.session}
      depth={r.depth}
      isBranch={r.isBranch}
      isLastChild={r.isLastChild}
      parentEngine={r.parentEngine}
      hasChildren={r.hasChildren}
      childrenCollapsed={r.childrenCollapsed}
      childrenCount={r.childrenCount}
      onToggleChildren={r.onToggleChildren}
      onOpen={() => onSelectSession(r.session.id)}
    />
  </div>
))}
```
- 主干线绝对锚定在 `left: 1px`，与主对话（父卡片）的左侧边框绝对共线贯通；
- 留白宽度由原先过于保守的 22px 紧凑收敛至 **`pl-[18px]`**（二级分支 `pl-[34px]`）；
- **子卡片横向可用宽度净增 8px 以上**，右侧标题与工作区路径展示舒展自然，杜绝早熟截断。

### ② 升级 16px 大圆角设计规范（`mobile/src/components/sessionTree.tsx`）
拐弯处废止 8px 生硬直角弯折，全面对齐本项目卡片 `rounded-2xl`（16px）与 `rounded-[20px]` 的流线大圆角哲学：
```tsx
// 平滑拐角：采用符合本项目统一规范的 16px 圆角弧度 (rounded-bl-[16px])，优雅接入子卡片头像中心线
<span
  className="absolute rounded-bl-[16px]"
  style={{
    left: trunkLeft,
    top: 20,
    width: isDepth2 ? 16 : 17,
    height: 16,
    borderLeft: `1.5px solid ${lineColor}`,
    borderBottom: `1.5px solid ${lineColor}`,
  }}
/>
```
- 导轨在 $y = 20\text{px}$ 处起弯，以 16px 的饱满舒展半径向右平缓弯折，在 $y = 36\text{px}$ 处水平接入子卡片 32px 头像垂直中心线，圆润度与卡片边角浑然一体。

### ③ 移除孤立多级贯穿轴线，消除悬空断头线（`mobile/src/components/sessionTree.tsx`）
- 移动端会话列表采用轻量卡片流心智，用户认知只需要明确「我由谁直接派生」；
- 彻底删除了 `depth >= 2` 时在最左侧（`left: 1px`）硬编码的贯穿轴逻辑；
- 二级分支（`depth = 2`）的竖向主干直接对齐其直接父级（一级分支卡片，`trunkLeft = 18px`），仅在父子卡片间建立 L 形弧线；
- 最左侧边缘（$x = 1\text{px}$）在没有直系同级兄弟时保持绝对干净留白，绝不再发生扎入无关会话顶部的悬空断头线问题。

### ④ 导轨颜色微淡化至 11% 极弱墨色（`mobile/src/components/sessionTree.tsx`）
对齐全应用极简轻量通透滚动条与次级分隔线规范，线条颜色由 22% 降至 **11%**：
```tsx
// 遵循极简轻量通透规范：导轨采用 11% 极淡低不透明度微弱墨色，视线扫过时自然退居背景
const lineColor = 'color-mix(in srgb, var(--ink) 11%, transparent)';
```
- 在浅色模式与深色模式下均呈现为如毛细血管般极轻柔的辅助基准线，扫视列表时退居背景，凝视会话时关系一清二楚。

### ⑤ 子分支折叠态主对话折叠图标金色品牌高亮（`mobile/src/components/SessionCard.tsx`）
在 `SessionCard.tsx` 的子分支折叠指示角标中接入状态机分流与高亮反馈：
```tsx
<span
  role="button"
  tabIndex={0}
  onClick={(e) => {
    e.stopPropagation();
    onToggleChildren?.();
  }}
  className={`inline-flex shrink-0 items-center gap-0.5 self-center rounded-full px-1.5 py-0.5 text-[9.5px] leading-none font-mono cursor-pointer select-none transition-all duration-150 active:scale-95 ${
    childrenCollapsed ? 'font-medium' : ''
  }`}
  style={
    childrenCollapsed
      ? {
          background: 'var(--accent-soft)',
          color: 'var(--accent)',
          boxShadow: '0 0 0 1px color-mix(in srgb, var(--accent) 30%, transparent)',
        }
      : {
          background: 'var(--bg-hover)',
          color: 'var(--ink-faint)',
        }
  }
  title={childrenCollapsed ? '展开分支' : '折叠分支'}
  aria-label={childrenCollapsed ? '展开分支' : '折叠分支'}
>
  <span
    className="inline-block transition-transform duration-150"
    style={{ transform: childrenCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
  >
    ‹
  </span>
  <span className="tabular-nums">⑂ {childrenCount}</span>
</span>
```
- **展开态（默认态）**：子卡片已在下方平铺展开，角标保持中性低调灰（`var(--bg-hover)`, `var(--ink-faint)`），箭头向下旋转 90°；
- **折叠态（品牌金高亮）**：子卡片隐藏后，角标自动激活金色 Accent 品牌高亮：
  - `background: var(--accent-soft)` 柔金通透底衬；
  - `color: var(--accent)` 亮金字符与 `⑂ N` 图标；
  - `boxShadow: 0 0 0 1px color-mix(...)` 细致微光金环；
  - 字重提升为 `font-medium`，箭头向右；点按带 `active:scale-95` 弹性缩放微动效。

### ⑥ 彻底移除右上角冗余接续徽标（`mobile/src/components/SessionCard.tsx`）
- 彻底清理原先的 `isEngineSwitch`「引擎 A ⇄ 引擎 B」胶囊渲染逻辑；
- 子分支卡片左侧头像统一以 32px（`h-8 w-8`）展示其自身的生效引擎图标，标题行专注展示会话名称与折叠状态，排版清晰纯净。


### ⑦ 多级子树祖先穿透与断线根治（2026-09-17，功能设计遗漏收口）
用户在实机使用移动端时截图标注反馈核心痛点：「手机端这个线断开了」——当会话树出现多级结构（根会话 → 一级子分支 A → 二级孙分支 A1 → 一级子分支 B）时，二级孙分支 A1 此前仅在 `left: 18px` 绘制接入线，但在最左侧（`left: 1px` 一级主轴线）完全空白；导致一级子分支 A 垂到底部的下延线在经过 A1 时被整整截断一张卡片的高度，随后在子分支 B 处又凭空冒出，形成严重断裂与悬空。

**根因分析与收口落地**：
1. **`hasAncestorSibling` 动态推导算法（`computeMobileRailProps`）**：
   - 沿当前可见行序列判断：当当前行深度 `depth >= 2` 时，向后探测直到跳出当前根树（遇到 `depth < 1`），若其后仍存在存活的 `depth === 1` 同级兄弟（如上述子分支 B），则标记 `hasAncestorSibling = true`；
   - 同时动态推导 `isLastChild`，根据当前所属父级范围内后续是否仍有同级可见兄弟决定下延线是否收口。
2. **`BranchRail` / `BranchRailWrapper` 祖先穿透直垂线**：
   - 当 `depth >= 2 && hasAncestorSibling` 时，在 `left: 1px` 处自顶至底（`top: 0` 至 `bottom: 0`，配合 `-top-2` 跨越 8px 卡片间隙）无缝贯穿一条 1.5px 极细微墨色直垂线；
   - 使上级子分支 A 的下延线经 A1 无损传导至子分支 B，彻底消除截断；当后方无一级兄弟时保持干净留白，绝不产生悬空断头线。
3. **全端接入**：
   - `HomePage.tsx` 会话列表与 `SessionPickerSheet.tsx` 定时任务会话选择抽屉统一接入 `computeMobileRailProps`，实现多级复杂嵌套下导轨绝对连续闭环。
4. **测试验证**：
   - `mobile/src/components/sessionTree.rail.test.tsx` 新增穿透线渲染与算法单测，覆盖实测截图 5 项会话拓扑结构，断言 `hasAncestorSibling = true` 且全量测试 12/12 PASS。
---

## 4. 研发与设计契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 84 条沉淀设计契约：
- **移动端会话列表树形血统导轨与折叠高亮契约（强制）**：移动端会话列表（`sessionTree.tsx` / `HomePage.tsx`）分支导轨（`BranchRail`）必须外置于卡片行的父级容器（脱离 `.collapsible` 的 `overflow:hidden` 裁剪范围），从上一卡片底边（`top: -8px`）无缝垂直延伸至本卡底边（`bottom: 0`），杜绝间隙断裂与双重半透明叠加变色；主干线严格锚定在 `left: 1px` 与主对话卡片左边缘共线贯通，拐弯严格采用符合卡片大圆角规范的 16px 弧度（`rounded-bl-[16px]`），导轨色彩恒定收敛为 11% 极淡微墨色（`color-mix(in srgb, var(--ink) 11%, transparent)`）；多级分支（`depth >= 2`）仅连接直接父级（`left: 18px`），最左侧严禁绘制孤立悬空的贯穿断头线；父会话折叠子分支后，折叠图标必须自动激活金色品牌 Accent 高亮（`var(--accent-soft)` 柔金底、`var(--accent)` 文字与 1px 金环轮廓），展开态保持低调中性灰，提升可感知性。

---

## 5. 自动化测试与全量验证

### ① 单元测试套件覆盖
- `mobile/src/components/SessionCard.branch.test.tsx`：
  - 验证根会话（`depth = 0`）渲染标准大头像（`h-10 w-10`）；
  - 验证分支会话（`depth = 1`）包装器包含 `pl-[18px]`、微缩头像（`h-8 w-8`）、对齐左边与 16px 圆角的 `BranchRail`；
  - 验证标题行绝不渲染冗余的「⇄」切换徽标；
  - 验证父会话展示子分支计数并支持点按触发折叠/展开回调；
  - 验证子分支折叠时父会话角标切换为金色 accent 状态（含 `var(--accent)` 与 `var(--accent-soft)` 断言）；
- `mobile/src/components/sessionTree.test.ts`：
  - 验证沿 `parentId` 追溯存活祖先、环路防御与最大深度 `depth <= 2` 硬性封顶；
  - 验证同级兄弟节点稳定保持原有排序权重；
  - 验证折叠分支过滤算法（`filterCollapsedBranches`）；
- `mobile/src/components/SessionCard.swipe.test.tsx`：
  - 验证左滑两段式防误触归档手势在分支卡片上的稳定性与手势隔离。

### ② 测试与编译结果
- **单元测试**：运行 `npm test mobile/src/components/SessionCard.branch.test.tsx mobile/src/components/SessionCard.swipe.test.tsx mobile/src/components/sessionTree.test.ts mobile/src/pages/HomePage.tab.test.tsx`，4 个测试套件 14 个测试用例全部 **100% PASS**；
- **类型检查**：
  - `npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过；
  - 根目录 `npm run typecheck`（Node + Web 双配置 + AST 静态 hooks-guard 扫描）零错误通过。

---

> **后续演进**：关于中间层会话被归档后子会话层级塌陷的根治与全量宇宙装配，详见 [4.235 移动端归档中间层会话树层级塌陷根治 · 会话全量宇宙装配与归档投影乐观对齐](04-235-mobile-session-tree-archive-universe-and-hierarchy-parity.md)。
