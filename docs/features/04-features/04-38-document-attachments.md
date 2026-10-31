# 4.38 文档附件能力判定与本地文本提取（PDF / Word / Excel）

- **功能定位（2026-08-16，功能设计补齐）**：CyberSlots 发送 PDF/Word/Excel 附件时不再“一刀切本地提取”，也不“一刀切原生发送”。系统按 **引擎协议固定能力 → 模型能力自动识别 → 用户模型级覆盖 → 失败负缓存** 的决策链，判断每个文档应直接走引擎原生附件通道，还是先本地提取成文本再交给模型。
- **背景/问题**：用户提请「怎么才能让模型识别 pdf、word、excel」并追问“如果引擎和 LLM 支持原生附件，本地提取是不是画蛇添足”。结论：传输靠引擎，理解靠 LLM；只有引擎协议层能原生发文档、且模型确实能理解时，才应该直接原生发送。缺少任何一端，都应本地提取兜底。

## 决策链

```
附件扩展名
  → 引擎固定能力（adapter.nativeDocumentExtensions，非原生一律提取）
  → 用户模型级覆盖（settings.documentAttachments.overrides，* 通配）
  → 引擎/通道默认策略（Kimi KAP / opencode PDF）
  → auto 模式下模型能力自动识别（adapter.modelDocumentExtensions）
  → 失败负缓存（同一 engine+model+ext 曾明确报不支持 → 强制提取）
```

## 引擎固定能力矩阵

| 引擎/通道 | `nativeDocumentExtensions` | 说明 |
|---|---|---|
| Kimi KAP | `.pdf .doc .docx .xls .xlsx` | `POST /files` 上传 + `{type:'file'}` 原生附件块 |
| opencode | `.pdf` | 仅 PDF 有原生文档 file part；Word/Excel 仍本地提取 |
| Kimi ACP / codex / claude / omp / antigravity | 未声明 | 当前无原生文档 part，文档固定本地提取 |

## LLM 能力自动识别

- `EngineAdapter.modelDocumentExtensions()` 可选实现，返回“当前模型能理解的文档扩展名”；`undefined` = 无可靠元数据。
- **opencode**：读取 provider catalog 的 `capabilities.input` 模态数组；**只有**以 `pdf` 开头的项才返回 `{'.pdf'}`（与引擎 `model-request` 的 `startsWith('pdf')` 大小写敏感口径逐字对齐，不认 `document/file/attachment`）。`attachment=false`、模态数组缺失、目录查不到该模型 → 空集合（改本地提取）；`attachment=true` 只表示「有非文本模态」（图片也算），**不得**作为 PDF 依据。
- **codex**：读取 `model_catalog_json.input_modalities`；当前 codex adapter 尚无原生文档 part，该识别结果暂不改变实际发送（仍本地提取），为将来扩展预留。
- **Kimi KAP**：无模型级能力元数据，`auto` 默认信任 KAP 原生上传。

## 用户配置（设置 → 工具 → 文档附件）

- `settings.documentAttachments` 三部分：
  1. `kimiKap`：`auto / native / extract`，默认 `auto`
  2. `opencodePdf`：`auto / native / extract`，默认 `auto`
  3. `overrides`：模型级覆盖数组
- 模型覆盖字段：
  - `engine`：Kimi / opencode（也可手写其他引擎，只有引擎有原生通道时生效）
  - `modelPattern`：支持 `*` 通配，大小写不敏感
  - `mode`：`native` / `extract`
  - `extensions`：可选扩展名白名单（空 = 该引擎全部原生文档类型）
- 其他引擎没有原生文档通道，设置页明确提示“始终本地提取，无需配置”。

## 本地提取实现

- 模块：`src/main/engine/documents.ts`
- `.pdf` → `pdfjs-dist`（legacy build，动态加载）
- `.docx` → `mammoth`
- `.xlsx` → `read-excel-file`（读取全部 sheet，制表符分隔）
- `.doc / .xls` 旧二进制格式不解析，但会生成显式路径附注，提示模型用文件工具读取
- 上限保护：
  - 单文件 > 64MB 跳过自动提取，保留路径
  - 提取文本 > 120,000 字符只内联前 12 万字符并提示分页读取原文件
  - 扫描版/纯图片 PDF 提取不到文本时，提示“可能需要文件工具或视觉能力”

## 原生发送与提取的切换语义

- 若某文档命中 `native`：不本地提取，原附件直接进引擎原生通道。
- 若某文档命中 `extract` 且引擎本可原生发送（用户覆盖/模型能力/失败缓存导致强制提取）：
  - 本地提取文本注入正文；
  - **从附件列表中移除该二进制文档**，避免“一边抽文本一边把不支持的二进制原样塞给引擎”；
  - 正文附注原文件路径，模型仍可用文件工具读取。
- 普通非原生引擎的文档附件：本地提取 + 保留路径（引擎本身只发路径引用）。

## 失败负缓存

- 模块：`src/main/engine/documentFailureCache.ts`
- 原生发送后错误明确指向“不支持该文档类型”时自动记录 `engine + model + ext`。
- 持久化到 `userData/document-native-failures.json`，7 天过期，原子写入。
- 命中后同一组合自动改本地提取。

## 接入链路

- `SessionManager.prompt / steer / command / skill / setGoal` 全链路统一：
  - 等 adapter 就绪后取 `documentPlan(s)`；
  - 文档增强后再做图片视觉转写（原 Vision Bridge 顺序不变）；
  - 强制提取的文档从附件列表移除。
- 发送失败兜底：`prompt` catch 中自动尝试把“不支持文档类型”错误写入负缓存。

## 交接 / 重播链路（2026-10-30，功能设计补充）

发送链路（`prompt / steer / command / skill / setGoal`）之外，**fork、切引擎、赛马角色、undo 重播、resume 降级补种**过去都把非图片附件统一渲染成 `（附件: <path>）`，PDF/Word/Excel 正文不随历史进入目标引擎。属「只规划了发送入口、漏了交接/重播入口」的功能设计遗漏。补齐后的行为：

- **新模块 `src/main/engine/handoverDocuments.ts`**：`prepareHandoverDocuments(messages, nativeExtensions, options?)`
  - 目标本次可原生收（由 `SessionManager.documentPlan` 统一判定：引擎协议能力 × 用户策略 × 模型模态 × 失败负缓存）且单份 ≤8MB、合计 ≤12MB、最多 2 份 → 读成 base64 交 codec 内联（opencode import 的 user `files`：`{data,mime,source,name}`）；
  - 其余 → 复用 `documents.enrichTextWithDocuments` 本地提取，按 `【附件 N（name，已自动提取文本）】` 注入该条 user 正文；提取失败保留「失败原因 + 路径」；原 `attachments` 路径保留，信息不丢；
  - 无任何改写时原样返回入参数组引用（调用方按引用判等）。
- **能力闸门**：协议级注入时若目标模型目录查不到 / 模态数组缺失，**不赌原生**（本地提取）；用户显式 `opencodePdf='native'` 或模型级 override=native 由 `documentPolicy.isDocumentNativeForced()`（含 overrides）让位，编排层不直读引擎专属设置键。
- **opencode 模型级判据**：`OpencodeAdapter.modelDocumentExtensions` 只认模态里以 `pdf` 开头的项；`attachment=true` 不再作为 PDF 依据（旧判据会把 `text+image` 模型判成原生，PDF 被引擎替换成错误文本，模型只能回答读不了）。
- **接线**：同引擎 fork 种子、切引擎文本种子、文件级原生 encode（claude/codex/omp/dsh）、opencode 协议级注入（`ctx.handoverDocuments` → import `files`）、赛马宿主历史 → 角色会话、undo 重播、`seedHistoryFor`（resume 降级 / 注入失败回落）、`session.contextLost`（同步事件先落路径种子，后台升级为含正文并登记 `seedInflight`，紧跟的 prompt 会等待）。
- **出口判据**：预投递闸门收窄重生成同样走文档兑现；全量档一律按**实际种子长度**补判（不再只在含图/含文档时补判），超窗在建立会话前拒绝；赛马落库用原始消息（提取正文只进 seed/产物，避免角色气泡污染与协议注入二次提取）。
- **边界**：压缩摘要的文档附录见下节「压缩边界后的文档兑现」；本条只覆盖发送/交接主链路。

> 验证（2026-10-30 交接/重播文档兑现）：定向 7 个测试文件 253 例全绿（`handoverDocuments.test.ts` / `SessionManager.nativeInject|seedGate|undo.test.ts` / `OpencodeAdapter.test.ts` / `documentPolicy.test.ts` / `opencodeCodec.test.ts`）；`test/helpers/minimalPdf.ts` 收口 4 处 PDF 测试替身。按契约 417 未跑全量。

### 压缩边界后的文档兑现（2026-10-31 补齐）

**背景 / 根因（功能设计遗漏）**：发送链路与交接主链路都已兑现文档，但**压缩边界**这条路径漏了：会话触发压缩后，`resolveCompactedHistory` 会把压缩前的原始 user 消息（含 `attachments`）整段替换成摘要。旧实现拿不到引擎原生摘要时，`buildPreCompactionDigest` 只走 `serializeHistoryFitted`，文档退化成 `（附件: /path.pdf）`；所有 `prepareHandoverDocuments` 都在解析器**之后**调用，只能看到压缩后的增量 —— 压缩前那份 PDF 永远补不回来。另有两个叠加缺口：① 摘要轮是 resolved history 的第一轮，外层 40k 种子 fitter 会从最早轮次起整轮省略，把摘要连同附录一起丢掉；② 多跳交接（A→B 再压缩）时，A 的旧摘要只是普通 user 消息，同样会被 B 的 digest fitter 省略。

**实现**：

- **异步解析 + 同步预检（`src/main/engine/compactionHistory.ts`）**：新增异步 `resolveCompactedHistory`；只在 **digest 路径**先兑现压缩前文档，原生摘要可用时直接返回、不做 pdfjs。原同步实现保留为 `resolveCompactedHistorySync`，`planSwitchMeasurement` 继续同步调用（预检仍是文本种子下界，契约 469）。四个交付点全部改为 `await`：同引擎 fork 种子、协议级注入、`seedHistoryFor`（resume 降级 / 注入失败回落）、切引擎交接。
- **摘要独立附录（`src/main/engine/handoverDocuments.ts` / `documents.ts`）**：`prepareHandoverDocuments` 新增 `collectDocumentText` 模式，只收集文档分段、**不改写压缩前消息**；`enrichTextWithDocuments` 新增每份 `maxCharsPerDocument` / 合计 `maxTotalChars` 与 `sections` 输出。文档正文作为摘要的独立附录拼在 `<compaction_summary>` 内，**不参与 `serializeHistoryFitted` 的整轮省略/尾部截断**；附录 4k/份、8k 合计，超限写明「仅内联前 N 字符」或「另有 N 份未提取 + 具体路径」（契约 465）。
- **40k 总预算**：有文档附录时，对话 digest 让出附录实际长度；intro、改动文件清单、摘要标签也计入预留，整条摘要消息仍压在 `SEED_MAX_CHARS`（40k）地板内，避免 fork/重播种子自己的 fitter 把摘要整轮省掉或硬截断。
- **种子摘要钉住（`serializeHandoverHistory`）**：8 个种子序列化点（fork / 切引擎 keep-prose / `seedHistoryFor` / 收窄重生成 / undo / contextLost / keep-prose 预检等）改用该函数。摘要轮（id 前缀 `compact-summary-`）不参与预算裁剪，其余历史按剩余预算正常 fit；没有摘要轮时逐字退化为 `serializeHistoryFitted`。
- **多跳继承（`pullChainedSummaries`）**：把历史里的前任 `<compaction_summary>` 抽成摘要前段（源消息去掉块本身），不参与本轮 digest fitter 的整轮省略，避免 A→B→C 多跳时上一跳的文档正文丢失。
- **协议级延迟注入不白解析**：切引擎时先判定是否走协议级 pending inject；是则解析器传 `withDocuments:false`，只做估算，真正注入时再从原始历史解析一次。
- **出口判据与副作用**：全量档按实际种子长度补判（含压缩摘要 / 文档附录）；拒绝时回收刚 fork 的 worktree，避免孤儿检出。

**验证**：定向 5 个核心测试文件 **78 例全绿**（`compactionHistory.test.ts` / `handoverDocuments.test.ts` / `documents.test.ts` / `SessionManager.seedGate.test.ts` / `SessionManager.nativeInject.test.ts`）；8 个相邻 SessionManager 套件 **143 例全绿**（合计 **221 例**）；本任务触及文件用隔离 `tsconfig` 跑 `tsc` **status 0**；新增「外层 fitter 丢摘要 / 多跳继承 / 40k 地板 fork」用例均做过反例（退回旧实现即红）。按契约 417 **未跑全量**。

**边界 / 残留**：压缩前文档以文本附录交付，不再保留原生文件块（压缩后增量仍可走协议级原生内联）；引擎原生摘要仍优先，其是否包含 PDF 取决于引擎压缩器；8k 文档总预算是软上限（分段头/说明/分隔符可能略超）；实际长度闸口仍在 worktree fork 之后，拒绝时已回收，但 cleanup 自身失败/进程中断仍可能留孤儿；`resolveCompactedHistorySync` 仍导出，新增交付点必须走异步版。

**待用户实测**：附 PDF → 触发自动压缩或 `/compact` → 同引擎 fork / 切引擎 / resume 降级 → 问「总结那份 PDF」；期望模型能读到正文，且同一段正文只出现一次。

## 相关改动文件

- `src/main/engine/documents.ts` / `documents.test.ts`
- `src/main/engine/documentPolicy.ts` / `documentPolicy.test.ts`
- `src/main/engine/documentFailureCache.ts` / `documentFailureCache.test.ts`
- `src/main/engine/EngineAdapter.ts`（`nativeDocumentExtensions` / `modelDocumentExtensions`）
- `src/main/engine/kimi/KimiKapAdapter.ts`（KAP 全文档原生 + Office MIME）
- `src/main/engine/opencode/OpencodeAdapter.ts`（PDF 原生 + catalog 自动识别）
- `src/main/engine/codex/CodexAdapter.ts`（input_modalities 自动识别预留）
- `src/main/engine/SessionManager.ts`（统一决策/过滤/失败缓存接线；交接/重播八条链路接线）
- `src/main/engine/compactionHistory.ts` / `compactionHistory.test.ts`（压缩边界异步解析、摘要独立附录、`serializeHandoverHistory` 种子摘要钉住、多跳继承摘要）
- `src/main/engine/handoverDocuments.ts` / `handoverDocuments.test.ts`（交接期文档兑现：内联 or 提取）
- `src/main/engine/codec/types.ts` / `codec/opencodeCodec.ts` / `opencodeCodec.test.ts`（`ctx.handoverDocuments` → import `files`）
- `src/main/engine/SessionManager.nativeInject.test.ts` / `SessionManager.seedGate.test.ts` / `SessionManager.undo.test.ts`（交接/种子/撤销锚点）
- `test/helpers/minimalPdf.ts`（共享 PDF 测试替身）
- `src/main/config/settings.ts` / `src/shared/types.ts`（`documentAttachments` 设置）
- `src/renderer/src/components/SettingsDocuments.tsx` / `SettingsView.tsx` / `i18n.ts`

> [← 返回总览](../index.md)
