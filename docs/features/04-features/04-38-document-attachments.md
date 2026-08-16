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
- **opencode**：读取 provider catalog 的 `attachment` / `input` 能力；`attachment=false` 或输入模态明确排除文件/PDF 时返回空集合，明确支持时返回 `{'.pdf'}`。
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

## 相关改动文件

- `src/main/engine/documents.ts` / `documents.test.ts`
- `src/main/engine/documentPolicy.ts` / `documentPolicy.test.ts`
- `src/main/engine/documentFailureCache.ts` / `documentFailureCache.test.ts`
- `src/main/engine/EngineAdapter.ts`（`nativeDocumentExtensions` / `modelDocumentExtensions`）
- `src/main/engine/kimi/KimiKapAdapter.ts`（KAP 全文档原生 + Office MIME）
- `src/main/engine/opencode/OpencodeAdapter.ts`（PDF 原生 + catalog 自动识别）
- `src/main/engine/codex/CodexAdapter.ts`（input_modalities 自动识别预留）
- `src/main/engine/SessionManager.ts`（统一决策/过滤/失败缓存接线）
- `src/main/config/settings.ts` / `src/shared/types.ts`（`documentAttachments` 设置）
- `src/renderer/src/components/SettingsDocuments.tsx` / `SettingsView.tsx` / `i18n.ts`

> [← 返回总览](../index.md)
