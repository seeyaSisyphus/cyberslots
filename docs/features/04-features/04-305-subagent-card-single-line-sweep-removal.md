# 4.305 子代理卡片（TaskCard）单行态无下方执行行时去除底边流光

> 对应源码：`mobile/src/components/TurnParts.tsx`、`src/renderer/src/components/MessageItem.tsx`、`mobile/src/components/TurnParts.taskCard.test.tsx`、`src/renderer/src/components/MessageItem.bgWait.test.tsx`、`AGENTS.md`（契约 300）

---

### 一、 用户诉求与设计根因分析

用户在手机端观察到后台子代理（Subagent）正在执行的卡片，附实拍截图提出排版与动效视觉反馈：
- **用户反馈**：“subagent如果是单行没有下面那个执行状态小行的时候，就不要底部边框的流光了吧，不好看。只有下面出现执行行，卡片分行时那里再出现流光？”
- **截图特征**：浅色模式下，会话流内并排呈现三个后台子代理卡片（标题分别为「审核协议与实现正确性」、「审核仓库契约与影响面」、「对抗性证伪诊断」，卡头包含 Bot 图标公转星轨与金色「后台」执行态微标）；卡片均未展开，且引擎尚未回传在途指令或无需执行进度行（`progressLine` 为空），卡片呈现紧凑单行矩形。然而，每张单行卡片的外框底部边框线上，均有一道 1px 亮黄色流光横线（`card-sweep`）在持续从左至右往复滑动。

**判据：功能设计遗漏与多端视觉体验规范收口（单行外边框扫光重影与分割线定位错位收口）**。

#### 1. 为什么此前会在单行卡片外底边出现流光？
1. **此前 `card-sweep` 定位设计的前提假设是“存在在途指令行”**：
   - 2026-09-26 在 [04-218](04-218-subagent-execution-process-transcript-and-zoom.md) 中为子代理卡片排查双线问题时，曾裁决卡头按钮挂 `card-sweep`（1px 往复金线）充当分割线，下方紧邻的在途进度行取消 `border-t`，通过进度行底衬色实现清晰分段；
   - 2026-09-28 在 [04-269](04-269-mobile-subagent-card-adaptive-layout-and-bubble-mask-fix.md) 中，为了使金线贯穿至最右侧放大按钮下方，将 `card-sweep` 从内层左侧 `<button>` 提升到了满宽父容器 `<div className={`flex items-stretch ${active ? 'card-sweep' : ''}`}>` 上；
   - 但当时的代码门禁仅判断了 `active`（即只要子代理在跑，就无条件挂载 `card-sweep`）。
2. **紧凑单行下卡头底边直接等同于卡片外框底边**：
   - 当引擎尚未回报实时指令（`progressLine` 为空），且卡片处于收起状态时，整张 TaskCard 内部只有卡头这一行元素；
   - 卡头底边在物理上直接压在卡片外框底边框上；
   - 外层容器本身已带有 `border border-accent/30`（移动端）或 `border-accent/35`（桌面端）的微金轮廓，平直流光横线直接在静态边框上叠加滑动，造成突兀的线条重影与“画歪了”的错位感；
   - 且平直的扫描线在滑动至左右下角的大圆角处时，被外层的 `overflow-hidden` 硬性截断，严重破坏圆角完整感与界面纯净留白。

#### 2. 设计决策：流光的真实语义是“内部分割线”而非“整卡底边装饰”
- **单行态（无 progressLine 且未展开）**：卡片是一个自包含的单行整体，执行态已由左侧 Bot 图标周边的金色天体引力公转星轨（`PlanetOrbit`）及微金边框完整承载，卡片底边**绝不挂载 `card-sweep`**，保持干净纯粹的圆角矩形；
- **分行态（下方出现执行行，或点击展开详情）**：卡头与下方内容（实时指令行或展开详情区）之间产生物理分行，卡头底边成为**内部分割线**，此时挂载 `card-sweep` 流光，实现高科技感的分区贯穿动效。

---

### 二、 核心落地细节

#### 1. 移动端动态流光门禁与同构分流（`mobile/src/components/TurnParts.tsx`）
提取 `hasBottomContent` 判断卡头下方是否真实存在分行内容：
- `!!progressLine`：存在在途实时指令小行（如 `✦ 分析协议...`）；
- `open && hasDetail`：卡片被用户点击展开，下方渲染详情区（任务书/过程流/用量/摘要等）。

仅当处于执行中（`active`）且存在下方内容（`hasBottomContent`）时，才挂载 `card-sweep`：

```tsx
// 底部流光（card-sweep）：仅在卡片分行（下方有在途执行行 progressLine，或已展开详情）时
// 充当卡头与下方内容的分割流动金线；单行紧凑态无下方行时不挂，避免底边框重叠重影。
const hasBottomContent = !!progressLine || (open && hasDetail);
const showSweep = active && hasBottomContent;

return (
  <div className={`overflow-hidden rounded-xl border transition-all duration-200 ${...}`}>
    {/* 头部行：整行按钮（点击展开/收起卡片）+ 右侧放大按钮并列（点击直接进入全屏大抽屉）。
        card-sweep 底缘流动金线仅在分行时挂在满宽父容器上，保证光效完整流动至最右侧（含放大按钮下方）。 */}
    <div className={`flex items-stretch ${showSweep ? 'card-sweep' : ''}`}>
      ...
    </div>
    ...
```

#### 2. 桌面端 TaskCard 100% 同构对齐（`src/renderer/src/components/MessageItem.tsx`）
桌面端 TaskCard 同步采用同一套判定逻辑与状态命名，彻底杜绝多端体验割裂：

```tsx
const progressLine = c?.progress?.line;
// 底部流光（card-sweep）：仅在卡片分行（下方有在途执行行 progressLine，或已展开详情）时
// 充当卡头与下方内容的分割流动金线；单行紧凑态无下方行时不挂，避免底边框重叠重影。
const hasBottomContent = !!progressLine || (open && hasDetail);
const showSweep = active && hasBottomContent;

return (
  <div className={`overflow-hidden rounded-lg border transition ${active ? 'border-accent/35' : 'border-line'}`}>
    <button
      onClick={() => hasDetail && setOpen(!open)}
      className={`flex w-full items-center gap-2 px-3 py-2 text-left ${showSweep ? 'card-sweep' : ''} ${hasDetail ? 'hover:bg-bg-hover' : 'cursor-default'}`}
    >
      ...
    </button>
```

---

### 三、 研发规范沉淀

在根目录 `AGENTS.md` 沉淀第 300 条强制契约：
- **子代理任务卡底边流光分行受控与单行去重影契约（强制）**：子代理卡片（`TaskCard`）在运行态（`active`）下的底缘 1px 往复扫描线（`card-sweep`）本质是卡头与下方内容的分割流动金线；仅在卡片存在下方分行内容（出现 `progressLine` 执行状态小行，或点击展开详情 `open && hasDetail`）时方可渲染，严禁在紧凑单行无下级行时在卡片外框底边悬挂 `card-sweep` 导致同位重影与圆角生硬截断；双端（桌面端 `MessageItem.tsx` 与移动端 `TurnParts.tsx`）必须保持 100% 同构门禁 `showSweep = active && (!!progressLine || (open && hasDetail))`。

---

### 四、 自动化测试与工程验证

1. **移动端单测覆盖（`mobile/src/components/TurnParts.taskCard.test.tsx`）**：
   - 新增「单行无执行行且未展开时不渲染底边流光 card-sweep，仅在有执行行或展开分行时显示」专项测试；
   - 验证无 `progress.line` 且未展开时，断言 `.card-sweep` 为 `null`；
   - 触发头部点击展开后，断言出现 `.card-sweep`；再次点击折叠收起，断言 `.card-sweep` 消失；
   - 存在 `progress.line` 时，断言 `.card-sweep` 正常渲染。
2. **桌面端单测覆盖（`src/renderer/src/components/MessageItem.bgWait.test.tsx`）**：
   - 桌面端同构新增单行无流光、展开有流光、折叠撤销流光、存在 progressLine 时有流光的断言用例。
3. **契约 203 可失败性变异自检**：
   - 临时将双端 `showSweep` 篡改回原先的无条件 `active`，测试精准捕捉并在第 1 步断言处红灯拦截（`expected <div/button ...card-sweep> to be null`）；
   - 恢复逻辑后双端全部套件顺利全绿转正。
4. **编译与改动面检查**：
   - `npm run typecheck`（Node + Web + Mobile + 四道静态 AST 守卫）零错误通过；
   - `npm run scope:check` 零越界全量通过。
