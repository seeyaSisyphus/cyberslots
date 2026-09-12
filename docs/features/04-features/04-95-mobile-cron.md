# 4.95 手机端定时任务全生命周期管理 · 会话绑定与分流 · CronBuilder 可视化构建 · 附件上传落地 · 对话页双入口

> 2026-08-29 落地 · 移动端定时任务（Cron）全功能闭环：移动端支持定时任务的全生命周期管理（新建/编辑/启停/立即运行/删除）；表单支持独立任务与对话绑定任务动态分流；提供可视化触发计划构建器（`CronBuilder`）与 Composer 同款 Prompt 输入卡片（支持粘贴、相册多选图、附件预览与落盘）；会话详情页提供顶栏角标与菜单双入口；桌面端扩展 `cron.save` 附件落盘管线与 `engine.settingsCatalog` 模型目录投影。

---

## 背景与根因

用户在手机端使用 CyberSlots 远程协作时，需要查看、新建、编辑和管理定时任务，并支持在当前会话中快速配置定时任务以延续对话上下文、引擎配置与工作目录。

### 根因分析（黄金判据：功能设计补齐与跨端能力对齐）

1. **移动端管理能力缺失（功能设计补齐）**：
   - 此前手机端仅在 RPC 协议与部分只读列表层面初步对接，未提供完整的任务新建与编辑抽屉；
   - 用户无法在手机端直接创建独立定时任务（选择引擎/模型/思考深度/工作目录）或修改既有任务的触发计划。
2. **对话内定时任务绑定闭环断裂（功能设计遗漏）**：
   - 桌面端支持直接在会话内配置继承该会话属性的绑定任务；
   - 手机端会话页此前缺少绑定入口、顶栏任务徽标与绑定任务表单分流，破坏了移动端独立作业闭环。
3. **附件跨端传输与模型目录投影（协议与数据流补齐）**：
   - 手机端新建带图任务时需要将相册/剪贴板 Base64 图片上传并在桌面端规范落盘；
   - 手机端选择独立任务引擎时需要获取桌面端各引擎可用模型列表（`engine.settingsCatalog`）。

---

## 落地细节

### ① 手机端定时任务管理与新建/编辑抽屉（`mobile/src/components/CronSheet.tsx`）

- **抽屉结构与多态展示**：
  - 采用贴底抽屉形态（`Sheet dock`），支持全量列表浏览、会话级过滤筛选、启用/暂停开关切换、立即运行（`cron.runNow`）、编辑任务与删除确认；
  - 顶部操作区提供「新建定时任务」入口，支持一键切换到新建表单态。
- **独立任务与绑定任务智能表单分流**：
  - **独立任务（未绑定会话）**：
    - **引擎选择**：支持选择 `codex` / `kimi` / `opencode` / `omp` / `claude` / `dsh` / `antigravity`；
    - **模型选择**：读取桌面向手机端投影的 `engine.settingsCatalog`，动态呈现该引擎已配置/可用的模型下拉；
    - **思考深度（Effort）**：支持跟随引擎默认或精确指定档位；
    - **运行位置**：支持「无 / 关联工作区 / 自定义电脑目录」，集成 `FolderBrowser` 远程浏览选择桌面主机目录。
  - **对话绑定任务（绑定当前会话）**：
    - 自动继承会话所属引擎、模型、思考深度与工作目录；
    - 表单自动折叠隐藏上述四项配置，以柔和高亮卡片提示「已绑定至当前对话」，仅保留触发计划与 Prompt 配置。
- **Composer 同款 Prompt 输入卡片**：
  - 支持多图粘贴（`Ctrl+V`）、从系统相册选择图片、拖拽图片；
  - 输入框顶部实时展示图片缩略图，支持一键删除；
  - 桌面已有托管附件以 chip 胶囊形式展示，支持继续保留或移除。

### ② 触发计划可视化构建器（`mobile/src/components/cron/CronBuilder.tsx` + `cronFmt.ts`）

- **预设模板与多时间点管理**：
  - 内置丰富预设模板：间隔执行（N 分钟/小时）、每天、工作日、每周（指定星期几）、每月（指定日期）及自定义多段 cron 表达式；
  - 同一任务支持配置多个时间点（`crons: string[]`），支持时间点动态增删；
  - **时间输入框宽度校准**：时间输入卡片宽度从 `74px` 加宽至 `92px`，彻底解决 `09:00` 等时间格式末尾数字被截断问题。
- **自然语言格式化**：
  - `cronFmt.ts` 将 cron 表达式实时转换为清晰的中英文人话摘要（如「每天 09:00, 18:00 执行」），便于直观核对。

### ③ 会话详情页全流程闭环（`mobile/src/pages/SessionPage.tsx`）

- **顶栏定时任务角标**：
  - 当当前会话绑定任务数 $> 0$ 时，顶栏会话标题旁显示 `CalendarClock` 图标与绑定任务数量；
  - 点击角标直接打开 `CronSheet` 并按当前 `sessionId` 过滤展示专属任务。
- **会话操作菜单（`TitleMenu`）双入口**：
  - 「⏰ 查看本对话定时任务」：打开任务管理弹层并过滤展示当前对话任务；
  - 「➕ 给本对话配置定时任务」：直接呼出新建定时任务抽屉，并预填绑定当前 `sessionId`。

### ④ 首页定时任务入口（`mobile/src/pages/HomePage.tsx`）

- 首页顶栏提供全局「定时任务」Tab，支持快速查看全部定时任务列表、启停调度与直接新建任务。

### ⑤ 远程 RPC 协议与附件落地管线（`src/main/remote/rpcHandler.ts` + `src/shared/remote.ts` + `mobile/src/rpc/protocol.ts`）

- **`cron.save` 路由与附件处理**：
  - 参数支持 `attachments?: RemoteCronAttachment[]`（包含既有路径与手机端上传的 `RemoteUserAttachment` Base64 载荷）；
  - `ingestCronAttachments` 落地函数：将手机端上传的 Base64 图片安全写入桌面端 `userData/cron-attachments/<taskId>/`，生成规范文件路径交付 `CronService` 持久化；
  - 任务更新后向所有已连接客户端推送 `cron.updated` 事件。
- **`cron.delete` 路由**：
  - 远程根据 ID 安全删除定时任务及关联的附件托管目录。
- **模型目录投影（`settingsProjection.ts`）**：
  - `PublicSettings` 中新增投影 `engine.settingsCatalog`，使手机端能够获取桌面端各引擎的模型元数据。

### ⑥ 定时任务 Prompt 语音输入接入（STT）与防丢收录（2026-09-11 落地，详见 §4.148）

- **单手黄金热区麦克风入口**：在 Prompt 输入框集成麦克风控制按钮，支持空闲状态（灰底 Mic）与录音状态（红底白方块 `<Square size={11} fill="currentColor" />` 带呼吸光晕）原位切换；
- **动态声浪浮层与选区精准插入**：激活录音时弹出毛玻璃 `VoiceInputOverlay`，展示 5 根金色声浪律动柱与实时跳字，通过 `spliceVoiceText` 基于光标和选区精准插入；
- **在途录音直接提交自动收录防丢（`finishVoiceInput`）**：用户在录音过程中直接点击「保存」或「保存并立即执行」按钮时，表单提交函数前置同步调用 `finishVoiceInput` 提取最新录音与临时转写内容拼装入 payload，杜绝长语音内容丢失；
- **生命周期安全清理与返回键分层拦截**：抽屉关闭（`!open`）或组件卸载时立即 `abort()` 客户端推流并递增纪元代数（`sttEpochRef`），防止麦克风后台悬挂；`useBackIntercept` 首层优先响应系统物理返回键停止录音。

### ⑦ 目标会话选择器升级 · 分组三态全选与双时间维度筛选（`SessionPickerSheet.tsx` / 2026-09-12 追加）

- **项目/聊天分组展示与 Worktree 自动归源**：移动端选择器按 Projects 与 Chats 分组排布；隔离 Worktree 会话经工作区反查自动归属源项目组，最近活跃组优先展示；
- **组头三态全选（Three-state Select All）**：组头复选框支持全选 ✓ / 部分选 − / 空白 □，点击仅批量作用于当前可见子集；已在任务目标中的会话（锁定态）不计入状态计算、不受全选点击影响，避免误触破坏既有任务配置；
- **创建/更新时间双字段与 5 档快捷筛选**：支持「创建时间 ｜ 更新时间」自由切换，提供「全部 ｜ 今天 ｜ 近3天 ｜ 近7天 ｜ 近30天」5 档快捷预设；过滤先于排序和分组执行，列表项相对时间及排序依据动态跟随所选时间字段切换；
- **投影字段补充与容错回退**：`settingsProjection.ts` 透传 `SessionSummary.createdAt`，移动端增加 `createdAt ?? updatedAt` 防御回退（规则 75 容错契约）。

### ⑧ 一次性任务选择器 OncePicker 重构 · 纯净主题化日期与时间抽屉（`OncePicker.tsx` / `DatePickerSheet.tsx` / `TimePickerSheet.tsx`）与会话角标数量同构（2026-09-12 追加）

- **背景与根因（功能设计遗漏收口）**：
  - 移动端一次性定时任务此前直接使用原生 `<input type="datetime-local">`，重复任务时间点使用原生 `<input type="time">`，在 Android / PWA 容器中会唤起操作系统白底灰框滚轮/表盘原生弹窗（破坏 CyberSlots 主题一体化体验）；
  - 会话顶栏绑定任务角标此前写死 `sessionCrons.length > 1` 门禁，导致绑定 1 个任务时数字被隐藏，与桌面端始终展示数字的口径不一致。
- **纯净主题化时间选择抽屉（`mobile/src/components/cron/TimePickerSheet.tsx`）**：
  - 统一贴底时间选择抽屉（`Sheet dock`）：支持小时（00-23）与分钟（00-59）双列平滑滚动列表，挂载 `useLayoutEffect` + `scrollIntoView` 防御居中滚入对齐；
  - 居中大字符等宽时间预览（如 `09 : 30`），提供常用整点/半点快捷预设 chips（`09:00 / 12:00 / 14:30 / 18:00 / 21:00`）；
  - 底部大确定按钮配合点按轻触触觉反馈（`haptics.impact('light')`）。
- **纯净主题化日期选择抽屉（`mobile/src/components/cron/DatePickerSheet.tsx`）**：
  - 统一贴底日期选择抽屉（`Sheet dock`）：提供月份前后翻转导航、居中选中日期大字预览卡片、大触控舒适月历网格（40px 触控单元）；
  - 今天细圈金色高亮、过去日期置灰禁用、一键「回今天」快捷钮与确认。
- **一次性任务选择器（`mobile/src/components/cron/OncePicker.tsx`）**：
  - 封装移动端一次性任务专用组件，集成「1小时后 / 3小时后 / 明早9:00 / 今晚20:00」一键快捷 chips；
  - 日期选择卡（唤起 `DatePickerSheet`）与时间选择卡（唤起 `TimePickerSheet`）；
  - 执行后去向选择（`MobileSelect`：执行后自动停用保留记录 / 执行后自动删除）；
  - 底部日历时钟徽标、人话日期摘要（如「今天 16:30」）与自然语言倒计时提示（如「约 45分钟后执行」），选过去时刻标红警示。
- **重复任务时间点接入（`mobile/src/components/cron/CronBuilder.tsx`）**：
  - 移除原本写死为 `<input type="time">` 的输入框，全面升级为带时钟图标的高质感胶囊按钮，点击直接唤起 `TimePickerSheet`，全应用彻底消灭原生时间输入控件。
- **会话顶栏定时任务角标数量双端同构（`mobile/src/pages/SessionPage.tsx`）**：
  - 移除 `> 1` 过滤门禁，只要当前会话绑定任务数 $> 0$，角标始终同时展示 `CalendarClock` 图标与任务数量数字（如 `1`、`2`），与桌面端保持完全一致。

---

## 验证

1. **构建与类型检查**：
   - 移动端 TypeScript 类型检查与 Vite 打包通过：`cd mobile && npm run build`（产物 0 错误生成）；
   - 根目录全量 TypeScript 双配置检查通过：`npm run typecheck`。
2. **功能与单测实测**：
   - 手机端首页与会话页成功打开 `CronSheet` 并展示现有定时任务；
   - 独立任务选择引擎后正确联动模型下拉、思考深度与远程目录选择；
   - 会话绑定任务保存成功，顶栏即时显示任务数量角标；
   - Prompt 上传图片附件后保存，桌面端 `userData/cron-attachments/` 正确落地图片文件且任务执行时正确作为视觉输入；
   - 定时任务 Prompt 语音输入实测正常，录音中点击保存自动收录最新文字并提交，专项单测 `mobile/src/components/CronSheet.voice.test.tsx` 2/2 全部通过；
   - 移动端会话选择器测试 `mobile/src/components/cron/SessionPickerSheet.test.tsx` 4/4 全部通过，完整覆盖分组排序、组头三态全选、双字段时间范围过滤与锁定会话豁免；
   - 新增 `TimePickerSheet.test.tsx`、`DatePickerSheet.test.tsx`、`OncePicker.test.tsx` 与 `SessionPage.cronBadge.test.tsx`，全量移动端 50 套测试 201 项用例全绿通过。
---

> [← 返回总览](../index.md)
