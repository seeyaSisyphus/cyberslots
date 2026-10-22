# 4.329 手机端非图片附件上传（六入口统一 · 跨端投影 · 引擎兜底）

> 用户提问「手机端只能上传图片，不能上传其他文件，各个引擎应该支持上传其他附件的吧，怎么设计界面呢？对话，赛马，sidechat」，随后追问「还有其他位置吗？自动任务里？」并要求「设计一套开发架构，让本功能开发更简单，项目更好维护，不容易出bug」。实地盘点确认：**移动端涉及附件上传的入口共 6 个**（主对话 / 长文放大 / 自动任务 / 赛马发令 / 赛马泳道追问 / Sidechat），全部被硬编码为只收图片；主进程 `ingestAttachments` 也只放行 4 种图片 MIME，而底层文档提取通道（PDF / Word / Excel / 文本）早已存在。属**功能设计遗漏补齐**。

## 一、统一架构（单一真源，禁止逐入口各写一份）

| 层 | 落点 | 职责 |
| --- | --- | --- |
| 共享策略 | `src/shared/mobileAttachmentPolicy.ts` | 扩展名 → 规范 MIME 单一表；文档白名单 / 可执行黑名单；图片+文档**分桶**额度与合计 16MiB；`planAttachments` 纯函数（类型/张数/体积唯一校验实现）；`displayAttachmentName`（去落盘 uuid 前缀）；`isRemoteUploadPath`（按**目录段**判定手机上传件） |
| 主进程接收 | `src/main/remote/attachmentStore.ts` + `rpcHandler.ts` | `planRemoteAttachments` 先校验后落盘（拒绝永远先于落盘与消息落账）；`saveRemoteAttachments` 落 `userData/remote-attachments/<sessionId>/<uuid>-原名.ext`；`sessionAttachmentLimits` / `raceAttachmentLimits` / `cronAttachmentLimits` 按路径给额度；`mergeAttachmentParams` 合并旧 `images` 与新 `attachments` |
| 移动端服务 | `mobile/src/services/attachments.ts` | 选择器派发（复用 `triggerPickerInput` 的 `click()` 单一通道，契约 358）；`addDocumentFiles` 占位 → 顺序读取 → 原位替换；`documentDraftIssue` 四出口；`mergeAttachmentPayload` 合并载荷；`attachmentSendErrorMessage` 机器码 → 本地化文案 |
| 草稿状态 | `mobile/src/hooks/useDocumentDrafts.ts` + `remoteStore.draftDocs` | 按会话隔离的文档草稿（纯内存）；队列项 `documentDatas` / `documentCount`（持久化剥离 base64）；撤销回填；`makeUndoTimeoutMs` |
| 共享 UI | `mobile/src/components/AttachmentChip.tsx` + `AttachmentDraftRow.tsx` | 文档胶囊；`ImageDraftRow` / `DocumentDraftRow` / `FileChipDraftRow` / `HiddenAttachmentInput` / `AddFileMenuItem` / `DocumentPickButton`；六入口共用同一几何 |
| 双端投影 | `settingsProjection.ts` / `UserDocumentChips.tsx` / `queueAttachments.ts` | 手机上传文档单列 `documentCount` / `documentNames`，**不得**混进 `fileAttachments`（否则手机端会把它当工作区文件胶囊，点开必然失败） |

### 文件名与信任边界（安全）

- **分类与落盘共用同一套文件名归一**：`normalizeAttachmentFileName` 先去路径段、控制符、Windows 非法字符 `<>:"|?*`、尾随点/空格，`extOf` 再取扩展名。缺这层时 `setup.exe ` / `setup.exe.` / `setup.ex<e` 都能绕过可执行黑名单，落盘时被清洗成 `setup.exe` 交给引擎。
- **查表必须 own-property**：`MOBILE_ATTACHMENT_MIME_BY_EXT` 的读取一律 `Object.hasOwn` 守卫，否则 `a.constructor` / `a.__proto__` 会命中 `Object.prototype` 键并被判成文档。
- **有扩展名但不在白名单 → 一律拒绝**（不再按浏览器 MIME 回落）；仅「无扩展名」（旧客户端图片名 `photo-1`）才用 MIME 判类。安卓选择器常把 `.zip` / `.mp4` 报成 `text/plain`，回落等于白名单失效。
- 额度按 **base64 字符数**计量，合计 16MiB 低于 relay ⇄ host 的 32MiB 整帧硬闸。

## 二、六个入口

| 入口 | 文件 | 交互 |
| --- | --- | --- |
| 主对话 | `mobile/src/pages/SessionPage.tsx` | ＋ 菜单新增「添加文件」（与「相册图片」严格同几何 36px）；输入卡内部顶端文档 chip 行；发送 / 排队 / 断网本机队列 / Goal / steer / 编辑回填全链路带文档 |
| 长文放大 | `AttachmentDraftRow.tsx` 的 `ExpandedInputSheet` | 卡片内文档 chip 行 + 底栏文件按钮（32px 幽灵钮） |
| 自动任务 | `mobile/src/components/CronSheet.tsx` | 底栏图片 / 文件两个 28px 按钮；文档 chip 带体积；保存载荷 `name/mime/dataBase64`；旧路径附件去 uuid 展示 |
| 赛马发令 | `mobile/src/components/RaceFireSheet.tsx` | 「任务附件」区图片 / 文件双按钮；文档随 `race.create` 的 `attachments` 上送（服务端与旧 `images` 合并） |
| 赛马泳道追问 | `mobile/src/components/RaceLaneSheet.tsx` | 追问输入框文件按钮；文档随 `race.steer` 上送；换道 / 关层清空代际守卫 |
| Sidechat | `mobile/src/components/SideChatOverlay.tsx` | 底栏图片 + 文件双 32px 按钮；纯文档可发送；失败恢复文档草稿；发送在途禁用附件入口 |

发送前判据顺序统一为 **张数 → 处理中 → 类型 → 体积**（`documentDraftIssue` / `attachmentDraftIssue`），命中即保留草稿并 toast，绝不清空输入。

## 三、跨端投影与队列（本轮收口）

1. **队列快照与消费通知必须同批透传三个字段**：`imageCount` / `documentCount` / `fileAttachments`。此前主进程只手写 `imageCount`，手机端 PWA 刷新后（本机 `documentDatas` 已被持久化层剥离）synced 队列行连「有文档」都看不到。字段清单与类型闸下沉 `settingsProjection.pickQueueAttachmentFields`，`handleQueuesSync` 与 `handleQueueConsumed` 共用。
2. **桥接气泡的文档占位**：`session.queueConsumed` / steer 桥接的 pending 气泡在消息落账前只有 `documentCount`（没有文件名）。`MessageBubble` 在 `documentNames` 缺失时按差额渲染 `attachmentFile` 通用占位 chip，并把 `hasDocuments` 传给 `resolveUserBubbleLayout`——纯文档占位同样走实体块等宽环带（契约 239/165）。
3. **桌面气泡只读胶囊**：`UserDocumentChips` 按「非图片 + `remote-attachments` 目录段」判定，渲染去 uuid 前缀的文件名 + 类型图标；工作区文件引用仍由正文魔法贴切分，绝不重复展示。
4. **持久化纪律**：`remotePersist` 剥离 `imageDatas` / `documentDatas`，只保留张数；本机队列补发前若 `documentCount > 0` 而载荷缺失，**必须**确定性失败并回填输入框，不得静默只发正文。

## 四、回退超时按载荷缩放（本轮收口）

`session.undo` 的响应体含手机上传文档的**完整 base64**（单条合计可达 10MiB，JSON 后约 13.4MB）。固定 120s 对「3 份 PDF」这类合法提问仍会超时，而超时后服务端已截断消息、手机端只走止损（正文按预览回填、文档无法恢复）。

- `makeUndoTimeoutMs(documentCount)` = `min(600s, 120s + 90s × 文档张数)`，`NaN` / 负数防御。
- 张数取自被回退消息的 `documentCount`（主进程不向手机端下发附件本体）。
- 无文档时恒等于基线，行为与旧版完全一致。

## 五、引擎兜底：非图片附件不得静默丢弃（OMP）

OMP 的 `prompt` / `steer` RPC 只接受 `images`，协议没有文件块。此前适配器把非图片附件直接丢掉，而 `SessionManager` 的文档文本提取只覆盖 `nativeExtensions` 之外的扩展名——命中 native 名单的文档仍以原路径下发，于是 `.txt/.md/.csv/.json/代码` 在 OMP 上对模型完全不可见，纯文档消息还会被「空消息」红线直接拒绝。

- `src/main/engine/omp/attachmentNotes.ts`：`partitionOmpAttachments` 把可内联图片送 `images`，其余（含超大 / 损坏 / 缺失的图片）降级为 `[附件] <path>` 正文注记；`withAttachmentNotes` 先诉求后路径。
- 注记格式与 `SessionManager` 的 goal 通道（`[附件] ${p}`）、codex / opencode 的路径附注同构——引擎用自己的文件工具按路径读取，不依赖后端能力。
- 空消息红线判据改为「注记后的正文」：纯文档不再被误杀，但「无正文且无附件」仍拒发。
- 其他引擎（codex / claude / opencode / dsh）已有同构路径注记，无需改动。

## 六、验证

- 定向回归（排除 `.tower` 工作树副本）：`mobile/src/pages/SessionPage*` + `mobile/src/components/{MessageBubble,Attachment*,SideChatOverlay,CronSheet,RaceFireSheet,RaceLaneSheet}` + `mobile/src/services/attachments` + `src/shared/{mobileAttachmentPolicy,userBubbleLayout}` + `src/main/remote/{attachmentStore,rpcHandler.attachmentDocs,rpcHandler.mobileImages,rpcHandler.raceSteer,settingsProjection}` + `src/renderer/src/store/chatStore.queueProjection` —— **124 文件 / 783 例全绿**。
- OMP 附件注记：`src/main/engine/omp/OmpAdapter.attachments.test.ts` **7 例全绿**；连同 `OmpAdapter.test.ts` / `.ui` / `.subagent` 共 **4 文件 / 88 例全绿**。
- 契约 203 能红自检：删掉 `partitionOmpAttachments` 的注记分支 → **5 例转红**，恢复即绿；`makeUndoTimeoutMs` 改回固定值 → 线性放大用例转红。
- `typecheck:node` / `typecheck:mobile` / web tsc 通过；`lint-guard` 本模块文件 0 违规；`check-reuse` OK。
- 按契约 417 **未跑全量**。

## 七、边界（如实声明）

- **OMP 只做路径注记，不做原生文件上传**：引擎侧能否读到内容取决于它自己的文件工具与路径可达性；这是协议能力边界，不是本端的假成功。
- **文档不压缩**：图片走 canvas 降档，文档一律原字节读取；单文件 8MiB、合计 base64 10MiB 在**选择时**即拦截，避免把超大文件读进内存再拒。
- **待用户实测（真机 PWA）**：① 主对话 ＋ → 添加文件 → 选 PDF → 发送 → 桌面气泡出现文档名、引擎回复能引用内容；② 长文放大框文件按钮；③ 自动任务保存后重开 chip 仍在；④ 赛马发令 / 泳道追问带文档；⑤ Sidechat 纯文档发送；⑥ 忙碌或断网时带文档发送 → 队列行出现文档徽标、恢复后补发；⑦ 回退带 3 份文档的提问 → 文档回到输入框草稿且不超时。

## 八、文件选择器 accept 禁用扩展名 token（2026-10-22 真机报障修复）

用户报障：「点击添加文件怎么只有录像和照片视频」——弹出的不是文件选择器，而是 Android 系统媒体选择器（相机 / 相册）。

**根因（纯代码 bug，非设计遗漏）**：`DRAFT_DOCUMENT_ACCEPT` 原先由扩展名派生（`.pdf,.doc,.docx,…`）。Chromium 会把 accept 里的扩展名按内置 MIME 表映射，其中 **`.ts` → `video/mp2t`**（MPEG-2 Transport Stream）。accept 一旦包含媒体类型，Android 的 Intent 解析就把整个选择器判成媒体来源，直接弹 Photo Picker，文档选择器根本不出现。同一张表里 `.py/.go/.rs` 等还会映射出各种非标准类型。

**改法（`mobile/src/services/attachments.ts`）**：

- accept 改为**只列 MIME**：共享 MIME 表去重后过滤掉 `image/` 与 `video/`，再补 `text/*` 兜底（覆盖 txt / md / csv / 代码等文本类）。
- **严禁**把 `video/mp2t` 或扩展名 token 写回 accept —— 那会把相册选择器重新引回来。
- 类型白名单仍由 `attachmentKindFor` 在 `onChange` 之后兜底：选到不支持的类型 toast 拒绝，不会静默收下。

**已知代价**：`.ts` 源码在 Android 上被系统标记为视频，文档选择器里可能置灰（平台映射问题，非本端可解）。

**验证**：定向 7 文件 / **66 例全绿**（含六入口文档选择器定位改为按 `application/pdf` 匹配）；契约 203 能红自检——把 accept 改回扩展名派生 → 1 例立即转红，恢复即绿；`typecheck:mobile` 通过。**待用户实测**：重新构建/部署手机 PWA 后点「添加文件」，应直接打开系统文件选择器（可选 PDF / Word / Excel / 文本），不再出现「录像 / 照片和视频」。
