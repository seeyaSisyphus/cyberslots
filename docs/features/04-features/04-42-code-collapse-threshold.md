# 4.42 AI 回答代码块自动折叠行数阈值可配置（2026-08-18）

- **定位**：代码块一键复制（§4.31）和桌面壳层聊天 UX（§4.41）章节都把「超过 4 行默认折叠到 4 行高度」作为既定行为写进文档，**但折叠阈值（4 行）是写死在 `MdCodeBlock.tsx` 里的硬编码常量**（`COLLAPSE_LINES = 4`），用户在设置里没有任何入口可以调整——AI 回答里的代码块动辄 30~200 行，4 行阈值的折叠效果对短回答完全无效、只对超长代码强制折叠，但用户的实际场景中希望「短代码不折叠（≤N 行）、长代码（>N 行）才折叠」，且 N 应当可调。属「代码块折叠行为只按固定阈值规划、未按可配置阈值规划」的功能设计补齐（用户提请：AI 回答的长代码自动折叠，在设置-通用里加一项，可以自定义多少行代码才触发自动折叠，默认 20 行）。
- **行为**：
  - 新增设置项 `settings.codeCollapseThreshold`（number，默认 20，0 = 永不折叠，范围 0–200）。
  - AI 回答中所有经 ReactMarkdown 渲染的围栏代码块按该阈值判断是否自动折叠：`lines.length > threshold` 才进入折叠态；`threshold = 0` 关闭折叠。
  - 折叠后显示前 N 行作为预览（2026-08-18 早期为硬编码 4 行；2026-09-11 重构为展示阈值内前 N 行，超出阈值部分折叠），点击头部 chevron / 底部「展开剩余 N 行」按钮可展开/收起。
  - 阈值变更后**所有现有 AI 回答中的代码块立即生效**（`useChatStore` 订阅响应式重渲染），无需刷新或重新生成。
  - 覆盖面与 §4.31 一致：`MessageItem.tsx`（主聊天 + Plan 卡片预览 + 弹窗预览）+ `PlanDocPanel.tsx`（右侧 Plan 文档预览）+ `race/RaceView.tsx`（赛马审计失败报告）——侧边聊天复用 MessageItem 渲染链同步生效。
- **设置 UI（现位于：设置 → 外观 → 代码折叠行数；2026-12-23 自「通用」页迁入新设「外观」页）**：
  - 数字输入框（`inputMode="numeric"`），与「回合看门狗」同款 `Section` + draft 模式（`collapseDraft`）：blur/Enter 触发 `saveCollapse`，clamp 到 0–200 取整，空值/非法值回退默认 20。
  - 提示文案明示 0 = 不折叠、避免误以为 0 是「无意义输入」。
  - i18n 新增 `codeCollapseThreshold`（代码折叠行数 / Code collapse lines）+ `codeCollapseThresholdHint`（AI 回答中代码块超过该行数时自动折叠；0 = 不折叠。/ Auto-collapse code blocks in AI responses when they exceed this many lines; 0 = never collapse.）
- **实现**：
  - `src/shared/types.ts` `AppSettings` 接口新增 `codeCollapseThreshold: number` 字段，JSDoc 注释。
  - `src/main/config/settings.ts` `DEFAULTS` 新增 `codeCollapseThreshold: 20`；`migrate()` 新增消毒：`typeof number && isFinite` → clamp 到 0–200 取整，非法值回退默认。
  - 初版在 `src/renderer/src/components/SettingsView.tsx` `GeneralPane` 新增 `collapseDraft` 状态 + `saveCollapse` 提交逻辑（与 `engineTurnTimeout` 同款 draft 模式），2026-12-23 起随「外观」页拆分迁入 `src/renderer/src/components/SettingsAppearance.tsx` 的 `AppearancePane`（逻辑不变）。
  - `src/renderer/src/components/MdCodeBlock.tsx` 移除硬编码 `COLLAPSE_LINES`，改为 `useChatStore(s => s.settings?.codeCollapseThreshold ?? 20)` 读取；`canCollapse` 条件为 `threshold > 0 && lines.length > threshold`；折叠预览高度与阈值联动。
- **设计权衡**：
  - **预览行数（4）写死 vs 阈值联动**——预览行数 4 行在 12.5px 字号下约 78px 高度（`4 × 1.55 × 12.5`），刚好覆盖「展示片段 + 不抢眼」的设计意图。把它与阈值联动会让阈值大时预览很长、阈值小时预览仍可能比阈值更长，行为不可预测，故解耦。
  - **0 = 关闭 vs 仅暴露数字**——0 是用户最直观的「关」语义，且与「回合看门狗 0 = 关闭」「自动压缩 0 = 关闭」一致；避免新增独立 boolean 开关。
  - **clamp 上限 200**——200 行足够覆盖任何实际代码块（再长也已溢出聊天气泡），保护 UI 不被极端值撑爆。
- **验证**：
  - `npm run typecheck` 双配置（node + web）通过。
  - 设置默认值 20 走完 migrate 路径：老 settings.json 无该字段 → migrate 落默认值 20；老 settings.json 有非法值（NaN / 负数 / >200）→ clamp 到合法区间。
  - 阈值 0：所有代码块不折叠、底部展开按钮不渲染。
  - 阈值 20：≤20 行不折叠、>20 行默认折叠显示 4 行预览。
  - 阈值调整即时生效：设置 → 改 20 → 60 → 0，已渲染对话里的代码块同步切换折叠态。

## 追加：未闭合围栏伪巨型块 → 折叠闸门（2026-08-26）

- **问题**：用户反馈阈值设 20，「有时候可以，有时候代码超过 3 行就被折叠」。阈值判定与设置读取本身无错——根因是本节原设计只按「围栏平衡良好」规划：CommonMark 里**未闭合的 ``` 围栏会把其后所有内容（含后续正文段落）吞进同一个代码块直到文本末尾**。触发路径：① 流式输出中闭栏未到达；② 回合被打断停在代码块中间；③ 引擎中途出错截断；④ 模型漏写闭栏；⑤ 代码内容里出现 ``` 把外层围栏提前闭合引发级联错配。五种路径都产出「伪巨型块」——`MdPre` 统计到的行数是整个吞并块，远超阈值即自动折叠成 4 行预览，观感即「短代码被折叠、阈值时灵时不灵」。
- **弯路记录**：曾尝试「渲染前给奇数围栏文本在文末补闭栏」，经 esbuild 编译真实实现 + remark-parse 解析探针证实为**解析等价空操作**（CommonMark 本来就把未闭合围栏吞到末尾，补的闭栏也在末尾，children 形状逐项相同），弃用。
- **落地**：
  - 新增 `src/renderer/src/mdFence.tsx`：`hasUnclosedFence(text)` 源级行扫描，扫完仍处于开栏状态即判真。规则对齐 CommonMark：只识别行首缩进 ≤3 空格的围栏行（≥4 空格是缩进代码块内容）；反引号围栏 info string 含反引号不算开栏；闭栏须同字符、长度 ≥ 开栏（```` 包住的 ``` 不构成闭栏）、后随仅空白；尾部容忍 CRLF 残留 `\r`（JS 正则 `.` 不匹配 `\r`，需显式 `[ \t]*\r?$`）。已知边界：列表项容器缩进 / blockquote 前缀（`"> ```"`）不做上下文分析，极端嵌套可能误报——误报方向是「多显示不折叠」，安全。
  - `MdFenceScope` 组件按源文本计算结果经 context（`MdFenceUnclosedContext`）下发；`MdCodeBlock.MdPre` 消费：`canCollapse = !sourceUnclosed && threshold > 0 && lines.length > threshold`——源文本带未闭合围栏的消息整体禁用自动折叠（伪块的内容边界本就不可信，藏进 4 行预览只会放大错误）；已平衡消息计算恒为 false，行为零变化。
  - 接线 5 处具备折叠能力的渲染点：`MessageItem.tsx` 三处（聊天正文 text / Plan 卡片内预览 / Plan 弹窗预览）、`PlanDocPanel.tsx` 右侧 Plan 文档、`RaceView.tsx` 审计报告正文。race 其余 md 渲染面（ArtifactsPreview / ArtifactZoom / JudgePanel）与赛马结果卡未挂 `pre: MdPre` 覆写、无折叠能力，不接闸门；`workspace/FilePreview.tsx` 渲染磁盘文件而非模型流式输出，不接。
  - 附带收益：流式期间半截围栏不再中途触发「折叠→展开」跳动，闭栏到达后若真实超过阈值才折叠。
- **验证**：
  - `npx vitest run src/renderer/src/mdFence.test.ts` 12 例全绿：CRLF / 四反引号包三反引号 / 短于开栏的闭栏 / 缩进 ≥4 / info string 含反引号 / 波浪线围栏 / 空字符串等边界。
  - `npm run typecheck` 双配置（node + web）通过。
  - 解析器级对照：未闭合样本 `paragraph | code(4行)`（heading 与正文被吞进 code）且 `hasUnclosedFence === true`；平衡样本 `paragraph | code(1行) | heading | paragraph` 且判 false——闸门语义与现象一一对应。


## 追加：超长代码折叠行为重构对齐 —— 阈值内行数全显 + 超出折叠 + 展开剩余行精准对账（2026-09-11）

- **问题**：用户针对 AI 回答中超长代码折叠的交互提出明确纠偏：「这个超长代码折叠，设置了阈值，应该是显示阈值内的行树，超出阈值的就折叠。而不是只用阈值做是否超长的判断，然后就折叠剩下3行。明白吧」（附截图显示代码共 21 行、阈值设为 20 行，触发折叠后界面仅显示 2~3 行代码并显示「展开剩余 17 行」）。
- **根因分析**：
  - ① **阈值与预览行数倒挂失调（功能设计遗漏）**：2026-08-18 早期设计误将「触发阈值」与「折叠后预览行数」解耦，硬编码了 `PREVIEW_LINES = 4`。导致当用户设定阈值为 20 行甚至 50 行时，代码一旦微幅超过阈值（如 21 行），代码块直接被暴力砍成 4 行，彻底违背了用户「把阈值作为显示上限基线、只折叠超出阈值溢出内容」的认知直觉。
  - ② **盒模型内边距未补偿导致折叠态只剩 2~3 行**：早期计算 `maxHeight: ${PREVIEW_LINES * 1.55 * 12.5}px`（77.5px）时未将 `pre` 的上下内边距（`padding: 10px 12px`）纳入计算；在 `box-sizing: border-box` 下内部实际可用高度仅剩 $77.5 - 20 = 57.5\text{px}$，再叠加横向滚动条挤压，导致可视区仅能容纳 2.9 行（视觉截断为 2~3 行）。
  - ③ **剩余行数计算脱节**：展开按钮文案写死为 `lines.length - PREVIEW_LINES`（如 $21 - 4 = 17$），既未反映阈值内的真实剩余行数，又与用户期望的「展开剩余 1 行」严重失准。
- **落地重构**：
  - **① 阈值内行数全量完整展示**：彻底废除桌面与移动端硬编码常量 `PREVIEW_LINES = 4`；折叠态展示高度严格按用户配置的阈值（`threshold`）计算，并精准补偿顶部内边距（桌面端 `threshold * 1.55 * 12.5 + 10px`，移动端 `threshold * 1.55 * 12 + 10px`；**该 px 公式经 2026-10-01 探针实测与实际 pre 行盒脱节，已被 `calc(N × 1lh + 13px)` 取代 —— 见文末追加节**）——前 $N$ 行代码完全处于可视区，第 $N+1$ 行文字墨迹被 100% 裁切无露头，第 $N$ 行底部留有充足空隙，横向滚动条完全不遮挡正文。
  - **② 展开剩余行精准对账**：底部展开按钮文案统一改为 `t('codeMoreLines', { n: lines.length - threshold })`（例如代码 25 行、阈值 20 行，折叠态展示前 20 行，按钮提示「展开剩余 5 行」；展开后按钮变为「折叠代码」，再次点击收起到前 20 行）。
  - **③ 样式与底圆角接缝收口**：桌面端 `MdPre` 容器同步挂载 `canCollapse ? ' can-collapse' : ''`，并在 `src/renderer/src/styles/index.css` 补齐 `.md-code-block.can-collapse pre { border-radius: 0; }`，消除与底部展开按钮的重叠接缝，与移动端保持 100% 同构。
  - **④ 规范沉淀**：在 `AGENTS.md` 沉淀第 64 条「双端代码块折叠阈值与剩余行数对账契约（强制）」。
- **验证**：
  - 新增桌面端测试 `src/renderer/src/components/MdCodeBlock.test.tsx`（覆盖短代码不折叠、长代码展示阈值高度与剩余行数、展开/收起切换、阈值 0 关闭折叠、未闭合围栏闸门 5 大契约，4/4 PASS）；
  - 更新移动端测试 `mobile/src/components/MdCodeBlock.test.tsx`（阈值 5、总 15 行断言更新为 103px 与「展开剩余 10 行」，6/6 PASS）；
  - 类型检查 `npm run typecheck`（Node + Web 双配置 + `hooks-guard` 208 个文件零错误）；
  - 移动端生产打包 `npm run build:mobile` 顺利构建。


## 追加：游离围栏修复 + 引擎记账信封 / 围栏碎片过滤（2026-09-19 ~ 2026-09-23）

本节记录 `@shared/mdFence` 在「未闭合围栏闸门」（上文 2026-08-26 节）之后的第二组能力：**不再只是「检测到未闭合就禁用折叠」，而是把模型写坏的围栏结构就地修回来**，并把「引擎内部记账」与「裸围栏碎片」两类噪声挡在渲染之外。

### 一、游离围栏修复 `repairStrayFence`（两种实测形态）

模型偶尔会把围栏写到不该在的位置，CommonMark 会把其后整篇正文吞进同一个代码块。两种形态都经真实事故核实，且落库文本与引擎自身 session 文件**逐字节一致** —— 即**模型产出即如此**，不是适配层丢字：

- **形态 A —— 漏写开栏、只留闭栏**（2026-09-19 事故）：omp 回复画了张 ASCII 示意图，模型把开栏丢了、闭栏留下。那个游离 ``` 被 CommonMark 当成**开栏**，把其后整篇正文（小标题、表格、列表）全部吞进一个代码块。
- **形态 B —— 开栏粘在正文/小标题前面且全文无闭栏**（2026-09-23 事故，用户截图「怎么正文都跑到代码块里了」）：该消息第 0 行是 12 个反引号**紧贴**小标题（````````````### 一、…`），CommonMark 把 `### 一、…` 整段当成 info string，其后 **2183 字正文**（6 个标题 / 26 段 / 表格 / 列表）解析成**单个 code 节点** —— 界面表现为一个大代码卡里塞满正文。

**判定护栏**（三重，对真实语料实测命中全部为真事故、0 误伤）：

1. 该围栏扫完仍是开栏状态（真闭栏 / 成对围栏一律不动）；
2. **紧贴上文**：真开栏必自成一块（文首或前一行空行）；紧接非空行 = 形态 A 的漏写签名（CommonMark 允许围栏打断段落，故此条单独用不安全，必须叠加 ③）；
3. **文首围栏的 info 不是语言标识** = 形态 B。文首没有上文可比（早期实现 `openIdx <= 0` 直接放行，形态 B 因此永远漏修），改用 info 判据：合法开栏的 info 只能是语言名（` ```tsx ` / ` ```bash ` / 空），被粘上来的正文（CJK 句子、小标题、工具调用回执）不是。判据 `LANG_TAG_RE = /^[a-zA-Z0-9#+._-]{0,24}$/`，**只对文首启用** —— 语料普查 435 条未修复的未闭合围栏里，info 非语言标识的全部落在文首（16 条，其中仅 1 条带正文结构 = 形态 B 事故）；文中开栏的漏写签名已由 ② 覆盖，不重复放大判定面；
4. 其后确有正文结构（ATX 标题或表格分隔行）—— 代码块里成片出现这些的概率极低，缺了它宁可不动手（保守方向：漏修 = 维持现状，误修 = 可能吃掉真代码块）。

只摘掉围栏本身，行内其余内容与全部行号原样保留；幂等（修复结果再过一次不变）。

**接线**：桌面 `MessageItem.tsx`（聊天正文 / Plan 卡片预览 / Plan 弹窗预览）、`PlanDocPanel.tsx`、`SubagentTranscript.tsx`、`workspace/FilePreview.tsx`、`race/`（`RaceView` 审计 / `ArtifactsPreview` 方案与反驳 / `ArtifactZoom` / `JudgePanel` 最终方案）；手机 `MdBody.tsx`、`ApprovalCard.tsx`、`RaceArtifactSheet.tsx`、`RaceDecisionCard.tsx`。

### 二、引擎内部记账信封过滤 `isEngineBookkeepingText`

**实测事故（2026-09-19）**：omp 自动压缩（session 文件 `type=compaction` / `method=snapcompact`）把摘要器要求的 `<analysis>…</analysis><summary>…</summary>` 信封**当普通 assistant 文本吐回会话** —— 8118 字符的「Let me chronologically analyze this conversation」原样落库成一条 `kind:'text'` 消息，用户看到的是自己的助手在长篇复述内部记账。

判据（宁可视而不见，绝不吞真正文）：去空白后必须**以 `<analysis>` 开头**且含 `</analysis>`，其后只能是空、或紧接 `<summary>` 起的信封下半段。**末尾不要求 `</summary>` 闭合** —— 实测事故正是**截断**形态（该条文本止于 `<summary>` 中途，引擎把余下内容分到相邻 thinking 段），强求闭合会让真事故漏修。信封之外另有开场白、或闭合后仍跟正文，一律判 false 照常渲染。

### 三、裸围栏碎片判据扩展

`isFenceOnlyText` 原只认 `{3,}` 的完整围栏行；实测语料（460 个会话）里另有 **1–2 字符的纯刻度残片**（模型把开栏拆在多个 delta 里吐出，适配层收尾只落了残片），渲染成悬浮小点挂在「Worked for」分隔线下。新增 `TICK_RUN_LINE_RE = /^[`~]{1,2}$/` 精确判据；**刻意不放宽成前缀匹配** —— `` ``js `` / `` `x` `` 这类非围栏行仍判 false（有回归测试钉住）。

### 四、过滤面的接线

两类判据由 `@shared/mdFence` 单一真源提供，双端与主进程共用：

- `src/shared/turnFold.ts` `buildStream` —— 双端对话流的公共入口（手机 `buildRenderItems` 复用它，天然同源）；
- `src/renderer/src/components/turnConclusion.ts` —— 桌面「最终结论」取值；
- `mobile/src/components/TurnParts.tsx` `useTurnTexts` —— 手机复制回答；
- `src/main/engine/SessionManager.ts` `transcript()` —— **赛马角色产物交接**（不过滤会让裁判把 8K 记账当方案读）；同文件 `getLiveSnippet` 的最近文本回退同样过滤；
- `src/shared/subagentTranscript.ts` —— 子代理过程流整条丢弃判据。

### 五、验证

- `src/shared/mdFence.test.ts` 46 例全绿（本轮新增 `repairStrayFence` 11 例 —— 该函数此前**零测试覆盖**；含形态 B 事故原文、工具调用回执形态、合法语言标识不误伤、含空白/CJK 的伪 info、尾部无结构不动手、幂等、脏数据抛 TypeError）。
- `src/renderer/src/components/MessageItem.strayFence.test.tsx` 2 例 —— 走**真实渲染路径**（`MessageItem` text 分支 → `repairStrayFence` → `ReactMarkdown`）断言形态 B 原文归位为 `h3` / `h4` / 段落且原本闭合的真代码块仍是唯一 `pre`。
- **真实语料回归**（本机 26408 条文本消息）：修复数 4 → 5（+1 恰为形态 B 事故），**零条已闭合围栏消息被改动**（无误伤）。
- **事故原文解析级对照**：修复前 mdast `{"root":1,"code":1}` → 修复后 `6 heading / 26 paragraph / 2 code`（真代码块保留），只摘掉 12 个反引号。
- **附带收益**：修复后 `hasUnclosedFence` 转 false，真代码块恢复按阈值正常折叠（此前被伪巨型块连带禁用折叠）。
- **可失败性自检**：回退形态 B 判据 → 单测 3 例 + 渲染测试 1 例精准转红；恢复 → 全通。
- 依赖方套件：`thinkSplitter.test.ts` 77 例、桌面 / 手机 `MdCodeBlock.test.tsx` 10 + 9 例、`MdMermaid.test.tsx` 5 例，合计 156 例全绿；`tsc -p tsconfig.web.json` 与 `mobile/tsconfig.json` 零错误。
> [← 返回总览](../index.md)

## 追加：折叠态预览行数与阈值对账修复 —— 行高公式重估 + `1lh` 自适应（2026-10-01 ~ 10-02）

- **问题**：用户报障「我配置的是超过 20 算长代码，默认展示的好像不足 20 行？说展开剩余 2 行但实际展开了 4 行」。附截图：折叠态只露约 15 行，按钮文案「展开剩余 2 行」，点开却多出 7 行。
- **根因（探针实测）**：折叠高度公式 `threshold × 1.55 × fontSize + 10` 假设行盒 = code 自身行高（桌面 `12.5 × 1.55 = 19.375px`），但真实行盒由 **pre 自身**决定：桌面 `pre` 不带 font-size、行盒 = 继承 `.md-body` 的 15 × 1.7 = **25.5px**（低估 24%）；手机 `.md-body pre` 自带 `font-size: 12px`、行盒 = 12 × 1.78 ≈ **21.36px**（不是外层 `.md-body` 的 14.5px，初版数字写错，对抗评审 M1 更正）。阈值 20 时桌面 `maxHeight: 397.5px` 只容 15~16 整行（无跨边行）、手机 17 整行，按钮却按 `22 − 20 = 2` 报剩余 —— 实际藏了 5~7 行。
- **落地（`1lh` 自适应公式）**：折叠高度唯一真源 = `@shared/mdFence` 的 `codeCollapseMaxHeight(threshold)` → `calc(N × 1lh + 13px)`，双端共用（严禁任一端内联第二份）。`1lh` 由浏览器按 pre 真实行盒解析（字号/字体度量变化自适应）；常量 `13` 为双端探针实测「恰 20 行 + 第 21 行零露头」窗口的交集中心（桌面 C∈[9,17] / 手机 C∈[11,15]）。
- **为何不用结构切片（对抗评审 M2 反转）**：中间版本曾改为「折叠态只渲染 `lines.slice(0, threshold)`」，评审实测发现**选区回归** —— 旧实现折叠态 DOM 保留全部行（仅被 `maxHeight + overflowY:hidden` 裁剪，Chromium 下被裁剪内容仍可被选区捕获），块内 Ctrl+A / 框选可拿 23 行；切片后只能拿 20 行，被折叠行无法通过任何选区途径取得（与「复制按钮丢行」同类缺陷）。故回退为 maxHeight 方案 + **DOM 全量保留**；复制按钮取 `pre.textContent`（DOM 全量 ⇒ 即全文）。
- **验证**：
  - **真实环境探针**（`scripts/_code-fold-probe.cjs` / `scripts/_code-fold-probe-mobile.cjs`，Electron 离屏 dpr=1 + tailwind CLI 真实 CSS + esbuild 真实渲染壳 + 用户报障消息逐字节回放，阈值 20）：旧公式折叠态桌面 15~16 整行可见 / 手机 17 整行；`calc(20 * 1lh + 13px)` 下双端四类块（长行带滚动条 / 短行 / 报障消息 / 极值字形）**全部 20/20 行完整可见 + 第 21 行零露头**（straddle=0 / nextPeek=0），展开 22/22 行；截图落盘留证。
  - **可失败性自检（契约 203）**：临时改坏公式常量 → 双端单测断言转红；恢复后套件全绿。
  - **测试口径**：`style.maxHeight` 断言更新为 `calc(5lh + 13px)`；新增「折叠态 DOM 保留全部行」（`pre.textContent` 含第 15 行）防切片回潮。
- **契约同步**：`AGENTS.md` 第 64 条改为「`1lh` 自适应公式 + 严禁结构切片」口径。
