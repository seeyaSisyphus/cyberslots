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
    - **思考深度（Effort）**：直接加载 `settings.engineDefaults[engine]`（缺省回落目录默认与可选最高档），表单不再提供「跟随默认」哨兵项（2026-11-30 收口，见 §4.364）；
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

### ⑨ 统一切换引擎增配模型与思考深度 · 失败策略同行排版收口（`mobile/src/components/CronSheet.tsx` / 2026-09-12 追加）

- **切换引擎动态展开模型与思考深度**：
  - 绑定会话模式下选择「统一切换到」指定引擎后，表单动态根据 `task.switchEngine` 解析对应引擎的模型目录（`catalog[effectiveEngine].models`）与思考深度选项；
  - 2026-11-19 更新：切换引擎改为载入 `settings.engineDefaults[engine]` 中配置的默认 `modelId` / `effort`，不再一律清空；无头与绑定两种切换共用共享 `useCronEditorController`，引擎列表兜底切换也复用同一入口；
  - 2026-11-30 更新：解析与写回统一收口到 `@shared/engineTargetDefaults` —— 下拉 / `SelectSheet` 直接回显有效值且**不再有「跟随默认」项**，切引擎 / 切模型 / 切换模式往返 / 提交均物化为具体快照（绑定「跟随各对话」仍写 `undefined` 继承会话）；目录未就绪（`segPending`，契约 173）与「该模型确实无思考档」仍区分提示。详见 [04-364-engine-target-defaults.md](04-364-engine-target-defaults.md) 与契约 734；
  - 任务列表项状态同构展示：未切引擎显示「跟随各对话」，配置了 `switchEngine` 时准确展示目标引擎、模型与思考深度徽标。
- **失败策略同行排版收口**：
  - 将「执行方式」和「失败策略」各自包裹为独立不可分割的 flex 项（`items-center gap-2`），窄屏折行时整项作为单元向下折行，彻底消除「失败策略」标签与其分段选择器被拆开跨行的断裂问题。
- **测试覆盖**：
  - `mobile/src/components/CronSheet.multi.test.tsx` 新增 switchEngine 模式下编辑保存保留并写回 `modelId` / `effort` 载荷单测；
  - 2026-11-19：`mobile/src/components/CronSheet.boundTree.test.tsx` 新增新建表单切引擎后默认模型 / 思考深度进入保存载荷用例。

### ⑩ 目标会话选择器树形层级导轨与手风琴折叠（`mobile/src/components/cron/SessionPickerSheet.tsx` / 2026-09-12 追加）

- **深度硬封顶与防环穿透算法**：
  - 接入 `arrangeSessions` 算法，沿 `parentId` 向上寻找可见最近存活祖先；父节点被时间或关键词过滤时子节点自动向上挂靠，整链不可见时兜底 root（确保活跃子分支零漏单）；
  - 移动端视口深度严格硬封顶 2 级（`depth <= 2`），行缩进分为 0 级 `pl-1.5`、1 级 `pl-[22px]`、2 级 `pl-[38px]`，防止窄屏下右侧标题与时间挤压折行；
- **极简通透导轨引线（`PickerBranchRail`）**：
  - 遵循移动端去硬线规范，采用 `color-mix(in srgb, var(--ink) 12%, transparent)` 1.5px 极淡微墨色圆角引线；非同级末尾兄弟向下贯通到底部；
  - 同引擎分支展示浅灰 `↳` 徽标，切引擎分支展示金色 `⇄` 徽标；
- **手风琴折叠展开与触控盲操区保全**：
  - 父节点前置微型手风琴展开箭头（`<ChevronRight size={13} />`，展开旋转 90°）；
  - 复选框保持独立的 `h-8 w-8` 居中盲操大热区与行点击解耦；
- **测试覆盖**：
  - `mobile/src/components/cron/SessionPickerSheet.test.tsx` 扩充树形缩进、分支/切引擎符号与折叠子分支测试（5/5 PASS）。


### ⑪ 移动端定时任务中断恢复卡与一键续跑（`mobile/src/components/cron/InterruptedCronCard.tsx` / 2026-09-12 追加）

- **常驻恢复入口与去硬线排版**：
  - 在 CronSheet 全局任务列表顶部挂载 `InterruptedCronCard`（会话内局部视图不展示，避免视觉打扰）；
  - 严格遵循移动端去硬线与 61 号规范轻柔警示卡标准（`bg-warn/6 border border-warn/22 rounded-2xl p-3`）；
  - 每行展示：任务名称 + 已完成进度（如 `已完成 33/50`）+ **「继续剩余 17 项」** 琥珀胶囊按钮 + 点击整行展开 `RunDetailSheet` + `×` 暂缓按钮；
- **一键续跑闭环（`cron.trigger onlySessionIds`）**：
  - 点击「继续」发起 RPC `cron.trigger`，携带 `onlySessionIds`（自动过滤出未完成与中断的会话列表）；
  - 服务端生成全新 run 执行并落盘，新 run 起跑后立即顶替原中断 run 成为最新记录，前端恢复卡自动消费隐藏；
  - 暂缓记录在前端模块级内存 Set 中，当次应用运行期有效；若重启应用后该任务仍未处理，卡片将再次浮现确保不遗忘。

### ⑫ 执行中编辑实时对账反馈与状态防误触（`mobile/src/components/CronSheet.tsx` / 2026-09-12 追加）

- **执行中编辑对账 Toast 反馈**：
  - 在任务执行中被编辑保存时，端侧比对当前 run 的实际增删情况并弹出全局 Toast：如「已追加 N 个目标到进行中的运行」或「已从进行中的运行移除 N 个目标」；
  - 进度计数与 run 详情随服务端 `runsChanged` / `cron.updated` 事件实时推送更新；
- **运行进度入口直达详情**：
  - 任务列表行中的运行进度文本（如 `33/50`）升格为可点按钮，点击直接唤起 `RunDetailSheet`，可实时查看目标完成状态与「重试失败项」；
- **状态防并发与删除警示**：
  - 执行中的任务其「立即运行」按钮置灰禁用，防止用户重复触发；
  - 执行中任务点击删除时，确认弹窗动态改用警示文案明示「该任务正在执行中，删除将停止剩余目标的派发，正在运行的会话将继续执行完毕」。
### ⑬ 绑定目标不设限 · 并行全局并发窗口信号量受控 · CronSheet 就地配置并发数（2026-09-12 演进追加）

- **撤销 50 数量硬限制，目标数完全放开**：
  - 彻底撤销 `CRON_PARALLEL_MAX_TARGETS` 常量；`SessionPickerSheet` 移除 `maxSelectable=50` 约束与置灰禁用逻辑，组头全选不再截断，串行与并行均放行选择任意数量（如 60+）目标；
  - 表单切换「并行」彻底解除阻断拦截，杜绝 Toast 误报；
- **全局信号量并发控制（`settings.cronParallelConcurrency` 1–20 默认 5）**：
  - 服务端 `runItemsParallel` 升级为全局信号量调度机制；所有并行任务共享并发槽位，即便同时触发多个任务也不会瞬时并发超额，杜绝压垮服务端内存或遭遇供应商 429 限流；
  - 槽位满时未派发目标保持 `pending` 状态且不伪造执行中进度，槽位释放即刻捞起后续目标；
- **CronSheet 就地配置并发数并持久化记住上次值**：
  - 在 `CronSheet.tsx` 的 `TaskForm` 中，选择「执行方式 = 并行」时，右侧就地动态展开数字输入框（`1–20`，默认 5）；
  - 失焦即刻调用 `updateSettings({ cronParallelConcurrency: next })` 存入全局配置，天然持久化记住用户偏好；
  - 移动端严格遵循第 99 条设置项准入契约：并发数配置仅收拢在定时任务表单这一处上下文入口，坚决不进入移动端设置页。
---
### ⑭ 移动端 CronRail 去向把关抽屉 · 信息区扁平化与层级分流 · 会话专属任务列表精简（2026-09-12 追加，详见 §4.166）

- **TopRails 接入同构 CronRail 行条（`mobile/src/components/CronRail.tsx`）**：
  - 挂载于 `SessionPage.tsx` 的 `railsVis` 容器，仅在子会话存在继承且未表态的任务时浮现；
  - 定宽居中时钟图标插槽（`h-5 w-5`）+ 候选任务摘要 + 右侧「处理 ›」，点按唤起贴底主题化把关抽屉；
  - 表态成功后行条立即收起，抽屉平滑播放 420ms 离场动画关闭。
- **把关抽屉信息区扁平化与按钮三级层级分流**：
  - 候选任务清单彻底移除卡片描边、独立图标方块与右侧箭头，改用 `rounded-xl bg-bg-panel` 扁平无框卡片与极细发丝线分隔，清晰定性为只读信息区；
  - 动作按钮分为三级：移动主按钮（实色 accent 高亮）、复制次按钮（轻量细线描边，含一次性任务时置灰并展示琥珀色原因）、保持原样中性按钮（浅底无框），彻底杜绝按钮与任务条外观雷同；
  - 表态一次性（无撤销、无倒计时），多分支并发先到先得。
- **会话专属任务列表（scoped 模式）精简与去除逃逸跳转（`mobile/src/components/CronSheet.tsx`）**：
  - 任务列表项在 `scoped` 模式下隐藏「绑定对话名」与「工作区 cwd」胶囊，消灭复读噪音；
  - 标题栏彻底删除「全部任务」与「只看本对话」切换器及内部 `viewAll` 状态，会话内列表恒定锁定当前会话任务。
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
   - 新增 `TimePickerSheet.test.tsx`、`DatePickerSheet.test.tsx`、`OncePicker.test.tsx` 与 `SessionPage.cronBadge.test.tsx`，全量移动端 50 套测试 201 项用例全绿通过；
   - 新增 `mobile/src/components/CronSheet.multi.test.tsx` 中断恢复卡 InterruptedCronCard 呈现与一键续跑 trigger onlySessionIds 断言单测（22/22 PASS）；
   - 新增 `mobile/src/components/CronRail.test.tsx`（5/5 PASS）与 `mobile/src/components/CronSheet.scoped.test.tsx`（2/2 PASS），全量移动端测试全绿通过。

## 定时任务抽屉列表标题全局运行中 BrandSpinner 动效指示（2026-09-13 追加，详见 [§4.194 独立文档](04-194-cron-list-header-running-brand-spinner.md)）

- **运行中全局感知**：移动端 `CronSheet.tsx` 响应式读取 `cronRuns.some((r) => r.status === 'running')`，在列表态抽屉标题旁紧随展示 13px `BrandSpinner` 动效；
- **编辑态互斥**：切换为编辑表单态时自动互斥隐藏，保持具体任务表单语义纯粹，与桌面端 `ScheduledView` 达成跨端设计一致。
---

## 表单全场景 MobileSelect 与立即运行/删除 ConfirmDialog 接入（2026-09-13 追加，详见 [§4.197 独立文档](04-197-mobile-in-app-select-sheet-and-confirm-dialog.md)）

- **表单单选收口应用内抽屉**：切换引擎（`cronSelectEngine`）、模型选择（`cronFieldModel`）、思考深度（`cronFieldEffort`）、运行位置（`targetMode`）与一次性任务执行后去向（`onceAfter`）全面由原生 `<select>` 升级为应用内 `MobileSelect` / `SelectSheet`；
- **二次确认接入 ConfirmDialog**：任务列表「立即运行」与「删除任务」（带级联运行中提醒）二次确认彻底废除浏览器原生 `window.confirm()`，统一由应用内居中毛玻璃 `ConfirmDialog` 接管，接入 `useBackIntercept` 物理返回键拦截与 `busy` 防误触。
---
## 移动端自动化任务体系正名「自动任务 / Automations」（2026-09-17 演进追加，详见 [§4.236 独立文档](04-236-automations-module-renaming-and-visibility-parity.md)）

- **全量用户可见文案正名**：移动端全面对齐桌面端正名决策，首页「更多」管理菜单项、贴底抽屉顶栏（`cronTitle`）、新建自动任务入口（`createCron`）、删除确认提示、中断恢复卡（`cronInterruptedTitle`）、去向把关抽屉（`cronRailTitle`/`cronRailSheetTitle`）以及系统推送权限说明全量升级为「自动任务 / Automations」；
- **底栏 Tab 规范保持**：移动端底栏 Tab 名称维持精炼的 `Crons`，严格恪守四 Tab 黄金等分与字符均衡排版规范；
- **测试与断言全量对齐**：更新 `mobile/src/components/CronRail.test.tsx`、`CronSheet.multi.test.tsx` 及 `HomeMoreMenu.test.tsx` 断言，移动端全量测试 100% 绿灯通过。
---
## 移动端会话选择器 SessionPickerSheet 双向管理与替换语义（2026-09-18 追加，详见 [§4.253 独立文档](04-253-cron-session-picker-bidirectional-management-and-replace-semantics.md)）

- **已绑定会话可自由取消勾选**：`SessionPickerSheet.tsx` 移除 `preselected.has(m.id)` 导致的置灰不可取消限制，会话行保持全等交互心智；
- **组头三态全选覆盖已绑定行**：组内勾选数与总数以实际可见会话计算（`checkedInGroup / visibleTotal`），一键全选/反选对全量可见会话生效；
- **底部确认按钮差量感知**：实时比对初始已选集与当前勾选集，自适应呈现「添加 N 个对话 / 移除 N 个对话 / 更新（+N · −M）/ 确定」；
- **整体替换语义与入口正名**：调用方 `CronSheet.tsx` 将确认集合整体替换目标集，入口按钮图标换用 `<ListChecks size={13} />`，文案正名为「选择对话」，双端达成 100% 同构。
---
## 自动任务选择对话二级高抽屉压制与 Segmented 严格同心圆角收口（2026-09-18 追加，详见 [§4.254 独立文档](04-254-mobile-cron-session-picker-high-sheet-and-segmented-concentricity.md)）

- **二级高抽屉规范落地与物理压制（`high` 模式）**：依据契约 91 在 `Sheet.tsx` 扩展 `high` 模式，高度升级为 `h-[88vh] max-h-[88vh]`，遮罩提升至 `z-50`（`bg-black/50 backdrop-blur-sm`），几何上高出底层 `CronSheet` 一级抽屉 40px+ 彻底遮蔽其顶边，软键盘弹起保持 88vh 动态扣减基准，根除露出一级抽屉顶线缺陷；
- **双重圆角保护与平直角消除**：`Sheet` 卡片在 dock 模式收口 `overflow-hidden rounded-t-[20px]`，`SessionPickerSheet` 与 `RunDetailSheet` 毛玻璃 Header 补齐 `rounded-t-[20px]`，杜绝直角 Header 冲破圆角造成的平顶直角假象；
- **Segmented 分段选择器严格几何同心圆角收口**：依据契约 43 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$，`size="sm"` 内层高亮滑块与按钮由 `rounded-lg`（8px）校准为严格同心的 `rounded-[10px]`（12px - 2px = 10px），`size="md"` 容器内边距校准为 `p-1`（16px - 4px = 12px），实现全弧线 2px/4px 恒定等距平行，彻底解决胶囊滑块偏方、拐角留白断层与边缘圆角不匹配问题。
---


## 移动端自动任务卡「上次运行」行 i18n 化与状态文案保真（2026-09-21 追加，详见 [§4.259 独立文档](04-259-reuse-parity-gates-and-test-discipline.md)）

- **判据（功能设计遗漏补齐）**：`mobile/src/components/CronCard.tsx` 用 `isZh ? '上次' : 'Last'` 内联双语并手拼 ✓/✗ 符号，英文界面文案体系不统一；改 i18n 过程中还差点把「时间 + 状态」写成二选一，导致常态下把成功/失败文案整个吃掉；
- **落地**：改 `t('cronLastRun', { time })` + `t('cronOk')` / `t('cronFail')`，**时间与状态各判各的**（无 `lastRunAt` 不显示「上次」、无终态不留悬空 `·`）；新增 `cronOk` / `cronFail` 键到 `mobile/src/i18n/{zh.ts,en.ts,types.ts}`，`cronLastRun` 改为带占位符（zh「上次运行 {time}」/ en「Last run {time}」）；
- **新增用例**：`mobile/src/components/CronCard.test.tsx` 5 例 —— 时间+状态同时渲染 / 无 `lastRunAt` 不显示「上次」/ 无终态不留悬空 `·` / 英文整行走 i18n；
- **同批 i18n 治理守卫**：`test/i18nParity.test.ts` 断言双端词典交集键的**占位符集合**一致、端内 zh↔en 占位符一致（详见 [§4.259 独立文档](04-259-reuse-parity-gates-and-test-discipline.md)）。

## 移动端归档会话绑定任务可见性与暂停态同构（2026-10-01 追加，详见 [§4.294 独立文档](04-294-mobile-cron-archived-bound-visibility-and-paused-parity.md)）

- **判据（功能设计遗漏收口）**：用户在绑定会话归档后打开手机端自动任务面板显示「暂无自动任务」，而桌面端正常展示。根因是主进程 `toRemoteCronTask` 投影层将 `isRemoteVisible(meta)` 用于绑定会话过滤，绑定全归档的任务被误判为不可见并整条丢弃；
- **投影层对齐**：仅过滤纯内部会话（`sidechat` 或 `raceId`），归档/已删会话绑定的任务正常下发，并透传 `pausedByArchive` 标记；
- **移动端任务卡暂停态**：`CronSheet.tsx` 对齐桌面端呈现开关禁用（点击 Toast 提示 `cronArchivedPaused`）、立即运行禁用、卡内常驻黄色警告行，运行记录正常可查；
- **保存标记继承**：`CronService.upsert` 在局部更新缺少 `pausedByArchive` 时自动继承既有状态，杜绝移动端编辑保存抹掉归档暂停标记导致无法自动恢复。

## 一次性任务日期时间卡片去「修改」与日期精简月日（2026-10-18 追加，契约 87 收口）

- **判据（功能设计遗漏收口）**：手机端新建/编辑自动任务在选择「一次性」触发计划时，左侧日期卡片展示完整年月日（如 `2026年10月18日`）且右侧带 `修改` 标签，右侧时间卡片亦带 `修改` 标签。在双列并排的窄屏宽度下，右侧的「修改」两字被弹性挤压纵向折行成两行，左侧日期文本亦被截断为 `2026年10月1...`；且整个卡片本身即为可点击的按钮，文字标签属于多余视觉噪声；
- **卡片结构精炼**：`mobile/src/components/cron/OncePicker.tsx` 移除日期与时间卡片右侧的 `修改` / `Edit` 标签，去除多余内层嵌套容器与 `justify-between`，统一采用 `flex items-center gap-2` 对齐图标与时间文本，杜绝小屏挤压折行；
- **日期视图优先月日**：`curDateLabel` 剔除年份，中文模式格式化为 `${mo}月${d}日`（如 `10月18日`），英文模式格式化为 `${two(mo)}-${two(d)}`（如 `10-18`），彻底消除卡片截断省略号；完整年份依然在点击弹出的主题化 `DatePickerSheet`（月历抽屉）及底部摘要行中如实呈现与选择；
- **单测与契约收口**：在 `docs/agents/mobile.md` 契约 87 明确并排卡片去「修改」与紧凑视图日期去年前置月日规范；新增专项单测 `mobile/src/components/cron/OncePicker.test.tsx` 覆盖中英文卡片无「修改」/「Edit」、无年份、精确渲染月日并完成可红自检。


---

## 自动任务 DSH 模式选择支持与 EnginePicker 公共组件提取复用（2026-10-29 追加，契约 202 / 265 / 268 落实）

- **判据（功能设计遗漏补齐与双端收口）**：
  - 移动端首页新建会话抽屉（`HomePage.tsx`）此前已沉淀符合契约 265 的复合卡片选择器 `EnginePicker`（网格滑动胶囊 + 平滑展开 DSH 附翼 + 4 档模式 Segmented 胶囊；模式说明小字已于 2026-11-03 移除）；
  - 但该组件曾作为私有内联实现写死在 `HomePage.tsx`，未能公共化；自动任务 `CronSheet.tsx` 当年各自手造了一套独立的引擎选择（无头是粗糙的硬框按钮矩阵，绑定切引擎是 MobileSelect 下拉），形态完全割裂且均遗漏了 DSH 模式（`agentPreset`）的配置与透传通道；
  - 调度层缺陷：`CronService.upsert` 将单目标绑定任务（`sessionIds:['s1']`）折叠为 `sessionId`，导致 `run()` 误判非 multi 走 `singleBound` 分支，全程未调用 `switchTargetEngine`，单目标换引擎任务被静默跳过。
- **落地实现**：
  1. **公共组件提取（`mobile/src/components/EnginePicker.tsx` 新建，契约 202/265）**：抽取复合卡片为公共组件，`HomePage.tsx` 消除私有内联实现改用公共导入；`EnginePicker` 支持高亮生效项（说明小字已于 2026-11-03 移除，生效态只看滑块）；
  2. **双形态 100% 视觉同构（`mobile/src/components/CronSheet.tsx`）**：无头运行与绑定对话「统一切换到」统一复用同一个 `EnginePicker`，彻底消解「两处形态不一致」的割裂感；复用父级 `catalog.dsh.presets` 杜绝重复网络请求；未手动选模式时保持 `undefined` 派发，严格尊重 `settings.engineDefaults.dsh.agentPreset` 主进程回退链；列表卡片同步补齐 DSH 模式微标呈现；
  3. **协议与主进程全生命周期打通（`src/shared/types.ts`、`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`、`src/main/cron/CronService.ts`）**：`CronTask` / `RemoteCronTask` 接口扩展可选 `agentPreset?: string` 并保持跨端 parity；`CronService.run()` 修复单目标绑定换引擎被漏判缺陷（`isMulti = bound.length > 1 || ... || Boolean(task.switchEngine)`），统一切引擎任务入 `runMulti` 处理生命周期；独立任务与兜底新建会话时通过 `this.sessions.create` 传入 `agentPreset`，换引擎分叉时通过 `this.sessions.forkToEngine` 传入 `agentPreset`；
  4. **全链路清洗与安全收口（`src/main/cron/CronService.ts`、`src/main/remote/rpcHandler.ts`、`src/main/remote/settingsProjection.ts`）**：提取单一真源纯函数 `sanitizeCronAgentPreset(task)`，在 `upsert`、`load`、`cronSave` 和 `toRemoteCronTask` 全生命周期统一收口：仅在有效执行引擎为 `dsh` 时保留非空合法字符串（trim + 64 字符上限），非 DSH 场景严格规整为 `undefined`，杜绝脏数据泄漏与非字符串对象引发前端崩溃。
- **验证**：
  - 定向运行 8 个测试文件（包含 `mobile/src/components/EnginePicker.test.tsx`、`mobile/src/pages/HomePage.dshMode.test.tsx`、`mobile/src/components/CronSheet.dshPreset.test.tsx`、`src/main/cron/CronService.dshPreset.test.ts` 等）**72 项测试用例全部通过**；
  - `typecheck:node` 与 `typecheck:mobile` 零错误通过；`tsc web` 增量通过，`hooks-guard`、`airspace-guard`、`check-reuse`（R3 parity 及 R7 shared-ui）、`ui-guard` 全部通过；`scope:check` 封闭；按契约 417 未跑全量。**待用户实测**：手机端新建或编辑自动任务，无头模式点 DSH 展开模式胶囊；绑定对话点「统一切换到」展开同款选择器；选择极简模式后保存，执行任务时能正确以对应模式运行。
- **2026-11-03 追加**：模式附翼统一移除一句话说明小字（用户裁决：面向专业用户，模式名自解释）；新建对话 / 自动任务 / 切引擎三处生效态一律只看 `Segmented` 滑块高亮（`aria-pressed`），不再依赖说明文本判断当前模式。
---

---

> [← 返回总览](../index.md)
