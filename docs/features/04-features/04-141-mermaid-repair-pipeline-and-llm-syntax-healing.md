# 4.141 跨端 Mermaid 语法自动修复容错管线与特殊符号自愈体系（原始源码优先 · 多规则逐级自愈 · 沙盒二次校验 · 嵌套方括号与特殊形状保护 · 回归语料固化 · 双端放大查看与透明底注入 · gantt 甘特图分行任务定义与中文标点归一）

## 一、 用户诉求与设计背景

在桌面端与移动端日常使用中，用户频繁借助大语言模型（LLM）生成架构设计图、时序图、系统流转图与技术方案状态机。然而在多个真实会话（如「设计理念分析」与「右键菜单集成方案」）中，用户反复遇到 Mermaid 图表无法渲染、直接报错回退为源码文本的情况。

### 1. 真实故障案例分析

经过对会话历史中失败图表语料的逆向分析，LLM 输出的 Mermaid 代码普遍存在以下几类高频畸形语法，严重违背 Mermaid v11 严格的词法与语法解析器规则：

1. **方括号节点文本内嵌未转义英文括号**：
   - 模型输出：`WorkingTree[主目录文件变动 (Working Copy)]`、`GitCommit[生成原子提交 (Atomic Commit)]`；
   - 故障根因：Mermaid 解析器将方括号内部的 `(` 误判为圆角矩形或圆圈节点语法的开始符，导致词法状态错乱中断解析；
2. **方括号节点文本内嵌套内层中括号与提示标签**：
   - 模型输出：`F[直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])]`；
   - 故障根因：传统简单正则替换（如 `\[(.*?)\]`）在遇到内层第一个 `]` 时便过早截断收口，导致输出生成畸形的 `F["... · [新建对话"])]`，语法彻底崩塌；
3. **子图（Subgraph）标题未加引号且包含空格、冒号与括号**：
   - 模型输出：`subgraph 模式 A: 单子应用局部隔离 (80% 任务)` 或 `subgraph Level 1: 一级界面`；
   - 故障根因：未加双引号的子图标题若包含冒号或空格，解析器无法区分子图标识符与标题文本，直接抛出 `Expecting 'SEMI', 'NEWLINE', 'EOF'` 语法错误；
4. **子图标题被模型当成节点 ID 直接在后续边中引用**：
   - 模型输出：定义了 `subgraph Level 1: 一级界面` 之后，后续连接关系直接写 `DS --> Level 1`；
   - 故障根因：Mermaid 子图若无显式安全 ID，其含空格的标题在后续作为边端点引用时必然触发语法解析失败。

### 2. 传统被动打补丁模式的局限与用户诉求

在早期修复中，开发曾零散尝试在组件内临时补充正则替换。用户对此针锋相对地提出质疑并指出核心痛点：「**mermaid没有行业踩坑最佳实践吗？就只能遇见一处改一处？太被动了**」。

事实表明：
- 依靠组件内部散落的 `replace` 属于典型的“头痛医头、脚痛医脚”；
- 缺乏规范校验的正则替换极易误伤合法语法（如 Mermaid 原生形状 `A[[子程序]]`、`B[(数据库)]`、`C([圆角])` 等）；
- 一旦修复逻辑替换出依然非法的代码直接送入 `mermaid.render()`，会导致 DOM 中抛出严重红字异常。

必须从系统设计高度，建立一套**标准化、工业级、可扩展的容错自愈管线**。

---

## 二、 黄金判据：功能设计遗漏 vs 纯代码 bug

- **判据结论**：**属于功能设计遗漏与健壮性体系补齐（要写进功能文档）**。
- **分析推导**：
  早期系统仅按「输入即合法 Mermaid 代码」规划，直接调用 `mermaid.parse()` 与 `mermaid.render()`。然而大语言模型作为非确定性文本生成器，其语法规范性天然存在长尾抖动。系统在设计之初**完全遗漏了大模型环境下的容错预解析管线、候选自愈机制与沙盒校验契约**。
  本次改造彻底重构了双端 Mermaid 解析流程，确立了「原始优先 → 候选自愈 → 沙盒验真 → 降级兜底」的完整生命周期，属于核心渲染能力的体系化增强。

---

## 三、 架构与核心设计原则

管线模块集中抽象为 `mermaidRepair.ts`（桌面端与移动端同构共享），严格恪守五大工业级设计原则：

```mermaid
graph TD
    A[原始 Mermaid 源码] --> B{mermaid.parse 原图校验}
    B -->|合法通过| C[原样交付渲染 engine.render]
    B -->|解析报错| D[启动 mermaidRepair 修复管线]
    
    D --> E[生成去重候选集 Candidates]
    E --> E1[候选 1: 方括号文本安全补引号 quoteSquareNodeLabels]
    E --> E2[候选 2: 子图标题标准化与边引用改写 normalizeSubgraphs]
    E --> E3[候选 3: 甘特图归一化 normalizeGantt]
    E --> E4[候选 4: 规则叠加自愈]
    
    E1 --> F{候选 1 是否通过 parse?}
    F -->|通过| G[采纳候选 1 并送审渲染]
    F -->|失败| H{候选 2 是否通过 parse?}
    H -->|通过| I[采纳候选 2 并送审渲染]
    H -->|失败| J{候选 3 及叠加候选是否通过 parse?}
    J -->|通过| K[采纳该候选并送审渲染]
    J -->|全部失败| L[安全降级: 回退展示源码代码块 + 一键复制]
```

### 1. 原始源码永远优先（Original First）
任何情况下均优先对用户的原始代码执行 `mermaid.parse(code)`。如果原始源码本身合法，绝不执行任何正则扫描或代码改写，保证 100% 零侵入、零性能损耗、零误伤风险。

### 2. 故障驱动候选生成（Failure-Driven Candidates）
只有当原图解析报错抛出异常后，修复管线才被唤醒。管线针对 LLM 高频语法缺陷生成最小化、确定性的候选集合。

### 3. 沙盒二次严格校验（Strict Sandbox Re-Parse）
**绝对红线**：任何修复候选在交付渲染器 `mermaid.render()` 之前，**必须在内存中再次通过 `mermaid.parse()` 严格校验**！
- 校验通过：证明改写后的代码符合 Mermaid 词法/语法规则，正式采纳；
- 校验失败：立即丢弃该候选，尝试下一个候选；
- 彻底避免“自以为修好、实则 render 报错红屏”的二次缺陷。

### 4. 兜底优雅降级（Graceful Fallback）
若候选集中的全部修复规则均无法自愈，组件捕获失败状态，优雅回退渲染为带语法高亮与边框的普通代码块（`<pre><code>`），并常驻展示「复制源码」按钮与语言标签，严禁白屏或抛出未捕获异常。

### 5. 双端同构与语料回归库（Parity & Corpus）
移动端与桌面端采用完全同构的修复实现。所有历史上出现过的畸形语法真实会话样本，全部收录固化为 Vitest 回归测试用例。后续若发现新型 LLM 语法变种，只需在修复管线中追加独立规则与测试样本，杜绝在 UI 组件内临时写补丁。

---

## 四、 核心自愈场景与规则实现细节

### 1. 方括号节点文本安全补引号与特殊形状保护（`quoteSquareNodeLabels`）

针对方括号节点文本内包含 `()`、`<br/>`、`|`、`:` 等危险符号的场景自动补充外层双引号。

- **特殊形状放行保护**：
  Mermaid 拥有丰富的节点形状语法：
  - 双中括号子程序：`A[[Subroutine]]`
  - 圆柱体数据库：`B[(Database)]`
  - 菱形判断：`C{Decision}`
  - 不对称标志旗：`D>Flag]`
  - 平行四边形：`E[/Parallelogram/]`
  
  实现通过 `isSpecialShapeStart` 探测 `[` 后续首字符，凡属于特殊形状语法的括号一律保持原样，绝不误加引号。

- **嵌套方括号跨越识别（Lookahead EOL / Edge）**：
  为彻底解决 `F[文本 · [新建对话]]` 内部中括号过早闭合问题，算法改写了收口匹配规则：
  - 遇到 `]` 时，向前探查后续字符；
  - 仅当 `]` 紧随边语法连接符（`-->`、`---`、`--`、`==>`、`-.->`）或行尾空格/换行符时，才判定为节点定义的真正闭合点；
  - 节点内部文本中存在的 `\` 与 `"` 进行自动转义（`replace(/"/g, '\\"')`），完整自愈为：
    ```mermaid
    F["直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])"]
    ```

### 2. 不安全 Subgraph 标题标准化与边引用改写（`normalizeSubgraphs`）

针对模型生成的畸形子图：
```mermaid
subgraph Level 1: 一级界面
  HP["首页"]
end
DS --> Level 1
```

- **显式 ID 生成**：
  为不带安全 ID 的子图按行号生成确定性的安全标识符 `mmd_sg_${index}`，并将原标题完整保留为引号标题：
  `subgraph mmd_sg_3["Level 1: 一级界面"]`；
- **跨结构边引用关系改写**：
  在提取不安全子图标题后，管线遍历全图后续代码，通过动态正则将所有以该原标题作为端点的连线（`DS --> Level 1`）同步改写为对新 ID 的引用（`DS --> mmd_sg_3`），实现子图与连接拓扑的闭环自愈。

---

## 五、 双端组件接入与渲染时序

### 1. 桌面端（`src/renderer/src/components/MdMermaid.tsx`）
```tsx
const parsed = await findParseableMermaidSource(mermaid, code);
if (!parsed) {
  if (!cancelled) setFailed(true);
  return;
}
const { svg: out } = await mermaid.render(id, parsed.source);
if (!cancelled) setSvg(out);
```
在图表通过自愈成功出图后，支持高分辨率 PNG 导出（2x 离屏 Canvas 光栅化）与 SVG 矢量图导出。

### 2. 移动端（`mobile/src/components/MdMermaid.tsx`）
移动端全面接入 `findParseableMermaidSource`，并协同移动端滚动流守卫：
- 在异步解析与渲染前通过 `captureShift()` 捕获滚动容器的视口贴底状态与相对位置；
- 在自愈后的 SVG 挂载到 DOM 时，通过 `useLayoutEffect` 精准补偿尺寸跳变，彻底消除图表异步渲染导致的会话流向上跳拽抖动。

---

## 六、 研发与设计规范沉淀（AGENTS.md）

本次重构在项目根目录 `AGENTS.md` 沉淀第 68 条强制规范：

> **68. 双端 Mermaid 语法容错自愈与沙盒校验契约（强制）**：双端 Markdown 中的 Mermaid 图表渲染（`MdMermaid`，流程图 / 甘特图等）必须接入 `mermaidRepair` 统一容错管线，坚持「原始源码优先」原则（原图合法绝不篡改）；初次 `mermaid.parse` 失败后由管线按序生成修复候选（方括号节点文本安全补引号并放行嵌套中括号与特殊形状、带空格/冒号/括号的 `subgraph` 标题分配安全显式 ID 并同步改写后续边引用、`gantt` 甘特图的任务名与 `:日期, 时长` 分行合并 + 中文逗号 / `dateFormat` 空格归一（仅 `gantt` 图生效、其它图恒等）、规则叠加）；所有修复候选必须在沙盒中再次经 `mermaid.parse` 校验通过方可送入渲染引擎，严禁向 `mermaid.render` 灌入未经校验的源码；全量候选校验失败后安全回退展示 `<pre><code>` 源码并保留一键复制，严禁在渲染组件内部散落硬编码正则临时补丁。

> 2026-10-20 修订：适用范围由「流程图渲染」放宽为「Mermaid 图表渲染（流程图 / 甘特图等）」，候选枚举补入 gantt 归一化（详见本文第九节）。

---

## 七、 验证结果

1. **真实会话故障语料 100% 修复还原**：
   - 提取「设计理念分析」会话中全部 10 个失败 Mermaid 代码块，自愈管线 10/10 项全部修复成功并通过 `mermaid.parse`；
   - 提取「右键菜单集成方案」会话中嵌套 `[新建对话]` 的流程图，自愈管线成功解析并生成 SVG。
2. **单元测试与回归语料**：
   - `mobile/src/components/mermaidRepair.test.ts`（覆盖合法直通、方括号未引英文括号、嵌套方括号、非法 subgraph 标题、subgraph 边引用改写、全失败降级等 7 项核心用例全部通过）；
   - `mobile/src/components/MdMermaid.test.tsx`（覆盖组件挂载、自愈重试、主题切换与降级容灾等全部用例通过）。
3. **类型检查与双端生产构建**：
   - 移动端类型检查：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误；
   - 桌面端生产构建：`npm run build` 耗时 14.27s 顺利产出静态资源；
   - 移动端生产构建：`npm run build:mobile` 耗时 14.45s 顺利构建通过。

---

## 八、 双端「放大查看」—— 图片灯箱复用与透明底注入（2026-10-15 追加）

### 1. 用户诉求与判据结论

用户提请：「双端 mermaid 图需要支持点击按钮后弹窗里可以缩放查看，不然有时候看不清小图的内容」。此前渲染卡只规划了「出图 + 导出 PNG/SVG」两条通道，没有「看不清时放大细看」的查看通道（小图在消息流里受列宽/屏宽限制，节点文字常常糊成一团），**属新增功能（图表查看链路补齐）**。

### 2. 落地实现（不新造弹窗，复用双端既有图片灯箱）

- **入口**：双端 `MdMermaid` 卡片头部新增「放大查看」图标钮（`Maximize2`，位于导出钮之前，仅 `svg` 就绪时出现；桌面挂 `Tip` + `aria-label`，移动端 `stopPropagation` + `haptics.impact('light')`），点击把当前 SVG 注入双端既有图片灯箱 `Lightbox`（桌面 `src/renderer/src/components/attachments.tsx`，移动 `mobile/src/components/Lightbox.tsx`），**缩放/平移/关闭/返回键体系零重写**：
  - 桌面：滚轮以光标为锚缩放（20%~800%，`ZOOM_MIN/ZOOM_MAX`）、拖拽平移、双击/HUD「重置」复位、Esc/点遮罩/右上同心圆钮关闭；
  - 移动：全屏灯箱，双指捏合 1x~4x、双击 2.5x/还原、放大态单指平移、系统返回键/轻点/✕ 关闭、打开自动收软键盘（契约 55）。
- **透明底注入（关键坑）**：mermaid 输出 SVG 无背景矩形，而移动端灯箱是黑色遮罩 —— 浅色主题的深色字会直接不可读。故进灯箱前必须先注入一块与卡片同源的底色矩形（`--bg-panel` 当帧计算值，`<rect>` 紧跟开标签垫在所有图形之下）再整体 `encodeURIComponent` 作 data URL。
- **共享收口（契约 202）**：`standaloneSvg`（viewBox 显式定尺寸、剥除响应式 `width`/`style`）原为双端各抄一份，现下沉 `src/shared/mermaidSvg.ts` 唯一真源，新增 `mermaidLightboxDataUrl(svg, bgColor)` 承载底色注入；双端 `MdMermaid` 的 PNG 导出与放大查看共用该真源（本地副本同次删除，全仓已无第二份定义）。
- **i18n**：新增 `mermaidZoomOpen`（放大查看 / Enlarge），桌面 zh+en、移动 types+zh+en 四处齐备（契约 206）。

### 3. 研发规范沉淀 —— 契约 409

`docs/agents/ui.md` 新增第 409 条「双端 Mermaid 图放大查看复用灯箱与透明底注入契约（强制）」：放大查看必须复用既有图片灯箱、严禁另造缩放弹窗；透明底 SVG 进灯箱前必须经 `@shared/mermaidSvg.mermaidLightboxDataUrl` 注入当前主题 `--bg-panel` 底色，独立尺寸归一化与导出/灯箱共用唯一真源。

### 4. 验证与待实测

- 新增 `src/shared/mermaidSvg.test.ts`（6 例：viewBox 归一化/兜底/取整 + 底色注入/防注入/空值兜底）、`src/renderer/src/components/MdMermaid.test.tsx`（3 例：放大钮出现与灯箱打开含底色注入 / 关闭收起 / 失败态无按钮）、`mobile/src/components/MdMermaid.test.tsx` 追加 1 例（放大钮 → 灯箱 → ✕ 关闭）；连同周边 10 个测试文件 **204 例全绿**；
- **契约 203 能红自检**三处：拔掉底色注入 ⇒ 3 文件 5 条红；藏掉桌面 / 移动放大按钮 ⇒ 各自用例红，还原即绿；
- `npm run typecheck`（node / web / mobile + hooks-guard / check-reuse / ui-guard / agents-md / notes-guard）全链通过；`scope:check` 本任务 10 文件零越界；
- **待用户实测**：① 桌面端点「放大查看」→ 滚轮缩放/拖拽/双击复位，Esc 关闭；② 手机端点「放大查看」→ 双指捏合、双击 2.5x/还原、放大态单指拖动，返回键只关弹层；③ 深浅主题下灯箱内图表底色均可读。

---

## 九、gantt 甘特图归一化 —— 分行任务定义 / 中文逗号 / dateFormat 空格（2026-10-20 追加）

### 1. 用户诉求与判据结论

用户附手机端截图反馈「这个对话的 mermaid 无法解析」：一张甘特图整块回退为源码，卡头显示「mermaid 语法无法解析，先按源码展示」。核对截图源码，同一条图里有三类畸形：

- `dateFormat  YYYY-MM-DD`（指令后**双空格**，mermaid 只认单空格）；
- 任务名与日期定义**分行**书写（`Scope guard 初始化` 一行、`:2026-10-20，2d` 下一行），而 mermaid 要求 `任务名 :日期, 时长` 在同一行；
- 任务定义用全角逗号 `，`。

判据：契约 68 的候选枚举只覆盖流程图的两类畸形（方括号节点文本、`subgraph` 标题），`gantt` 图从未纳入管线 —— **属功能设计遗漏（修复管线按流程图语法规划、未覆盖其它图类型）**，本次补齐。

### 2. 规则实现（`normalizeGantt`，`src/shared/mermaidRepair.ts`）

- **图类型闸门**：仅当源码存在独立 `gantt` 行（`/^\s*gantt\s*$/m`）时生效；flowchart / sequence / class 等其它图恒等返回，不产生多余候选（否则会把恒等结果塞进候选集，改变既有候选顺序与 golden 基线）。
- **三类归一化**：
  1. `dateFormat` 行后的空白折叠为单空格；
  2. `:日期…` 任务定义行把全角逗号 `，` 归一为 `,`；
  3. **任务名与日期分行合并**：当前行非日期行 / 非 `section` / 非空行，且下一行匹配 `^\s*:\s*YYYY-MM-DD` 时，合并为 `任务名 :日期, 时长`。任务名**允许含冒号**（如 `Week 1: Lifecycle Manager`），不能按「有冒号即日期行」切分。
- **候选集**：`buildMermaidRepairCandidates` 增加 gantt 归一化候选及其与节点引号 / subgraph 规则的叠加候选；沙盒二次校验红线不变，全量候选失败仍回退源码展示 + 一键复制。

### 3. 研发规范沉淀 —— 契约 68 修订

`docs/agents/ui.md` 契约 68 的适用范围由「Mermaid 流程图渲染」放宽为「Mermaid 图表渲染（流程图 / 甘特图等）」，候选枚举补入「`gantt` 甘特图的任务名与 `:日期, 时长` 分行合并 + 中文逗号 / `dateFormat` 空格归一（仅 `gantt` 图生效、其它图恒等）」。

### 4. 验证与待实测

- `npx vitest run src/shared/mermaidRepair.test.ts` **55 例全绿**：新增 5 例 `normalizeGantt`（非 gantt 恒等 / `dateFormat` 单空格 / 中文逗号 / 任务名含冒号合并 / 整体修复），并更新 1 例候选集 golden（叠加修复用例由 3 候选变 4 候选：gantt 归一化对流程图恒等，但作为独立候选位置存在）。
- 真实 `mermaid.parse` 端到端（node + jsdom）：截图同款 gantt 原图 parse 失败 → `findParseableMermaidSource` 返回 `repaired=true` → 修复源码 parse 通过。（注：vitest 的 jsdom 环境下 `mermaid.parse` 抛 `DOMPurify.addHook is not a function`，端到端验证放在 vitest 之外跑。）
- **待用户实测**：桌面端与手机端各粘贴一次同款甘特图源码（任务名与日期分行 + 全角逗号），应直接出图；「mermaid 语法无法解析」提示不再出现。
