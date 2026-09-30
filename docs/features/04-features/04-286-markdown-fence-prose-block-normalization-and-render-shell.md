# 4.286 模型正文 Markdown 渲染唯一壳与围栏内容检验归一（正文误渲染代码块根治 · 判定层从语法配平翻转为结果校验 · check-reuse R4 AST 门禁 · MdCodeBlock prose 降级 · 全语料不变量回归 · 契约 277）

## 1. 用户诉求与设计根因

用户在移动端使用会话查看长回复时发现在线排版异常，反馈并附真实事故样本：
> **「这显示有问题，并非代码块吧？手机端这个问题改了很多次，每次都是改好了指出的场景，然后过几天在其他场景又有问题。这次要彻底根治，要揪出问题的根源」**

事故现场精准定位：会话 `af0ab84c-24c8-4c8c-8d3c-c9842f9f31a2` / 消息 `202deffe-4ed1-4a4b-ac99-3d9fa6a38392`（97 行 / 3359 字符）。整篇包含 Markdown 三级标题、有序编号列表、TypeScript 真实代码块及两段 ASCII 泳道示意图的长文本，在双端被直接包进了一张巨型代码卡片，正文排版全灭。

### 根因深度剖析：功能设计遗漏收口（配平早退 + 语法特征单一 + 站点接线失守）

通过对真实落库原文逐字节复核与历史多轮修复逻辑比对，确认以往「改一次好一次、换场景又复发」的本质是**设计层面的四大结构性遗漏**，属于典型的功能设计遗漏收口：

1. **判定层前置早退缺陷（`src/shared/mdFence.ts:173`）**：
   既有修复逻辑将 `hasUnclosedFence(text)` 作为前置早退门禁（「扫描到文末发现仍有未配对开栏才进入修复」）。而本次事故样本中，第 1 行开栏（`` ``` `` 后紧粘整句中文）在第 19 行被内层真实代码块的裸闭栏（`` ``` ``）**提前配平**，全文在其后结构上再无未闭合围栏。旧扫描器直接判定「围栏已平衡」，当场早退退出，一行未改（实测 `hasUnclosedFence === false`，`repairStrayFence(text) === text`）。**事实证明：语法配平 $\neq$ 渲染意图正确**。
2. **判据仅关注「围栏语法签名」，缺失「块内内容校验」**：
   旧判据仅依赖「围栏长什么样、是否紧贴上一行、是否位于文首」等外围语法特征，从未在 AST 或行级语义上检验「这个围栏包裹的内容到底属于代码还是自然语言正文」。模型一旦以非预期方式产生语法配平包裹，纯语法判据必定全盘击穿。
3. **渲染站点各自为政、自觉接线且接线不齐**：
   经独立清点，全仓共有 19 个非测试 `ReactMarkdown` 渲染站点。各站点需要手动引入 `repairStrayFence`，导致严重接线漂移：
   - 桌面端：`MessageItem.tsx:2531`（赛马结果卡，承载模型产出）此前完全裸渲染，未做任何围栏预处理；另有 6 处渲染站点缺失 `pre: MdPre` 覆写；
   - 移动端：`ApprovalCard.tsx`、`RaceArtifactSheet.tsx`、`RaceDecisionCard.tsx` 3 处站点将**未归一的原始文本**错误喂给了 `MdFenceScope` 折叠闸门，导致折叠高度与正文内容脱节。
4. **缺乏构建期强约束门禁与全语料不变量防线**：
   新页面或新卡片接入 Markdown 渲染时，没有任何静态或 CI 机制阻止开发者直接编写裸 `<ReactMarkdown>`；缺乏对历史海量消息语料的不变量扫描，无法在代码合入前证明「真代码块零误伤」。

---

## 2. 核心决策与落地方案

针对上述四大根因，全面推翻「打补丁式修围栏」思路，建立「判定层结果校验 + 双端唯一渲染壳 + 兜底自检降级 + 构建期 AST 门禁 + 全语料不变量」的五层防御纵深。

### ① 判定层从「语法配平」翻转为「结果校验」（`src/shared/mdFence.ts`，唯一真源）

- **全配对扫描解耦闭合前置**：新增 `analyzeFences(text)`，执行单趟 $O(n)$ CommonMark 规范扫描（缩进 $\le 3$ 空格、反引号 info 不含反引号、闭栏同字符且长度 $\ge$ 开栏），产出文本中**全部**已配对块（含已闭合块）与未配对开栏，彻底废除「未闭合才分析」的早退限制。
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
  1. `normalizeMarkdownForRender(text)` 执行内容级围栏归一化（带 `useMemo` 缓存）；
  2. `MdFenceScope` 折叠上下文必须注入**归一后文本**（彻底根除折叠高度与正文错位）；
  3. `ReactMarkdown` 解析，`pre` 标签强制绑定为 `MdPre`。
- **全站站点全量收口**：
  - 桌面端：`MessageItem.tsx`（正文、Plan 卡预览、Plan 弹窗、**赛马结果卡裸渲染收敛**）、`PlanDocPanel.tsx`、`SubagentTranscript.tsx`（两处）、`race/RaceView.tsx`、`race/JudgePanel.tsx`、`race/ArtifactZoom.tsx`、`race/ArtifactsPreview.tsx`（两处）、`workspace/FilePreview.tsx` 全量收归 `MdRender`，移除散落的本地修复调用；
  - 移动端：`MdBody.tsx`（`Md` / `MdInline`）、`ApprovalCard.tsx`、`RaceArtifactSheet.tsx`、`RaceDecisionCard.tsx` 全量收归 `MdShell`，统一消费归一后文本；
  - **显式在册豁免**：手机端 `workspace/FilePreviewView.tsx` 属于工作区纯磁盘代码/文档文件查看器，非模型生成正文，必须 100% 保真呈现文件原始内容，予以显式豁免并在门禁中登记理由。
- **渲染与数据边界分离**：
  归一化处理仅发生在 UI 渲染组件入口处。落盘持久化数据、用户点击「复制回答」、导出功能以及赛马 `transcript()` 角色间交接，一律使用模型原始输出文本，绝不篡改历史与交接数据。

### ③ 双端 `MdCodeBlock` prose 兜底自检（防御纵深）

为防范极端未覆盖场景，在代码块渲染组件 `MdCodeBlock.tsx` 挂载第二道防线：
- 若渲染到达 `MdCodeBlock` 的代码块内容被 `shouldRenderCodeBlockAsProse` 判定为正文结构，且其语言标签非豁免语言（`markdown` / `md` / `text` / `txt` / `diff` / `mermaid` / `html`），组件将其降级为细边框文本段落渲染；
- 挂载 `data-md-prose-fallback="true"` 契约属性供机器断言；**只改外观、不改任何文本内容与行号**；
- 裸围栏（语言为空）不触发降级，确保 ASCII 示意图与线框文本的原生等宽排版。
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
  - 遍历本机 700+ 会话存储目录中的全量 5.3 万条文本消息；
  - 断言核心不变量：凡开栏语言为空或非语言标识的代码块，块内不得包含 ATX 标题、表格分隔行与有序列表；
  - 验证反向红线：全语料库中所有合法真代码块（5.2 万条）归一化前后**改动计数为 0（逐字节完全一致）**；
  - 幂等性断言 `normalize(normalize(x)) === normalize(x)` 100% 成立；
  - 白名单 4 条严格留档且附带 16 位哈希与 20 字以上合理解释（录制回执数据块与 ASCII 示意图保持）。
- **`md.fence` 观测闭环**：
  双端渲染壳集成观测打点，仅在触发摘除围栏或触发自证拒绝时按 scope `md.fence` 输出日志；严禁记录消息正文，仅记录 `{ action, round, removed, path, hash, chars, sessionId, messageId }`；通过脚本 `--find <hash>` 可对全语料重扫反查定位问题消息，形成复发排查闭环。
- **交付清单生成器 `scripts/md-fence-manifest.mjs`**：
  按 7 笔提交精确取数，解决多会话并发开发时因未提交工作区 diff 干扰而导致的改动清单失真问题。

---

## 3. 研发规范沉淀

在根目录 `AGENTS.md` 沉淀第 277 条强制契约：

> **277. 模型正文 Markdown 渲染唯一壳收敛与内容检验归一及 prose 兜底契约（强制）**：全应用模型正文渲染必须经过统一渲染壳（桌面 `MdRender` / 手机 `MdBody.MdShell`），严禁在业务站点编写裸 `<ReactMarkdown>` 或手写 `pre:` 覆写（由 `check-reuse` R4 规则在 AST 层面硬性守卫，仅允许带理由注释的数据白名单）；壳内按严格顺序执行：① `normalizeMarkdownForRender` 归一（`analyzeFences` 全扫描解耦未闭合前置，内容结构特征 `looksLikeProseBlock` 与开栏 info 非法或紧贴上文的错位签名双重合取，仅摘除围栏行本身，$\le 3$ 轮迭代自证 $\text{post} \subseteq \text{pre}$ 生效，真代码块 0 误改，保留未闭合保守处理）；② `MdFenceScope` 必须消费归一后文本；③ `pre` 固定挂载 `MdPre`；双端 `MdCodeBlock` 内建块级自检兜底，非豁免语言（非 markdown/diff/mermaid/html 等）若被判为正文则降级为细边框文本段落（`data-md-prose-fallback`，只改外观不改内容）；归一只作用于渲染输入，严禁污染复制原话、导出及赛马 transcript 交接。

---

## 4. 验证与测试

1. **真实事故固件双端渲染锚点**：
   - 固件 `src/shared/mdFenceIncident.ts` 完整固化事故原文（97 行 / 3359 字符）与旧逻辑失败证据（`hasUnclosedFence === false`）；
   - 桌面端 `MessageItem.incident.test.tsx` 与移动端 `MdBody.incident.test.tsx` 针对同一固件运行，共用同一 mdast 节点断言：
     - `### 一、现状：底层已通，前端为什么还锁着？` 确认为 `h3` 标题；
     - `1. **历史包袱（已失效）**：` / `2. **底层已解决**：` 确认为有序列表；
     - `resolveRoleAgentPreset` 代码块确认为 `ts` 语言代码卡；
     - 两处 ASCII 示意图确认为各自独立的裸围栏代码卡；
     - 全文共且仅有 3 张代码卡，彻底消除吞没正文的巨型代码卡；双端 92 项测试全绿。
2. **双端 prose 兜底自检独立锚点**：
   `MdCodeBlock.test.tsx` 双端断言非豁免语言内容命中正文时挂载 `data-md-prose-fallback="true"` 并降级渲染，豁免语言与真实代码块不降级，37 项测试全绿。
3. **全语料库不变量断言**：
   运行 `node scripts/md-corpus-audit.mjs --assert`，5.3 万条现存消息不变量违规数为 0，真代码块误改数为 0，幂等性校验通过。
4. **门禁与自检实证**：
   - `node scripts/check-reuse.mjs` 与 `--selftest` 全部退出码 0 通过；
   - 运行 `node scripts/md-fence-failability.mjs`，执行可失败性自检：
     - 故意将判据阈值改坏（`PROSE_MIN_HITS: 2 → 99`），12 个用例立刻翻红；
     - 在真实业务站点植入裸 `<ReactMarkdown>`，门禁立刻精准拦截并报红 `PlanDocPanel.tsx:445`；
     - 临时改动随后全部通过 sha1 校验原样恢复。
5. **滚动性能复测**：
   运行手机滚动探针 `probes/_probe-react-commit.cjs`，实测 10 秒内产生 648 次 commits（25 commits/s），commit 间隔中位数 $p50 = 3\text{ms}$，证明归一化缓存未破坏渲染性能。
6. **静态检查**：
   在纯净提交树运行 `npm run typecheck`，Node / Web / Mobile 三配置全部退出码 0。
