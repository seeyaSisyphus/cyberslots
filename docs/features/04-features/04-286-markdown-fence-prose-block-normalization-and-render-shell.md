# 4.286 模型正文 Markdown 渲染唯一壳与围栏内容检验归一（正文误渲染代码块根治 · 形态 C 工具调用回执围栏剥除 · 形态 D 错位外层围栏剥除 · 裸围栏报告行兜底降级 · check-reuse R4 AST 门禁 · MdCodeBlock prose 降级 · 全语料不变量回归 · 契约 277）

## 1. 用户诉求与设计根因

用户在移动端使用会话查看长回复与工具执行产物时相继反馈三类在线排版异常：
1. **长回复整篇吞没（形态 A/B）**：
   > **「这显示有问题，并非代码块吧？手机端这个问题改了很多次，每次都是改好了指出的场景，然后过几天在其他场景又有问题。这次要彻底根治，要揪出问题的根源」**
   事故现场：会话 `af0ab84c-24c8-4c8c-8d3c-c9842f9f31a2` / 消息 `202deffe-4ed1-4a4b-ac99-3d9fa6a38392`（97 行 / 3359 字符）。整篇包含三级标题、有序列表、嵌套代码块与 ASCII 示意图的长文本，在双端被直接包进了一张巨型代码卡片。
2. **工具调用回执围栏回显（形态 C，call-echo）**：
   > **「手机端那句继续的结果样式渲染有问题，非正常态」**
   事故现场：会话 `5f90ee34-2765-4c47-8c4a-7044c576eb04` 回合 6。模型把「想发起工具调用」序列化成正文吐出（`` ```call:default_api:edit{...} ``），由于开栏带有冒号与花括号且末行粘尾闭栏挤在 `}` 后（`` }``` `` 双写收尾），客户端将其渲染成标题为 `call` 的代码卡。
3. **裸围栏验证摘要被误当代码卡**：
   > **「这个对话那个代码块也不对吧？」**
   事故现场：会话 `60dfb146-3237-457b-93d3-00d04f06b00c` 回合 15。模型把测试/typecheck/scope 验证摘要包进裸围栏（```` ``` ````），三行纯文本正文被渲染成标题为「代码」的代码卡。
4. **错位外层围栏吞没正文（形态 D，2026-10-01 判据升级）**：
   > **「这个对话显示有问题」**
   事故现场：会话 `af0ab84c-24c8-4c8c-8d3c-c9842f9f31a2` / 消息 `7de407fc-48e5-4324-bab7-7f4d82f683a0`（73 行 / 2422 字符，hash `b0f99108cdb71802`）。模型在**第 0 行**多吐一个 ```` ``` ````、**粘在正文首句**上（整句中文被 CommonMark 当成 info string），与第 21 行**合法闭栏**错误配对 → 吞掉 1–20 行正文，模型本意的两个 ASCII 线框图（21–27、43–49）整体错位。该消息此前被列为审计白名单「已知漏修」（`post ⊆ pre` 结构性阻断），本次判据升级后根治并删除白名单条目。

### 根因深度剖析：功能设计遗漏收口（配平早退 + 语法特征单一 + 站点接线失守）

通过对真实落库原文逐字节复核与历史多轮修复逻辑比对，确认以往「改一次好一次、换场景又复发」的本质是**设计层面的四大结构性遗漏**，属于典型的功能设计遗漏收口：

1. **判定层前置早退缺陷（`src/shared/mdFence.ts:173`）**：
   既有修复逻辑将 `hasUnclosedFence(text)` 作为前置早退门禁（「扫描到文末发现仍有未配对开栏才进入修复」）。而形态 A/B 样本中，第 1 行开栏在第 19 行被内层真实代码块的裸闭栏提前配平，全文在其后结构上再无未闭合围栏。旧扫描器直接判定「围栏已平衡」，当场早退退出，一行未改。**事实证明：语法配平 $\neq$ 渲染意图正确**。
2. **判据仅关注「围栏语法签名」，缺失「块内内容校验」与「特殊格式回执签名」**：
   旧判据仅依赖「围栏长什么样、是否紧贴上一行、是否位于文首」等外围语法特征，从未在 AST 或行级语义上检验「这个围栏包裹的内容到底属于代码还是自然语言正文」；且遗漏了模型把工具调用序列化为文本流出（形态 C）这一特殊回执签名（`call:xxx{` 与粘尾闭栏 `` }``` ``）。
3. **兜底自检对裸围栏一刀切不降级**：
   旧版 `shouldRenderCodeBlockAsProse` 设定「裸围栏（lang 为空）一律不降级」，理由是保护 ASCII 示意图。但这一假设漏掉了模型常把「验证摘要 / 状态清单」包进裸围栏输出的常见场景，三行纯自然语言摘要在代码块内未被放开，导致其原样流向「代码」卡片。
4. **渲染站点各自为政、自觉接线且接线不齐**：
   经独立清点，全仓共有 19 个非测试 `ReactMarkdown` 渲染站点。各站点需要手动引入 `repairStrayFence`，导致严重接线漂移（桌面端赛马结果卡裸渲染、手机端 3 处站点喂未归一文本）。
5. **缺乏构建期强约束门禁与全语料不变量防线**：
   新页面接入 Markdown 渲染时无静态拦截机制；缺乏对历史海量消息语料的不变量扫描，无法在代码合入前证明「真代码块零误伤」。

---

## 2. 核心决策与落地方案

针对上述五大根因，全面推翻「打补丁式修围栏」思路，建立「判定层结果校验 + 双端唯一渲染壳 + 兜底自检降级 + 构建期 AST 门禁 + 全语料不变量」的五层防御纵深。

### ① 判定层从「语法配平」翻转为「结果校验」（`src/shared/mdFence.ts`，唯一真源）

- **全配对扫描解耦闭合前置**：新增 `analyzeFences(text)`，执行单趟 $O(n)$ CommonMark 规范扫描（缩进 $\le 3$ 空格、反引号 info 不含反引号、闭栏同字符且长度 $\ge$ 开栏），产出文本中**全部**已配对块（含已闭合块）与未配对开栏，彻底废除「未闭合才分析」的早退限制。
- **支⓪ 工具调用回执围栏剥除（形态 C，`stripToolCallEchoFences`）**：
  - 针对模型序列化工具调用（`` ```call:default_api:edit{...} ``）导致被渲染为 `call` 代码卡的问题，确立格式级签名 `TOOL_CALL_ECHO_INFO_RE = /^call:[\w.:-]+\{/` 与粘尾闭栏签名 `GLUED_CLOSER_RE = /\}[ \t]*([`~]{3,})[ \t]*\r?$/`；
  - 必须同时满足开栏命中回执签名 ∧ 存在收尾令牌（配对独立闭栏或末行粘尾段）才动作；
  - 仅物理摘除行首开栏段与闭栏令牌，回执行头与正文逐字节保留、行号不变，自证 $\text{post} \subseteq \text{pre}$；
  - 排在支① 之前执行，彻底解决 diff 回执未配平或双写闭栏无法被旧口径捕获的问题。
- **支⓪′ 错位外层围栏剥除（形态 D，`stripMisplacedOuterFence`）**：
  - 针对「文首/紧贴处 bogus info 开栏抢占内层合法闭栏 → 正文被吞」形态：判据 = 存在已配平块 ∧ **存在未配对开栏**（本形态签名）∧ 唯一 bogus-info 候选（info 非空且非语言标识 ∧ 文首或紧贴上一非空行）∧ 候选**自身的对**内容为正文；
  - 摘除那一个错位开栏后重扫自证全过才生效：`unpaired == 0`（内层重新配对）∧ 被摘行不在 `codeLines` ∧ **`hasInScopeProseBlock(after) == false`**（与审计不变量同口径）∧ **新进入代码块的行须落在「等宽对齐依赖」的块内**（`isAlignmentDependent` —— 把「还原 ASCII 示意图」这一意图内行为与「顺带把薄正文吞进重配后的裸块」区分开）；
  - **必须排在支① 之前**（支① 会先摘尾部未配对围栏、破坏内层重配）；自证**不取 `post ⊆ pre`** —— 形态 D 的正确修复本就是「让被误当正文的 ASCII 示意图还原为代码块」，该转变在结构上必然违反 `post ⊆ pre`（这正是前任会话列入白名单的原因）；
  - 对真代码块保护不破：真代码块不含正文结构 → `hasInScopeProseBlock` 为 false → 本支恒早退（全语料实测零误伤）。
- **内容判据作为主判据（`looksLikeProseBlock` / `detectProseSignals`）**：
  对被围栏包裹的块内容执行正文特征结构化打分：
  - 命中 ATX 标题（行首 `##`~`######` + 空格 + 中文/英文句子）；
  - 命中 Markdown 表格分隔对齐行（`|---|---|`）；
  - 命中连续 $\ge 2$ 条编号列表（`1. `）或无序列表（`- ` / `* `）；
  - 命中连续 $\ge 2$ 行长篇自然语言段落（中文字数或词数达标且以句读收尾）。
  - **排除代码语境干扰**：Shell/Python/Ruby 中的 `#` 注释行、unified diff hunk 头（`@@` / `+++` / `---`）、YAML front matter 等均显式排除，不计入正文特征打分。
- **错位签名作为充要辅助（二选一）**：
  - (a) 开栏 info 不是合法语言标识（`LANG_TAG_RE` 匹配失败，范围放宽至全文本开栏）；
  - (b) 开栏未自成段落（紧贴上一非空行）。
  - **铁律**：必须**内容判据 ∧ 错位签名**同时满足，才允许触发修复动作。若 info 为已知合法语言标识（含 `markdown` / `md` / `text` / `txt` / `diff` / `mermaid` / `html` 及各类程序语言），一律保留代码块外观，绝不破坏展示 Markdown 源码的教程块。
- **只摘围栏行本身 + 迭代不动点自证**：
  - 修复动作**仅物理摘除可疑围栏行本身**，绝对不动行内文本、行号与其余正文；
  - $\le 3$ 轮迭代至收敛不动点；每轮修改必须通过三项自证断言方可生效：
    1. 原被吞的标题/列表等结构行已成功释放至代码块外部；
    2. 本轮修改未引入新的未闭合围栏；
    3. **单向不变量** $\text{post} \subseteq \text{pre}$：修复后的代码块内行集合必须是修复前的严格子集（绝不允许把原属于正文的行反向吞进代码块）。
  - 任一断言失败则回退本轮并记录 rejection 事件；达上限仍未收敛则整体放弃、保留原始文本。
- **严格向后兼容**：
  新规则**只针对已配平块生效，绝不修改流式中的未配对开栏**（防止在流式逐字输出中产生闪烁）；既有 `repairStrayFence` / `hasUnclosedFence` / `isFenceOnlyText` / `isEngineBookkeepingText` 接口与既有 46 个测试用例全部逐字节等价保留。

### ② 双端唯一渲染壳收敛与站点全量收口

杜绝各站点自行调用 Markdown 解析，双端分别建立唯一受控渲染壳：
- **桌面端唯一壳**：`src/renderer/src/components/MdRender.tsx`；
- **移动端唯一壳**：`mobile/src/components/MdBody.tsx`（`MdShell`）；
- **壳内固定执行三部曲（时序绝对冻结）**：
  1. `normalizeMarkdownForRender(text)` 执行内容级围栏归一化（支⓪ 回执剥除 $\to$ 支⓪′ 错位外层围栏剥除 $\to$ 支① 旧口径 $\to$ 支② 迭代自证归一，带 `useMemo` 缓存）；
  2. `MdFenceScope` 折叠上下文必须注入**归一后文本**（彻底根除折叠高度与正文错位）；
  3. `ReactMarkdown` 解析，`pre` 标签强制绑定为 `MdPre`。
- **全站站点全量收口**：
  - 桌面端：`MessageItem.tsx`（正文、Plan 卡预览、Plan 弹窗、**赛马结果卡裸渲染收敛**）、`PlanDocPanel.tsx`、`SubagentTranscript.tsx`（两处）、`race/RaceView.tsx`、`race/JudgePanel.tsx`、`race/ArtifactZoom.tsx`、`race/ArtifactsPreview.tsx`（两处）、`workspace/FilePreview.tsx` 全量收归 `MdRender`，移除散落的本地修复调用；
  - 移动端：`MdBody.tsx`（`Md` / `MdInline`）、`ApprovalCard.tsx`、`RaceArtifactSheet.tsx`、`RaceDecisionCard.tsx` 全量收归 `MdShell`，统一消费归一后文本；
  - **显式在册豁免**：手机端 `workspace/FilePreviewView.tsx` 属于工作区纯磁盘代码/文档文件查看器，非模型生成正文，必须 100% 保真呈现文件原始内容，予以显式豁免并在门禁中登记理由。
- **渲染与数据边界分离**：
  归一化处理仅发生在 UI 渲染组件入口处。落盘持久化数据、用户点击「复制回答」、导出功能以及赛马 `transcript()` 角色间交接，一律使用模型原始输出文本，绝不篡改历史与交接数据。

### ③ 双端 `MdCodeBlock` prose 兜底自检与裸围栏报告行收口（防御纵深）

为防范极端未覆盖场景，在代码块渲染组件 `MdCodeBlock.tsx` 挂载第二道防线：
- **带语言标签（非豁免）**：若渲染到达 `MdCodeBlock` 的代码块内容被 `shouldRenderCodeBlockAsProse` 判定为正文结构（`hits >= 2`），且其语言标签非豁免语言（`markdown` / `md` / `text` / `txt` / `diff` / `mermaid` / `html`），组件将其降级为细边框文本段落渲染（`data-md-prose-fallback="true"`）；**只改外观、不改任何文本内容与行号**；
- **裸围栏（语言为空）放开报告行降级**：
  - 废除原先裸围栏一律不降级的死板限制，引入 `looksLikeReportBlock(body)` 报告行判定：
    - `isReportLine`：匹配 `^ {0,3}[^\s:：]{1,24}[:：][ \t]*\S`（短标签 + 中/英文冒号 + 非空值）∧ 含 CJK（正文标尺）∧ 无代码味标点（排除引号/反引号/括号/井号/双斜杠/等号等）；
    - 要求全块 $\ge 2$ 行报告行；
    - 挂载等宽对齐依赖守卫 `isAlignmentDependent(body)`：含框线/块元素字符（`\u2500-\u259F`、`\u2800-\u28FF`）或 $\ge 2$ 行连续多空格列对齐时绝对阻断降级，**确保 ASCII 示意图、线框稿与列对齐日志严格保持等宽代码卡外观**；
  - 全语料实测：2160 个裸围栏中仅命中 22 处（去重 15 种），全部为验证摘要、提交清单、运行日志等文本正文，0 处示意图；2312 个带合法语言标签的代码块 0 误伤；
- 架构取舍确立：**宁可让疑似正文的代码块少一层黑色代码框外观，也绝不容忍真实正文被关进代码框吞噬**。

### ④ 构建期 AST 门禁：`check-reuse` R4 规则

把「站点漏接统一壳」从人为自律升级为静态代码检查硬阻断：
- 在 `scripts/check-reuse.mjs` 中新增 **R4 规则**；
- 基于 TypeScript 编译器 AST 语法树遍历 `src/renderer/src/**` 与 `mobile/src/**`；
- 凡在壳组件之外直接编写 `<ReactMarkdown` JSX 标签，或自行声明 `pre:` 属性覆写的，立即输出 `文件:行` 并以退出码 1 阻断构建与提交；
- 豁免机制基于数据声明（`R4_EXEMPTIONS`），必须提供逐字匹配的源码注释说明，缺失注释或多余声明均直接失败；
- 挂载 `--selftest` 反例自检，并在真实站点验证了植入裸标签时的精准红灯拦截。

### ⑤ 全语料不变量回归与观测闭环

- **全语料只读断言脚本 `scripts/md-corpus-audit.mjs`**：
  - 遍历本机 760+ 会话存储目录中的全量 5.8 万条文本消息；
  - 断言核心不变量：凡开栏语言为空或非语言标识的代码块，块内不得包含 ATX 标题、表格分隔行与有序列表；
  - 验证反向红线：全语料库中所有合法真代码块（870+ 条）归一化前后**改动计数为 0（逐字节完全一致）**；
  - 幂等性断言 `normalize(normalize(x)) === normalize(x)` 100% 成立；
  - 白名单 4 条严格留档且附带 16 位哈希与 20 字以上合理解释（录制回执数据块与 ASCII 示意图保持）；
  - 统计输出同步呈现兜底自检外观降级命中块数（`stats.proseFallbackBlocks`，22 块），建立跨端渲染改动面长期观测台账。
- **`md.fence` 观测闭环**：
  双端渲染壳集成观测打点，仅在触发摘除围栏或触发自证拒绝时按 scope `md.fence` 输出日志；严禁记录消息正文，仅记录 `{ action, round, removed, path, hash, chars, sessionId, messageId }`；通过脚本 `--find <hash>` 可对全语料重扫反查定位问题消息，形成复发排查闭环。
- **真实环境视觉探针 `scripts/_bare-report-probe.cjs`**：
  采用 Electron 离屏渲染报障消息原文（会话 `60dfb146` 回合 15），结合原生渲染组件与真实编译 CSS 截屏断言：代码卡完全消失、无 pre、`[data-md-prose-fallback]` 左竖线 2px 呈现、三行摘要完整逐行保留。

---

## 3. 研发规范沉淀

在根目录 `AGENTS.md` 沉淀第 277 条强制契约：

> **277. 模型正文 Markdown 渲染唯一壳收敛与内容检验归一及 prose 兜底契约（强制）**：全应用模型正文渲染必须经过统一渲染壳（桌面 `MdRender` / 手机 `MdBody.MdShell`），严禁在业务站点编写裸 `<ReactMarkdown>` 或手写 `pre:` 覆写（由 `check-reuse` R4 规则在 AST 层面硬性守卫，仅允许带理由注释的数据白名单）；壳内按严格顺序执行：① `normalizeMarkdownForRender` 归一（`analyzeFences` 全扫描解耦未闭合前置，内容结构特征 `looksLikeProseBlock` 与开栏 info 非法或紧贴上文的错位签名双重合取，仅摘除围栏行本身，$\le 3$ 轮迭代自证 $\text{post} \subseteq \text{pre}$ 生效，真代码块 0 误改，保留未闭合保守处理；形态 C 回执围栏（`call:` 签名 + 收尾令牌）与形态 D 错位外层围栏（bogus info 抢占内层闭栏、尾部残留未配对围栏，摘后重配自证 `hasInScopeProseBlock==false` 且新入块行须落在等宽对齐依赖的块内）各自在支① 前先剥除，形态 D 因「伪正文还原为真代码」在结构上违反 $\text{post} \subseteq \text{pre}$ 故其自证改用与审计不变量同口径的断言组）；② `MdFenceScope` 必须消费归一后文本；③ `pre` 固定挂载 `MdPre`；双端 `MdCodeBlock` 内建块级自检兜底，非豁免语言（非 markdown/diff/mermaid/html 等）若被判为正文则降级为细边框文本段落（`data-md-prose-fallback`，只改外观不改内容；裸围栏在内容呈报告行集合且不依赖等宽对齐时同样降级，ASCII 示意图与列对齐日志严格保持代码卡）；归一只作用于渲染输入，严禁污染复制原话、导出及赛马 transcript 交接。

---

## 4. 验证与测试

1. **真实事故固件双端渲染锚点**：
   - 固件 `src/shared/mdFenceIncident.ts` 完整固化事故原文（97 行 / 3359 字符）与旧逻辑失败证据（`hasUnclosedFence === false`）；
   - 桌面端 `MessageItem.incident.test.tsx` 与移动端 `MdBody.incident.test.tsx` 针对同一固件运行，共用同一 mdast 节点断言，两处 ASCII 示意图确认为各自独立的裸围栏代码卡，全文仅 3 张代码卡，92 项测试全绿。
2. **形态 C（工具调用回执围栏）双端渲染与固件对账**：
   - 固件 `src/shared/mdFenceEchoIncident.ts` 固化配平（1763 字符）与未配平（2941 字符）两形态真实回执报文；
   - 桌面端 `MessageItem.echoFence.test.tsx` 与移动端 `MdBody.echoFence.test.tsx` 双端真实渲染路径断言围栏被摘除、正文归位、链接可点、代码卡彻底消除；
   - `mdFence.normalize.test.ts` 补齐形态 C 逐段剥离、嵌套防御与幂等性断言。
2b. **形态 D（错位外层围栏）双端渲染与固件对账（2026-10-01）**：
   - 固件 `src/shared/mdFenceOuterIncident.ts` 机械导出事故原文（73 行 / 2422 字符，hash `b0f99108cdb71802`，三重指纹钉死）与旧三支漏修证据（`repairStrayFence` 摘错第 49 行）；
   - 桌面端 `MessageItem.incident.test.tsx` 与移动端 `MdBody.incident.test.tsx` 针对同一固件运行，共用同一 mdast 形状快照（`h3×3 / h4×2 / li×25 / pre×2`），确认标题与列表归位、两个 ASCII 线框图成为 `pre`、无巨型代码卡；
   - `mdFence.normalize.test.ts` 补齐形态 D 归一结果（只摘第 0 行 3 反引号、重配为 `21/27`、`43/49`）、幂等、`post ⊄ pre` 结构性必然、观测路径 `outer-misplaced` 与零误伤用例；
   - 审计脚本 `md-corpus-audit.mjs` 接入形态 D 固件自证、`scanTextForViolations` 复用 `hasInScopeProseBlock`（消第二份口径）、`post ⊆ pre` 检查细化为「新增代码行须落在内容非正文的块内」。
2c. **形态 E（粘在正文行尾的开栏）双端渲染与固件对账（2026-10-21）**：
   - **事故**：会话 `5a704743-8b5b-4822-8fbb-de3f4ef18562`（omp + gemini-3.8-flash）的历史消息索引 635（58,112 字符）里有 16 处 `正文:```cmd` 粘尾开栏。CommonMark 不认这种开栏，紧随的裸闭栏被当成新开栏，全文配对整体错位一格，最终把「The commit is clean…」整篇提交报告吞进代码卡（手机端截图）。`hasUnclosedFence(text) === false`、`repairStrayFence(text) === text`，既有四支全部漏修。
   - **修法**：`src/shared/mdFence.ts` 新增 `splitGluedFenceOpeners` 作为 `normalizeMarkdownForRender` 的支⓪⁰：把「非空白正文 + 3+ 反引号/波浪线 + 合法语言标识」拆成「正文行 + 开栏行」，**只插入换行、不改任何字符**；逐处拆分并重扫配对（前一处错位会让后一处看起来在代码块内）；只在确实多配平一对且未制造新未闭合围栏时生效；行内提及（标记前有空白）、空 info、代码块内部字面量一律不动。
   - **固件与测试**：新增 `src/shared/mdFenceGluedIncident.ts`（结构等价的脱敏节选，保留粘尾开栏 / 裸闭栏 / 输出块 / 报告 / 列表内代码块）；`mdFence.normalize.test.ts` 补 7 例（事故固件、幂等、行内提及、孤立粘尾、空 info、代码块内部、多行正文）；移动端 `MdBody.incident.test.tsx` 走真实渲染壳断言报告回到正文、文件清单仍是 `pre`。
   - **实测**：全量消息库 175 文件 / 4,875 条 text 消息扫描，**仅事故这一条发生变化**且变化仅为插入换行（`onlyNewlines: true`）；配对 50 → 66、未闭合围栏 0 → 0；报告行不再属于任何代码块；58KB 归一 12ms、二次归一恒等；围栏相关 6 个测试文件 130 例全绿；`npm run typecheck`（node / web / mobile）通过。**待用户实测**：重新构建/部署手机 PWA 后打开该历史会话，报告应恢复为 Markdown 正文，git status 与文件清单仍为可折叠代码卡。
3. **裸围栏报告行兜底自检双端同构锚点**：
   - 桌面端 `MdCodeBlock.test.tsx` 与移动端 `MdCodeBlock.test.tsx` 同构补充报告行降级断言（`测试：55 passed (8 files)` 三行摘要挂载 `[data-md-prose-fallback]`、无 pre、无 `.md-code-block`）与 ASCII 示意图（框线）保持代码卡断言；
   - `src/shared/mdFence.normalize.test.ts` 补充 `looksLikeReportBlock` / `isAlignmentDependent` 正反向用例。
4. **可失败性自检（契约 203）**：
   - 裸围栏回退为一律不降级 $\to$ 4 项用例精准转红；
   - 移除等宽对齐守卫（框线/多空格） $\to$ 示意图断言精准转红；
   - 放宽代码味标点 $\to$ 注释/代码防护用例精准转红；
   - 报告行阈值降到 1 行 $\to$ 单行用例精准转红。
5. **全语料库不变量断言**：
   运行 `node scripts/md-corpus-audit.mjs --assert`，6.5 万条现存消息不变量违规数为 0、`post ⊆ pre` 违反数为 0、真代码块误改数为 0（939 条检查），形态 B/C/D 固件自证全部通过，幂等性校验通过，白名单 3 条（原 4 条，形态 D 条目 `b0f99108cdb71802` 已根治删除）。
6. **门禁与静态检查**：
   - `node scripts/check-reuse.mjs` 与 `--selftest` 全部通过；
   - `npm run typecheck`（Node + Web + Mobile 三配置）全量通过。
