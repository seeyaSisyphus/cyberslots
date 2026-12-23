# 4.342 Antigravity ACP 引擎接入、账号池与协议边界

> 2026-11-09：Antigravity 以 **ACP 主链路**重新接入（替代 2026-11-03 的整引擎退役）。
> 普通对话与能力只走 ACP；账号池必需的 `/usage` 只读额度查询保留 stream-json。
> 本文是当前实现、边界与升级复核清单。

## 1. 定位与协议边界

- 引擎身份 `antigravity` 重新进入 `EngineId`、能力表、双端引擎选择器、赛马/子代理模型目录。
- **主链路 ACP**：`initialize`、`session/new|load|resume|close`、`prompt`、`steer`、`cancel`、权限问答、elicitation 表单、图片与嵌入资源、命令目录、模型/思考档、逐回合 usage 与实时上下文水位。
- **唯一例外**：账号池的 `/usage` 只读额度查询走 stream-json；它不是对话通道，不进入 `AntigravityAdapter`。
- **compact / Goal**：ACP 没有完整生命周期与水位契约，如实声明 `unsupported`，双端入口隐藏，不用 headless 补齐。`/compact`、`/goal` 若作为普通文本发送，只进入 ACP `session/prompt`。
- **其他 ACP 缺口**：原生 delete、逐子代理实时过程流与逐子代理用量、Goal 状态、swarm Roster/Posts 看板。agy 1.5.8 的异步子代理终态改由本地转录的 `SYSTEM_MESSAGE` 补齐，不把 ACP 空回执当终态；缺口与升级条件见 §11。**原生 fork 已于 2026-12-03（agy 1.5.22+ `sessionCapabilities.fork`）解锁**，见 §34。

## 2. 引擎接入与双端能力

- 适配器：`src/main/engine/antigravity/AntigravityAdapter.ts`。负责 ACP 进程生命周期、帧归一、工具卡、权限/提问应答、steer、取消与进程树销毁、会话恢复、system prompt append、模型/档位/模式切换、逐回合用量；异步子代理由旁路 `antigravitySubagentLifecycle.ts` + `antigravitySubagentController.ts` 管理，原生转录由 `antigravityTranscriptWatch.ts` 增量尾随。
- **能力面**：MCP 注入、Plan、多工作目录、原生图片、原生 PDF 文档直发（1.5.27+ 嵌入式 `resource` 块，20 MB 上限）、elicitation、steer、原生 fork（1.5.22+ 广告 `session/fork` 即原生、未广告或拒绝回落历史种子）、在途回合用量快照（1.5.29+ `usage_update._meta.antigravity.turnUsage`）、后台任务账本、子代理后台生命周期为支持；逐子代理实时过程流、逐子代理用量、compact、Goal 仍不支持。声明与 `src/shared/engineCapabilities.ts` 逐面一致。
- **双端**：桌面/手机模型选择器、权限卡、提问卡、设置页、用量页；引擎名与短名统一为 `Antigravity`，不再显示 `AGY`。子代理卡运行中显示金色星轨，只有真实完成或明确中断后才收敛为静态状态。
  - **移动端设置与账号池视觉收口（2026-11-10）**：
    - **契约 53 一体化卡片收口**：将孤立单挂的「额度耗尽自动切号（风险自担）」行并入引擎默认配置（默认模型、思考深度）同一 `SettingGroup` 内，通过半透明微细线自然分割，消除双层嵌套与多余孤立卡片；
    - **活跃账号微光指示与状态前置**：当前新会话选用的活跃账号赋予极淡香槟金微衬底（`bg-accent/[0.035]`）与呼吸原点；账号配置行前置健康状态圆点指示（就绪=绿、需登录=黄、受限/错误=红）；
    - **操作区右对齐与实体圆角卡片按钮**：移除小屏下破坏排版的 `52px` 占位网格与空白 `<span />`，操作区重写为自适应右对齐布局；升级为实体圆角卡片按钮（当前使用=浅金微光底带勾、用于新会话=面板底胶囊按钮、退出登录=浅红警示衬底、登录=金色高光按钮）；
    - **退出登录二次确认升维危险卡片**：废除暗灰挤压小方盒，升级为标准 `rounded-2xl border border-err/20 bg-err/[0.04]` 高级安全警示卡片；增设警示三角图标与标题，正文排版行距舒展（`text-ink-soft leading-relaxed`）；右下角对齐面板底「取消」按钮与醒目红色实心「确认退出」按钮（执行中展示白色 `BrandSpinner`）；
    - **登录表单卡片同步美化**：授权 URL 与授权码输入框全圆角高质感适配，复制按钮增设 Copy/Check 动态状态切换与反馈。
- **真实链路**：agy 1.5.8 实测 ACP `initialize`、`session/new|resume|close`、模型目录（含 Gemini Hydrogen、Claude Opus/Sonnet、Gemini Argon/Flash、GPT-OSS）、权限审批、图片、elicitation、异步子代理、后台任务转录补账、steer、会话恢复与三通道五窗口额度。

## 3. 账号池与额度

- **4 个固定槽位（平台能力门控，2026-11-13 修订）**：账号 1 使用默认配置；账号 2–4 仅在具备独立文件凭据隔离的宿主（当前 Linux）使用独立 `HOME`、`GEMINI_HOME` 与 ACP 数据目录，并禁用系统 keyring，凭据以官方 CLI 文件形式落在各自槽位。Windows/macOS 的槽 2–4 共享 OS 凭据，快照下发 `multiAccountSupported=false`，双端设置只展示默认槽、自动切号开关隐藏且恢复链强制关闭（见 [04-23](04-23-antigravity-accounts.md) / [04-25](04-25-antigravity-failover.md)）。
- **登录**：只走官方 `agy` OAuth；应用生成一次性授权 URL，接收授权码/回调后仅写入官方 CLI stdin，**不读取、不复制、不落盘 refresh token**，日志与远程快照不含授权码。
- **额度**：`/usage` 返回两组四窗口 —— Gemini 5 小时/周、Claude 与 GPT 共享 5 小时/周（2026-11-25 起 Argon 已并入 Gemini 主池，不再有独立 Argon 周桶，见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §17）。冷却按「账号 + 通道 + 时间窗」记录，任一必需窗口耗尽才阻塞该通道。
- **首屏性能**：`antigravity.accounts` 立即返回当前快照（含槽位与上次额度），后台按槽位串行刷新；前端按 `refreshing` 轮询补齐。账号卡先出现，其他用量内容不被阻塞。冷启动先展示 `quota-cache.json` 的上次成功额度（只有比例/重置时刻，无凭据），随后由后台刷新覆盖。
- **自动切号**：默认关闭、需用户显式开启；只有「硬额度错误 + 同槽 `/usage` 坐实」才允许串行切换；403 / ToS 熔断整条链；候选成功交接后才提交 `activeSlot`；同一时刻只允许一个切换事务。
- **邮箱显示**：独立槽优先读 token 的 `id_token_email`，缺失时回退该槽自己的 agy 认证日志；默认槽读默认日志。日志只读尾部并带 mtime/大小缓存。
- **账号卡状态机与退出登录（2026-11-10）**：快照新增 `configured` 实际凭据事实。已登录槽只显示「退出登录」，点击原地展开危险确认卡；未登录或凭据失效槽不再显示「用于新会话」，只保留「登录」；默认槽仅在 `auth-required` 时显示登录入口，已登录时不再出现登录按钮。退出先删除该槽 token，再改内存/台账并回落 `activeSlot`；删除失败保持已登录态并报错。新增 `antigravity.accountLogout` IPC / RPC 全链路，确认文案明确「使用该账号的现有会话将无法继续」。授权失败文案改为可执行的「重新点击登录获取新链接」。
- **额度通知伪装成正文（2026-11-10）**：agy 1.5.3 会把 `⚠ Individual quota reached…` 作为普通 assistant 文本 + `end_turn` 返回；适配器识别末尾独立官方通知段后转成 `antigravity-quota-exhausted`，支持 `12h9m10s` / `59m12s` / `54.3s` / `0s` 等重置时长。只把匹配到的通知子串交给分类，前置正文里的 `403`/`suspended` 不参与，避免误判受限而熔断切号；相近但未识别的文本记 near-miss 兼容审计。后续仍由 `/usage` 坐实并串行切号。
- **安全边界**：不做二进制 patch、设备指纹、独立代理轮换、内部 quota API 轮询；登录与额度查询串行，避免同槽并发进程。

### 3.1 故障诊断与真实错误回显（2026-11-10）

- agy 会把上游失败包装成 `⚠ Agent execution terminated due to error.` 普通文本。`antigravityFailure.ts` 识别该终止句，并从**本回合新增**的 agy `acp-server` 日志中只读 `errorreport` / `agent executor error` 白名单行，解析地区限制 / 额度 / 登录失效 / 上游终止四类原因。
- 地区限制明确给出 `LOCATION_NOT_ELIGIBLE` 原始摘要与「切换账号不会解决」指引；错误条只携带脱敏后的服务端摘要，不写用户提示词或正文。读取带 30ms 短重读与 stderr 尾行兜底；后台 `FetchConfig` 的 403 不冒充本回合原因。
- `antigravity-location-unsupported` 进入终止错误码集合：中英文界面都不再自动重试，也不触发切号；未知原因只显示「未能从 agy 日志取得具体原因」，不伪造结论。

## 4. 用量口径

- ACP `PromptResponse.usage` 实测为**逐回合计费值**，不是进程累计：同一进程三轮实测 `7009 → 12153 → 12235`，第三轮只增加新内容而非前两轮之和；一个回合内多次模型调用时 `inputTokens` 是这些调用的累计输入（实测 edit 回合为 28457），不能当作最终上下文水位。适配器每轮整份入账，不做进程累计差分。
- **1.5.8 上下文水位优先**：`usage_update.used/size` 是当前上下文占用；`contextUsed` 取本回合最后一条非零 `used`，只有没收到本回合 `usage_update` 的旧协议才回退 `PromptResponse.usage.inputTokens`。这样多模型回合不会把累计 28457 误显示成水位。
- `usage_update.cost` 若下发则归一为费用；当前真实 1.5.8 录制没有该字段，只有模拟协议测试覆盖，不能据此宣称真机费用已验证。
- `apiCalls` 按 `1 + 本回合去重工具调用数` 估算并带估算标记，不再写死为 1。
- steer 只以**最新一次 prompt 响应**结算整回合用量，先到的旧响应不重复入账。
- 恢复会话由新进程重新开始计数；不跨进程做累计相减。

## 5. 模型目录

- ACP `session.models.availableModels` 是「模型 × 思考深度」的展示矩阵；权威模型身份在 `configOptions.model.options`（canonical 基名），`thought_level` 是独立选择器。
- 目录探针以 canonical 模型生成列表，逐个模型读 `thought_level` 档位与默认值；模型行显示 canonical 名称，思考深度只在「模型 & 思考深度」选择器出现。
- 旧会话 variant modelId（如 `gemini-4-argon-high`）统一归一为基名，并还原后缀中的思考深度；`gpt-oss-120b-medium` 这类基名自带 `medium` 的模型不剥后缀。
- **1.5.8 思考档补全**：variant 后缀增加 `xhigh`（如 `gemini-4-hydrogen-xhigh` 归一为 `gemini-4-hydrogen`，选择器显示 XHigh）；展示名去后缀同步识别 `(XHigh)`，四档实测可用。
- 目录探测按 `catalogKey`（账号槽/CLI 身份）分键，并发账号不互相丢弃结果；IPC `antigravityCatalogGet` 支持显式槽位。

## 6. 跨引擎交接

- Antigravity 单条文本投递上限 **57,600 字符**（2026-11-09 实测 24k/48k/96k 均可完整接收，取 96k × 0.6 留 JSON 转义与 UTF-8 余量）。窗口未知时回落 40k 保守预算。
- 「正文全留」与全量交接共用同一预算；全量档超限时**切换前预检直接拒绝**，不再发送后被 agy 静默截断。
- keep-prose 实际种子受限，最新用户消息**置于历史之前**，避免当前意图被历史尾部截断；同一任务跨账号/跨引擎续跑时只发送任务断点与「检查现状后继续」，不重复执行已完成的写操作。

## 7. 跨端标题版本

- `SessionMeta` / `SessionSummary` 新增单调 `titleUpdatedAt`；主进程改名后立即广播 `session.meta` 并递增版本，RPC 回执返回权威会话投影。
- 桌面与手机统一按版本合并标题：旧推送/旧列表只能更新状态等字段，不能把标题回退；手机客户端本地乐观更新失败时按原快照回滚，只有成功才关闭弹层并提示「已重命名」。
- 旧桌面（`session.rename` 只回 `{}`）用 2 分钟 pending 标题账顶住无版本旧列表；收到带版本回执或同标题回声即结算。
- 迟到的 rename 回执不复活已归档/已删除会话；归档列表独立 epoch，重叠刷新不让旧回包覆盖新回包。
- 引擎回写的 `session.meta.title` 不得覆盖用户改名：`titleUpdatedAt` 在场时忽略引擎标题。

## 8. 工具卡分类与历史收敛

- live 分类认结构化证据：`rawInput.name` / `rawInput.toolName` 匹配子代理集合，或 `TypeName + Prompt` 同时在场即 task；`kind === 'execute'` 或 `rawInput.CommandLine` 优先判 execute；title 只在恰好等于已知工具名时兜底，含 `invoke_subagent` 子串的普通命令不得误判。
- `taskPrompt` 只在 task 卡捕获；普通命令带 `description`/`task` 不再被当成子代理任务书。
- 历史收敛只降级「title 兜底造成」的误判卡：`toolKind === 'task' && content.command && toolName === content.command`，且无 `subagent / taskPrompt / taskPromptMissing / taskPromptTruncated / progress / bgWait / background / receipt / bgTracking` 九项证据；跨引擎历史不改写。
- 终端输出去重只作用于上述误判卡，且只处理两份完全对称的重复；正常 execute/read/search 卡的合法 `A\nA` 不碰。收敛幂等，冷加载后二次加载不再改写，诊断日志只记会话 id 与计数。
- **子代理真实线格式（2026-11-10）**：agy 的 `invoke_subagent` 入参是 Go 导出字段 `Prompt` / `Role` / `TypeName`，且可能不带 `name`/`toolName`。`antigravityArg` 统一大小写不敏感读取；`TypeName + Prompt` 作为子代理派发的结构化硬证据；任务书、角色、结果分别落 `taskPrompt` / `subagent.agentType` / `content.text`。conformance 固定真实大写形状，同时保留「标题不等于工具名也开卡」的负例。
- **异步子代理生命周期（2026-11-13）**：`invoke_subagent` 的 ACP `completed` 只代表派发回执，卡片保持 `background + in_progress`；空回执按原始 ACP status 识别，不能被纠正后的卡状态吞掉。原生转录按 `plannerStep + 1 + callIndex` 精确关联回执里的 `conversationId`，子会话 `SYSTEM_MESSAGE` 才结算对应成员；同卡多成员最后一人完成才收卡，结果正文覆盖回执，部分成员完成/乱序完成/重复通知均幂等。无证据时登记 `call:<toolCallId>` 临时后台占位，有界等待后 `settle` 并标「已派发 · 不再跟踪」；失败 `revoke`、取消/进程重签/退出显式取消，不能留下永久 alive。结果帧不得回流成新 child，普通命令不得误接。
- **后台命令账本唯一键与转录游标（2026-11-13 收尾）**：回合末晋升只针对「本回合仍 `in_progress` 的 `execute` 卡」，按 `transcript_full.jsonl` 末尾 `RUNNING` 的 `task-<n>` 依次绑定；转录读取用 `streamCompleteLines` 按块连续读穿至 EOF（单次读取上限只影响内存占用，不影响完整性），游标只推进到尚未被 ACP 消费的 `SYSTEM_MESSAGE` 之前 —— 大回合既不漏末端 task，也不把前半程重放成新回合。迟到落盘的 `GENERIC(RUNNING)` 由 `linkUnlinkedBackgroundTask` 回填到已用 `call:<toolCallId>` 占位入账的同一张卡，`trackBackgroundCommand` 拒绝对已绑定/已结清的 `taskId` 二次登记，**账本键始终唯一**；同一接续回合合并消费多条后台完成通知时 `pending` 在回合起点全部认领，不残留 30s TTL。「后台任务 运行中」只反映真实存活/待接续，不再因双账假阳性常亮。
- **后台任务管理不冒充子代理**：`manage_task` 的参数是 `Action status/kill/list` + `TaskId`，不是子代理派发；行标签由 `Delegated` 改为 `Managed`，真正的 task/agent 卡仍读 `Delegated`。工具分类与展示标题彻底分离。

## 9. SessionManager 与其他加固

- **会话挂起**：存在未终态工具卡（running/in_progress/pending）时不得被 idle-sweep 回收；已判结果未知的卡不算在途。
- **加载收敛**：只有回合 `stopReason` 为 aborted/canceled 或回合中途被杀才写 `canceled`；后台任务成功但未收到终态的卡保留运行态并标记结果未知，不伪造成功或取消。
- **fork / 换引擎**：分支继承 `antigravityAccountSlot` 与标题；运行时已就绪且握手广告 `session/fork` 时走原生分叉（分支落引擎侧新 `sessionId`、不再注入重放种子），源会话忙 / 未广告 / 服务端拒绝时回落种子并公告；从未绑定引擎会话的已关闭空会话不为 fork 唤醒运行时。
- **cwd 绑定**：Antigravity 纳入 cwd 绑死引擎；worktree 合流/迁移导致 cwd 变化时写 `engineSessionCwd`，下次启动走新会话 + 种子，不再用旧 conversationId 在旧目录执行工具。
- **账号池并发**：同槽登录用 in-flight 复用，保证一个槽只起一个 CLI；失败/取消清理登录视图；未登录槽不可选中，强制刷新跳过空槽。
- **桌面列表**：工作区回包、通知激活、`runCronNow` 回拉均走标题版本合并；目录探针按 `catalogKey` 分键；conformance 期望对齐 canonical 模型 id。

## 10. 验证

- 定向测试 **608 例全绿**：Antigravity 适配器/用量/工具卡/目录/账号池/登录、SessionManager 账号交接与加固、历史种子与恢复、跨端标题、双端改名/归档竞态、conformance 锚点与子代理卡、桌面/手机额度卡。
- `npm run typecheck` 的 TypeScript 四套（node / web / mobile / tests）无类型错误；`npx electron-vite build` 与 `npm run build:mobile` 成功。
- 真实 agy 探针：用量逐回合语义、24k/48k/96k 单条预算、账号 2 独立 HOME 的真实回合与额度查询。
- 后台任务账本与转录游标定向 **40 套件 / 496 例全绿**（含 >256 KB 单回合一整段读穿、单行 >256 KB 跨块拼接、批次中途转忙不跳行、迟到 `task-<n>` 回填同一张卡、乱序完成与单回合合并消费）。
- 共享工作树的 `arch-budget` / `lint` 仍被并行会话改动阻断（`KimiKapAdapter.ts`、`SessionManager.ts` 的回合状态逻辑、`SessionToolbar.tsx` 未使用变量），与本功能文件无关；本功能涉及的 `chatStore`、`remoteStore`、`SessionPage` 已低于各自基线。按契约 417 未跑全量。
- **2026-11-10 追加验证**：账号池 / 登录 / 双端账号卡 / RPC 定向 **63 例全绿**；Antigravity 全目录 **168/168**；子代理 conformance 与工具卡 **249/249**；`typecheck:node` / `typecheck:tests` / web tsc / `typecheck:mobile` 通过；`npx electron-vite build` 与 `npm run build:mobile` 成功。`arch-budget` / `lint` 的红项均为并行会话文件（`SessionManager.ts`、`rpcHandler.ts` 的并行改动、`pricing-check.mjs`），本对话改动文件不在违规项。

## 11. 待官方能力与升级复核清单

- **compact**：需 ACP 正式压缩入口、完成状态与压缩后水位回流；四项齐全后再恢复适配器方法、native 声明、压缩卡、双端入口与 conformance 正锚点。
- **Goal**：需创建/暂停/恢复/清除、active/paused/complete/blocked 状态事件、用量与续跑语义；齐全后再恢复 `setGoal` / `controlGoal` / `goal.update` 与双端 GoalBar。
- **后台任务与异步子代理**：当前身份/终态依赖本地 `transcript_full.jsonl` 的 `GENERIC`/`SYSTEM_MESSAGE`；ACP 仍没有 task_started/task_notification 直连事件。每次升级必须复核转录路径、回执文案、`plannerStep + 1 + callIndex` 关系与 `conversationId` 字段，缺失时只允许有界降级，不得把回执当终态。
- **原生 delete 与逐子代理用量**：ACP 尚无对应通道，保持 `unsupported`；**原生 fork 已于 2026-12-03 由 `sessionCapabilities.fork` 解锁（§34），不再挂账**；swarm 仍无 ACP 级 Roster/Posts 事件流，会话级 `setSwarm` 能力面因此保持 `unsupported`、双端不渲染 ⚡ 开关；成员状态与消息板改由宿主**只读**投影 `brain/<engineSessionId>/.system_generated/swarm/` 补齐（见 [04-358](04-358-antigravity-native-swarm-live-board.md)），不虚构任何协议帧。**（逐子代理「过程流」已于 2026-11-15、模型名已于 2026-11-18 由本地 brain 转录补齐，见 §13 / §20，不再属本条待办；逐子代理用量仍待 ACP 正式通道。）**
- **费用字段**：`usage_update.cost` 已归一并有模拟测试，但真机 1.5.8 录制未出现；上游补字段后重录再宣称真机费用。
- **额度**：ACP 需提供账号级剩余量、窗口、重置时间与模型池分项，才能替换 `/usage` 的 stream-json 例外。
- 每次恢复能力必须同步 `src/shared/engineCapabilities.ts`、适配器、双端入口、能力锚点与 conformance；不得只恢复实现而漏声明，也不得只改声明而假报支持。

## 12. 验证补充（2026-11-13）

- 引擎与认证相关 **545 例全绿**，手机任务卡/转录用例 **89 例**、执行态徽标 **8 例**全绿；含五成员乱序完成、空回执原生绑定、通知先于绑定且缓冲过期、取消/权限重签/真实进程退出、dispose 后不写卡。
- 13 个 agy 场景均为 `recorded + probe @1.5.8`；认证清单、台账 sha 与现场三件套一致。
- `npm run typecheck`（node/web/mobile/tests）、`npm run lint`、`npm run build`、`npm run build:mobile`、桌面目录包与独立 Linux 目录包构建通过；夹具隐私 381 个 0 命中；按契约 417 **未跑全量**。
- 真实链路证据：原生绑定成功后收到子会话完成通知，父 ACP 进程继续自起接续；截图中的已收灰历史卡不会自动改写，新派发才按新逻辑运行。**待用户实测**。

## 13. 子代理执行过程流接入（本地 brain 转录尾随 + 完整历史直读，2026-11-15）

### 13.1 背景与现场取证

用户问「agy 的 subagent 没法录到执行过程吗」。核对结论是**能录，但本端当时没接**：

- **ACP 父流确实不带子代理过程**：父会话 `session/update` 对 `invoke_subagent` 只有 `tool_call`（入参 `Prompt` / `Role` / `TypeName`）与派发回执，**没有** `parent_tool_use_id`，也没有子代理内部的 `thinking` / `text` / `tool_call` 帧。
- **但 agy 自己把子代理过程落盘了**：真机实测（agy 1.5.8）派发一个 `research` 子代理后，子会话目录
  `<appDataDir>/brain/<childConversationId>/.system_generated/logs/transcript_full.jsonl` **按 step 增量写入**：
  - `step 0` `SYSTEM / SYSTEM_MESSAGE` = 父代理派发的任务书；
  - `step 1` `MODEL / PLANNER_RESPONSE` = 思考正文 + 工具调用（入参）+ token 三桶；
  - `step 2..4` `MODEL / GENERIC` = 各工具的**完整输出**（无截断）；
  - 后续 step 为最终回复与收尾 token 统计。
  - 写入时机：子代理**尚未**把结果发回父会话时，子目录里就已经有 6 行（18KB）——即**按 step 落盘，不必等整个子代理跑完**。
  - `transcript.jsonl` 是同内容的**截断版**（大工具输出标 `truncated_fields: ["content"]`），完整历史必须读 `transcript_full.jsonl`。
- **可解析性**：仓库既有 `parseAntigravityTranscriptStep` / `buildTranscriptToolCallUpdate` 直接吃这套 JSONL —— 实跑 8 行全部解析为 `planner` / `generic`，思考、正文、工具入参、`toolKind` 映射（`read_file` → `kind: 'read'`）都正常。

### 13.2 改法

- **实时尾随（`src/main/engine/antigravity/antigravitySubagentTranscript.ts`）** —— 新增 `AntigravitySubagentTranscriptTailer`：按子会话 `conversationId` 独立尾随其 `transcript_full.jsonl`，经共享 `SubagentStream` 归一为 `think` / `tool_call` / `tool_result` / `text` 条目；跳过 `step 0` 的父派发帧（它会被误认成 `subagentMessage`，触发假的子代理完成结算）；同卡多成员用 `seqBase` 与 `toolCallId` 前缀隔离；文件被压缩截短时跳过已消费的 `stepIndex`，不重复写入。
- **控制器接线（`antigravitySubagentController.ts`）** —— `dispatch` 绑定 `childId` 后启动尾随，运行中持续把 `progress.line` / `progress.transcript` 与 `subagent.sessionFile` 写回父卡；`complete` / `interrupt` 时同步冲刷末段并清理定时器。
- **完整历史直读（`src/main/engine/subagentTranscriptFile.ts`）** —— 新增按引擎布局分流的直读器（`subagentTranscriptFileLayoutOf`：`antigravity-brain` / `omp-sibling`）：agy 侧按 `childId` + 账号槽定位子会话转录，omp 侧沿用既有同目录派生；**路径必须锚定**（`realpath` 同目录校验），绝不读锚外的任意 `.jsonl`。
- **能力声明** —— `SUBAGENT_CARD_FIELDS.antigravity.transcript` 由 `unsupported` 升级为 `native`（此前声明的理由「agy ACP 父流拿不到子代理内部过程流」只对协议面成立，未覆盖本地转录旁路）。
- **模块文档同步** —— `docs/features/04-342-antigravity-acp-boundary.md` 的「待官方能力与升级复核清单」中「原生 fork/delete 与逐子代理过程流/用量」一条同步改写：过程流**已**由本地 brain 转录补齐，剩 `fork/delete` 与逐子代理**用量**仍待 ACP 正式通道。

### 13.3 验证

- 定向 `npx vitest run src/main/engine/antigravity/` **37 文件 / 476 例全绿**（含新增 `antigravitySubagentTranscript.test.ts`：工具入参保真、`GENERIC(RUNNING→DONE)` 状态迁移、文件截短跳重、多成员 seq 隔离、锚外路径拒绝、槽位隔离）。
- `test/conformance/capability.subagentCard.test.ts` 钉住「子代理 brain transcript 尾随进 `progress.transcript`」这一格，能力表与实现同批改。
- `tsc` 四配置（node / web / mobile / tests）零错误；`hooks-guard` / `check-reuse` / `ui-guard` / `rpc-wire-parity-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `agents-md check` 全通过。
- 按契约 417 **未跑全量**。**待用户实测**：agy 会话派发子代理后，卡片展开应能看到子代理的思考、工具调用与完整输出；`⤢` 大窗在重启后仍能从本地转录回放完整历史。

## 14. 自起接续回合的末尾统计行（2026-11-15）

### 14.1 背景与判据

用户反馈「agy 引擎对话结尾怎么没有统计行，这个不是通用逻辑吗」。核对确认属**功能设计遗漏**：统计行本身是通用逻辑（渲染层只认消息流里有没有 `kind:'turn_end'` 的消息，有就统一出 `<TurnStats />`），但 `turn_end` 的**生成条件**由引擎的 `turn.ended` 载荷决定 —— `@shared/messageFold` 对 `stopReason === 'background' | 'error'` 的回合**只有显式带 `showStats: true` 才生成 `turn_end`**，否则整条统计消息被丢弃。

其余五个引擎在用户可见的后台接续回合都显式带了 `showStats`（omp `ompTurnLifecycle` / dsh `DshAdapter` / opencode `OpencodeAdapter` / claude `claudeResultRouter` / kimi `KimiKapAdapter`），唯独 `antigravity` 的 `buildAntigravityTurnEnd` 只标了 `backgroundKind:'task'` 与 `backgroundPending`，**漏了 `showStats`** —— 于是 agy 被后台任务唤醒后自起接续（`selfResumed` + `stopReason:'background'`）产出的最终回答，末尾没有任何统计行。

现场取证（本机会话 `赛马Rail隐藏支持`）：Turn 1 以 `end_turn + backgroundPending:true` 收尾并生成唯一一条 `turn_end`；其后 Turn 2–8 全部是后台任务唤醒后的自起接续回合，**一条 `turn_end` 都没有**，用量只进了 `usage-checkpoint-ledger.json`（渲染层不展示）。

### 14.2 改法

- **载荷层翻译（`src/main/engine/antigravity/antigravityTurnEnd.ts`）** —— `AntigravityTurnEndInput` 新增可选字段 `hasVisibleOutput`；`buildAntigravityTurnEnd` 在 `selfResumed && stopReason === 'background'` 且 `hasVisibleOutput !== false` 时发出 `showStats: true`。其余路径（用户回合、`end_turn`、`error`）一律不带该键。
- **可见产出判据（`AntigravityAdapter.ts`）** —— 复用适配器既有的 `turnHasVisibleOutput` 标记（非空白 `text.delta` / `thinking.delta`、非空 `plan.update`、`plan.document`、`ask_user` 表单、本回合**新开**的非 `todo` 工具卡；仅回写历史回合旧卡不算）。适配器已在 `finishTurn` 把它随 `hasVisibleOutput` 传给收尾编排，本轮只补载荷层对该字段的消费。
- **空接续不产孤立统计行** —— 只有后台完成通知回写旧卡、自身无任何可见产出且静默超时的接续回合，`hasVisibleOutput === false` → 不带 `showStats` → 渲染层不生成 `turn_end`，避免出现无正文、无用量可显示的孤立统计行。

### 14.3 验证

- 定向 `npx vitest run src/main/engine/antigravity/antigravityTurnEnd.test.ts src/main/engine/antigravity/antigravityTurnFinish.test.ts src/main/engine/antigravity/AntigravityAdapter.test.ts src/main/engine/antigravity/AntigravityAdapter.continuation.test.ts test/conformance/capability.anchors.test.ts` —— 新增/修改用例全绿：载荷层钉住「有产出带 `showStats` / 空回合不带 / `end_turn` 与 `error` 不带」；适配器层钉住「自起接续有产出 → `turn.ended` 带 `showStats:true`」与「空接续静默超时 → 不带 `showStats`、消息流只留 Turn 1 的 `turn_end`」；continuation 层钉住「真机形态接续回合落 `turn_end` 统计行且折叠后仍在末尾」。
- 该修复同时消除了 HEAD 上 `AntigravityAdapter` 传 `hasVisibleOutput` 而载荷层不认该字段的**类型断裂**（`tsc` 的 `TS2353: 'hasVisibleOutput' does not exist in type 'TurnFinishInput'`），并让两条 antigravity conformance 锚点（`antigravity.steer`）由红转绿。
- 按契约 417 **未跑全量**。**待用户实测**：agy 会话触发一次后台任务唤醒式自起接续并产出可见回复，等会话回到空闲后，末尾应出现统计行（耗时 / token / 调用次数 / 复制）；纯静默超时的空接续不应多出孤立统计行。
## 15. 后台接续 pending 保鲜期（2026-11-15）

### 15.1 背景与现场取证

用户问「这个 agy 引擎对话的子代理返回结果了吗，怎么没识别到没自动接续」。核对结论是**子代理回报了、父代理也产出了汇总，只是接续监听提前关掉了**：

- **接续信号只来自本地转录**：agy 的 ACP 父流在 `end_turn` 之后不再发帧，子代理完成通知是父会话 `brain/<id>/.system_generated/logs/transcript_full.jsonl` 里的 `SYSTEM / SYSTEM_MESSAGE`，父代理被唤醒后的回复是随后的 `MODEL / PLANNER_RESPONSE`（见 §13）。
- **转录是整步落盘，不是流式落盘**：真机实测（agy 1.5.8，本机会话 `f36a710b` / engine session `0f322980`）—— 三路子代理在 `18:37:53` 全部结清，父代理随后用 xhigh 合成最终报告，`PLANNER_RESPONSE`（step 518，`output_tokens` 10660）直到整步 DONE 才写下一行；这段时间 `transcript_full.jsonl` **零增长**（文件最后写入 `18:38:00`）。
- **保鲜期沿用了别的引擎的语义**：`BackgroundLedger` 的 `pendingTtlMs` 表示「后台已结清、接续回合尚未开始」的等待窗，claude / KAP 侧取 30s —— 那两个引擎被唤醒时**立刻**播 `turn.started`，30s 足够。agy 不是：唤醒后的第一帧要等父代理思考完整步落盘。于是末路子代理结清后 `pending = 1` 的 30s 在思考途中到期 → `pending` 清零 → `AntigravityTranscriptWatcher` 判 `hasBackgroundPending() === false` **停止轮询** → 汇总落盘时已无人监听。`main-2026-11-14.jsonl` 里对应只有 `turn ended with background` 与 `background drained and engine quiet: deferred completion realized`，之后没有任何 `turn.started`。
- 判据：这属**功能设计遗漏**（设计只建模了「唤醒即播」的引擎，没给 agy 的整步落盘留窗），不是转录解析 bug —— 同一批转录在保鲜期内是能被正常接续消费的。

### 15.2 改法

- **常量与注入位（`src/main/engine/antigravity/AntigravityAdapter.ts`）** —— 新增导出常量 `ANTIGRAVITY_BG_PENDING_TIMEOUT_MS = 5 * 60_000` 与 `AntigravityAdapterOptions.backgroundPendingTimeoutMs?: number`；`BackgroundLedger` 构造改取 `pendingTtlMs: opts.backgroundPendingTimeoutMs ?? ANTIGRAVITY_BG_PENDING_TIMEOUT_MS`。其他引擎的 30s 语义**不动**（它们唤醒即播，短窗反而是正确的快速失败）。
- **超时路径入日志（同文件）** —— ledger 的 `log` 钩子接 `log.info('engine.antigravity', msg, fields)`，`background continuation never started — pending count reset` 从此落 `main-YYYY-MM-DD.jsonl`；此前这条超时只在内存里发生，事后查不到「为什么没接续」。
- **为什么不是无限等** —— agy 侧确实存在「唤醒后永远没有接续转录」的情形（用户停止父回合 / 进程退出 / 上游丢帧），保鲜期必须有界：5 分钟覆盖 xhigh 深度合成（实测单步 60s 量级）加整步落盘延迟，超时仍走既有 `timeout` 路径清零 pending 并停轮询，行为与改动前一致。

### 15.3 验证

- 新增 `src/main/engine/antigravity/antigravityPendingTtl.test.ts` 2 例：
  - 「末路子代理回传后父回合思考超过 30 秒才落盘 `PLANNER_RESPONSE`」—— 冻结时钟推进 60s，期间**不得**出现 `background.status.timeout`，`pending` 保持 1；随后写入 `PLANNER_RESPONSE` 应自动接续、产出 `text.delta`、以 `background / task / backgroundPending:false` 收尾并 `reset`，回合不变量账本零违例。
  - 「超过 `ANTIGRAVITY_BG_PENDING_TIMEOUT_MS` 仍无接续转录」—— 断言 `timeout` 清零 pending、`log.info('engine.antigravity', 'background continuation never started — pending count reset', { pending: 1 })` 被调用、且此后写入的转录行不再触发接续回合。
- **反例已跑**：把常量回退成 `30_000`，第 1 例在「60s 思考期间不得出现 timeout」处转红（`expected true to be false`），证明该用例真守这条行为。
- 当前共享工作树里 `antigravityFailure.ts` 缺 `pollAntigravityFailureLog`（他人在途，非本次改动），上述两例在隔离副本中验证；按契约 417 **未跑全量**。**待用户实测**：agy 会话派发子代理，等子代理回报后父代理长时间合成，汇总回复应自动接续并正常收尾，不再出现「回来了但没接续」。
- **行为口诀**：**「接续保鲜看引擎落盘时延，不照搬他引擎 30 秒」**。

## 16. 发问前的会话恢复不得把历史重放灌进新回合（2026-11-16）

### 16.1 背景与现场取证

用户发「现在能对标chrome devtools了吗」后发现自己的提问气泡**上方**先冒出一整段历史回复，追问「你看位置却跑到了上面」。

取证（会话消息库 + agy ACP 日志）：

- 该轮（turn 25）开头 292 条消息（15 段正文 + 74 段思考 + 203 个工具卡）逐字复刻 turn 12–24 的历史，全部挂在**新 `turnId`** 下；截图顶部的提问胶囊（`QuestionPin`）说明真实提问气泡已被顶出视口 —— 渲染顺序无误，是数据被灌脏。
- ACP 日志时间线：`21:15:39.500 session/load` → `21:15:39.895` 回 RPC 结果 → `21:15:39.907 session/prompt`（新回合已起跑）→ `21:15:50.594 Stream goroutine exited`。即 `session/load` 的历史重放流**晚于 RPC 结果约 11 秒**才收尾。
- 旧实现的抑制窗只有固定 50ms，且 `prompt()` 起跑前直接 `cancelReplaySettlements()` 把抑制计数清零 → 迟到重放帧全部被当作新回合内容落库。turn 18 同形（漏进 5 段 turn 13–17 旧正文），可复现。

判据：属**功能设计遗漏 + 恢复路径设计不一致**——① 设计只按「RPC 返回即回放结束」规划抑制窗，未建模 agy 的「先回包、后台继续推流」；② 引擎已声明支持不回放历史的 `session/resume`，但游标同步仍写死 `session/load`；③ 转录旁路（`antigravityTranscriptWatch`）会消费 ACP 未见的步，却没把「已消费未同步」纳入 `needsTranscriptCursorSync`。

### 16.2 改法

- **① 无回放恢复优先（`antigravityAcp.ts`）** —— 新增 `resumeOrLoadAntigravitySession`：`preferNativeResume` 且连接支持 `resumeSession` 时先发 `session/resume`，仅在 `shouldFallback`（auth / restricted 之外的 `unavailable`）时回退 `session/load`；结果带 `expectReplay` 标记交给抑制层。`AntigravityAdapter.resumeOrLoadExistingSession()` 统一封装，发问前游标同步、权限重签 `respawnForPermissions`、`setModel` 的 systemPrompt 重载三处均改走它，不再各自硬调 `loadSession`。
- **② 重放静默收敛后才派发（`antigravityTurnSuppression.ts`）** —— 废除固定 50ms 盲窗，改两段式：`endReplay({ expectReplay: false })` 且未见到内容帧 → **同步结算**（`session/resume` 零额外延迟）；有重放（或 load 回退）→ `initialQuietMs = 50` 起手，此后每来一帧非元信息 `session/update` 由 `noteReplayActivity()` 把结算窗顺延到 `activeQuietMs = 1200`，硬上限 `maxSettleMs = 25_000`（`AntigravityAdapterOptions.replayQuietMs` 可注入，测试用）。`waitForReplaySettled()` 供派发前等待，`cancelGeneration` 在 `suppressPostCancel()` / dispose 时递增并唤醒等待者。
- **③ 抑制期不再放行既有工具卡** —— 旧 `shouldSuppressUpdate` 先判 `existingToolUpdate` 直接放行，重放里的历史工具卡因此能穿透抑制原位刷新；现改为 `replay > 0` 时**除元信息帧外一律抑制并续窗**，`existingToolUpdate` 只在无重放时放行。
- **④ `prompt()` 不再强清抑制（`AntigravityAdapter.prompt`）** —— 起跑前若 `suppression.replay > 0` 先 `await waitForReplaySettled()`；等待期间 `cancel()` / `dispose()` 使 `cancelGeneration` 变化则放弃本次派发并释放 prepare 持有；最后一个 token 释放后由 `resumeIdleTranscriptWatch()` 恢复空闲转录尾随（销毁 / 回合进行中 / post-cancel / 子代理绑定待定时不重启），避免预同步被取消后后台续行失联。`cancel()` 对自起接续回合额外置 `needsTranscriptCursorSync = true`。
- **⑤ 转录旁路游标补齐（`antigravityTranscriptWatch.ts`）** —— watcher 新增 `consumedUnseenSteps`：`consumeStep()` 置位，`markPromptTurnStart()` 与显式 `clearConsumedUnseenSteps()` 归零。`preemptSelfResumed()`（`preparePrompt()` 与 `prompt()` 共用）在抢占自起接续回合、或 `hasConsumedUnseenSteps()` 为真时置 `needsTranscriptCursorSync`，保证下一轮先对齐 ACP 侧游标。

### 16.3 验证

- 新增 `src/main/engine/antigravity/antigravityTurnSuppression.test.ts` 6 例：`initialQuietMs` 起手、`activeQuietMs` 逐帧续窗且元信息帧不续窗、`maxSettleMs` 上限、`existingToolUpdate` 在重放期被拦而重放结束后按 post-cancel/idle 放行、`suppressPostCancel()` 立即唤醒等待者、`expectReplay:false` 零内容帧同步结算。
- `AntigravityAdapter.continuation.test.ts` 钉住「回放帧在 RPC 返回后持续超过 100ms（含既有 `toolCallId`）时，新 prompt 必须等静默后再起跑且零污染」；`AntigravityAdapter.test.ts` 钉住「不支持 `session/resume` 时回退 `session/load` 仍携带 systemPrompt，并等异步重放安静后才跑后续 prompt」；`AntigravityAdapter.continuation.test.ts` 另钉住「并发 `preparePrompt(tok-a / tok-b)` 仅取消旧 token 时，不得误释新 token 的 `promptPreparing` 抑制窗口」，三套件终态复核 **85 例全绿**。
- 定向 `npx vitest run src/main/engine/antigravity/ src/main/engine/SessionManager.antigravity.test.ts src/main/engine/SessionManager.messageStore.test.ts test/snapshot/antigravity.replay.test.ts test/conformance/capability.anchors.test.ts test/snapshot/productionComposition.smoke.test.ts` **39 文件 / 561 例全绿**；`npm run typecheck` 四配置 + 静态守卫链 0 错误；`oxlint` 改动文件 0 warning / 0 error。按契约 417 **未跑全量**。
- **待用户实测**：在含后台命令 / 子代理尾随接续的 agy 会话里（接续结束后或接续中途）直接发新提问，新气泡应紧贴上一轮末尾，不再出现历史段落被塞进本轮；对应 ACP 日志应看到 `session/resume` 而非全量历史重放流。
- **行为口诀**：**「能 resume 就不 load，回放没静不派发；旁路看过就补游标」**。

## 17. `yolo` 与唤醒回合中段 `ask_question` 交互挂载（2026-11-17）

### 17.1 背景与现场取证

用户附对话日志截图反馈：Antigravity 会话在 `yolo` 模式下派发后台任务后由后台完成唤醒续跑（`self-resumed`），中段模型调用 `ask_question` 时卡片停在 `Run ask_question` 黄色进行中、桌面与手机均未弹出提问卡，挂死 37 分钟直至其他会话耗尽账号额度才暴露异常。

取证（主进程日志 + agy `acp-server` 日志 + 转录文件）：

- 首轮结束时 agy 的 ACP `session/prompt` 返回并退出 `Stream goroutine`；随后后台唤醒回合仅靠 `AntigravityTranscriptWatcher` 轮询 `transcript_full.jsonl` 投影进度，不会经 ACP stdio 主动推 `elicitation/create`。
- 既有的 `onInteractionStall` 兜底（等待 `stallMs` 无 `GENERIC` 后发最小 continuation prompt `'Continue.'` 把流重新挂回来）存在三处设计盲区：
  1. `consumeStep` 以 `!skipPermissions()` 为前提，`yolo` 模式整批跳过 stall 检测 —— 但 **`ask_question` 在 `yolo` 下依然强制挂起等待人工输入**；
  2. 同一条件要求 `!projectingTurn`，仅识别唤醒回合第一步，先执行过若干普通工具的**中段 `ask_question`** 被直接放行并提前落成孤立 `tx_step_*` 卡；
  3. `runInteractionContinuationPrompt` 在 `turnActive === true` 时直接 `return`，无法复用已打开的 `self-resumed` 回合；同时 `selfResumedQuiet` 静默定时器的忙碌判据漏了 `hasTurnResponse` 与 `waitingOnStall`，若 `selfResumedQuietMs < stallMs` 还会把等待中的回合提前按 `background` 结束。

判据：属**功能设计遗漏补齐**（原交互挂起兜底只建模了「非 `yolo` + 唤醒首步 + 尚未开回合」形态）。

### 17.2 改法

- **① `yolo` 提问工具与回合中段 stall 放行（`antigravityTranscriptWatch.ts`）** —— 新增 `isInteractiveQuestionTool(name)`（剥离冒号命名空间后匹配 `ask_question` / `ask_user_question` / `askquestion`）与 `isWaitingOnStall` getter；`consumeStep` 在 `step.toolCalls.length > 0` 且「`!skipPermissions()` 或含交互提问工具」时武装 `stalledPlanner`（不再限制 `!this.projectingTurn`）并暂存该步待 `stallMs`，常规工具在 `yolo` 下仍零延迟直出、不预广播孤立 `ask_question` 与重复思考。
- **② 复用已开启的 `self-resumed` 回合挂载 ACP 流（`antigravityContinuation.ts`、`AntigravityAdapter.ts`）** —— 将 `isSelfResumedTurnBusy` 与 `runAntigravityInteractionContinuation` 抽入 `antigravityContinuation.ts`：当挂起发生在中段（`continuingMidTurn = turnActive && selfResumed && !hasTurnResponse`）时，清理 `idleSuppressed` 与 `selfResumedQuiet`、停掉转录投影并**复用当前 `self-resumed` 回合**派发 `'Continue.'`（不重发 `turn.started`，`continuationInFlight` 防重入）；未开回合场景仍按既有路径新起 `self-resumed` 回合。
- **③ 静默收口定时器避让（`antigravityContinuation.ts`、`AntigravityAdapter.ts`）** —— `isSelfResumedTurnBusy` 新增 `hasTurnResponse` 与 `waitingOnStall` 判据，且 `onSessionUpdate` 仅在 `this.selfResumed && !this.turnResponse` 时重新武装 `selfResumedQuiet`，防止等待 `stallMs` 或 continuation 响应期间被提前以 `background` 收尾。

### 17.3 验证

- 新增回归用例：`antigravityTranscriptWatch.test.ts` 覆盖「`yolo` 下唤醒中段普通工具零延迟输出、`ask_question` 武装 `isWaitingOnStall` 而不提前广播重复卡/思考并在 `stallMs` 到期触发 `onInteractionStall`」；`AntigravityAdapter.continuation.test.ts` 覆盖「`yolo` 模式 `selfResumedQuietMs(30) < interactionStallMs(50)` 竞态下，中段 `ask_question` 复用既有 `self-resumed` 回合挂载 `'Continue.'`、弹出 `isQuestion: true` 提问卡并完成作答结算（无重复 `turn.started` 与 `thinking.delta`）」。
- 基于当前 `HEAD` 的隔离快照（剔除其他并行会话未提交改动）复核：`AntigravityAdapter.ts` / `antigravityTranscriptWatch.ts` / `antigravityContinuation.ts` 及对应测试 `tsc` 0 错误、`arch-budget-guard` 0 新增越界、`oxlint` 0 error / 0 warning；定向 `npx vitest run src/main/engine/antigravity/antigravityTranscriptWatch.test.ts src/main/engine/antigravity/antigravityContinuation.test.ts src/main/engine/antigravity/AntigravityAdapter.continuation.test.ts src/main/engine/antigravity/AntigravityAdapter.test.ts` **4 文件 / 85 例全绿**。按契约 417 **未跑全量**。
- **待用户实测**：在 `yolo` 模式下启动 Antigravity 会话并派发后台任务，待首轮转入后台并唤醒续跑中途调用 `ask_question`；等待约 2 秒后桌面端与手机端均应弹出可交互提问卡，作答后模型继续完成该回合而非无限卡在 `Run ask_question`。
- **行为口诀**：**「yolo 不跳真提问，中段唤醒原回合续流；等待挂载不抢收」**。

## 18. ToS 合规收敛与防风控降噪（2026-11-18）

基于对 Google AI Pro / Antigravity 服务条款与反滥用风控信号的审查，对账号接入、额度查询、目录探测、自动预热与后台自动化路径作以下合规收口（对应风险项 #1/#2/#4/#5/#6/#7/#8）：

1. **单轨官方接入：切断 `omp` / `pi` 的 `google-antigravity` 旁路（`src/main/usage/ompQuota.ts`、`resolveOmp.ts`、`ompRuntimeSync.ts`、`piProtocol.ts`、`piCatalogProbe.ts`、`PiAdapter.ts`、`UsageQuota.tsx`、`UsageView.tsx`、手机 `UsageStatsTab.tsx`）**：
   - `queryOmpQuota()` 永久返回 `{ ok: false, accounts: [] }`，不再拉起 `omp usage --json --provider google-antigravity`；桌面与手机用量页停止请求并移除 Oh My Pi Google 额度卡片。
   - `isBlockedOmpProvider` / `isAllowedPiModel` 过滤所有 `google-antigravity` 模型条目，确保 Google 账号 100% 仅经过官方 `agy` 二进制运行。
2. **`restrictedAt` 改为永久粘性熔断（`src/main/providers/antigravity/accountPool.ts`、`src/shared/antigravity.ts`）**：
   - 移除 10 分钟定时自动解封（`restricted()` 只看 `restrictedAt !== undefined`）；`shouldQuery()` 跳过受限槽；`fetchAccount()` 捕获 `restricted` 立即 `persist()` 落盘。
   - `antigravityAccountRowActions` 对任一受限槽禁止选号并暴露「登录」，仅在用户确认账号恢复并手动完成重新登录（或退出登录 / 移除槽位）时清除。
3. **`/usage` 刷新改为严格单路串行（`accountPool.ts`）**：
   - 移除 `MAX_CONCURRENT_USAGE_QUERIES = 4` 多并发 worker，改为逐槽串行刷新，并在启动 `refreshAll` 时锁定复用在途同代 `fresh` 探测（`reusableInFlight`），避免同毫秒拉起多进程或重复探测。
4. **周限额预热降频与零 `loadSession`（`src/shared/antigravityWarmup.ts`、`antigravityWarmup.ts`、`antigravityWarmupExecutor.ts`）**：
   - `ANTIGRAVITY_WARMUP_INTERVAL_MS` 与 `STALE_QUOTA_MS` 由 `5m / 4m` 调整为 **6 小时**；`allEnabledChannelsRollingUntilFutureReset` 在所有启用通道已处于未来 `weekly.resetsAt`（包括视图过期后由持久化 `ledger` 回退推算）时直接休眠至重置时刻，后台 **0 次** `/usage`。
   - `antigravityWarmupExecutor` 在 `availableModels` 含 variant 时跳过冗余 `loadSession` RPC，ACP `clientInfo` 统一使用 `{ name: 'CyberSlots', version: '0.1.0' }`。
5. **模型目录探针零切模、磁盘持久化与停用跨号自动补采（`antigravityCatalogProbe.ts`、`antigravityCatalog.ts`、`remote/antigravityAccounts.ts`、`AntigravityWarmupSection.tsx`）**：
   - 当 `session/new` 返回的 `availableModels` 含 variant 后缀时直接提取每模型的 `efforts` 与 `defaultEffort`（**0 次 `unstable_setSessionModel`、0 次 `loadSession`**），消除 32 模型循环切模风暴，统一上报 `CyberSlots` `clientInfo`。
   - 目录写入 `catalog-cache.json` 并记录 `cliVersion`，冷启动优先命中磁盘缓存、仅在 CLI 升级或手动强刷时重探；桌面预热页与手机远端目录接口不再自动遍历备用槽运行目录探针。
6. **备用槽环境变量净化与 XDG 隔离（`src/main/providers/antigravity/accountEnvironment.ts`）**：
   - 隔离槽（`slot >= 2`）剥离宿主环境残留的 `GOOGLE_APPLICATION_CREDENTIALS`、`GOOGLE_CLOUD_PROJECT`、`GCLOUD_PROJECT`、`CLOUDSDK_*`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_GENAI_USE_VERTEXAI`、`ANTIGRAVITY_SOURCE_METADATA`、`ANTIGRAVITY_APP_DATA_DIR`，并在槽独立 `home` 内创建并指向 `XDG_CACHE_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME`（`0o700`）。
7. **Cron 无人值守禁自动切号 & XAgent 同槽继承（`antigravityRecovery.ts`、`sessionPromptCoordinator.ts`、`sessionLifecycleOpsCoordinator.ts`）**：
   - 后台自动定时任务标记 `unattendedAuto`，阻断额度耗尽与模型不可用时的自动跨账号切换（403/ToS 仍正常执行 `markRestricted` 熔断）。
   - `xagent` 派生的 Antigravity 子会话继承父会话 `antigravityAccountSlot`（经 `antigravityAccountPoolSupported` 能力谓词判定）。

## 19. 统计行闭环与自起接续稳定性收口（2026-11-18）

- **① 统计行按可见产出统一标记（`src/main/engine/antigravity/antigravityTurnEnd.ts`、`AntigravityAdapter.ts`）**：按「本回合是否产出可见内容」统一标记 `showStats: true`（`prepareAntigravityTurnEndMeta`），在插件 `spontaneousShowStats: false` 基线下，既修复自起接续与报错回合漏掉末尾统计行的问题，又避免空回写产生孤立空统计行。
- **② 自起接续动态延窗与转录交接修复（`src/main/engine/antigravity/antigravityContinuation.ts`、`antigravityTranscriptWatch.ts`）**：`SelfResumedQuietMonitor` 结合本地转录水位动态延窗（`xhigh` 长思考与多步工具不再 30s 被腰斩）；修复 `CHECKPOINT` 转录回合转 ACP 静默收尾卡死、抑制期丢步及 `finishTranscriptTurn` 误吞同批后续步骤的问题。

## 20. 子代理卡模型名：开卡推断 + 本地 brain 转录权威实测（2026-11-18）

### 20.1 背景与判据

用户附子代理卡截图问「agy 引擎的子代理不能显示模型名吗」。核对后确认**能显示，但本端当时没接**：

- 能力表 `SUBAGENT_CARD_FIELDS.antigravity.model` 停留在早期只看 ACP 父流的 `unsupported`（理由「`invoke_subagent` 工具帧不带逐子代理模型元数据」），`subagentViewOf()` 因此只写 `agentType` / `transcriptIds`。
- agy 子代理把每一步写进 `brain/<childId>/.system_generated/logs/transcript_full.jsonl`，其中 `MODEL / PLANNER_RESPONSE` 行直接带 `model`（含思考档后缀，如 `gemini-4-hydrogen-xhigh` / `gemini-3.8-flash-high`）；`parseAntigravityTranscriptStep()` 当时只取 `thinking` / `content` / `tool_calls` 与 token 三桶，读到了却丢掉。
- `invoke_subagent` 的 `Model` 入参可显式指定模型（如 `flash`），缺省或传 `inherit` 时实际继承父会话模型 —— 首步转录落盘前只能按此推断，不得冒充实测。

判据：**功能设计遗漏** —— 能力声明只按 ACP 父流规划，漏了本地转录旁路，属契约 282「协议没有 ≠ 本端没读」的又一实例（与 §13 过程流同一类缺口）。

### 20.2 改法

- **转录解析（`antigravityTranscriptWatch.ts`）** —— `parseAntigravityTranscriptStep()` 补读 `PLANNER_RESPONSE.model`，`AntigravityTranscriptStep` 的 planner 步增 `model?: string`。
- **子代理尾随（`antigravitySubagentTranscript.ts`）** —— 每个 `TrackedChildStream` 维护去重 `modelsUsed`；`AntigravitySubagentTailSnapshot` 增 `model` / `modelsUsed`；`settleChild()` / `interruptAll()` 返回值带模型；`pollChild()` 在无正文 / 无工具行但模型变化时也经 `onProgress` 即时上报（`lastEmittedModelSig` 按模型签名去重，只换模型不重复刷帧）；同卡多成员按出现顺序合并，>1 个模型出 `modelsUsed`。
- **开卡推断与权威升格（`antigravityToolViews.ts`）** —— `SubagentViewOptions` 增 `fallbackModel`（父会话当前模型）与 `existingSubagent`；`resolveSubagentModelFields()` 按 `engine > configured > inherited` 取源：显式 `Model`（非 `inherit`）→ `configured`，否则父模型 → `inherited`；已有 `engine` 权威值（含 `modelsUsed`）时不被低优先级候选覆盖。
- **控制器与适配器（`antigravitySubagentController.ts` / `AntigravityAdapter.ts`）** —— `CallProgressMeta` 记录 `model` / `modelsUsed`；`splitTailSnapshot()` 把上一帧模型链与新快照合并（去重、末项为当前值）；实时 `emitCardProgress()`、`settleCompletion()`、`interrupt()` 统一写 `model` + `modelSource:'engine'` + `modelsUsed`，`progress` 仍只含 `line` / `transcript`；`observedSubagentMeta()` 从 kernel 活动卡或 `closedMeta` 回读权威元数据，适配器写卡时传 `existing?.content?.subagent ?? observedSubagentMeta(id)`，跨回合 `toolCards.clear()` 后不回退为推断值。
- **能力与证据** —— `SUBAGENT_CARD_FIELDS.antigravity.model` 升 `native`（机制理由改写为「ACP 父流不带、子代理本地转录 `PLANNER_RESPONSE.model` 带」）；`test/conformance/capability.subagentCard.test.ts` 新增「模型继承/配置推断与子代理 brain 转录权威升格」锚点并 `cover('antigravity.model')`，`nativesOf('model')` 纳入 antigravity；`test/snapshots/antigravity/subagent/expected.json` 计入开卡 `inherited` 模型；`scripts/engine-certification-ledger.json` 同步证据 sha256。

### 20.3 验证

- 终态定向 `npx vitest run src/main/engine/antigravity/ src/shared/subagentPresets.test.ts test/conformance/capability.subagentCard.test.ts test/snapshot/antigravity.replay.test.ts test/engineCertification.snapshots.test.ts` → **40 文件 / 508 例全绿**（含合并 `main` 后新增的 `/swarm` 套件）。
- 实现期关联回归 `npx vitest related src/shared/subagentPresets.ts src/main/engine/antigravity/AntigravityAdapter.ts --run` → **688 文件 / 7,143 例（7,140 通过、3 跳过）**，0 失败。
- `npm run typecheck`（node / web / mobile / tests）与全链静态门禁 exit 0；`npx oxlint` 改动文件 0 warning / 0 error；`engine-fixture-privacy-guard` 通过。
- 按契约 417 **未跑全量**。**待用户实测**：派发子代理后卡面先显示 `≈` 推断模型，首步转录落盘即变权威模型名；中途换模型显示 `A → B`；收卡后不回退。

## 21. 自起续跑的配额/终态通知收尾与后台恢复承接（2026-11-18）

### 21.1 背景与判据

实测事故（会话 `6da478d6`）：自起接续回合里工具已写入 `PLANNER_RESPONSE(tool_calls)` + `GENERIC(DONE)`，下一步请求模型命中额度限制，agy 直接将 `⚠ Individual quota reached… Resets in 3h45m7s` 当 assistant 文本经 ACP 吐出，且**不再落盘终态 `PLANNER_RESPONSE`**。本端 `armSelfResumedQuiet` 静默窗到期后一律 `finishTurn('background')`，界面显示正常完成、无 quota 错误，也不会触发账号自动切换。

判据：**功能设计遗漏** —— 配额/终态通知的识别（`antigravityStopPolicy.decidePromptStop`）只规划了「用户 prompt 的 `PromptResponse` 收尾」与转录收尾里的一份旧拷贝，漏了「自起 transcript / 静默窗」出口；同时 `AntigravityRecovery` 只在 `notePrompt` / `noteGoal` 时持有 attempt，自起回合开始时没有 attempt，`effort` / `unattendedAuto` 也不跨回合保留，额度错误即使上报也没有可续跑的上下文。

### 21.2 改法

- **① 收尾判据同源（`src/main/engine/antigravity/antigravityContinuation.ts`、`AntigravityAdapter.ts`）** —— 新增 `hasAntigravitySpontaneousStopNotice(tail, quota)`、`computeSelfResumedStopNoticeDelay(...)` 与 `settleAntigravitySpontaneousTurnStop(host)`：quota 通知 → `compatAudit.record('antigravity', 'protocol-mismatch', …)` 后按 `antigravity-quota-exhausted` 错误收尾；终态通知 → 先读 failure log mark，读不到再解析 `stderrTail` 最近 12 行；正常结束才 `bgCommands.promoteAtTurnEnd([])` + `subagents.onTurnFinished(true)` 并落 `background`。`finishTranscriptTurn` 与静默窗 `armSelfResumedQuiet` 全部改走该 helper，不再各自维护判定。
- **② 通知到达即短窗确认（`antigravityContinuation.ts`、`antigravitySelfResumedQuiet.ts`）** —— 自起回合文本里已出现配额/终态通知且尚无 `turnResponse` 时，`SelfResumedQuiet.arm` 接受 `initialDelayMs`，静默窗压到 `min(quietMs, SELF_RESUMED_STOP_NOTICE_CONFIRM_MS = 1500)`；`SelfResumedQuietMonitor.evaluate` 在 `hasStopNotice()` 为真时直接返回 `settle`（先于转录 `peek`），即使本地转录仍处 `active` 中间态也不再干等整轮 30s～5min（事故里转录永远等不到终态行）。
- **③ 恢复上下文跨回合承接（`antigravityRecovery.ts`、`antigravitySessionRecovery.ts`）** —— 新增 `lastContext: Map<sessionId, { effort?, unattendedAuto? }>`，由 `notePrompt` / `noteSteer` / `noteGoal` 维护；`observe('turn.started')` 在无 attempt 且非在飞/非已取消时，按 `TURN_RETRY_TEXT`（「继续」）合成重试 attempt，`toolSeen: true`、带最近 `effort`，并继承 `unattendedAuto`（cron 等无人值守任务不自动切号，403 仍熔断）；`antigravitySessionRecovery` 的 `session()` 透出 `meta.effort`，且仅在 `antigravityAccountPoolSupported(meta.engine)` 时返回上下文。
- **④ 起回合前失败锁存清理（`AntigravityAdapter.ts`）** —— 自起 / 转录采纳回合启动前 `backgroundFailureLatched = false`、`preserveNextFailureLogMark = true`：解除上一轮幽灵失败锁存，同时保留错误日志游标，避免同帧 executor 报错被漏读。

### 21.3 验证

- 定向 `npx vitest run src/main/engine/antigravity/antigravityContinuation.test.ts src/main/engine/antigravity/antigravityRecovery.test.ts src/main/engine/antigravity/AntigravityAdapter.continuation.test.ts` → **3 文件 / 67 例全绿**（含 `hasStopNotice` 直接 settle、自起配额文本→`error` 且 `quotaExhausted`、自起第 3 回合配额耗尽→自动切号并以 `xhigh` 发「继续」、cron 无人值守不自动切号但 403 仍熔断）。
- `npm run typecheck`（node / web / mobile / tests）与全链静态门禁 exit 0；按契约 417 **未跑全量**。
- **待用户实测**：后台自起回合命中配额时，界面应出现 quota 错误而非「完成」，随后自动切号并继续跑。

## 22. agy 1.5.12 升级对接与认证晋级（2026-11-19，Class A 零适配器改动 + 新模型通道/费率映射收口）

- **范围与判据**：`1.5.8` → `1.5.12`（`agy` 自动升级）。判据：**Class A 协议增量**（ACP 主链路、`agentCapabilities`、`configOptions` 三选择器与 `antigravity.acp.v1` 代际全同）**+ 两处功能设计遗漏补齐**（新模型名的额度通道与费率家族映射，见 §22.3 与 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §12 / [04-16](04-16-usage-stats.md)）。

### 22.1 12 场景逐条 wire 审阅（结构差异三类，均已定级为可接受）

- **a. `question` / `question-multi` 的 `out` 应答不再带 `q1_other` / `q2_other` 空自由文本占位** —— 提问卡的「其他」伴生字段早在 `b1f8c9f1` 由本端折叠（`antigravityToolViews`），应答侧于是不再回填空串；属**本端既有修复的连带表现**，不是协议变更。
- **b. `shell-error`（及 `edit` / `approval` / `background` / `subagent`）的工具入参可选布尔键在两次录制间漂移** —— `run_command` 的 `IsDaemon`、`write_to_file` 的 `Overwrite`、`ask_question` 的 `is_multi_select`、`invoke_subagent` 的 `Model` 均是**模型可选参数**（本次录制出现、下次可能省略），适配器一处都不依赖；全部经 `--repeat 2` 真机双录取到 `方差=0` 后写入方差缓存再定级。
- **c. `user_message_chunk` 不再回声首轮用户提示词** —— 帧普查的「消失帧类型」只有这一类。适配器只把它当 `SYSTEM_MESSAGE` 后台/子代理通知的投递通道（`dialect.ts` 的 `ANTIGRAVITY_SESSION_UPDATE_CATALOG` 仍在册），首轮提示词本来由 `session/prompt` 承载，故无语义损失；`unclassifiedFrames` 全程为空。
- 1.5.9 / 1.5.10 变更对本端的影响：`edit` 终态 `diff.newText` 去掉多余尾随换行（只影响值长度）、后台/子代理唤醒即时投递、`agent executor error` 换成具体错误文案（`antigravityFailure` 的解析白名单已覆盖），均未改变帧结构。

### 22.2 12 场景原子晋级

`engine:doctor --promote --write --graduate`：隔离 staging 重算 `expected.json` → `1.5.8` 全 12 场景归档至 `test/snapshots/_archive/antigravity/1.5.8/` → 新三件套落盘 → 台账 `1.5.12` = `live` / `probe` / 12 场景（`evidenceSha256` 与现场三件套逐字节一致，`accepted-structural-change` / `accepted-review` 理由写进 `anomalies`）→ 清单改 `antigravity: ['1.5.12']`。`evaluation.verdict = REVIEW`、`inconclusive: false`；`SNAPSHOT` 回放与 `productionComposition.smoke` 的 antigravity 两例通过。

- **归档回滚兼容记为 `false`，成因已如实定位**：12/12 现役场景在归档 `1.5.8` 上回放全绿，唯一失败项是历史归档 `_archive/antigravity/1.5.8/steer`（`antigravity.steer` 早在 `780697b6` 降级 `unsupported`，回放用例已随之删除，故「测试全跳过」不算驱动成功）。不伪造 `true`、也不回退历史归档。

### 22.3 升级带来的两处功能设计遗漏（本轮代码改动）

- **① 模型名 → 额度通道的映射漏了 `Orchestrator (Argon)`** —— 1.5.12 目录新增 `gemini-pro-orchestrator-g1-pro`（展示名 `Orchestrator (Argon)`）与 `gemini-pro-orchestrator-neon`（`Orchestrator (Neon)`），以及 `gemini-4-neon` 家族。`antigravityChannelForModel` 原只按 `argon` 子串判账，`g1-pro` 变体因此被误归 `gemini` 通道：选号会放过 Argon 周桶已耗尽的 Pro 号、撞 429 后把冷却打到 `gemini` 通道（连累 Neon/Hydrogen/3.8 Flash），并让「仅有 Argon 余量」的号被误跳过。现按 `/usage` 实际计费桶逐项覆盖（`g1-pro` → `argon`，`neon` 仍 → `gemini`），修复落在 `src/shared/antigravity.ts`（选号 / 通道感知切号 / 预热 / 用量分组共用同一真源的 7 处消费点自动对齐），详见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §12。
- **② 新模型无内置费率、`xhigh` 档不参与归桶** —— `gemini-4-neon` / `gemini-4-argon` 与两个 Orchestrator 变体在离线（无在线缓存/刷新失败）时一律显示 `—`；「按渠道自动合并模型」开启后 `gemini-4-neon-xhigh` / `gemini-4-hydrogen-xhigh` 各自另立一行（`xhigh` 不在思考档后缀集合里）。已在 `pricing.ts` 补两行内置费率（`neon` 3/15/0.15、`argon` 2/10/0.1 USD/M，与在线 LiteLLM 目录同价）并把 Orchestrator 变体经 `queryVariants` 映射到底层家族条目（不另立同名行），`modelName.stripModelTierSuffix` / `isModelVariantSuffix` 补 `xhigh`，详见 [04-16](04-16-usage-stats.md)。
- **③ 录制器补注入生产配额分类器（顺带收口）** —— wire 录制器构造 `AntigravityAdapter` 时未传 `quota`，适配器回落 `NOOP_QUOTA_CLASSIFIER`，于是录制撞 429 时把官方配额文案当「未识别后缀」记 `unrecognized quota notice suffix` 兼容降级指纹（生产链路一直注入 `DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER`，不受影响）。现由 `scripts/engine-recorders/bundle.mjs` 导出该分类器并在 `engines.mjs` 的 runner 注入，录制与生产同源。

### 22.4 挂账项复核结论（§11 清单逐条对照 1.5.12）

- **compact / Goal / 原生 fork / 逐子代理用量 / ACP 级 swarm**：1.5.12 仍未提供（`session/update` 无压缩生命周期帧、无 Goal 事件、`agentCapabilities` 无对应声明），全部**继续挂账**，能力面维持 `unsupported`。
- **费用字段**：1.5.12 真机 12 场景录制中 `usage_update` 仍只有 `used` / `size`，**无 `cost`**，§11「费用字段」条继续挂账。
- **上下文水位与思考档**：1.5.12 沿用 `usage_update.used/size`，`configOptions` 仍为 `model` / `thought_level` / `mode` 三选择器，`xhigh` 档实测可用（`gemini-4-hydrogen-xhigh`）。
- **转录旁路**：后台任务与异步子代理仍靠 `transcript_full.jsonl` 的 `GENERIC` / `SYSTEM_MESSAGE` 取证，1.5.12 未改变该路径。

### 22.5 关键文件与验证

- **关键文件**：`test/snapshots/antigravity/**`（12 场景 1.5.12 三件套）、`test/snapshots/_archive/antigravity/1.5.8/**`、`test/snapshot/antigravity.replay.test.ts`（解钉字面版本号，版本一致性交 `test/engineCertification.snapshots.test.ts` 唯一负责，契约 598）、`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`src/shared/antigravity.ts`、`src/main/usage/pricing.ts`、`src/shared/modelName.ts`、`scripts/engine-recorders/{bundle,engines}.mjs`。
- **验证** —— 晋级批次 `inconclusive: false` / `verdict REVIEW`；定向 `npx vitest run src/shared/antigravity.test.ts src/shared/modelName.test.ts src/main/providers/antigravity/antigravityQuota.test.ts src/main/usage/pricing.test.ts src/main/usage/usageGrouping.test.ts test/snapshot/antigravity.replay.test.ts` **6 文件 / 192 例全绿**，另有 `antigravityWarmup` / `antigravityFailure` / `antigravityStopPolicy` / `accountPool` / `SessionManager.usageGrouping` / `RaceManager.antigravityFailover` / `productionComposition.smoke` / `SessionManager.antigravity` / `antigravityCatalog` 等 **14 文件 / 237 例**通过；`node scripts/engine-wire-recorder.mjs --selftest` **27/27** 且 `checkRecorderBundle()` 的导出表含 `DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER`；`npm run typecheck` 四段 + 全链静态门禁 exit 0；`verify:artifacts` / `engine:lifecycle:guard` 通过。按契约 417 **未跑全量**。**待用户实测**：设置 → 引擎 → Antigravity 的 CLI 版本行应显示 `1.5.12` 且无「当前版本未认证」徽标；新建会话跑普通对话 + 文件编辑 + 后台命令 + 子代理派发，卡片状态与回合收尾正常；用 Argon 号跑 `Orchestrator (Argon)` 时切号菜单不得把「仅有 thirdParty/gemini」的号判为可用。
- **行为口诀**：**「协议同代只认结构差异，可选工具参数先双录再定级；模型换名先问计费落在哪个桶；归档回滚不兼容要查清是哪一代的遗留」**。

## 23. 运行中切模型不再中断执行：会话级重同步延迟到无活工作（2026-11-19）

### 23.1 背景与判据

用户反馈「agy 引擎执行时我改变模型，会让执行中断？」，并附手机端截图：回合统计行停在 `Stopped · 15m49s`，正文出现 `⚠ The stream was interrupted. Please continue the task you were working on.`。

取证（对 `agy` 1.5.12 二进制符号与调用图逐层还原）：

- `session/set_model`（`Server.handleSessionSetModel` → `selectSessionModel` → `ServerBackend.SetConversationModel`）只改会话的模型映射，**本身不中断回合**；
- `agy` 的 `session/resume` 与 `session/load` 共用 `Server.handleSessionLoad` → `Server.reserveSession`；命中已存在的活跃会话时先 `Server.closeSessionState`（`State.BeginClose` → `State.CloseStream` → `State.FinishTurnAfter` → `Server.cancelBackend` → `stopConversationTree`），**直接取消当前回合与后台任务树**；
- 而 `AntigravityAdapter.setModel()` 切完模型后只要 `systemPrompt` 非空且引擎声明 `_meta.antigravity.systemPrompt.append`，就**无条件** `resumeOrLoadExistingSession()` 重新携带 systemPrompt —— 该条件是常态（`antigravity.plugin.ts` 合并内置 MCP 工具提示词，ACP 握手恒回 `systemPromptAppend: true`），于是执行中切模型 = 必中断。

判据：属**功能设计遗漏 / 语义收口** —— ① manifest 声明 `modelSwitchEffect: 'hot'`（双端文案「已热切：下一次模型调用即用新模型（回合不中断）」），实现却在切完后立即发一条会拆会话的恢复请求，声明与实现不一致；② 规划「切模型后重载 systemPrompt」时只考虑了「切完立刻同步」一条时钟，未规划「会话正在跑 / 后台树未结清」这一形态。

### 23.2 改法

- **① 活工作期延迟同步（`AntigravityAdapter.ts`）** —— 新增 `hasBackgroundWork()`（后台台账 / 子代理待办 / 后台命令在途）与 `hasLiveSessionWork()`（`turnActive` ‖ `continuationInFlight` ‖ 上者 ‖ 转录回放中）；`setModel()` 在 `session/set_model`（及旧版 `legacyEffort` 的 `setSessionConfigOption`）成功、写回本地模型与广播后，若处于活工作期则只置 `pendingModelSystemPromptSync = true`，**不发** `session/resume|load`；空闲态仍立即同步（行为不变）。两处 `await` 之后各补 `disposed` 早退，避免销毁后继续发 RPC。
- **② 下一回合派发前补同步** —— 新增 `shouldSyncSessionBeforePrompt()` = `needsTranscriptCursorSync` ‖（延迟标记 ∧ 无后台工作）；`prepareSessionBeforePrompt()` 与 `prompt()` 的同步判据改走它，即延迟同步只在下一次发问前、且后台树已结清时才补一次（复用的仍是原 `syncTranscriptCursorBeforePrompt()`，它本就携带 systemPrompt 并校正被服务端丢弃的模型）。后台未结清时请求**继续不发**，等它自然结束后的下一次发问再补，绝不为「早点对齐提示词」去杀后台树。
- **③ 清理点统一** —— `start()` 重置、`syncTranscriptCursorBeforePrompt()` / `respawnForPermissions()` 执行后均清 `pendingModelSystemPromptSync`，避免陈旧标记反复触发同步。

### 23.3 验证

- `AntigravityAdapter.test.ts` 新增 **2 例**：「回合进行中切模型不发 `session/resume`/`session/load`、不中断执行且不吞流，待闲置后下一回合前再同步 systemPrompt」（含 `_meta.antigravity.systemPrompt.append` 断言与「第二次发问不再重复同步」）与「后台子代理未结清前切模型及后续插队 prompt 均不触发 `session/resume` 误杀后台，后台完成后的下一次发问才补同步」。
- 定向 `npx vitest run src/main/engine/antigravity/AntigravityAdapter.test.ts src/main/engine/antigravity/AntigravityAdapter.continuation.test.ts src/main/engine/SessionManager.setModel.test.ts src/main/engine/SessionManager.antigravity.test.ts src/main/engine/SessionManager.antigravityHardening.test.ts test/conformance/engineCompatibilityModelSwitch.test.ts test/snapshot/antigravity.replay.test.ts` **7 文件 / 172 例全绿**（`AntigravityAdapter.test.ts` 单跑 **53 例全绿**）；`npm run typecheck` 的 node / tests 两配置对 `antigravity/` 零报错，`oxlint` 与 `arch-budget` / `contract-verify` / `engine:lifecycle:guard` 等静态守卫通过（全量 `typecheck` 由并行会话在途改动报错，与本改动无关）。按契约 417 **未跑全量**。
- **待用户实测**：agy 会话执行中（长任务 / 工具执行 / 后台子代理在跑）切模型 → 当前回合不再出现 `Stopped` 与 `⚠ The stream was interrupted...`，正常跑到收尾；模型下拉与统计行显示已切模型；其后的下一条提问按新模型与 systemPrompt 继续。
- **行为口诀**：**「切模型只改映射，别顺手重开会话；有活在跑就挂着，下一轮发问前再补」**。

## 24. 动态工作流 `run_workflow` 接入共享 Workflow 视图（2026-11-21）

### 24.1 背景与判据

用户先问「agy 引擎的 run_workflow 工具，ACP 协议能对接吗？」，再问「像 cc 和 dsh 一样显示 workflow 的视图可以吗？」，随后要求用 `gemini-3.8-flash-low`（low 思考档）跑实测数据并「开始对接」。

实测 `agy 1.5.12` 的 ACP Server：

- 建会话返回的命令目录含 `run-workflow`，`/run-workflow <任务>` 以普通 `session/prompt` 文本下发，由引擎加载 skill 后内部调用 `run_workflow`；
- `run_workflow` 工具帧带 `Description` / `Script` / `WaitMsBeforeAsync`，生命周期为 `in_progress → pending → in_progress → completed`，审批走标准 `request_permission`；
- **ACP 不下发 phase/agent 明细，也没有 `rawOutput`**，只靠 ACP 只能做「脚本 + 审批 + 运行状态」。

官方旁路可补齐视图：

- `brain/<session>/.system_generated/tasks/task-N.log` 先写 `- [phase]` 与 `- [agent:self] ... running`，再补成员 UUID，再逐成员写 `done` / `failed` / `canceled`；
- 父转录最终 `SYSTEM_MESSAGE` 的 `Logs:` 给出 run 结局与成员结果正文；
- 子会话 `brain/<childId>/.system_generated/logs/transcript_full.jsonl` 给出任务书、实际模型、planner token 与 `finish` 结果。

判据：**功能设计遗漏** —— 共享 `WorkflowRunView`、双端 Workflow 卡、Workflow rail 与成员 ⤢ 大窗早已服务 Claude / DSH，AGY 侧却只把 `run_workflow` 当普通工具帧，缺 run / phase / agent 映射、成员转录与后台账本，导致同一能力在 AGY 上退化成一张普通工具卡。

### 24.2 改法

- **① 协调器（新增 `src/main/engine/antigravity/antigravityWorkflow.ts`）** —— 持有 ACP `callId` / 转录 `tx_step_N` 别名到 run 的映射；首个 `run_workflow` 帧发单张 `toolKind:'workflow'` 卡。`pending` 只改卡面、不登记后台；批准后的 `in_progress` 才登记共享 `BackgroundLedger`、workflow rail 与看门狗在途账。ACP `completed` 只当派发回执：从未学到 taskId 时经短静默窗按 ACP 结局收口；已有官方任务日志时继续等真实完成证据，不在固定 30s 误杀长 run；绝对静默上界（默认 6h）才按成员实况收口（有在途成员 `failed`，全部 done 则 `completed`）。
- **② 任务日志解析（新增 `antigravityWorkflowLog.ts`）** —— 逐行全等解析 `- [phase] <title>` 与 `- [agent:<type>] <role>: <state>[ (<uuid>)][: <result>]`（`<type>` 自 2026-11-23 起全类型放行，见 §28；此前只认 `[agent:self]`）。无 id 的 running 行按 phase + role + 出场次序生成稳定占位 id，UUID 到达后原位替换并保留已补的模型 / 用量；结果-only 快照只更新 phase 标题与结果，**不清空既有成员**；最终 `Logs:` 的 `- [role Result]` 按 phase + role 回填完整正文，未知行只忽略、不猜成员。成员状态映射复用共享 `mapWorkflowAgentState`，生成时长复用共享 `SubagentGenClock`。
- **③ 官方 IO（新增 `antigravityWorkflowIO.ts`）** —— 任务日志只由 `sessionUuid/task-N` 推导，拒绝任意 `file://`、非法 task 形态与跨会话前缀；子会话转录复用既有 `antigravityTranscriptCandidates` / `resolveAntigravityTranscriptFile`；读写结果过 `realDescendantPath` 锚定在对应会话 brain 目录内；按 mtime/size 缓存，大正文不进模块级缓存，`dispose()` 清理。
- **④ 适配器接线（`AntigravityAdapter.ts`）** —— `upsertTool` 先让协调器认领 `run_workflow`，认领到就不走普通工具解码（避免 ACP callId 与 `tx_step_N` 双卡）；task completion 先让 workflow 认领，未命中再落原后台命令通道；新增 `settlePendingOnTurnEnd()`（回合结束仍 pending 或未起跑的 run 立即 `canceled`，避免空轮询）、`hasActiveWorkflowRuns()`（并入后台挂起判据）与 `workflowMaxStallMs` 选项；取消 / 进程退出 / 看门狗统一走协调器 `cancelAll`，卡、成员、后台账本与 rail 同批收口。
- **⑤ 转录扫描窗口（`antigravityTranscriptWatch.ts`）** —— `scanTurnWindow` 区分 safeSteps 与尾随 task completion，`onTurnWindowSteps` **只交付 safeSteps**，尾随完成通知留给 `pollOnce` 的正常路径结算；避免只推进游标却丢失 run 绑定，也避免提前把完成通知当终态。
- **⑥ 历史 ⤢（`sessionPersistenceHelpers.ts`）** —— 按能力谓词 `subagentTranscriptFileLayoutOf(engine) === 'antigravity-brain'` 分流，复用 task 卡的统一读盘、增量缓存与 live adapter 兜底；先校验 `agentId` 确实属于该卡的 `workflow.phases[].agents`（不凭任意 UUID 越权读 brain），再把成员自己的 `promptPreview` 作为任务书注入读取副本。
- **⑦ 共享视图零新增** —— 只更新 `workflowView.ts` / `shared/domain/session.ts` / `WorkflowCard.tsx` 中「仅服务 CC/DSH」的注释；桌面 `MessageItem → WorkflowCard`、移动端 `TurnParts` 投影、`workflowRailState` 与 `ExecTranscriptModalHost` 全部原样复用，不新增第二套卡 / rail / 大窗。

### 24.3 生命周期与数据边界

- pending 不登记后台；`in_progress` 才登记；ACP completed 不是终态。只有引擎 task completion、任务日志终态、取消、进程退出或绝对静默上界能收 run。
- 回合内已结算的 run 进入有界退休台账；转录重放命中退休指纹时只吞帧、不复活旧卡，但**同脚本的新一次真实发起仍允许开新 run**。
- 审批中的转录回放不把 pending 抢跑成 `in_progress`，也不提前登记后台；同名同脚本并发 run 按 generic 出场顺序各自领取 taskId；ACP 与转录别名只算一次逻辑工具调用（`apiCalls` 不重复加一）。
- 成员用量按 `childId` 累计快照差分，跨 run 的累计水位由协调器保存，卡面聚合按 `childId` 去重后用 `Math.max` 合并；生成时长只跟同批 token / calls / toolCalls 入账，拿不到时间戳就不报，不用 run 墙钟冒充。
- `dispose()` 只清理不广播；`cancel` / 进程退出 / 看门狗 / respawn 走「会话仍存活则收卡」路径，卡、成员、账本与 rail 同批收口。

### 24.4 验证

- **真实会话**：`agy 1.5.12` + `gemini-3.8-flash-low`（low 思考档）跑双代理 Workflow，71.5s 完成，13/13 检查为 `true`：单 Workflow callId、无 `tx_step_` 重复卡、两名成员均 `done` 且模型为 low、成员 tokens（14,901 / 15,248）与结果齐全、后台最终 `alive=0 / pending=0`、成员合计 30,149 tokens（input 29,781 / output 368）只入账一次、两份成员转录可读。真实卡片截图见 `.dev/refactor-baseline/agy-workflow/agy-workflow-real-card.png`（`.dev/` 被忽略，不入库）。
- **定向测试**：17 个测试文件 **401 例全绿**（协调器 19、日志解析 10、IO 8、适配器 61、转录 watcher 18、历史转录 14，其余为共享 Workflow 视图与双端卡既有锚点）；`npm run typecheck` 四段与 `npm run build` 通过；`npm run scope:check` 通过；按契约 417 **未跑全量**。
- 全仓 `npm run lint` 当时被并行会话的 `scripts/engine-recorders/observer.mjs` 未使用变量阻断；本功能相关文件 `oxlint` 0 warning / 0 error。
- **待用户实测**：AGY 会话选 low 档输入 `/run-workflow` 并批准 → 单张 Workflow 卡实时出 phase/成员、成员行 ⤢ 有任务书与过程、完成后卡与后台 rail 同批收口；完整 Electron 点击链未在本轮自动化覆盖。

### 24.5 关键文件与行为口诀

- **关键文件**：`src/main/engine/antigravity/antigravityWorkflow.ts`、`antigravityWorkflowLog.ts`、`antigravityWorkflowIO.ts`、`AntigravityAdapter.ts`、`antigravityTranscriptWatch.ts`、`antigravityAdapterTurnFlow.ts`、`src/main/engine/session/sessionPersistenceHelpers.ts`，以及三份新增测试与 `AntigravityAdapter.test.ts` 的 `run_workflow` 组。
- **行为口诀**：**「ACP 开卡，任务日志补成员，子转录补账；完成通知才是终态，回执与重放都不许冒充结果」**。

## 25. 额度耗尽时在途子代理与工作流的失败收口（2026-11-21）

### 25.1 背景与判据

用户附桌面截图报：agy 额度耗尽（`RESOURCE_EXHAUSTED (code 429): Individual quota reached`）后，5 路 `invoke_subagent` 只读审计子代理一直转圈，对话被晾着无法继续，**归档之后那几张卡还在转**；而子代理卡内看不到任何错误。

现场取证（主进程日志 + 消息库 + ACP 日志 + brain 转录）：

- 5 张子代理卡持久化为 `in_progress + background:true`，且 `content.subagent.ids` 为空 —— 连「单独停止」所需的原生子代理 id 都没有留下；
- 5 份子代理 `transcript_full.jsonl` 在同一分钟内全部停更，末条既不是完成通知 `SYSTEM_MESSAGE`，也没有写入 429 文本；
- 同一 ACP 日志里出现 9 个 executor 的 429：4 个与父回合的 4 张错误卡逐一同时，另 5 个与 5 路子代理停更吻合（ACP 日志不带子代理 UUID，不能逐卡绑定，但进程、数量与时刻吻合）；
- 父回合已按 `error(antigravity-quota-exhausted)` 收尾，`backgroundPending` 却仍为 `true`；其后 4 个接续回合同样以 `backgroundPending:true` 结束；
- 悬挂账进而把恢复路径堵住：手动换号被 `A turn or task is active in this conversation` 拒绝；归档只改了只读位，旧 slot 的 ACP 进程仍在跑。

代码级根因：AGY 子代理状态机只有**两条**出口 —— 「收到子会话 `send_message` 完成通知即成功收卡」与「显式取消 / 权限重签 / 进程退出即取消收卡」。父回合额度失败走 `finishTurn('error')`，这条路径不碰子代理控制器，也不碰 workflow 协调器。于是子代理停在一个永远不会到达的完成通知上，卡与后台账本双双永挂。并发的 `run_workflow` run 同型：只有取消路径能收它。

判据：**功能设计遗漏** —— 「账号级终态失败（额度耗尽 / 受限）必须把在途派生工作同批按失败结算」这条设计从未被写下来；成功出口与取消出口都有设计，失败出口漏了。

### 25.2 改法

收口口径与既有终态归属契约（契约 210：工具卡终态唯一真源在主进程消息库、视图层不得改判）与子代理执行态微标契约（契约 212：结束即清标）一致 —— 失败终态由**适配器当场结算**产生，卡片与后台账同批落地：

- **① 统一出口（`AntigravityAdapter.ts`）** —— 新增 `settleBackgroundWork(status, errorMessage?)`：workflow `cancelAll(status, { broadcast, error })` → 子代理 `failAll` / `interrupt` → 后台账本 `rollback`（无在途则 `quietReset`）→ `bgCommands.clear()`；原 `cancelBackgroundWork()` 改为它的 `canceled` 分支，用户停止的既有行为不变。
- **② 额度失败接线** —— `finishTurn` 在 `stopReason === 'error' && turnError?.quotaExhausted === true` 时，于 `turnDriver.finishTurn` **之前**调 `settleBackgroundWork('failed', turnError.message)`，让卡、后台账与 `turn.ended` 同一批落地。判据只认错误对象上的 `quotaExhausted` 标记，**不按错误文案正则**。
- **③ 子代理失败收口（`antigravitySubagentController.ts`）** —— 抽出 `settleAll(status, errorMessage?)`，`interrupt()` 走 `canceled`、新增 `failAll(errorMessage)` 走 `failed`：卡面 `status:'failed'`、`content.background:false`、`content.receipt:false`、`content.text` 即引擎原始错误（任务书与 `transcriptIds` / `sessionFile` 保留）；占位用 terminated 快照收口、真实成员 `background.revoke`、swarm 明细 `settleBgDetail(status)`。`failed` 分支不再补发 `cancel-all` 内核信号（卡已逐张写终态）。
- **④ 失败墓碑** —— lifecycle `interrupt({ rememberSettled })` 在失败时把 callId 记入 `settled`，控制器把每个成员 childId 记入 `handled`。迟到的完成通知命中墓碑即返回 `false`：不写卡、不触发父会话接续；同一 callId 的重复派发也被 `track()` 的 settled 判据挡掉。`canceled` **不加**墓碑 —— 进程重签后同 callId 仍可复用。
- **⑤ 工作流同批** —— workflow 协调器的 `cancelAll` 本就接受 `failed`（进程退出 / 看门狗路径已在用，`antigravityWorkflow.ts` 无需改动），本轮把它接到额度失败同一口径：run 卡、成员与 workflow rail 一起按失败收口并带上原因。

### 25.3 边界

- 只覆盖「父回合以额度错误收尾」这一条：额度通知的识别仍由既有 `decidePromptStop` 的 quota 分支负责，未识别形态照旧记 `protocol-mismatch` 审计。
- **归档与手动换号的阻塞是悬挂账的症状**：账清掉之后两者都不再被这套残留挡住；本轮**未改归档路径**，归档仍不主动收敛后台任务。
- 非额度错误保持原语义：仍在跑的子代理继续登记后台、等引擎完成通知，不被连坐判死。

### 25.4 验证

- `AntigravityAdapter.continuation.test.ts` 新增「五个并发子代理遇到额度耗尽时全部失败收卡、显示原因并释放后台等待」：5 张卡全部 `failed` 且卡面正文含 `Individual quota reached`、`turn.ended` 不带 `backgroundPending`、`background.status` 收在 `reset(alive=0, pending=0)`；随后 60ms 写入的迟到完成通知既不把卡翻回 `completed`、也不新开回合（`turn.started` 恒为 2）。
- `antigravitySubagentController.test.ts` 新增「failAll 将已绑定/未绑定卡按失败收卡，释放账本并拦截迟到完成与重复派发」：已绑定与未绑定两种形态都落 `failed + receipt:false + 原因`；账本归零（真实成员 `revoke`、占位 `settle`）；`complete()` 返回 `false`，重复 `dispatch` 不复活。
- 同批新增「非额度错误不把仍在运行的子代理误判为失败」：上游终止错误下卡仍 `in_progress + background:true`、`alive=1`。
- **能红自检**：改前先跑该组用例，5 张卡被迟到通知判成 `completed` 而失败，证明用例真能红；修复后复绿。
- 定向 `npx vitest run` **6 文件 / 157 例全绿**（`antigravitySubagentController` / `antigravitySubagentLifecycle` / `AntigravityAdapter.continuation` / `AntigravityAdapter` / `antigravityPendingTtl` / `antigravityWorkflow`）；`npm run typecheck` 四段与 `npm run build` 通过；本对话 5 个文件 `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。

### 25.5 存量会话处置（运维动作，不是产品修复）

已归档会话 `统一双端文件变更文案` 的残留按「先核对归属、再让它自己收卡」处置：逐字比对命令行确认是 slot 隔离的 agy ACP 进程后终止该旧进程，走既有「进程退出 → `subagents.interrupt()`」路径收卡 —— 日志 `subagent dispatch interrupted { active: 5, tracked: 5 }`、`ACP process exited { code: 0 }`，消息库中 5 张卡转为 `canceled + background:false`。新代码上线后，同类场景应直接落 `failed` 并带 429 原因，不必再人工杀进程。

### 25.6 关键文件与行为口诀

- **关键文件**：`src/main/engine/antigravity/AntigravityAdapter.ts`（出口收口与额度接线）、`antigravitySubagentController.ts`（`settleAll` / `failAll` / 失败墓碑）、`antigravitySubagentLifecycle.ts`（`interrupt({ rememberSettled })`），以及两份测试的新增组；`antigravityWorkflow.ts` 只复用既有 `cancelAll` 失败态，未改代码。
- **行为口诀**：**「成功等引擎通知，取消走进程退出，失败必须当场落地：账号级终态要连派生工作一起结清，迟到帧不许复活」**。

## 26. 2026-11-23：Worker 429 归属与 429 分层（错误管线补齐）

**背景**：用户附会话截图问「查这个对话为何很多这样的错误」。该会话在 13:55–14:42 共出现 **7 张 `RESOURCE_EXHAUSTED (code 429)` 红卡 + 6 条「未能通过 `/usage` 坐实额度耗尽」灰条**，而最后一条用户输入只有一句「好了吗」。

**判据**：属**功能设计遗漏** —— 错误管线只按「单主会话、单模型、单回合」规划：

1. `AntigravityAdapter` 的进程日志轮询（`pollExecutorFailure` / `finishTranscriptFailure`）只按时间窗口与错误文本匹配，**从不校验错误属于哪个 Worker / 任务 / 模型**，命中的第一条即 `finishTurn('error')`；
2. `antigravityFailure` / `antigravityTurnError` 把裸 `RESOURCE_EXHAUSTED` 直接确诊为「套餐额度耗尽」并置 `quotaExhausted`，结论强于上游证据（上游原文只到 `Resource has been exhausted (e.g. check quota)`）。

Swarm 场景下两者叠加即成循环：Worker 429 → 主会话红卡 → `/usage` 未坐实 → 不切号不重放 → agy 原生 `self-resumed` 接续 → 再 429。

**现场证据**（父 / 子转录 + 主日志交叉核对）：Worker `opencode-agy-dsh-fixer` 转录内共 **64 次通用 429**（8 批 × 8 次），跨 `claude-opus` / `gemini-hydrogen` / `gemini-argon` / `claude-sonnet` 都失败；协调器 14:39 已把 Worker 切到 `claude-sonnet-5-5-high`，主会话仍是 `gemini-4-hydrogen` —— 所以「上游 429 为真」与「主会话 Gemini 通道 `/usage` 未坐实」可以同时成立，不能归因为单通道额度耗尽。

**实现**：

- **分层（`antigravityTurnError.ts:52`、`antigravityFailure.ts:132`）**：`isAntigravityGenericResourceExhausted` 只认「`RESOURCE_EXHAUSTED (code 429)` + `Resource has been exhausted (e.g. check quota)` + 不含 `Individual quota reached`」；命中 → `kind: 'transient'`、`code: 'antigravity-transient'`、`transient: true`，**不设 `quotaExhausted`**（因而既不探 `/usage`，也不切号、不连坐后台）。官方 `Individual quota reached … Resets in …` 仍 `kind: 'quota'` → `antigravity-quota-exhausted`。
- **归属（`antigravityContinuation.ts:66`、`antigravityTranscriptWatch.ts:247`、`antigravitySubagentController.ts:644`）**：`parseAntigravitySubagentFailure` 只认父转录 `SYSTEM_MESSAGE` 里的 `The subagent Swarm Worker (<name>) (worker) with id "<uuid>" encountered an error … execution:` 原生失败通知（必须同时满足 `Swarm Worker` + `(worker)` + 合法会话 UUID + 完整结构）；转录步骤新增 `subagentFailure`，`consumeStep` 与 `consumeTranscriptWindowSteps` 双路消费；控制器 `failWorker()` 只把目标 child 从账本摘出并按 `failed` 收卡（带原始错误正文、`receipt: false`），批派中其他成员继续运行，**不再走 `failAll()` 连坐**；重复通知按 `childId + detail` 幂等，未知 child 也消费而不升级成主会话错误。
- **仲裁（`AntigravityAdapter.ts:1682` / `:1906` / `:1928`）**：进程日志里的 `quota` / `transient` 两类错误先暂存 —— Worker 通知先到则记一次性 credit（按脱敏正文为键、上限 32），后到同文日志被抵销；日志先到则等原生归属，后台全部结清仍无归属时由 `armPendingExecutorFailureTimer()`（`EXECUTOR_FAILURE_ATTRIBUTION_WAIT_MS = 1s` 证据窗）按主会话错误收口；`hasPendingExecutorFailure` 让转录 watcher 在暂存期继续轮询，`dispose()` 与新一轮 `resetFailureLogMark()` 清空暂存与 credit。
- **不属于本层**：agy 自己的 8 次重试与协调器换模仍归引擎所有；宿主**不新增**「失败 N 次杀整个 Swarm」一类阈值熔断 —— 那会把其他健康 Worker 一并误杀。

**验证**：`antigravityTurnError.test.ts` / `antigravityFailure.test.ts` 给出通用 429 与官方硬额度成对锚点；`antigravityContinuation.test.ts` 锁解析零误判（缺包装 / 缺 `(worker)` / 非 `Swarm Worker` 一律放行）；`antigravitySubagentController.test.ts` 锁单 Worker 结算与重复通知幂等；`AntigravityAdapter.continuation.test.ts` 给出「进程日志先到」「原生通知先到」「无归属证据的主会话 429」三条端到端。定向 10 文件 / **314 例全绿**；`npm run typecheck` 四段（node / web + 全链静态守卫 / mobile / tests）全绿；本次 13 个文件 `oxlint` 0/0。按契约 417 **未跑全量**；真机 429 场景**待用户实测**。

**遗留（需代码回合处理）**：`src/main/engine/turnRetry.engineCodes.test.ts` 的冻结表红了 —— 新增的 transient 分支与 `code: 'antigravity-quota-exhausted'` 同行窗口（±6 行）相邻，扫描出 `antigravity-quota-exhausted|transient-true` 未登记组合。正确修法是把 transient 分支与 quota 分支拉开（调整分支顺序），**不得**用 `CS_RETRY_CODES=refresh` 把额度码登记成「瞬时可重试」语义。本期为文档/提交流程，未改代码。

## 27. 2026-11-23：回合中 OAuth access token 过期（401）的识别、分层与自动恢复

**背景**：用户附会话截图问「我登录态有效的为何报 401」。现场（slot-6，`agy 1.5.14`）：`13:27:23` 刷新出的 access token 自然过期时刻是 `14:27:22`；Turn 8 从 `13:52:16` 连跑 35 分钟，`14:25:15` 仍在正常出帧，`14:27:40` 执行器仍用旧 token 发起请求 → 服务端回 `UNAUTHENTICATED (code 401)`；`agy` 把该错误压成普通 assistant 正文 + `end_turn` 返回。宿主当时只认 `⚠ Agent execution terminated due to error.` / `⚠ NOT_FOUND (code 404)` / `⚠ agent executor error:` 三种终止形态，于是先把它当成正常 `end_turn` 收尾；350ms 后空闲转录轮询才从 `acp-server` 日志捞出 401 行，另起一个空 Turn 9 打红卡，并把「回合中令牌过期」误判成「登录失效」（提示重新登录、不重试）。同一日志里 2.7 秒后 `browser.go:265` 已用 refresh token 刷新成功（新期限 `15:27:41`）；同日另一会话的 5 个跨过期线的执行器 goroutine 在同一秒集体 401，而新起的 goroutine 全部正常 —— 属 `agy` 执行器复用旧 token，不是用户凭据失效。

**判据**：**功能设计遗漏** —— 终止判定只按「通用终止句 + 资源不存在」规划，未按「gRPC 官方状态行」规划；错误分类只按「401 = 未认证」规划，未区分「会话中 access token 自然过期（可刷新、可重试）」与「refresh token 被吊销 / 未登录（需重新登录）」。

**实现**：

- **识别（`antigravityFailure.ts`）**：`TERMINAL_GRPC_NOTICE_RE` 只认末尾整行的 `⚠ <大写 gRPC 状态> (code NNN): <可打印 ASCII>`（正文中间引用、带中文尾巴都不算），`antigravityTerminalFailure` 与旧终止句二选一返回；新增 `parseAntigravityTerminalNotice(notice)`，日志尚未落盘 / 为空时也能直接从这条状态行定案。
- **兜底接线（`antigravityAdapterTurnFlow.ts` / `antigravityContinuation.ts`）**：`decision.kind === 'terminal'` 时 `readAntigravityFailureLog` → `parseAntigravityFailureLog(stderr 尾部)` → `parseAntigravityTerminalNotice(terminalFailure)` 三级兜底，不再出现「先按 `end_turn` 收、再补一个空回合」的错位。
- **分层（`antigravityFailure.ts`）**：`OAUTH_TOKEN_EXPIRED_RE` 命中「`UNAUTHENTICATED` + `(code 401)` / `invalid authentication credentials` / `OAuth 2 access token`」，且同一日志窗不含 `AUTH_REVOKED_RE`（`invalid_grant` / `invalid_client` / `unauthorized_client` / `Token has been expired or revoked` / `not logged into` / `not signed in` / `authentication required` / `login required`）→ `kind: 'token-expired'` → `antigravity-token-expired`、`transient: true`（走既有自动重试链，新回合自然用刷新后的 token）；有吊销证据仍 `kind: 'auth'` → `antigravity-auth-required`、不可重试。日志过滤只认执行器行（`agent executor error` / `failed to construct executor` / `generating and executing`），后台辅助 RPC（`fetchUserInfo` / `recordTrajectoryAnalytics` / `ListExperiments` / `FetchConfig`）与 `errorreport` 噪音不参与。
- **文案**：`antigravity-token-expired` 明确「访问令牌在回合中过期（登录态仍有效，将自动刷新并重试）」，不再引导重新登录。

**验证**：`antigravityFailure.test.ts` 锁「状态行识别 + 正文引用不误判 + 401 分层（过期 vs `invalid_grant`）+ 后台噪音不触发」；`antigravityContinuation.test.ts` 锁「无日志 / 无 stderr 时仍按 `antigravity-token-expired` 收 error 回合」；`turnRetry.engineCodes.test.ts` 冻结表新增 `antigravity-token-expired|transient-true`（`CS_RETRY_CODES=refresh`）。定向 19 文件 / **287 例全绿**；末次改动后复测 `AntigravityAdapter` + `AntigravityAdapter.continuation` **106 例全绿**；本次改动文件 `oxlint` 0/0。按契约 417 **未跑全量**；真机跨 1 小时 OAuth 过期**待用户实测**。

**关键文件**：`src/main/engine/antigravity/antigravityFailure.ts`、`antigravityAdapterTurnFlow.ts`、`antigravityContinuation.ts`、`scripts/engine-retry-codes.json`。

**行为口诀**：**「gRPC 状态行也是证据；401 只是令牌过期，吊销才叫掉登录」**。

## 28. 2026-11-23：动态工作流成员按 `[agent:<type>]` 全类型解析 + 取消帧即时收口

**背景**：用户附会话截图问「antigravity 的 run workflow 卡怎么显示等待 subagent，是对接出问题了吗」。现场（会话 `59d28f7c`，`agy 1.5.14`，slot-6）：`/run-workflow` 让模型用 `type_name="research"` 扇出 6 路只读核查；官方 `brain/<session>/.system_generated/tasks/task-19.log` 里 6 条 `- [agent:research] Track N: …: running (<uuid>)` 随后逐条转 `error (<uuid>): agent "…" ended without calling finish`，而卡片 `phases[0].agents` 恒为 `[]`、`agentsTotal/Done` 恒 `0/0`，卡片 `in_progress` + 零成员 → `workflowEmptyStateKey('in_progress')` 的 `workflowNoAgents`（「等待子代理…」）。同一会话另有两处同屏症状：`13:50:02` 弹出 `internal:fetchUserInfo` 红框（6 个子代理实际都在跑），以及 `13:56:51` 模型 `manage_task(kill)` 取消后卡片直到整轮结束前仍挂 `in_progress`（主日志每分钟一条 `workflow completion still pending after quiet window`）。

**判据**：**功能设计遗漏** —— §24 的任务日志语法只按 2026-11-21 那次实测样本（成员全是 `[agent:self]`）写死，把引擎 `agent(type_name=…)` 的任意类型（`research` / `image-generator` / 自定义 reviewer）当成未知行；同一个文件对 `Logs:` 汇总行的判据早已是 `startsWith('agent:')`，两处口径分叉。取消侧同理：只规划了「回合结束后的转录完成通知」一条证据通道，未规划「ACP 工具帧本身已带 kill 结果」（活跃回合内转录轮询暂停，通知会被整整推迟到回合收尾）。红框属**纯代码 bug**（状态词子串误匹配 URL 片段），按避坑库登记，不占功能正文。

**实现**：

- **① 语法按形状放行（`antigravityWorkflowLog.ts`）** —— `AGENT_LINE_RE` 从 `^- \[agent:self\] …` 改为 `^- \[agent:[^\]\s](?:[^\]]*[^\]\s])?\] …`（`<type>` 非空且首尾无空白），捕获组序号保持 `label / state / uuid / result` 不变；phase 行、无 id 占位、UUID 原位替换、`- [role Result]` 结果回填与 `Logs:` 汇总行隔离（`parseAntigravityWorkflowCompletionLogs` 复用同一正则）全部沿用 §24 逻辑，只放宽成员类型。`[agent:]` / `[agent:   ]` / `[agent: self]` / `[agent:self ]` 等非法形态仍按未知行忽略，不猜不截断（契约 225）。成员转录、模型与用量随 `childId` 正常采集。
- **② 取消帧即时收口（`antigravityBackgroundTask.ts` / `antigravityWorkflow.ts` / `AntigravityAdapter.ts`）** —— 新增纯函数 `extractAntigravityManageTaskKill`：只在 `status === 'completed'` 生效，工具身份须与 `manage_task` / `Run manage_task` 全等（`toolName` / `title` / `rawInput.name` 任一），动作由 `Action`（大小写、首尾空白归一）定为 `kill`、无 `Action` 时只认 `Task "<id>" cancel(ed|led).` 精确回执兜底，taskId 须匹配 `<scope>/task-<id>` 形态，且输出含 `error` / `failed` / `not found` / `invalid` 的失败回执（含 `could not be cancelled` 一类否定取消词）一律放行。命中后 `AntigravityWorkflowCoordinator.onTaskCancelled(taskId)`：`clearRunTimers` → `refreshTaskLog` 补读一次任务日志与子转录 → `settleRun(run, 'canceled', { expectContinuation: false, broadcast: true })`（卡 / 成员 / rail / 后台账本同批收口；取消结算走 `revokeBg` 只减 `alive`，见 [04-256 §15](04-256-engine-background-task-ux-parity.md)）→ 退休台账记下 taskId，迟到的转录取消通知按幂等吞掉。`AntigravityAdapter.upsertTool` 在 `!suppression.postCancel` 内接线（只调一次 `acpToolOutputText`），workflow 未命中且台账有该 task 才回落 `bgCommands.settle(canceled)`，`manage_task` 自身卡保持 `completed`。取消不改写为 `terminated`、不排队接续公告的消费端语义见 [04-256 §15](04-256-engine-background-task-ux-parity.md)。
- **③ 红框误判（纯 bug，`antigravityFailure.ts`）** —— 日志行过滤先按 `agent executor error` / `failed to construct executor` / `generating and executing` 认执行器行，`errorreport.go` 行再排除后台辅助 RPC（`fetchUserInfo` / `recordTrajectoryAnalytics` / `ListExperiments` / `FetchConfig`）；gRPC 状态词匹配加前置 `\b` 并去掉 `/i`，`v1internal:fetchUserInfo` 里的 `internal` 不再被当成 `INTERNAL`。根因与修法登记为避坑库 `BP-ENG-030`。

**验证**：

- 定向 7 文件 / **169 例全绿**：`antigravityWorkflowLog.test.ts` 12、`antigravityWorkflow.test.ts` 21、`antigravityWorkflowIO.test.ts` 8、`antigravityBackgroundTask.test.ts` 22、`antigravityBackgroundCommandTracker.test.ts` 3、`AntigravityAdapter.test.ts` 62、`AntigravityAdapter.continuation.test.ts` 41；`antigravityFailure.test.ts` 另 **18 例全绿**（收尾复跑该两文件 31 例全绿）。按当前 HEAD（后续会话补入取消 `revoke` / 401 分层用例）复跑同 7 文件 **172 例全绿**。新增用例均先在旧实现上验证会红（`[agent:research]` 全类型、失败回执不误杀、Turn 2 活跃期内卡与 rail 即时 `canceled`）。
- **真实日志回放**：slot-6 `task-19.log` 解出 1 phase / **6 个 `research` 成员**（各带真实 UUID，状态 `failed`）；`acp-server` 日志 23 条 `errorreport` 中 5 条 `fetchUserInfo` 全部返回 `undefined`，仅 2 条真执行器 401 命中。
- 本次 5 个源文件 `oxlint` **0 warning / 0 error**，`node scripts/check-deps.mjs` OK（0 违规 / 0 环），`npm run typecheck:node` 收尾复跑全绿。按契约 417 **未跑全量**。
- **待用户实测**：① 用 `type_name="research"`（或任意自定义类型）跑 `/run-workflow` → 卡片立即出成员数与逐成员进度，不再 `0/0` + 「等待子代理…」；② 活跃回合中让模型 `manage_task(kill)` 取消该 run → 卡片与 rail 在工具帧完成瞬间收口为已取消，无需等整轮结束。

**关键文件**：`src/main/engine/antigravity/antigravityWorkflowLog.ts`、`antigravityBackgroundTask.ts`、`antigravityWorkflow.ts`、`AntigravityAdapter.ts`、`antigravityFailure.ts` 及各自测试。

**行为口诀**：**「成员类型按语法放行，别按样本写死；取消证据在工具帧，别等整轮转录」**。

## 29. 2026-11-25：agy `1.5.14` → `1.5.17` 对接与观察期认证晋级（子会话转发工具帧 / 预付费与容量枚举错误码 / `IsDaemon` 后台探针）

**背景**：用户提出「`/engine-onboard` agy 引擎升级了完成对接」并给出官方 changelog。`engine:doctor --status` 报清单 `1.5.14`（`PROMOTED_PROBATION`、台账来源 `probe`），本机 CLI 已是 `1.5.17`。逐条比对官方 1.5.15–1.5.17 changelog、二进制串与 live ACP 探针后，有四处上游变更会直接影响本端行为，按**功能设计遗漏补齐**处理（不是纯代码 bug）。

**判据与实现**：

- **① 子会话转发工具帧（`antigravityAcp.ts` / `AntigravityAdapter.ts` / `antigravityAdapterTurnFlow.ts`）** —— 1.5.16 起「子代理的审批请求 / 表单提问 / 提问转发给编辑器」：`agy acp` 把子会话工具帧以 `toolCallId = <childUuid>:<childCallId>` 转发到**父** ACP 流（`session/request_permission`、`elicitation/create`、`tool_call(_update)`）。旧实现按普通工具调用处理，于是父聊天层多出一张与 `invoke_subagent` 卡内容重复的 `call_xxx` 顶层卡；空闲期到达时还会命中 `adoptSelfResumedTurn`，开出一个没有正文的幽灵回合。改法：新增 `parseAntigravityChildToolCallId()`（UUID 前缀 + `:`，父 `sessionId` 自身前缀不算子会话）；`upsertTool()` 命中子会话 id 时只 `turnWatchdog.feed/hold/release` + 必要时 `subagents.bindFromTranscript()`，**不建父层卡**；`dispatchAntigravitySessionUpdate()` 在回合未活跃时直接丢弃这类工具帧（不进自起回合判据）。审批 / 提问回执链路 `onPermissionRequest` / `onElicitation` 不受影响，子代理的授权与提问照常出卡应答。
- **② 预付费余额与容量过载归类（`antigravityTurnError.ts` / `antigravityFailure.ts`）** —— 1.5.17 新增两类上游文案：`Your organization's prepaid balance is insufficient. …`（Gemini Enterprise 预付费额度耗尽）旧实现只认 `resource_exhausted|quota|usage limit`，会落成 `antigravity-turn-failed`（不切号、不重试）；现归 `antigravity-quota-exhausted`（`quotaExhausted: true`），与 `RESOURCE_EXHAUSTED` 同档，进入连座收卡与自动切号链。`MODEL_CAPACITY_EXHAUSTED` / `PREFILL_QUEUE_OVERLOADED` / `UNAVAILABLE (code 503)` 这两个枚举码不含 `503`/`overloaded` 字样，旧正则一条也命不中 → 现归 `antigravity-transient`（可重试）。两条判定提取成共享纯函数 `isAntigravityPrepaidBalanceDetail()` / `isAntigravityTransientCapacityDetail()`，日志扫描通道（`classifyAntigravityGrpcDetail`）与回合错误通道（`classifyAntigravityTurnError`）读同一份判据，避免两条通道再次分叉。
- **③ 计费别名（`src/main/usage/pricing.ts`）** —— 1.5.17 二进制里 orchestrator 角色名出现 `gemini-pro-orchestrator-argon` 形态；`ORCHESTRATOR_PRICING_ALIASES` 补 `→ gemini-4-argon`，否则该角色用量页只显示「—」并触发无谓的在线补价刷新（`pricing.test.ts` 成对锚定别名与「内置表无重复行」）。
- **④ 录制器 `background` 探针改写（`scripts/engine-wire-recorder.mjs` / `scripts/engine-candidate-eval.mjs`）** —— 1.5.15+ 改了后台命令的回合语义：非 daemon 命令（含 `read -p` 这类等输入的交互命令）**不再**在 `WaitMsBeforeAsync` 之后回后台回执，而是挂住整个 `session/prompt` 直到命令结束，旧探针因此被拖到超时。改用 `sleep 15 && echo WIRE_BG_DONE` + `WaitMsBeforeAsync: 500` + `IsDaemon: true`：daemon 命令仍在 `end_turn` 后由 `bgCommands.promoteAtTurnEnd` 落后台账本，`background` 场景「回合先收尾、任务继续跑」的证据形状不变。`run_command` 新增的可选参数 `NotificationTimeoutSeconds` 进 `ANTIGRAVITY_NOISE_PATHS`（随模型方差出现，不是同层结构差异）。
- **⑤ `steer` 复核仍为 `unsupported`** —— live 探针（1.5.17）：回合进行中并发第二个 `session/prompt`，第一个 prompt 会在 **~3 ms** 内以 `stopReason: "end_turn"` 返回（正文还在流），回合边界被打碎，第二个也拿不到「逐条消费确认」。能力面与 `ProtocolProfile.steer` 维持 `unsupported`，不冒充 steer。

**取证与晋级**：

- 12 个正式场景（`basic-turn` / `edit` / `question` / `question-multi` / `cancel` / `approval` / `shell` / `shell-error` / `subagent` / `plan` / `resume` / `background`）`--repeat 2` 真机录制：结构差异 **0 个 label**、两遍方差 **0**、`drive=ok`、census 新增 / 消失 / 未分类帧 **全 0**、本引擎 native 能力面 9/10（唯一缺口 `askUserFreeText` 仍是未录 `question-free-text` 夹具，如实留在缺口里）。
- staging `expected` 报 `SEMANTIC_CHANGED`，两类均属**账号态而非协议**：①`models.update` 可见模型列表 9 → 5（当前账号 tier 的真实下发）；②`shell` 场景回合内新增前置 `thinking.delta`。按高阶审阅流程写明 `--accept-review` 理由后 `--promote --write`：`ENGINE_PROBATION_VERSIONS.antigravity = ['1.5.17']`（观察期，自动开 FlightRecorder）、旧版归档 `test/snapshots/_archive/antigravity/1.5.14/`、台账 `evidenceSha256=67221524…` + `rollbackCompatible: true`（1.5.14 归档 12/12 回放通过）/ `wireCompatible: false`（如实记账，不伪造兼容）、`engine-scenario-coverage.json` 的 antigravity 12 格统一 `1.5.17`。

**验证**：

- 定向 **51 文件 / 961 例全绿**：`src/main/engine/antigravity/`（41 文件 598 例）、`src/main/usage/pricing.test.ts`、`test/snapshot/antigravity.replay.test.ts`（真实适配器回放 12 场景）、`engineScenarioMatrix` / `engineDoctorStatus` / `engineMinSupported` / `engineCapabilities(.typecheck)`、`capability.anchors` / `capability.subagentCard`、`projectionParity` / `productionComposition.smoke`；在**提交态**（仅本对话改动、剔除并行会话在途文件）复跑同一套 + `test/engineCertification.snapshots.test.ts` → **52 文件 / 962 例全绿**（node 与 tests 两份 `tsc --noEmit` 均 exit 0，`engine-scenario-coverage --check` 135 格 `unregisteredDrift=0`）；会话内 `npm run typecheck` 四段 exit 0；`engine-scenario-coverage --check`、`engine:lifecycle:guard`、`verify:artifacts`、`engine-candidate-eval --selftest`、`engine-wire-recorder --selftest`（30/30）通过，改动文件 `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。
- 并行会话在 `codex` / `kimi` / `onboarding` 上的在途改动令 `engine:compat:guard`、`engine:onboard:inventory`、`engineParity`（`capability.consumed:swarm`）、`journey`（claude）与台账 sha 的**非 antigravity** 项红灯，只点名归属、未回退未改写。
- **待用户实测**：① Antigravity + `default` 权限模式下让子代理跑命令 / 提问 —— 父聊天层只有 `invoke_subagent` 卡与对应审批（提问）卡，答完子代理正常续跑，不额外冒 `<uuid>:<callId>` 独立卡、不出现空白幽灵回合；② 非 daemon 长命令（如等输入的交互命令）回合保持运行到命令结束、daemon 命令回合先收尾且后台任务条收敛；③ 企业版预付费余额不足时回合直接进 `quota-exhausted` 终态并走切号，不重试。

**关键文件**：`src/main/engine/antigravity/antigravityAcp.ts`、`AntigravityAdapter.ts`、`antigravityAdapterTurnFlow.ts`、`antigravityTurnError.ts`、`antigravityFailure.ts`、`src/main/usage/pricing.ts`、`scripts/engine-wire-recorder.mjs`、`scripts/engine-candidate-eval.mjs`、`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`。

**行为口诀**：**「子会话的帧回子会话收 —— 父层只留一张派发卡；预付费与容量枚举不认 503 字样就判不死，后台探针跟回合语义走」**。

## 30. 2026-11-26：活跃回合内工作流成员实时绑定与失败通知收口（agy 把 `session/prompt` 挂到工作流结束）

**背景**：用户附截图问「antigravity 的 workflow 卡显示等待子代理」（会话 `dc1e3f83`，`agy 1.5.16`，`gemini-4-hydrogen` / xhigh，`/run-workflow 都处理好`）。卡上 `phases: []`、`agentsTotal/Done = 0/0`、`totalTokens: 0`，从 `13:45` 一直显示到 `13:59` 失败为止；同一时间 `task-191.log` 早已落盘 phase 1 的三个成员与 phase 2 的失败成员。实盘取证：

- 回合 3 从 `13:39:36` 派发到 `13:59:55` 收尾（`prompt turn completed ms=1218352`）—— **`session/prompt` 全程未返回**，agy 把整个工作流挂在同一条 prompt 里跑完；
- ACP `tool_call` / `tool_call_update(in_progress)` **不带 `taskId`**，真实 `c1421cf6-…/task-191` 只出现在 `transcript_full.jsonl` 的 `GENERIC(status:"RUNNING")` 步骤与 `task-191.log`；
- 阶段 2 撞 429 后，ACP 直接下发 `tool_call_update(failed)`，协调器按 ACP 结局收口，**收口前没有补读最终任务日志**，于是持久化成 `phases: []` / `0/0` / `totalTokens: 0`，phase 1 三个已完成成员、phase 2 的失败成员与累计用量全部丢失；
- 失败通知的形状是 `Task id "<id>" failed with result:` —— 解析器只认 `finished` / `was canceled`，第三条终态动词被静默丢弃（回合结束后才到的失败通知永远收不了卡）。

**判据**：**功能设计遗漏（三条，非纯代码 bug）** —— ⓐ §24 的绑定只规划了「回合结束扫描（`collectTurnEndRunningTaskIds`）+ 回合后尾随 `pollOnce`」两条通道，依据的是「prompt 很快返回」的当时样本；「引擎把长任务整段挂在 prompt 内 ⇒ 回合永不结束 ⇒ 扫描永不触发」这条形态从未被规划，绑定通道在结构上不可能命中。ⓑ 收口只规划了「ACP 终帧即最终结论」，没规划「ACP 终帧之前必须补读一次最终任务日志」，于是冻结在日志里的进度被 ACP 结局覆盖。ⓒ 后台任务终态词只规划了完成与取消两种，漏了引擎真实存在的失败动词。

**实现**：

- **① 只读增量发现（`antigravityTranscriptWatch.ts`）** —— 新增 `peekWorkflowTaskBindings()`：独立维护 `workflowPeekOffset`，在 `markPromptTurnStart` / `markSpontaneousTurnStart` 处把游标锚定到本轮起点（上一回合遗留的 `run_workflow` 行不会被本轮捞出）；把 `PLANNER_RESPONSE` 里 `run_workflow` 调用的 `resultStepIndex` 与同 `resultStepIndex` 的 `GENERIC(RUNNING)` 后台任务行精确配对，**同一 planner 里出现过 `run_command` 等非 `run_workflow` 工具步骤**的后台行一律排除（并行命令不冒充工作流）；结果按 `resultStepIndex` 排序，`stepId = tx_step_<idx>`，附带 `isWorkflowCall` / `rawInput` / `description`（`Task Description:` 行）。**绝不推进** `watchOffset` / `turnStartOffset` / `maxSeenStepIndex`，回合末扫描与尾随消费完全不受影响（用例直接锚定：peek 之后 `collectTurnEndRunningTaskIds()` 仍返回两个 task、`onTurnWindowSteps` 仍看到全部 4 步）。
- **② 协调器主动绑定（`antigravityWorkflow.ts`）** —— 新增 `discoverTaskBinding(run)`：未绑定的活跃 run 按 `pollMs` 自行探测，候选先过四道剪枝（退休别名 / 已退休 task / 已被别的 run 占用的 `taskId` / 旧 run 的别名残留），再按「别名 → 入参指纹 → 任务描述」三级匹配，`!runDesc` 且仅一个候选时兜底；命中后 `bindAlias` +（默认）`onTaskId` 正常登记后台，收口前补绑走 `{ registerBackground: false }` 只写 `taskId` 不登记台账。审批 `pending` 态**清掉探测定时器**并停止探测（不提前绑后台、不提前起轮询），`ensureBackground` 只在「批准后的 `in_progress` 或转录回放」时成立这一既有判据不变。
- **③ 收口前补读最终日志** —— `failed` / `canceled`、ACP `completed(Logs)`、`cancelAll`、`startDrain`、`onTaskCancelled`、`onAcpCompleted`、后台终态通知 `onTaskCompletion` 七条收口路径全部先补绑 + `refreshTaskLog(run, { emit: false })` 再发终态帧：阶段、成员（done / failed / error）与逐成员用量都保留，不再退化成空卡；`emit: false` 避免收口前多推一版中间帧。`pollTimer` 在 `taskId` 未绑定时只做发现、绑上后转回日志轮询，`pending` 直接不续排。
- **④ 失败通知第三态（`antigravityBackgroundTask.ts`）** —— `TASK_RESULT_RE` 扩展为 `finished|failed|was cancel(ed|led)`，`AntigravityTaskCompletion` 新增 `failed`，`taskCompletionOutcome` → `'failed'`；协调器 `terminalStatusOf` 优先 `failed`，新增 `taskFailureErrorOf` 清洗 `Encountered error in tool execution:` 前缀与尾行 `Log: file://…` 后写进 `workflow.error`（若通知里带 `Logs:` 汇总块则仍以汇总块为准，错误不覆盖）。
- **⑤ 大子转录不重复读盘（`antigravityWorkflowIO.ts`）** —— `readAntigravityWorkflowChildTranscript` / `readAntigravityWorkflowTaskLog` 支持 `knownRevision`（`${size}:${mtimeMs}`）：命中水位直接返回 `undefined` 跳过 `readFileSync`；协调器用 `run.memberRevisions` 传上一次的水位。此前 350ms 一轮的轮询会把 404 KB / 1.02 MB / 1.45 MB 三份子转录整份重读再被 revision 丢弃。
- **⑥ 适配器接线（`AntigravityAdapter.ts`）** —— `discoverWorkflowBindings: () => this.transcriptWatcher.peekWorkflowTaskBindings()`；`readChildTranscript(childId, knownRevision)` 透传水位。

**验证**：

- 定向 **8 文件 / 207 例全绿**：`antigravityBackgroundTask`（23）、`antigravityBackgroundCommandTracker`、`antigravityTranscriptWatch`（19）、`antigravityWorkflowIO`（9）、`antigravityWorkflowLog`（12）、`antigravityWorkflow`（24）、`AntigravityAdapter`（65）、`AntigravityAdapter.continuation`（52）。
- 新增用例的锚点：① 活跃回合内（`turnActive=true`、`turn.ended` 仍为 0）写入转录与任务日志后，1 个 `pollMs` 内卡上出现 `taskId`、两路成员与 `usage.totalTokens`；阶段 2 失败时终态卡保留两个阶段、`phases[0]` 全 `done`、`phases[1][0]` `failed`、定时器清零。② 并发双 workflow 按序认领各自 `tx_step_N` 且**不提前生成合成卡**，`pending` 时定时器为 0 且不登记后台。③ `failed with result:` 通知按失败收口、错误正文清洗为 `workflow execution failed (line 243): …`、阶段快照保留。④ `peekWorkflowTaskBindings` 排除同回合 `run_command`、不吞上一回合旧 run、不推进消费游标。⑤ `knownRevision` 命中跳过读盘、文件变更后恢复读取。
- 改动 10 个文件 `oxlint` 0 warning / 0 error；`tsc --noEmit` node 与 tests 两份配置 exit 0；`arch-budget-guard` / `check-deps` / `contract-verify` 全绿。按契约 417 **未跑全量**。
- **待用户实测**：① 用 `/run-workflow` 跑多阶段工作流，在底部仍显示「执行中」、回合尚未收尾时观察卡片 —— 期望一轮轮询（默认 350 ms）内出现 Phase 标题、成员列表与 `0/3 → 1/3 → 3/3` 计数，点成员可展开子代理过程流；② 让工作流中途失败（如额度耗尽）—— 期望卡片保留已执行阶段、成员状态与累计用量，并显示清洗后的引擎失败原因，不再退化为 `0/0` 空卡；③ 回合结束后才到的失败通知同样能收口。

**关键文件**：`src/main/engine/antigravity/antigravityTranscriptWatch.ts`、`antigravityWorkflow.ts`、`antigravityBackgroundTask.ts`、`antigravityWorkflowIO.ts`、`AntigravityAdapter.ts` 及各自测试。

**行为口诀**：**「回合没结束不等于没进展 —— 绑定要自己去找，收口前先读一次最终日志；失败也是终态」**。

## 31. 2026-11-26：agy `1.5.17` → `1.5.18` 对接与观察期认证晋级（上游补丁零协议差异 · 12 场景真机取证 · 适配器与能力面零改动）

**背景**：用户提出「`/engine-upgrade` agy更新了做好适配」。`engine:doctor --status` 报清单 `1.5.17`（`PROMOTED_PROBATION`、台账来源 `probe`），本机 `agy --version` 已是 `1.5.18`；`agy changelog` 本地仍止于 `1.5.17`、官网 Changelog 止于 `1.5.16`，`1.5.18` 为未见发布说明的补丁版本。判级：**Class A 零适配** —— 无功能设计遗漏、无纯代码 bug，`src/main/engine/antigravity/**` 与录制/晋级工具链本轮**零改动**，最低支持版本 `ANTIGRAVITY_ACP_VERIFIED_VERSION`（`1.5.3`）不动。

**握手与能力面核对（0 token）**：

- `initialize`：`agentInfo.version = 1.5.18`；`agentCapabilities`（`loadSession` / `promptCapabilities.image+embeddedContext` / `sessionCapabilities.resume|close|load|list|additionalDirectories` / `auth.logout` / `_meta.antigravity.tier` 与 `systemPrompt.append`）与 `1.5.17` 逐项相同；`authMethods` 四条（`oauth-personal` / `oauth-business` / `gemini-api-key` / `agent-platform`）不变。
- `session/new`：`models.availableModels` 10 变体 / 5 基模型（`gemini-4-hydrogen-{high,xhigh,medium,low}`、`gemini-3.8-flash-{high,medium,low}`、`claude-sonnet-4-6`、`claude-opus-4-6-thinking`、`gpt-oss-120b-medium`）、`modes` 四档（`default` / `accept-edits` / `auto` / `plan`）、`configOptions`（`model` / `thought_level` 含 `xhigh` / `mode`）与 `_meta.antigravity.tier`（`g1-pro-tier`「Google AI Pro」）无变化；`available_commands_update` 仍为 24 条斜杠命令。
- `agy --help` / `agy acp --help` / `agy models`：无新增开关或子命令（`--process-per-session` / `--agent` / `--app-data-dir` 等既有项照旧）。

**S1b 复查**（`--capability-audit --engine antigravity`）：35 项盘点**无任何机制解锁** —— `ENGINE_CAPABILITIES` 21 `unsupported`（`goal` / `goalLiveEdit` / `steer` / `steerCancel` / `compact` / `swarm` / `tower` / `subagentRoles` / `builtinAgentSwitches` / `builtinAgentTakeovers` / `nativeSlashCommand` / `nativeSkillPrompt` / `nativeInject` / `nativeDocumentAttach` / `modelDocDetection` / `inFlightUsage` / `goalState` / `swarmState` / `towerState` / `steerAck` / `contextLostSignal`）+ 2 `emulated`（`fork` 走 `historySeed` 文本重放、`commandCatalog` 经 `available_commands_update` 投影）、`SUBAGENT_CARD_FIELDS` 2 `unsupported`（`stats` / `name`）、`ENGINE_PARITY` 9 `waived`、`engine-scenario-gaps` 1 `unrecordable`（`compact`）。`steer` 复核仍 `unsupported`：回合中并发第二个 `session/prompt` 会让第一个以 `end_turn` 提前返回，回合边界被打碎，不冒充 steer。

**取证与晋级**：

- 12 个正式场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）真机录制（探针 `gemini-3.8-flash`，`engineVersionSource=probe`）：wire 结构差异 **0 个 label**、census 新增 / 消失 / 未分类帧 **全 0**、`candidate-eval` **12/12 `drive=ok`**、运行期不变量 0 违例；native 能力面维持 9/10（唯一缺口 `askUserFreeText` 仍缺 `question-free-text` 正式夹具，如实留在缺口里）。
- staging `expected.json` 12/12 `SEMANTIC_CHANGED`，逐条核对后判定**非退化**，只有三类：① 会话前段 `config_option_update`（`models.update` / `thinking.update` / `modes.update`）、`available_commands_update`（`commands.update`）、`usage_update`、`session_info_update` 与会话前 `session.meta` 的到达先后顺序波动（`question-multi` 尾帧 `usage_update` 与 `text.delta` 顺序同理）；② `question` 场景 `tool_call` 直接以 `pending` 开卡、跳过 `in_progress` 直接 `completed` 收卡，`events` 37 → 35，`ask_user` / `tool_call` / `text` / `turn_end` 消息一个未减；③ 各场景 `usage.used` 数值与 `resume` / `shell` / `shell-error` / `subagent` 的 `<text:length>` 分片计数浮动。12 场景 `eventTypes`、折叠消息 `messages` 与移动端投影 `remoteMessages` 的卡片种类与终态**完全一致**（契约 598：非不变量时序与模型文本选择）。
- 带 `--accept-review` 零重录 `--promote --write`：`ENGINE_PROBATION_VERSIONS.antigravity = ['1.5.18']`（观察期自动开 FlightRecorder，本轮不 `--graduate`）、旧 live 全量归档 `test/snapshots/_archive/antigravity/1.5.17/`、台账 `1.5.18 live(probation)`（`evidenceSha256=6bebe631b6f76495457b92038d9796927185f76e056370e4db778e13f66595b7` 与现场三件套重算一致；`rollbackCompatible: true` / `wireCompatible: false` 如实记账）、`engine-scenario-coverage.json` 的 antigravity 12 格统一 `1.5.18`（`1.5.12` 的 `capability-probe` 辅助探针留在 live，覆盖守恒）。归档回滚校验 `1.5.12` / `1.5.13` / `1.5.14` / `1.5.17` 均回放通过，`1.5.8` 因历史已撤 `steer` 场景按预期 `false`。

**验证**：

- `npm run typecheck` 四段（node / web 含全链静态门禁 / mobile / tests）exit 0；`verify:artifacts`、`engine:compat:guard`、`engine:lifecycle:guard`、`engine-scenario-coverage --check` 通过；改动文件 `oxlint` 0 warning / 0 error。
- 定向终态 **46 文件 / 680 例**（`src/main/engine/antigravity/` 41 文件、`test/snapshot/antigravity.replay.test.ts` 12 场景 24 例、`publicPipeline.antigravity` / `engineCompatibility.antigravity`、生产装配冒烟、`projectionParity`、`journey`、`engineCertification`）+ 一致性/矩阵 **8 文件 / 209 例**全绿；`engineCertification.snapshots.test.ts` 的 `extra 辅助探针` 用例锁定 `1.5.18` 与 `capability-probe 1.5.12` 共存。按契约 417 **未跑全量**。
- `run-gates engine-upgrade --engine antigravity` 首层 `engine-scenario-coverage:check` 红项来自并行会话 `kimi 2.8.0` 未落账的漂移（随后续提交收敛），非 antigravity 变更引入；同批跑全引擎 `engineCertification.snapshots.test.ts` 的 4 条失败也全指并行会话 `kimi@2.7.3 → 2.8.0` / `omp@19.1.1 → 19.2.1` 的在途夹具与台账（`antigravity@1.5.18` 三元 SHA 现场重算一致），已随其自身提交收敛。
- **待用户实测**：① 设置 › 引擎显示 `antigravity 1.5.18` 且按观察期非阻断轻提示呈现、无异常告警；② 新建并续接一个 antigravity 会话，跑普通对话 + 工具审批 + 提问卡 + 子代理 / 后台任务各一次，卡片与终态正常；③ 工具回合中切模型 / 思考档不打断在途回合；④ 观察期稳定后若要转正，执行 `node scripts/engine-doctor.mjs --engine antigravity --promote --graduate --write`。

**关键文件**：`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/1.5.17/**`、`src/shared/engineCertification.test.ts`、`test/engineCertification.snapshots.test.ts`。

**行为口诀**：**「补丁版本也要走完真机取证：握手同形不等于零风险；顺序与分片变动按非不变量签字，卡片终态少一个都不行」**。

## 32. 2026-11-28：子代理过程流「活跃回合实时绑定」、完成通知按轮次去重与原生子代理 `send_message` 多轮复醒

### 32.1 背景与现场取证

- **第一现场（活跃回合无过程流）**：用户报「agy 引擎子代理过程怎么又没了」。会话 `a9031984…`（23:10）同一回合同时派 `xagent` 与两个 agy 原生子代理，父 `session/prompt` 一直挂着不 `end_turn` —— 两张子代理卡始终没有 `transcriptIds` / `sessionFile` / `progress.transcript`，直到回合末才补齐。
- **第二现场（长回合中段通知截断后续绑定）**：会话 `1e53eded…` Turn 28 同回合串行四轮 `invoke_subagent`，Round 9 中段落一条不在 ACP 通道的 `<SYSTEM_MESSAGE>`（step 41）后父代理继续 Round 10–12；回合末扫描遇到该通知即停，后三轮在 `bindTimeoutMs`（5 s）到期后退化成 `bgTracking: 'detached'`（无过程流），并被后续轮询重放出重复 `tx_step_*` 卡。
- **第三现场（多轮 `send_message` 复醒）**：父转录 step 11 派发原生子代理后经 `send_message` 往返三轮（step 13 第 4 轮驳回 → step 123 通知 → step 127 第 5 轮驳回 → step 143 通知 → step 146 第 6 轮通过）。修复前卡片结论停在**首轮驳回**、复醒轮次既不重开运行态也不重新计入后台活性，末轮「通过」被永久吞掉。

### 32.2 判据：三处功能设计遗漏补齐（附同轮纯代码缺陷）

1. **绑定入口只规划了「回合末扫描」这一条**：`b01f597a` / `393a8635` 铺底时只设计了回合末 `scanTurnWindow()` 抽取派发证据，活跃回合内没有任何只读通路；`88e3620b` 只在子会话转发帧回执处补了一个触发点（`lastSubagentDispatches` 回合结束前恒为空，等于空跑），`4451416c` 只给 `run_workflow` 补了 `peekWorkflowTaskBindings()` 而漏了 `invoke_subagent` / `swarm(add)` 的同型探测。
2. **多波次只按 Swarm Worker 规划**：`swarm:seq` 有多波次去重与复醒追踪，普通原生子代理却是「首轮 `complete()` 即停 tailer + 永久占坑裸 `childId`」；父代理后续 `send_message` 复醒同一成员时，卡片不回到 `in_progress`、不发新后台账本键、新一轮通知被旧去重键吞掉。
3. **完成通知去重键按「成员」而非「轮次」规划**：`handled` 只认裸 `childId`，同回合多轮回报只有第一条生效（末轮结论丢失）；同时窗口扫描把「同回合中段通知」与「回合已终结后的下一回合通知」用同一条件处理，会跨过下一回合的 `PLANNER_RESPONSE` 把整轮正文/思考/用量吞掉。

同轮评审另发现若干**纯代码缺陷**（游标倒卷、切文件步号去重、陈旧 `deadline`、`SYSTEM_MESSAGE` 时间戳未透传等），按黄金判据不入功能点，已登记避坑模式 `BP-ENG-033`。

### 32.3 改法（六个文件分层）

- **转录游标与窗口边界（`antigravityTranscriptWatch.ts`）**：新增 `peekSubagentDispatches()` —— 活跃回合内以独立只读游标（`subagentPeekOffset` + `subagentPeekMinStepIndex` 重锚）增量读派发证据，**不推进** `watchOffset` / `turnStartOffset` / `maxSeenStepIndex`；`scanTurnWindow()` 拆出 `seenTerminalPlanner` 与 `tailBoundary` 两类硬边界，并以本回合 ACP 实际交付证据（`turnTextNonWsLen` / `textTail` / `toolCallCount` → `resolveAcpConfirmedEndIndex`）标出「已确认交付」的最末步骤：同回合多波次的中段系统通知不因前序空工具 `PLANNER` 提前截断，仅越过已确认边界的尾随通知处截断留给尾随器（2026-11-28 二次收口：该证据还用于下一轮 prompt 发问前的未读尾段同步冲刷，见 `BP-ENG-033`），`stopOnSubagentNotify` 仅在「前方存在匹配待绑定派发」时才跨越中段通知；`transcript.jsonl` → `transcript_full.jsonl` 切文件统一用 `findOffsetAfterStep` 按步号重定位（不再用旧文件字节偏移 seek 新文件），同文件截断也走步号重锚；`collectTurnWindowEvents()` 把 `step.subagentMessage` 完整透传给 `isSubagentMessageConsumed`，`subagentFailure` 增加对称的已消费判定。
- **子代理控制器（`antigravitySubagentController.ts`）**：活跃回合 `tryBindDuringTurn()` / `scheduleBinding()` 用 `peekSubagentDispatches()` 轮询补齐空回执绑定，回合进行中不计超时、`onTurnStarted()` 清零 `deadline`；`consumedDispatchSteps` / `claimedAuxChildren` 有界留痕，禁止新派发被劫持到已死或已消费的子会话；窗口内路由改由 `routeTranscriptWindowSteps()` 统一收口（同 `childId` 多轮只按末轮净结算，前序标已消费），发问前用 `coalesceUnreadSubagentSteps()` 合并未读尾段；新增 `reactivateSubagent()`：`send_message` 复醒时重开原卡 `in_progress`（`background: true` / `receipt: false` / `bgTracking: 'live'`，保留原 `turnId`、模型与历史）、按 `reattachSeqFloor` 只增量尾随新波次；`turnReactivatedCount` / `consumedWakeupCallIds` / `evaluateSettledWindowWakeup()` 保证 ACP 与转录双通道对**同一轮**通知严格幂等；`settlingAll` 守卫取消/清账回流重入。
- **子代理生命周期（`antigravitySubagentLifecycle.ts`）**：新增 `extractAntigravitySendMessageRecipient()`（只认 `status === 'completed'`、非 `execute`、且原生输出为「已送达」的 `send_message`，失败/取消/软错误/普通命令一律忽略）；`reactivate()` 按波次递增并生成 `${childId}#wave:<N>` 后台账本键（避开 `BackgroundLedger` 的 retired 墓碑与任务台账 5 s 终态粘滞），拒绝运行中/未知/Swarm/已 forget 成员；去重键改为 `subagentMessageDedupKey()`（`childId` + `[Message]` 协议头 `timestamp` + 正文 sha256 摘要）、Swarm 唤醒仍用 `scope#swarm:seq`、失败用 `worker-failure:<childId>:<timestamp>:<detail>`；`routeTranscriptWindowSteps()` / `coalesceUnreadSubagentSteps()` 把「同窗多轮只留末轮 + 前序标已消费 + 唤醒计数」沉为纯函数；`resolveSubagentTailSnapshot()` + `isPartialBatchCount()` 让局部波次不拿单成员快照覆盖全员聚合 `stats`。
- **水合与尾巴过滤（`antigravitySubagentHydration.ts`）**：`filterReattachTailSnapshot()` 以 `{ seq, textLen, outputLen, ok }` 联合基线过滤重挂期重放（Wave 1 旧步骤不重发，Wave 2 新步骤与同段纯正文续写照发）；`evaluateSettledWindowWakeup()` / `buildReactivatedFloorMap()` 提供复醒 gate 与逐成员基线；水合卡写入内核时 `turnId: 0` 保持「未绑定局部回合号」，等真实复醒再绑当前回合。
- **子会话转录尾巴（`antigravitySubagentTranscript.ts`）**：切文件/截断只清 `stepIndex <= lastStepIndex` 的在途 `tool_call`（跨界工具卡不凭空挂起），新增 `trackedChildCount()` 供分段批次判定，空读时按 `reset` / `seqBase` 归零并如实回带 `sessionFile`。
- **窗口边界回调与适配器（`antigravityTurnWindowBoundary.ts` / `AntigravityAdapter.ts`）**：`lastWakeupStepIndex` / `wakeupCount` 透传到 `completeSettledWindowWakeup()` / `failSettledWindowWakeup()`；适配器 `consumeTranscriptWindowSteps()` 改走 `routeTranscriptWindowSteps()`，`flushPendingTranscriptNotificationsBeforePrompt()` 走 `coalesceUnreadSubagentSteps()`，`upsertTool()` 在空闲且存在未绑定子代理时补 `scheduleBinding()`（`preparePrompt` 冻结期内不抢跑）。

### 32.4 验证（绑定最后一笔改动）

- 定向 `npx vitest run`（`antigravitySubagentLifecycle` / `antigravitySubagentController` / `antigravitySubagentTranscript` / `antigravityTranscriptWatch` / `antigravitySwarm` / `AntigravityAdapter.continuation`）→ **6 文件 / 181 例全绿**，覆盖：活跃回合实时绑定与流式 `progress`、同回合多轮同任务书不劫持、单回合三轮 `send_message` 取末轮结论、跨回合复醒重开原卡 + 增量尾随 + 波次账本结算、ACP 与转录双通道同波次幂等、`failWorker` / `interrupt` / `failAll` 收口无泄漏、终结 `PLANNER` 后不吞下一回合。
- `npm run typecheck:node` / `npm run typecheck:tests` 各 exit 0；`node scripts/arch-budget-guard.mjs` OK（新增越界 0）；10 个改动文件 `npx oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。
- **待用户实测**（本机无已登录 `agy` 真机链路）：① 长回合内派发原生子代理，父回合未结束时展开卡即应有实时过程流；② 子代理首轮收卡后由父代理 `send_message` 复醒，原卡应回到运行态、保留历史与模型、后台条重新显示并推迟父回合落幕；③ 复醒中途取消应即时收口为 `canceled` 且后台条归零。

**关键文件**：`src/main/engine/antigravity/antigravityTranscriptWatch.ts`、`antigravitySubagentController.ts`、`antigravitySubagentLifecycle.ts`、`antigravitySubagentHydration.ts`、`antigravitySubagentTranscript.ts`、`antigravityTurnWindowBoundary.ts`、`AntigravityAdapter.ts` 及各自测试。

**行为口诀**：**「回合没结束也要自己去找绑定；一条通知只认一轮（时间戳 + 正文），复醒要换波次键 —— 旧键只配躺在墓碑里」**。

## 33. 2026-11-29 → 2026-11-30：agy `1.5.18` → `1.5.19` → `1.5.20` 连续观察期晋级（零协议差异 · 零适配器改动 · 模型目录 5→11 为唯一语义来源）

**背景**：用户提出「`/engine-upgrade` agy 引擎更新了做好适配」。`engine:doctor --status --engine antigravity` 停在 `T1 | 1.5.18 | probe | PROMOTED_PROBATION`，本机 `agy --version` 已是 `1.5.19`。本对话完成 `1.5.18 → 1.5.19` 的真机取证与观察期晋级；同日后续会话沿用同一写口把观察期继续推进到 `1.5.20`（本节按演进收尾，当前 live 状态以 `1.5.20` 为准）。两次跃迁判级均为 **Class-A 零适配**：`src/main/engine/antigravity/**` 零改动，最低支持版本 `1.5.3` 不动。

**握手与能力面核对（0 token）**：

- `initialize` / `session/new`：`protocolVersion: 1`、`agentCapabilities`（`loadSession` / `promptCapabilities.image+embeddedContext` / `sessionCapabilities.resume|close|load|list|additionalDirectories` / `auth.logout` / `_meta.antigravity.tier` 与 `systemPrompt.append`）、`modes` 四档、`configOptions`（`model` / `thought_level` 含 `xhigh` / `mode`）与 `available_commands_update` 24 条斜杠命令，`1.5.19` / `1.5.20` 与 `1.5.18` 逐项同形；`agy changelog` / `agy --help` / `agy acp --help` 无新增 ACP 方法或开关。
- `1.5.20` 的唯一语义变化在**数据面**：`models.availableModels` 由 5 基模型扩到 11（新增 `gemini-4-neon` / `gemini-4-carbon` / `gemini-4-argon` / `gemini-pro-orchestrator-neon` / `gemini-pro-orchestrator-argon` / `gemini-pro-orchestrator`，`claude-sonnet-4-6` → `claude-sonnet-5-5`、`claude-opus-4-6-thinking` → `claude-opus-5-5`），上游默认模型由 `gemini-4-hydrogen` 变为 `gemini-4-neon`。适配器按 canonical 基名 + effort 后缀解析，全部走既有 `models.update` / `thinking.update` 路径，解码器零改动。

**S1b 未支持/降级能力复查**：

- `1.5.19` 的复查级别为 `required`，触发源是 `subagent/snapshot.json` 新增 `sideChannelSchema`（`antigravity.subagent.brain` 13 键：`cache_read_tokens` / `content` / `created_at` / `input_tokens` / `model` / `output_tokens` / `source` / `status` / `step_index` / `thinking` / `tool_calls` / `tool_calls[].name` / `type`），经核对属 `1.5.18` 基线录制早于该字段入库的**采集缺口**，不是上游新增能力面。
- 21 项 `unsupported`（`goal` / `goalLiveEdit` / `steer` / `steerCancel` / `compact` / `swarm` / `tower` / `subagentRoles` / `builtinAgentSwitches` / `builtinAgentTakeovers` / `nativeSlashCommand` / `nativeSkillPrompt` / `nativeInject` / `nativeDocumentAttach` / `modelDocDetection` / `inFlightUsage` / `goalState` / `swarmState` / `towerState` / `steerAck` / `contextLostSignal`）、2 项 `emulated`（`fork` / `commandCatalog`）、`SUBAGENT_CARD_FIELDS.name` 与 `compact` unrecordable 维持原判；`1.5.20` 的 `sideChannelSchema` 13 键未变，S1b 级别降为 `none`。`engine-capability-evidence --check --engine antigravity`：`proven=0` / `unproven=3`（`totalTokens` / `totalDurationMs` / `totalToolUseCount`，已有基线豁免）、`contradiction=0` / `regressions=0` / `sideChannelErrors=0`。

**取证与晋级（同一写口，两次原子事务）**：

- `1.5.19`：12 个 T1 场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）以探针 `gemini-3.8-flash` 真机录制（`engineVersionSource=probe`）：wire 结构差异 0、census 零新增/消失/未分类帧、`candidate-eval` 12/12 `drive=ok`。staging `expected.json` 差异只有三类：① 会话前段 `config_option_update`（`models.update` / `thinking.update` / `modes.update`）与 `commands.update` / `usage_update` / `session.meta` 的到达顺序；② `question` 的 `tool_call` 以 `pending` 开卡、`elicitation/create` 后直接 `completed` 收卡，`events` 35 → 37（`ask_user` / `tool_call` / `text` / `turn_end` 消息不变）；③ `subagent` 本回合省略后置一段 thinking，`events` 38 → 37，task 派发卡（`background:true` / `bgTracking:live` / `taskPrompt`）与 `turn_end` 完整。`--promote --write --accept-review … --accept-capability-audit …`：夹具刷为 `1.5.19`、`1.5.18` 全量归档 `test/snapshots/_archive/antigravity/1.5.18/`、台账 `1.5.19 live(probation)`（`evidenceSha256=ddf67f71…`）、观察期 `antigravity: ['1.5.19']`、覆盖总表 12 格同步 `1.5.19`。
- `1.5.20`（同日后续）：12 场景同形取证，wire 结构差异 0、census 0、S1b `none`；staging 的 `SEMANTIC_CHANGED` 全部来自模型目录扩容（`events[1/4/11/14].available` 5→11、`events[1].current` 与 `events[2].model` 随默认模型变为 `gemini-4-neon`），12 场景同构、无卡型增减；`cancel` / `resume` / `shell` / `subagent` 另含 `commands.update` 与 `usage_update` / `session.meta` 的相对顺序互换（契约 598 非不变量）。`--promote --write`：`1.5.19 → superseded`、`1.5.20 live(probation)`（`evidenceSha256=c2c0137b…`）、观察期 `['1.5.20']`、`1.5.19` 归档 `test/snapshots/_archive/antigravity/1.5.19/`。目录侧补一条回归锚点：`antigravityCatalogProbe` 新增 1.5.20 十一行目录用例（11 个 canonical 基名、Carbon 三档、Orchestrator 行不虚构思考档）；对已下线模型 `claude-opus-4-6-thinking` / `claude-sonnet-4-6` 零 token 实测 `session/set_model` 回 `Unknown model ID`，命中既有 `antigravity-model-unavailable` 分类，旧会话落盘模型走既有自愈链、无需改码。
- 归档回滚校验：`1.5.12` / `1.5.13` / `1.5.14` / `1.5.17` / `1.5.18` / `1.5.19` 全量回放通过；`1.5.8` 因历史已撤 `steer` 场景按预期 `false`。`rollbackCompatible: true` / `wireCompatible: false` 如实记账（当前适配器只承诺消费现役夹具，历史 wire 回放另行验证）。

**验证**：

- 本对话（`1.5.19` 夹具）：`npm run typecheck` 四段（node / web 含全链静态门禁 / mobile / tests）exit 0；`src/main/engine/antigravity/` + `antigravity.replay` + `publicPipeline.antigravity` / `engineCompatibility.antigravity` + `projectionParity` / `journey` / 认证与覆盖锚点 **44 文件 / 632 例全绿**；`productionComposition.smoke -t "antigravity · "` **2/2**；`engine:lifecycle:guard` / `verify:artifacts` / `oxlint` 通过；`run-gates engine-upgrade --engine antigravity` 19 条中 16 条通过，3 条红项均为既有基线或他会话在途（`engine-fixture:guard` 的 `9abb31ee` dsh 历史提交、`engine:compat:guard` 存量测试断言、`codex@0.172.0` 台账 sha），与 antigravity 变更无关。
- 文档收尾按当前 `1.5.20` 夹具复跑：`antigravity.replay` **24/24**、`src/main/engine/antigravity/` **40 文件 / 588 例全绿**（含新增目录锚点）、覆盖表 `--check --fail-on-drift` 通过（136 格，drift 4 均为并行会话在途）、`engineCertification.snapshots` **24/25**（唯一红项仍是并行会话 `codex@0.172.0` 台账 sha 与在途夹具错位，`antigravity@1.5.20` 断言全过）。按契约 417 **未跑全量**。
- **待用户实测**：① 设置 › 引擎显示 `antigravity 1.5.20` 且观察期为非阻断提示；② 新建会话完成普通问答 + 工具审批 + 提问卡 + 子代理/后台任务，卡片终态与 `turn_end` 用量正常；③ 重启 `resume` 续接；④ 模型下拉出现 11 个基模型（含 `gemini-4-neon` / `claude-sonnet-5-5`）并可切换、思考档仍为四档。

**关键文件**：`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/{1.5.18,1.5.19}/**`、`src/shared/engineCertification.test.ts`、`test/engineCertification.snapshots.test.ts`、`src/main/engine/antigravity/antigravityCatalogProbe.test.ts`。

**行为口诀**：**「补丁版也要走完真机取证；握手同形 + wire 结构 0 就零适配 —— 模型目录扩条只是数据面，别动解码器；被后续版本超越的观察期按台账 superseded 记账」**。

## 34. 2026-12-03：agy `1.5.20` → `1.5.23` 对接与观察期晋级（原生 `session/fork` 解锁 · `edit_file` 多 hunk diff · 只读 `agy usage` 额度探测）

**背景**：用户提出「`/engine-upgrade` agy引擎更新了，做好对接」。`engine:doctor --status --engine antigravity` 停在 `T1 | 1.5.20 | probe | PROMOTED_PROBATION`，本机 `agy --version` 已 `1.5.23`。本次判级 **Class C（能力面新增）**：`initialize.agentCapabilities.sessionCapabilities.fork` 首次出现（1.5.22+），配合 `edit_file` / `write_file` 工具族与专用只读子命令 `agy usage`，正好命中三处「只按旧形态规划」的功能设计遗漏。

**判据：三处功能设计遗漏（非纯代码 bug）**

1. **原生 fork 解锁后仍守旧挂账**：`parseAntigravityInitialize` 早已认 `sessionCapabilities.fork` 位，但 `ENGINE_CAPABILITIES.antigravity.fork` 一直声明 `emulated`（「agy 未广告 fork，走 historySeed 文本重放」），适配器也没有 `Forkable` 实现 ⇒ 上游一解锁，用户侧拿到的仍是整段种子重放。
2. **同一交互只按单 hunk / 单一入参形态规划**：`EDIT_TOOL` 只认 `write_to_file|replace_file_content|multi_replace_file_content|notebook_edit|sed_file`，1.5.22+ 的 `edit_file` / `write_file` 落成 `other` 卡；`acpToolContent` 的同路径多段 `diff` 只保留**最后一段** hunk（前几段静默丢失）；审批卡正文只从 `rawInput` 的 `CommandLine` / `command` / `description` 取，纯编辑（无命令字段）时授权卡正文为空，两处分散改动只剩第一段可见。
3. **额度探测只规划对话式查询**：1.5.22+ 提供专用只读子命令 `agy usage`（实测 `--output-format stream-json` 约 6.7–7.0s，与 `-p /usage` 相当但不再占对话通道），旧实现固定 `-p /usage`；且未登录文案由 `authentication required` 变为 `Please sign in`，旧正则不认 ⇒ 白等到 15s 超时，极端情况重演「后台探测拉起浏览器授权页」。

**改法**

- **原生分叉（`AntigravityAdapter.ts` / `antigravityAcp.ts` / `sessionSwitchCoordinator.ts`）** —— 适配器实现 `Forkable`，按握手结果记 `nativeForkSessions`；新增 `forkAntigravitySession({ connection, params, preferNativeFork, canCloseForkedChild })`：`session/fork` 走 30s deadline，拿到新 `sessionId` 后若引擎广告了 `close`，以 1s deadline 关闭**父进程侧**的分支句柄（失败只记 debug，不阻断），让分支在自家进程 `resume` 接管；未广告 / 服务端拒绝 / 超时一律 `compatAudit.record('antigravity','rejected-method', …)` 并返回 `null` 回落历史种子。`SessionSwitchCoordinator` 的 `needsRuntimeForFork` 补 `Boolean(src.adapter || src.meta.engineSessionId)`：从未绑定引擎会话的已关闭空会话不再为 fork 空启引擎进程（既有「不唤醒源会话」纪律延伸）。
- **多 hunk 编辑与审批预览（`antigravityAcp.ts` / `dialect/wireParse.ts` / `antigravityAdapterInteractions.ts` / `antigravityWireDecoder.ts`）** —— `EDIT_TOOL` 补 `edit_file|write_file`；`acpToolContent` 按同一路径**依次聚合**多段 `diff`（`oldText` / `newText` 以 `\n` 连接，path 变化即重置聚合），`Edits` / `Target` / `Replacement` 计入 `changeKind: 'modify'`；`extractAcpPermissionBody(rawInput, content?)` 在无命令字段时按 hunk 生成 `path\n- old\n+ new` 预览（多段以 `\n---\n` 分隔），真链路（`onRequestPermission`）与回放解码器（`decodeAntigravityWireEnvelope`）两处同源传入 `toolCall.content`，保证回放与真机同一份正文。
- **额度探测（`antigravityHeadless.ts` / `resolveAntigravity.ts` / `accountPool.ts` / `antigravityQuota.ts`）** —— `runAntigravityHeadless` 增 `subcommand: 'usage'`（argv `usage --output-format stream-json`）；新增 `runAntigravityUsageProbe`：`cachedAntigravityVersion(cliPath) >= 1.5.22` 走子命令，版本未知或更旧仍回落 `-p /usage`；`cachedAntigravityVersion` 复用 `cliProbe` 已探测结果（零额外子进程，缓存随探针一起作废）；`AUTH_REQUIRED_OUTPUT_RE` 与 `classifyAntigravityAccountError` 增 `please sign in`，未登录立即收手。
- **能力面与夹具** —— `ENGINE_CAPABILITIES.antigravity.fork` 由 `emulated` 升 `native`（锚点改名 `antigravity.fork`：原生分叉返回分支 id + 关闭父进程句柄；未广告返回 `null` 不发明 `session/fork`；服务端拒绝也返回 `null`）；`fixtures/fakeAgent.ts` 增 `fork` 行为（缺省按 1.5.22+ 广告 `fork: {}`、`fork: false` 不广告、`{ error }` 模拟拒绝）。

**取证与晋级（同一写口）**

- **模型退役适配** —— 服务端在 `1.5.23` 下线 `gemini-3.8-flash` / `gemini-4-argon`，基线夹具自报的 `modelId` 已无法复录：探针改 `gemini-4-hydrogen`，`test/snapshot/antigravity.replay.test.ts` 解除字面模型绑定（只断言 `modelId` 非空），`engineVersion` / `engineVersionSource=probe` 与结构层比对照旧。
- **录制** —— 12 个正式场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）+ `capability-probe` 在 slot-6 各录两遍，**方差 0**；`capability-probe` 证实 `forked: true`（原生分叉真实可用），`candidate-eval` 12/12 `drive=ok`。
- **结构差异（审阅后接受）** —— 12 个正式场景各 2 处：`$.result.agentCapabilities.sessionCapabilities.fork` 与 `session_capabilities.fork`（能力位新增）；`edit` 另 4 处：`$.params.update.rawOutput` 由 `object` 变 `object|string`、`$.params.update.content[].content.{type,text}` 新增（1.5.23 在编辑后会补一次 `view_file` 校验步骤，卡片种类与终态不变）。
- **S1b 复查（`required`，触发源 sideChannel 消失键 `antigravity.subagent.brain:thinking`）** —— 结论：`fork` 升 `native`；`thinking` 是 planner 转录的可选字段（子代理卡仍读 `token` / `tool_calls` / `content`，不依赖它）；`ENGINE_CAPABILITIES` 21 `unsupported` 与 1 `emulated`（`commandCatalog`）、`SUBAGENT_CARD_FIELDS.name`、`ENGINE_PARITY` 9 `waived`、`compact` unrecordable 全部维持原判。`engine-capability-evidence --check --engine antigravity`：`proven=0` / `unproven=3`（`totalTokens` / `totalDurationMs` / `totalToolUseCount`，基线已豁免）/ `contradiction=0`。
- **原子晋级** —— `--promote --write --accept-structural-change … --accept-review … --accept-capability-audit …`：12 场景三件套刷新为 `1.5.23`（`evidenceSha256=de43908a…`）、`1.5.20` 全量归档 `test/snapshots/_archive/antigravity/1.5.20/`、台账 `1.5.20 → superseded` / `1.5.23 live(probation)`、`ENGINE_PROBATION_VERSIONS.antigravity = ['1.5.23']`（认证清单仍 `[]`，观察期轻提示）、覆盖总表 12 格同步；辅助探针 `capability-probe`（`1.5.12`）按纪律留 live 不归档。归档回滚 `1.5.12`/`1.5.13`/`1.5.14`/`1.5.17`/`1.5.18`/`1.5.19`/`1.5.20` 全通过 → `rollbackCompatible: true`；历史 wire 无 `session/fork` 帧，`wireCompatible: false` 如实记账。

**验证**

- 定向 `npx vitest run` **63 文件 / 1218 例全绿**（`src/main/engine/antigravity/`、`src/main/providers/antigravity/`、`SessionManager.antigravity` / `.antigravityHardening` / `.codexFork` / `.seedGate`、`engineCertification` 与 `engineCertification.snapshots`、`capability.anchors`、`antigravity.replay`、`journey` / `projectionParity` / `productionComposition.smoke`、`engineParity` / `engineCapabilities(.typecheck)`、`publicPipeline.antigravity`、`xagentAntigravityFailover`）。新增/扩写锚点：`antigravityAcp.test.ts`（`edit_file` / `write_file` 分类、多 hunk 聚合、无命令时 diff 预览、有命令时命令优先）、`antigravityProtocol.test.ts`（1.5.23 广告 `fork` 位）、`antigravityHeadless.test.ts`（`usage` 子命令 argv 与 `Please sign in` 立即收手）、`antigravityQuota.test.ts`（未登录分类）、`capability.anchors`（fork 正 / 负 / 拒绝三态）、`SessionManager.antigravity.test.ts`（原生 fork 落分支 `engineSessionId` 且不注入重放种子）。
- 静态：`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；涉改 110 文件 `npx oxlint` 0 warning / 0 error；`engine:compat:guard`（107/107 基线）、`engine:lifecycle:guard`、`engine:onboard:inventory`、`engine:contract-binding`、`engine:fixture:privacy`（1722 夹具 0 敏感信息）、`privacy:guard`、`verify:artifacts`、`hooks-guard`、`check-reuse`、`arch-budget-guard`（新增越界 0）、`agents-md check`、`notes-guard`、`baseline-ratchet-guard` 通过；覆盖表 `--check --fail-on-drift`（covered=81 / extra=47 / legacy=1 / n/a=7 / unregisteredDrift=0，drift 4 均为并行会话在途）。按契约 417 **未跑全量**。
- **待用户实测**：① 已跑过对话的 `antigravity` 会话点分叉 / 开 Sidechat → 分支直接继承引擎上下文并正常追问，源会话保持可继续、无整段种子重放；对从未发过消息的已关闭空会话点分叉 → 不报错也不唤醒空进程。② 让 `agy` 用 `edit_file` 改一个文件里的两处分散文本 → 审批卡显示文件与**两段** diff，确认后两处都落盘。③ 账号池刷新 → 已登录槽正常出 Gemini / Claude 额度，未登录槽快速转「需登录」（不卡 15s、不弹浏览器）。

**关键文件**：`src/main/engine/antigravity/{AntigravityAdapter,antigravityAcp,antigravityAdapterInteractions,antigravityWireDecoder,antigravityHeadless,resolveAntigravity}.ts`、`src/main/engine/antigravity/dialect/wireParse.ts`、`src/main/engine/antigravity/fixtures/fakeAgent.ts`、`src/main/engine/session/sessionSwitchCoordinator.ts`、`src/main/providers/antigravity/{accountPool,antigravityQuota}.ts`、`src/shared/engineCapabilities.ts`、`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/1.5.20/**`、`test/conformance/capability.anchors.test.ts`、`test/snapshot/antigravity.replay.test.ts`。

**行为口诀**：**「能力位一解锁就别再守旧挂账 —— fork 走原生、失败才回落种子；同一次编辑的多段 hunk 是一张卡，别只留最后一段；额度有专用只读子命令就用它，版本未知才退回对话式」**。

## 35. 2026-12-14：agy `1.5.23` → `1.5.30` 对接与观察期晋级（在途用量与原生 PDF 文档双解锁 · 握手三能力位纯加性）

**背景**：用户提出「`/engine-upgrade` agy引擎升级了做好适配」。`engine:doctor --status --engine antigravity` 停在 `T1 | 1.5.23 | probe | PROMOTED_PROBATION`，本机 `agy --version` 已 `1.5.30`。本次判级 **Class C（能力面新增）+ 两处「只按旧形态规划」的功能设计遗漏**：`promptCapabilities` 仍只按 `image` / `embeddedContext` 规划（文档一律本地提取），`usage_update` 仍只当上下文水位读（在途 token 拿不到）。

**判据：两处功能设计遗漏（非纯代码 bug）**

1. **原生文档只按「图片 + 路径引用」规划**：1.5.27+ 的 ACP `session/prompt` 接受嵌入式 `resource` 块（`{ type: 'resource', resource: { uri, mimeType: 'application/pdf', blob } }`，真机硬上限 **20 MB**，超限 JSON-RPC 回 `-32602`），而 `buildPromptBlocks` 只产出 text / image / resource_link 三种块，PDF 全走本地文本提取 —— 扫描件与版式文档的提取质量与开销都白付。
2. **在途用量只按「终账一次到账」规划**：1.5.29+ 的 `usage_update` 增 `_meta.antigravity.turnUsage`（**逐回合累计**的 input / output / cachedRead / cachedWrite / thought / total），而 `usage_update` 只写上下文水位，`snapshotInFlightUsage` 未实现 ⇒ 中途检查点、取消 / 错误收尾拿不到在途 token。

**改法**

- **握手解析（`antigravityProtocol.ts`）** —— `AntigravityInitializeInfo.capabilities` 增 `mcpHttp`（`mcpCapabilities.http` / `mcp_capabilities.http`）、`autoReview`、`turnUsage`（`_meta.antigravity.*`，布尔或对象形态都认、缺省 `false`，旧 CLI 不广告不抛错）。三者落进握手信息供能力审计，**本次不按位门控**：`turnUsage` 载荷自描述，解码侧不依赖标志位。
- **在途用量（`dialect/wireParse.ts` → `dialect.ts` → `antigravityAdapterTurnFlow.ts` → `AntigravityAdapter.ts`）** —— `extractAntigravityTurnUsageRaw` 把 `_meta.antigravity.turnUsage` 的取数边界收进 `dialect/`；`decodeAntigravityInboundUpdate` 用 `acpCumulativeBreakdown` 折叠三桶（`input` 含缓存、`cachedInputTokens` 为其子集）后附在 `usage_update` 解码结果上（规范帧形状不变）。`applyAntigravityInFlightUsage` 每次**先 `clearInFlight` 再 `addInFlight`** —— 引擎报的是累计值，叠加会重复计数；`snapshotInFlightUsage()` 活跃回合返回快照、非活跃 `null`；`applyAntigravitySummaryUsage` 在 `PromptResponse` 到达时先清在途再 `feedUsage` 落 settled（防双计）；`promoteAntigravityInFlightUsage` 在取消 / 错误 / 崩溃未收到终账时把最新在途按 `usageFromBreakdown` 同口径晋升为终账。
- **原生 PDF（`antigravitySessionInput.ts` / `AntigravityAdapter.ts`）** —— 新增 `MAX_INLINE_ANTIGRAVITY_PDF_BYTES`（20 MB）、异步 `readInlinePdf`、`preloadAntigravityNativePdfs`、`hasAntigravityNativePdfAttachment`；`prompt()` 在**分发前**异步预载（仅当附件含 `.pdf`；无 `.pdf` 时零额外微任务让渡，保住 `transcriptWatcher` 游标时序），`buildPromptBlocks` 保持同步只查预载映射，超限 / 不可读回落 `resource_link`（附件信息不丢）。`reconcileAntigravityNativePdfDocs` 按版本（`>= 1.5.27`）与握手 `promptCapabilities.audio` 在启动 / `initialize` 两处**原地协调**只读 `nativeDocumentExtensions`（旧版 CLI 退成空集 → 文档继续本地提取）。
- **能力面与设置页** —— `ENGINE_CAPABILITIES.antigravity.inFlightUsage` / `nativeDocumentAttach` 由 `unsupported` 升 `native`（锚点 `antigravity.inFlightUsage`、`antigravity.nativeDocumentAttach`，含 `1.5.30` 正例与旧版负例）；`SettingsDocuments` 的 `OVERRIDE_ENGINES` 增 `antigravity`（模型级文档覆盖从「死配置」变为可达），`test/engineParity.matrix.ts` 的 `registry.docOverrideEngines.antigravity` 同步为 `R`。

**取证与晋级（同一写口）**

- **录制** —— 12 个正式场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）+ `capability-probe` 在 `agy 1.5.30`（探针 `gemini-4-hydrogen`）真机双录：同版本方差 0、`candidate-eval` 12/12 `drive=ok`、未分类帧 0、无消失帧类型。
- **结构差异（审阅后接受）** —— 每场景 16 处、全为纯加性：`$.result.agentCapabilities.mcpCapabilities(.http)` / `mcp_capabilities(.http)`、`_meta.antigravity.autoReview`、`_meta.antigravity.turnUsage`；`session/update` 增 `$.params.update.messageId`（`agent_message_chunk` / `agent_thought_chunk`）与 `$.params.update._meta.antigravity.turnUsage.*`。零删除 / 零类型变化。
- **staging 审阅** —— 12/12 `SEMANTIC_CHANGED`：差异为初始化通知（`commands.update` / `usage.update` / `models.update` / `thinking.update` / `session.meta`）到达顺序与 `used` / 正文分块 / `messages` 长度波动，卡片种类与 `stopReason` 终态零退化。
- **原子晋级** —— `--promote --write --accept-structural-change … --accept-review … --accept-capability-audit …`：12 场景三件套刷新为 `1.5.30`（`evidenceSha256=b9883a58…`）、`1.5.23` 全量归档 `test/snapshots/_archive/antigravity/1.5.23/`、台账 `1.5.23 → superseded` / `1.5.30 live(probation)`、`ENGINE_PROBATION_VERSIONS.antigravity = ['1.5.30']`（认证清单仍 `[]`）、覆盖总表同步；辅助探针 `capability-probe`（`1.5.12`）按纪律留 live。`rollbackCompatible: true` / `wireCompatible: false` 如实记账。

**能力复测与 S1b**

- 真机 `capability-probe`（`1.5.30`）实证 `nativeDocument: true`（`[".pdf"]`）、`forked: true`、`contextWindow: true`、`thinking: false`（探针未传 `--effort`，与基线同口径）、`errors: []`。
- 复查结论：`inFlightUsage` / `nativeDocumentAttach` 升 `native`；`askUserFreeText` 仍缺 `question-free-text` 夹具（native 但缺口 1，属录制债）；其余 `unsupported`（`goal` / `goalLiveEdit` / `steer` / `steerCancel` / `compact` / `swarm` / `tower` / `subagentRoles` / `builtinAgentSwitches` / `builtinAgentTakeovers` / `nativeSlashCommand` / `nativeSkillPrompt` / `nativeInject` / `modelDocDetection` / `goalState` / `swarmState` / `towerState` / `steerAck` / `contextLostSignal`）与 `commandCatalog` emulated 维持原判；`subagent.stats` `proven=0` / `unproven=3`、`contradiction=0` / `regressions=0` / `sideChannelErrors=0`。

**验证**

- 定向 Vitest **51 文件 / 1070 例全绿**：`src/main/engine/antigravity/` 全目录、`src/shared/engineCertification.test.ts`、`src/main/engine/engineAdapterFacet.test.ts`（新增 `TelemetryReadable` / `DocumentCapable` 两 facet）、`test/engineCapabilities.test.ts`、`test/engineCapabilityScenarioProbe.test.ts`、`test/engineCertification.snapshots.test.ts`、`test/engineParity.test.ts`、`test/snapshot/antigravity.replay.test.ts`、`test/snapshot/productionComposition.smoke.test.ts`、`test/conformance/capability.{anchors,conformance,subagentCard}.test.ts`。新增锚点：`antigravityProtocol.test.ts`（`mcpCapabilities.http` / `autoReview` / `turnUsage` 识别）、`dialect.test.ts`（`turnUsage` 折叠且不改规范帧）、`antigravitySessionInput.test.ts`（PDF 原生块 / 超限回落 / 预载）、`antigravityUsage.test.ts`（在途快照 → 取消终账同口径不丢账）、`capability.anchors`（`antigravity.nativeDocumentAttach` 正例 + 旧版空集负例、`antigravity.inFlightUsage`）。
- 静态：`hooks-guard` / `arch-budget-guard` / `ui-guard` / `check-reuse` / `baseline-ratchet-guard` / `usage-timing-guard` / `perf-hygiene-guard` / `verify:artifacts` / `engine:compat:guard` / `engine:lifecycle:guard` / `conformance-provenance` / `engine-coverage-truth` / `engine-scenario-coverage --check --fail-on-drift` / `engine-capability-evidence --check` / `lint-guard` 全通过；`typecheck` 四段对本轮改动零报错（红项为并行会话 `dsh/DshCatalog.test.ts` 与 `omp/ompTurnLifecycle.test.ts:557`），聚合 `run-gates engine-upgrade` 被历史提交 `ff40290a` 的 G3 夹具缺口拦停、`engine-wire-recorder --selftest` 的 `background` 提示词规则为并行会话在途。按契约 417 **未跑全量**。
- **待用户实测**：① 设置 › 引擎显示 `antigravity 1.5.30` 且观察期非阻断；② 附一份文本型 PDF 提问 → 模型直接读到内容（不再先本地提取），超 20 MB 的 PDF 退回路径引用；③ 多步工具任务中途停止 → 已消耗 token 仍落账且不与 `turn_end` 双计；④ 设置 › 工具 › 文档附件的模型级覆盖里可选 `Antigravity` 并生效。

**关键文件**：`src/main/engine/antigravity/{AntigravityAdapter,antigravityProtocol,antigravitySessionInput,antigravityAdapterTurnFlow,dialect}.ts`、`src/main/engine/antigravity/dialect/wireParse.ts`、`src/main/engine/antigravity/fixtures/fakeAgent.ts`、`src/renderer/src/components/SettingsDocuments.tsx`、`src/shared/engineCapabilities.ts`、`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/1.5.23/**`、`test/conformance/capability.anchors.test.ts`、`test/engineParity.matrix.ts`。

**行为口诀**：**「握手多广告一个能力位不等于要按位门控；中途用量帧报的是累计值，先清再写才不会双计；原生文档要有版本门与体积门，超了退回路径引用」**。

## 36. 2026-12-15：agy `1.5.30` → `1.5.31` 对接与观察期转正（纯补丁加性 · ACP `/usage` 命令透传 · 侧信道 `thinking` 键复核）

**背景**：用户先提出「`/engine-upgrade` antigravity升级了做适配并晋级」，观察期写入后再提出「转正」。`engine:doctor --status --engine antigravity` 停在 `T1 | 1.5.30 | probe | CERTIFIED`，本机 `agy --version` 已 `1.5.31`。本次判级 **Class-A 零适配**：官方 Changelog 与 ACP 握手核对，`1.5.31` 与 ACP 相关的变更只有三类 —— `agy acp` 新增 `/usage` 命令（经 `available_commands_update` 下发，既有 `commands.update` 自动透传，命令目录 24→27 条）、非默认模型族改用服务端默认 reasoning effort（本端显式档位与握手未变）、修复 ACP 认证重绑 / 关闭时挂起回合与孤儿交互；无新协议方法，`src/main/engine/antigravity/**` / `dialect` / 解码器与 `versionOverrides` **零改动**。

**判据：版本兼容维护（非功能设计遗漏 / 非纯代码 bug）**

- 1.5.31 为补丁版本，协议结构 0 差异、能力面 0 解锁；不触发 `engine-onboard`，不写契约与避坑条目。

**取证与 S1b 复查（`required`）**

- **录制** —— 12 个 T1 正式场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）在 `agy 1.5.31`（探针 `gemini-4-hydrogen`）真机录制，`engineVersionSource=probe`、同版本复录结构方差 0、`candidate-eval` 12/12 `drive=ok`、wire 结构差异 0、`unclassifiedFrames=0`。
- **S1b 触发与结论** —— `sideChannelSchema` 新增键 `antigravity.subagent.brain:thinking` 触发 `required`：该键已由既有 `antigravityTranscriptWatch` 的 `PLANNER_RESPONSE.thinking` 解析消费，非新能力面；`engine-capability-evidence --check --engine antigravity` 仍 `proven=0 / unproven=3`（`totalTokens` / `totalDurationMs` / `totalToolUseCount`）、`contradiction=0 / regressions=0 / sideChannelErrors=0`；`ENGINE_CAPABILITIES` 19 项 `unsupported`、1 项 `emulated`（`commandCatalog`）、`SUBAGENT_CARD_FIELDS.name`、8 项 waived 与 `compact` unrecordable 全部维持原判。
- **Staging 审阅** —— 12/12 `SEMANTIC_CHANGED`：初始化通知（`commands.update` / `models.update` / `thinking.update` / `modes.update` / `usage.update`）到达顺序抖动、`used` / `usage` 数值波动、正文分块与 `thinking.delta` 有无，以及 `available_commands_update` 24→27 条（`/usage` 等纯加性命令）；`question` 在 `cachedReadTokens=0` 时 IR 省略 `cachedInputTokens` 属值依赖。`--accept-review` 逐场景审阅接受，`--accept-capability-audit` 记录 S1b 结论（台账独立 `capabilityAudit` 字段，`triggerLevel: required`）。

**唯一写口晋级与转正**

- **观察期** —— `--promote --write`：12 场景三件套刷新为 `1.5.31`（`evidenceSha256=0143e739b8ba1a24c6e0ffca78398ffaecf383e8d8f18771c5c52d920ea7ec06`）、`1.5.30` 全量归档 `test/snapshots/_archive/antigravity/1.5.30/`、台账 `1.5.30 live(certified) → superseded` / 新增 `1.5.31 live(probation)`、`ENGINE_PROBATION_VERSIONS.antigravity = ['1.5.31']`（认证清单 `[]`）。
- **转正** —— 复用同一候选零重录 `--promote --graduate --write`（`--from` 同一录制目录）：Staging 重算 `expected.json` 12/12 **CLEAN**；台账新增 `1.5.31 live(certified)`（原 probation 条目转 `superseded`，`capabilityAudit.triggerLevel` 记 `none`）、`ENGINE_CERTIFIED_VERSIONS.antigravity = ['1.5.31']` 且观察期清单移除 antigravity；旧观察期三件套归档 `test/snapshots/_archive/antigravity/1.5.31/`，live 12 场景刷新，覆盖总表 antigravity 12 格同步 `1.5.31`（辅助探针 `capability-probe` 1.5.12 留 live）。`rollbackCompatible: true`（1.5.12–1.5.31 逐版本回放通过；1.5.8 因历史 `steer` 场景按预期 `false`）/ `wireCompatible: false` 如实记账。
- **认证断言同步** —— `src/shared/engineCertification.test.ts` 的 antigravity 断言改为 certified `1.5.31`，观察期命中用例改动态取当前仍在观察期的引擎（避免每代转正手改硬编码版本号）；`test/engineCertification.snapshots.test.ts` 的 antigravity 期望版本同步 `1.5.31`。

**验证**

- 定向：`test/snapshot/antigravity.replay.test.ts` 24/24、`productionComposition.smoke`（antigravity · 2/2）、`journey` + `projectionParity` 58/58、`engine-upgrade` 聚合 `decoder` / `replay` / `smoke` / `invariants`（271/271）全绿；`verify:artifacts` / `engine:lifecycle:guard` / `engine-capability-evidence --check` / `engine-scenario-coverage --check --fail-on-drift` 通过；`engine:doctor --status --engine antigravity` 报 `T1 | 1.5.31 | probe | CERTIFIED | CLEAN (eval=PASS)`。`engine-upgrade` 聚合另两项红（`engine-compatibility-guard`、`engine-scenario-coverage:check`）来自同工作树并行会话在途改动（`readOnlyAttestation` / sidechat 等），与本轮无关；按契约 417 **未跑全量**。
- **待用户实测**：① 设置 › 引擎显示 `antigravity 1.5.31` 为已认证（无观察期标记、一键升级闸放行）；② 新建会话跑普通问答 + 工具审批 + 提问卡 + 子代理 / 后台任务，卡片终态与 `turn_end` 用量正常；③ 斜杠命令菜单出现 `/usage` 等新增命令。

**关键文件**：`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/{1.5.30,1.5.31}/**`、`src/shared/engineCertification.test.ts`、`test/engineCertification.snapshots.test.ts`。

**行为口诀**：**「补丁版零结构差异也要走完真机取证与 S1b；侧信道新键先查既有消费点再判能力面；观察期写入与转正复用同一候选零重录，转正后认证清单收口为 `1.5.31`、观察期清单清空」**。

## 37. 2026-12-20：agy `1.5.31` → `1.6.1` 升级适配与认证转正（Class-A 零适配 · 模型/命令目录纯加性 · 侧信道 `thinking` 消失键复核）

**背景**：用户提出「`/engine-upgrade` agy升级了做好适配」。`engine:doctor --status --engine antigravity` 停在 `T1 | 1.5.31 | probe | CERTIFIED`，本机 `agy --version` 已 `1.6.1`。本次判级 **Class-A 零适配**：本地 `agy changelog`（`1.5.32` / `1.6.0`）与官方 `1.6.1` Changelog 及 ACP 握手核对，`1.5.32`–`1.6.1` 无新增 ACP 方法（`1.5.32` 修 `session/list` `cwd` 过滤与保存的 `permissions` 规则、`1.6.0` 子代理默认非交互并省略 `ask_question`/`update_steps` 与共享本地 CLI server / Agent View、`1.6.1` `read_file` 默认去行号等），`protocolVersion=1` 与 `agentCapabilities` 完全一致；`src/main/engine/antigravity/**` / `dialect` / 解码器与 `versionOverrides` **零改动**。

**判据：版本兼容维护（非功能设计遗漏 / 非纯代码 bug）**

- 次版本跃迁但协议结构 0 差异、能力面 0 解锁；不触发 `engine-onboard`，不写契约与避坑条目。

**取证与 S1b 复查（`required`）**

- **录制** —— 12 个 T1 正式场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）在 `agy 1.6.1`（探针 `gemini-4-hydrogen`）真机录制，`engineVersionSource=probe`、`candidate-eval` 12/12 `drive=ok`、wire 结构差异 0、`unclassifiedFrames=0`、`censusDiff` 无新增/消失帧。
- **S1b 触发与结论** —— `sideChannelSchema` 消失键 `antigravity.subagent.brain:thinking` 触发 `required`：实测本机 `agy 1.6.1` 实时会话 `PLANNER_RESPONSE` 仍稳定产出 `thinking` 键（仅本轮 `subagent` 2 步样本未触发思考），非上游字段移除；`engine-capability-evidence --check --engine antigravity` 仍 `proven=0 / unproven=3`（`totalTokens` / `totalDurationMs` / `totalToolUseCount`）、`contradiction=0 / regressions=0 / sideChannelErrors=0`；`ENGINE_CAPABILITIES` 19 项 `unsupported`、1 项 `emulated`（`commandCatalog`）、`SUBAGENT_CARD_FIELDS.name`、8 项 waived 与 `compact` unrecordable 全部维持原判，无新能力解锁。
- **Staging 审阅** —— 12/12 `SEMANTIC_CHANGED`：① 模型目录服务端更新（新增 `gemini-helium-{low,medium,high,xhigh}`、移除 `gemini-pro-orchestrator-argon`，引发 `available` 下标右移与展示名缩短）；② 上下文 `used` 约 16k→19.8k；③ 初始化通知（`commands.update` / `models.update` / `thinking.update` / `modes.update` / `usage.update` / `session.meta`）到达顺序抖动与正文分块/`thinking.delta` 波动；④ `available_commands_update` 27→30 条（`commandCatalog` 纯加性透传）；⑤ `shell-error` 工具开卡由 `tool_call(in_progress)` + `tool_call_update(pending)` 合并为直出 `tool_call(pending)`（36→35 事件，终态仍为 `completed`）。`--accept-review` 逐场景审阅接受，`--accept-capability-audit` 记录 S1b 结论（台账独立 `capabilityAudit` 字段，`triggerLevel: required`）。

**唯一写口晋级与转正**

- **观察期** —— `--from <候选> --promote --write --accept-review … --accept-capability-audit …`：12 场景三件套刷新为 `1.6.1`（`evidenceSha256=ac1feb7083cf…`）、`1.5.31` 全量归档 `test/snapshots/_archive/antigravity/1.5.31/`、台账 `1.5.31 live(certified) → superseded` / 新增 `1.6.1 live(probation)`、`ENGINE_PROBATION_VERSIONS.antigravity = ['1.6.1']`（认证清单 `[]`）。
- **转正** —— 复用同一候选零重录 `--from` 执行 `--promote --graduate --write`：Staging 重算 `expected.json` 12/12 **CLEAN**；台账新增 `1.6.1 live(certified)`（原 probation 条目转 `superseded`，`capabilityAudit.triggerLevel` 记 `none`）、`ENGINE_CERTIFIED_VERSIONS.antigravity = ['1.6.1']` 且观察期清单移除 antigravity；旧观察期三件套归档 `test/snapshots/_archive/antigravity/1.6.1/`，live 12 场景刷新，覆盖总表 antigravity 12 格同步 `1.6.1`（辅助探针 `capability-probe` 1.5.12 留 live）。`rollbackCompatible: true`（1.5.12–1.6.1 逐版本回放通过；1.5.8 因历史 `steer` 场景按预期 `false`）/ `wireCompatible: false` 如实记账。
- **认证断言同步** —— `src/shared/engineCertification.test.ts` 的 antigravity 断言改为 certified `1.6.1`；`test/engineCertification.snapshots.test.ts` 的 antigravity 期望版本同步 `1.6.1`。

**验证**

- 定向：`test/snapshot/antigravity.replay.test.ts` 24/24、`productionComposition.smoke`（含 antigravity 2/2）34/34、`journey` + `projectionParity` 58/58、`src/shared/engineCertification.test.ts` 19/19；`engine:compat:guard` / `engine-lifecycle:guard` / `engine-fixture-privacy:guard` / `engine-parity:guard`（32/32） / `conformance-provenance`（22/22） / `engine-coverage-truth`（7/7） / `engine-contract-binding:guard` / `verify:artifacts` 通过；`engine:doctor --status --engine antigravity` 报 `T1 | 1.6.1 | probe | CERTIFIED | CLEAN (eval=PASS)`。`typecheck:web` tsc / `typecheck:mobile` / `typecheck:tests` 零报错（`typecheck:node` 4GB 堆下唯一报错在并行会话的 `dsh` 测试文件）；`engine-fixture:guard` 被历史提交 `d633db7d` 拦停、`engine-scenario-coverage` 棘轮红项为并行会话 `dsh` 缺口、`engineCertification.snapshots.test.ts` 的 4 条失败为并行会话 `kimi` 晋级中间态，均非本轮改动；按契约 417 **未跑全量**。
- **待用户实测**：① 设置 › 引擎显示 `antigravity 1.6.1` 为已认证（无观察期标记、一键升级闸放行）；② 新建会话跑普通问答 + 工具调用 / 报错 shell + 提问卡 + 子代理，卡片终态与 `turn_end` 用量正常，侧栏齿轮无新增黄点、设置诊断卡无新增协议漂移告警；③ 模型菜单反映新目录（含 `gemini-helium-*`），斜杠命令菜单可见 30 条命令。

**关键文件**：`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/1.6.1/**`、`src/shared/engineCertification.test.ts`、`test/engineCertification.snapshots.test.ts`。

**边界备注**：`src/main/usage/pricing.ts` 尚未登记新增 `gemini-helium-*` 价格映射（不在本轮升级改动面）。

**行为口诀**：**「次版本零结构差异也要走完真机取证与 S1b；侧信道消失键先核实实时样本再判是否真移除；观察期写入与转正复用同一候选零重录，转正后认证清单收口为 `1.6.1`、观察期清单移除 antigravity」**。

## 38. 2026-12-23：agy `1.6.1` → `1.6.3` 升级适配与认证转正（Class-A 零适配 · 侧信道 `thinking` 新增键复核 · 隔离账号槽取证）

**背景**：用户提出「`/engine-upgrade` agy 更新了做适配」，并指出现场已是 `1.6.3`。`engine:doctor --status --engine antigravity` 此前报 `T1 | 1.6.1 | probe | CERTIFIED`（清单版本≠现场版本）；`engine-wire-recorder --preflight` 实测 `version=1.6.3`。本次判级 **Class-A 零适配**：`1.6.2` / `1.6.3` 官方发布说明、`agy --help` / `acp --help` 与 `initialize` / `session/new` 握手核对无新增 ACP 方法或配置项，`src/main/engine/antigravity/**` / `dialect` / 解码器与 `versionOverrides` **零改动**。

**判据：版本兼容维护（非功能设计遗漏 / 非纯代码 bug）**

- 纯补丁升级、协议结构 0 差异、能力面 0 解锁；不触发 `engine-onboard`，不写契约与避坑条目。

**取证与 S1b 复查（`required`）**

- **录制** —— 默认账号 Gemini / Claude-GPT 周额度均为 0%，12 场景在入口报 `antigravity-quota-exhausted`；改用隔离账号槽完成 12 个 T1 正式场景（`approval` / `background` / `basic-turn` / `cancel` / `edit` / `plan` / `question` / `question-multi` / `resume` / `shell` / `shell-error` / `subagent`）真机 probe 录制（探针 `gemini-4-hydrogen`），`engineVersionSource=probe`、`candidate-eval` 12/12 `drive=ok`、wire 结构差异 0、`unclassifiedFrames=0`、`censusDiff` 无新增/消失帧。
- **Staging 审阅** —— 12/12 `SEMANTIC_CHANGED`：`events` 的 `models.update` / `thinking.update` / `modes.update` / `commands.update` / `usage.update` 顺序变化仅初始化与通知时序；`question` / `question-multi` / `shell` 的 `tool.upsert` 4→3、`shell-error` 3→4 与 `subagent` `thinking.delta` 2→1 为模型行为差异；`messages` / `remoteMessages` 仍保留对应工具卡、提问/审批作答、思考、`text` / `turn_end`，工具终态（`completed` / `cancelled`）与 `backgroundPending` 语义不变；用当前代码重算旧 `1.6.1` wire 12/12 **CLEAN**，排除本地代码漂移。`--accept-review` 逐场景签字，`--accept-capability-audit` 记录 S1b 结论（`triggerLevel: required`）。
- **S1b 触发与结论** —— `sideChannelSchema` 新增 `antigravity.subagent.brain:thinking` 触发 `required`：核对官方 `1.6.2` / `1.6.3` 条目与握手，19 项 `unsupported`（`goal` / `goalLiveEdit` / `steer` / `steerCancel` / `compact` / `swarm` / `tower` / `subagentRoles` / `nativeInject` / `modelDocDetection` 等）、1 项 `emulated`（`commandCatalog`）、`SUBAGENT_CARD_FIELDS.name`、8 项 waived 与 `compact` unrecordable 全部维持原判；新增 `thinking` 键属既有 `PLANNER_RESPONSE.thinking` 语料，已由 `parseAntigravityTranscriptStep → reduceAntigravitySubagentStep → pushThink` 消费，无需新能力面；`engine-capability-evidence --check --engine antigravity` 仍 `proven=0 / unproven=3`（`totalTokens` / `totalDurationMs` / `totalToolUseCount`）、`contradiction=0 / regressions=0 / sideChannelErrors=0`。

**唯一写口晋级与转正**

- **观察期** —— `--from <候选> --promote --write --accept-review … --accept-capability-audit …`：12 场景三件套刷新为 `1.6.3`、`1.6.1` 旧 live 置 `superseded`、新增 `1.6.3 live(probation)`、`ENGINE_PROBATION_VERSIONS.antigravity = ['1.6.3']`（认证清单 `[]`）。
- **转正** —— 用户确认后复用同一候选零重录 `--from` 执行 `--promote --graduate --write`：Staging 重算 `expected.json` 12/12 **CLEAN**、`eval=PASS`；台账 `1.6.3 live(certified)`（`evidenceSha256=013cfa848c7b…`，原 probation 条目转 `superseded`，`capabilityAudit.triggerLevel` 记 `none`）、`ENGINE_CERTIFIED_VERSIONS.antigravity = ['1.6.3']` 且观察期清单移除 antigravity；观察期证据归档 `test/snapshots/_archive/antigravity/1.6.3/`，live 12 场景刷新，覆盖总表 antigravity 12 格同步 `1.6.3`（辅助探针 `capability-probe` 1.5.12 留 live，受控漂移登记）。`rollbackCompatible: true`（1.5.12–1.6.3 逐版本回放通过；1.5.8 因历史 `steer` 场景按预期 `false`）/ `wireCompatible: false` 如实记账。
- **认证断言同步** —— `src/shared/engineCertification.test.ts` 的 antigravity 断言改为 certified `1.6.3`；`test/engineCertification.snapshots.test.ts` 的 antigravity 期望版本同步 `1.6.3`。

**验证**

- 定向：`test/snapshot/antigravity.replay.test.ts` + `productionComposition.smoke.test.ts` 58/58、`antigravityWireDecoder.test.ts` / `dialect.test.ts` / `publicPipeline.antigravity.test.ts` 11/11、Tier 1 不变量 8 文件 247/247、`engineCertification.snapshots.test.ts` 25/25；`verify:artifacts` / `engine:compat:guard` / `engine:lifecycle:guard` / `engine-fixture:guard` / `engine-fixture-privacy:guard` / `engine-capability-evidence --check --engine antigravity` 通过；`typecheck:web` tsc / `typecheck:node` / `typecheck:mobile` 通过；`engine:doctor --status --engine antigravity` 报 `T1 | 1.6.3 | probe | CERTIFIED | CLEAN (eval=PASS)`。`typecheck:tests` 与完整 `typecheck` 受并行会话 `engineDoctorStatus.test.ts` 类型错误阻断、`engine-scenario-coverage:check` 余项为并行会话 `claude` 总表差异，非本轮改动；按契约 417 **未跑全量**。
- **待用户实测**：① 设置 › 引擎显示 `antigravity 1.6.3` 为已认证（无观察期标记、一键升级闸放行）；② 新建会话跑普通问答 + 工具调用 / 报错 shell + 审批 / 提问卡 + 子代理，卡片终态与 `turn_end` 用量正常，侧栏齿轮无新增黄点、设置诊断卡无新增协议漂移告警。

**关键文件**：`src/shared/engineCertification.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshots/antigravity/**`、`test/snapshots/_archive/antigravity/1.6.3/**`、`src/shared/engineCertification.test.ts`、`test/engineCertification.snapshots.test.ts`。

**行为口诀**：**「非开源 patch 升级以真实 12 场景回放定因果，协议零差异也要逐项审阅模型/时序波动；侧信道新增键先查既有消费链再判能力面；同候选先入观察期再走唯一写口转正，认证清单与覆盖总表同批收口」**。

## 行为口诀

**「对话只走 ACP，额度只读 stream-json；账号按槽隔离，退出先删再改账；额度通知认末尾，真实原因读本回合；工具身份看结构，后台管理不冒充子代理；空回执不是终态，子会话消息才收卡；额度失败要连座收卡，迟到帧不许复活；Worker 失败只收自己那张卡，通用 429 只是暂时不是没额度；自起接续有产出，统计行照常出；能 resume 就不 load，回放没静不派发；yolo 提问中段也续流；回合挂着也要找绑定，收口前先读最终日志；一条通知只认一轮，复醒换波次键；Google 凭据只走官仓 `agy`，受限永久锁死，后台低频串行、Cron 禁自动切号」**
