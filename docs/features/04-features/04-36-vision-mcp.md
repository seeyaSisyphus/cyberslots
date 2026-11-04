# 4.36 视觉 MCP / Vision Bridge —— 已于 2026-11-03 移除

> **状态：功能已下线（用户决策，A 档整条子系统移除）**。本文件保留为**历史索引与兼容说明**，不再描述现行功能；原技术细节文档 `docs/vision-mcp.md` 已随功能删除。原「视觉转写提示词注入守卫」契约（契约 124）已标记废止。

## 移除原因

视觉 MCP（Vision Bridge）的设计前提是**给纯文本模型补眼睛**：发送前把图片经用户配置的视觉模型转写为文字，再注入消息文本；同时向引擎注入 `cyberslots-vision` MCP，让模型能主动 `view_image` / `sample_color` / `measure` / `compare`。

当会话模型全部具备图片输入（多模态）后，该前提消失：转写反而多一次外部 API 调用、多一段发送等待、多一套失败/超时/降级链路，且会把原图从附件中移除。用户决策「去掉视觉转写相关代码，现在都是多模态模型，不需要视觉转写了」，按 A 档移除整条子系统。

## 删除面（22 文件）

- **主进程视觉核心**：`src/main/vision/` 整目录（`VisionService`、`color`、`geometry`、`limiter`、`measure`、`stream` 及测试）、`src/main/engine/visionBridge.ts`（+test）、`src/main/engine/session/HistoryImageCache.ts`（+test）。
- **共享层**：`src/shared/vision.ts`、`src/shared/visionQuery.ts`（+tests）；`VisionSettings` / `VisionTarget` / `vision.progress` 事件 / `EngineSwitchFit.historyImagesBridged` / `PublicSettingsPatch.vision`（手机写入口）等类型与字段；内置 MCP 的 `vision` 域。
- **投递与交接**：prompt / steer / 斜杠命令 / 技能 / `setGoal` 的图片自动转写、历史图片补注（`buildHistoryImageNote`）、发送等待上限降级与 note/block 失败策略、`session:vision-skip-history`、`textedImages`、转写进度事件与渲染层指示/跳过按钮；切引擎 / fork / undo / 赛马交接不再因「视觉名单命中」否决原生交接。
- **设置与渲染层**：设置页「视觉 MCP」整页（`SettingsVision.tsx`）、模型名单与测试连接、设置搜索索引、存储分类、i18n 文案（`vision*` 约 50 键）；`chatStore.visionProgress` 与 `MessageList` 的转写指示。
- **手机端**：设置入口下架、写 patch 的 `vision` 字段删除。
- **脚本**：`scripts/e2e-vision-probe.ts`。

## 保留与兼容（有意不删）

- **多模态直发**：`imageCap`、`attachments`、各适配器图片内联链路、`withoutForcedExtractedDocuments` 与文档附件本地提取（PDF / Word / Excel）完整保留；文本种子中的历史图片回落为 `附件: <path>`。
- **旧配置清理**：旧 `settings.json` 的 `vision` 块（含明文 apiKey）在首次读取时 sanitize 后一次性落盘剔除；损坏文件不覆盖。
- **旧手机包兼容**：`PublicSettings.vision` 保留只读桩 `{ enabled: false }`（旧缓存 PWA 会读该字段，删掉会白屏，契约 99）；手机写 patch 被白名单静默忽略。
- **历史用量**：`usage-direct-ledger.json` 中 `engine:'vision'` 行只读保留，仍计入总额、不进入按引擎聚合；不再产生新行。
- **残留目录**：`userData/vision-mcp/` 不自动删除（已失效的本地 loopback 脚本/会话配置，无监听方）。
- **周边复用**：`resolveClaudeActualModelId`、通用 `directUsage` 台账、`mcpLoopback` / `mcpServerScript` 通用内核与 browser/computer 两域保留。

## 验证

`npm run typecheck` 四配置 0 错误；`npm run check:ci:static` 33/33 全绿；定向 60 个改动/受影响测试文件 923 例全绿；全量 14271 例通过（3 例失败均为 `ContextOverflowRail.test.tsx` 存量问题，已确认与本改动无关）；覆盖率六分区均不低于基线。**待用户实测**：设置页无「视觉 MCP」、发图无转写进度与图片描述、引擎工具清单无 `cyberslots-vision`、旧手机端设置页不白屏。
