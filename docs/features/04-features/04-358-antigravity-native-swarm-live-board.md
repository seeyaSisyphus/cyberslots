# 4.358 Antigravity 原生 `/swarm` 协作全链路接入双端（只读 Live Board · 成员过程流 · 后台保活）

> 2026-11-18 落地 · `agy` 的原生 `/swarm` 技能把协作状态实时落在 `brain/<engineSessionId>/.system_generated/swarm/`（`swarm.json` / `members.json` / `board.jsonl` / `plan.json`），但宿主此前只把 `swarm{action:"add"}` 投影成一张 `detached` 回执卡：成员一派出即变灰、看不到实时状态与过程流、没有消息板，Coordinator 在 `swarm_wait` 挂起时界面假空闲，成员还没进后台账本、甚至会被 10 分钟空闲回收连引擎进程一起杀掉。本次把「只读态势投影 + 成员过程下钻 + 后台保活 + 终态语义」整条链接通，桌面 `SwarmRail` 与手机 `SwarmPill` 同构。

## 1. 概述与设计背景

用户诉求：贴出 `agy` 会话截图问「agy 引擎的 swarm 模式没对接吗」。截图现场是 `/swarm 全部实现` 已经派出 3 个成员、`Used 3 tools` 后停在「输入消息…」，看起来任务已经结束。

核对实证（该会话本地 `brain` 目录）：

- 成员仍在后台改代码、跑类型检查；Coordinator 只是调了 `swarm_wait` 休眠等待，30 秒静默窗后回合被收口为 `idle`；
- `members.json` 里 `backend-rpc` 仍是 `working`，`board.jsonl` 已有 `#2` 中间汇报；
- 回复末尾的 `Run /swarm board (default shortcut alt+s)` 是终端 TUI 提示，在 GUI / 手机端无法执行。

判据：**新功能（原生协作看板）+ 功能设计遗漏补齐**——原设计只规划了「派发回执卡」，漏掉了「原生 Swarm 的只读态势投影、后台保活、成员过程流、结项语义」四件事。因此本次不是修一张卡的显示问题，而是补一整层「宿主侧只读协作看板」。

> 能力面口径：`agy` ACP **没有会话级 swarm 模式位**（`initialize` / `session/new` 无该配置项），所以 `engineCapabilities` 的 `swarm` 面（`setSwarm` 开关 + `swarm.update` 回声）**仍为 `unsupported`**，双端**不渲染 ⚡ Swarm 开关**；本次接入的是 `/swarm` 斜杠技能 + 磁盘状态的**只读投影通道**，与原能力面互不冒充。

## 2. 数据源与只读安全边界（`src/main/swarm/`）

### 2.1 路径锚定（`swarmPath.ts`）

- `resolveSwarmLocation(opts)` 逐层锚定：`<appDataDir>` → `brain` → `<engineSessionId>` → `.system_generated/swarm`，每层用 `realpathSync.native` + `pathIdentity`（`stripExtendedPathPrefix` / `pathKeyOf` / `isWithinDir` 同源原语）确认仍在上一级真实目录内；`SAFE_BRAIN_SESSION_ID_RE` 拦空字节、路径分隔符、`..` 与超长 ID。
- 数据目录候选按会话显式上下文收敛：会话显式 `accountSlot` 且无 `acpArgs` / `env` 覆盖时**只**探测该槽位（Slot N 绝不读 Slot M 的 Swarm 目录）；兼容 `--gemini-dir` / `GEMINI_HOME` / `HOME` 等 `agy` 目录变体；多账号槽位 `slot-1..8`。
- 打开文件一律 `O_RDONLY | O_NOFOLLOW`（`realDescendantPath` 校验后短持句柄、`fstat` 定长有界读取），拒绝符号链接替换与越界读取。
- 本层**只 import 读 API**（`open/read/stat` 系列），零写盘、零建目录、零删锁、零唤醒引擎进程。

### 2.2 快照与消息板（`swarmSnapshot.ts`）

- 有界读取：`swarm.json` / `members.json` / `plan.json` ≤ 512KB，`board.jsonl` 只读尾部 4MB 并整行对齐（按 `0x0A` 切，首行残片丢弃），超限与坏行都按「跳过而非崩溃」处理；UTF-8 BOM 统一剥离。
- 状态四分：`not-initialized`（目录/文件未创建）、`ok`、`malformed`（JSON 结构损坏，双端提示「等待下次写入恢复」）、`unreadable`（权限/IO 失败，提示「无法读取状态目录」）。坏包不与「空看板」混为一谈。
- 成员视图：`name` / `conversation_id` / `role` / `model` / `wake_mode` / `state` / `auxiliary` / `completed` / `killed` / 已读与发帖游标；排序 `working → waiting/done → auxiliary → coordinator`。
- **存活态对账（`runtimeLive`）**：宿主侧引擎进程不在运行（冷启动 / 已挂起 / 异常退出）时，磁盘残留的 `wake_mode === 'working'` 如实折算为 `stopped`（「已停止」），绝不把死进程遗留状态谎报为运行中。
- **多波次结项语义**：按 `seq` 顺序扫描消息板——协调者非 `brief` 的 `[done]` 置结项；后续 `brief` / `@成员` 复派自动**复位**该成员与协调者的结项态。最终 `swarmDone` 只在「协调者已读完全部帖子 + 无业务成员在跑 + 协调者已发 `[done]` 或全员已结项/退役」时成立。
- **任务书提取**：`inspectSwarmMemberAccess` 先用 `members.json` 校验 `conversation_id` 归属，再从消息板回溯该成员最近一条 `@name` 任务书（`brief`），并返回严格锚定到同一槽位 `brain` 的 `sessionFile`（`transcript_full.jsonl`）。
- 消息板读取 `readSwarmBoard`：默认最近 200 条（上限 500），返回 `omitted` 与 `headSeq`；单条正文与整体响应均按 512KB 预算截断（超长帖 `cutText` 收口，不整条丢弃）；非有限 `limit` 回落默认值；未初始化时明确 `not-initialized`。

## 3. 主进程会话协调与跨端投影

### 3.1 `SessionSwarmCoordinator`（`src/main/engine/session/sessionSwarmCoordinator.ts`）

- **事件驱动 + 单飞重读**：`isSwarmSnapshotTriggerEvent` 覆盖 `turn.started` / `turn.ended` / `background.status` / `session.meta(engineSessionId|antigravityAccountSlot)` / `session.status(closed|idle|running|engine-exited)` / swarm 工具与 `swarm-worker` 卡；读数在途时的后续触发进 `pendingRerun`，读完用最新 `meta` 与 `runtimeLive` 再读一趟，合并窗口不吞更新。
- **代次守卫**：`undo` / `drop` / `clearAll` 自增会话代次与全局 epoch；在途读盘返回后若代次失效或会话上下文（`engineSessionId` / 账号槽 / 进程存活态）已变，结果直接丢弃，不把回退前的旧快照写回缓存再广播。
- **`force` 不丢**：手动刷新（IPC / RPC）与在途自动刷新合流时，`force` 只在无尾随重读时消费；尾随那趟仍带 `force` 广播，避免「点了刷新但帧没发」。
- **`engineSessionId` / 槽位跃迁即时清场**：`refresh()` 入口比对上次快照的元信息，一旦换了引擎会话或账号槽，先同步 `onUndo` 发 `not-initialized`，再异步读新目录（切号 / 换 CWD 重建会话 / 冷启动不会把旧槽的看板顶给新上下文）。
- **空闲回收护栏 `hasActiveSwarm`**：有业务成员在跑即 `true`；仅有未读帖时给 60s 宽限窗（`SWARM_UNREAD_SUSPEND_GRACE_MS`），既护住 `swarm_wait` 唤醒间隙，也不让被取消 / 冷读的残留未读永久阻塞挂起。
- 严格只读：本类不调用 `ensureRuntime`，不写引擎文件，不推进已读游标。

### 3.2 会话接线（`SessionManager` / session 协同器）

- `SessionManager` 暴露 `swarmSnapshotFor` / `swarmBoardFor` / `refreshSwarmSnapshot`，把 `hasActiveSwarm` 注入 `sessionRuntimeLifecycle`：`canSuspendAdapter` 命中活跃 Swarm 时**不**做 10 分钟 TTL / 6 个常驻上限的空闲挂起。
- `suspendAdapter` 置空适配器后立即 `refreshSwarmSnapshot`（成员 `working → stopped` 如实落地）；`startRuntime` 换 `engineSessionId` 与 `idle` 就绪、三条 Antigravity 换号路径（交接 / 手动切号 / 自动迁槽）都补一次刷新。
- `undo` / 切引擎就地复用 / 删除会话分别走 `onUndo` / `resetSwarmOnSwitch` / `drop`，清缓存与隐藏签名，绝不把旧看板留在新上下文。
- 运行时投影：`swarm.snapshot` 归 `host` 所有权（`engineEventOwnership`），`sessionRuntimeFold` 折进 `swarmSnapshot`，`sessionRuntimeSelect` 透出 `swarmSnapshot` 与 `swarmRunning`（`countRunningSwarmTasks` 按 `swarm-worker` 统计），换引擎 / 换槽时清空该字段。

### 3.3 通道

- 桌面 IPC：`session:swarm-snapshot`（force 刷新）、`session:swarm-board`（完整消息板）。
- 手机 RPC：`session.swarmSnapshot`（带形状与上下文校验后回写运行时）、`session.swarmBoard`；`session.getRuntime` 冷启动若缺 `swarmSnapshot` 会补拉一次。
- 成员过程流复用既有 `session.workflowTranscript(sessionId, 'swarm-board', conversationId)`：主进程按 `members.json` 鉴权、跨槽隔离、并在文件缺失时保留派发任务书（`brief`）作为 `taskPrompt`。

## 4. 适配器层：成员卡、后台保活与终态语义（`src/main/engine/antigravity/`）

- **成员身份与工具识别**（`antigravityAcp.ts` / `antigravityToolPatch.ts` / `antigravityWireDecoder.ts` / `dialect.ts`）：`swarm{action:"add"}` 支持单成员与分片批派，`conversation_id` 与 `conversation_ids`（含输出文本里的 UUID 数组 / 区间）全部提取；`swarm` / `read_board` / `post_message` / `swarm_wait` 归一到规范工具名，且**显式非 Swarm 工具**（`execute` / `CommandLine` / 其他具名工具）一律不误判；`tool_call_update` 保留已有 `toolName: 'swarm'`，不被 rawInput 的成员名洗掉。
- **成员卡**（`antigravityToolViews.ts` / `antigravitySubagentController.ts`）：业务成员卡以 roster `name` 为标题、`agentType: 'swarm-worker'`、绑定 `conversation_id` 作为 `transcriptIds`（可点开过程流）；`monitor` / `narrator` 守护成员保持 `detached` 回执卡（不占业务分母），只补 `transcriptIds` 供巡检。
- **后台账本**：业务成员按 `swarm-worker` 登记 `BackgroundLedger`（`swarm:live:<wave>:<child>` 单调键防 tombstone 复活），混合 `[monitor, coder]` 批派立即结算守护成员、不泄漏；非本轮 `add` 新建但 roster 里 `working` 的成员按对账补登记；成员交回 lifecycle 时撤回/结算对应账本项。专属成员从通用后台行条去重（`isGenericBackgroundTask`），但仍进后台计数与保活。
- **唤醒与结项去重**：父会话收到 `[swarm] new board message #N`（含合并区间 `#N...#M`）按 `${engineSessionId}#swarm:<seq>` 精确去重；回查 `board.jsonl`——非结项进度帖放行接续但不关卡，`[done]` 帖 / `swarm{action:"kill"}` / 整组结项时用**真实板正文**收卡，并支持同一成员多波次 `@mention` 复醒。真实 `agy` 的 `sender` 是协调者会话 ID 也能正确归属。
- **不假空闲**：`swarm_wait` + `read_board` / `post_message` 同帧时不算「等待用户交互」；回合末未绑定的成员经转录补绑；空闲无回合时按 2s 节奏对账，连续两拍全员停转且无未读时把滞留成员 detach，避免永久挂账。
- **空闲取消**（`antigravityContinuation.ts` / `AntigravityAdapter.ts`）：`cancel()` 在 `turnActive === false` 但仍有 Swarm / 后台工作时，回滚账本、取消在途请求并保持 `alive/pending` 归零，且**不**把 `postCancel` 锁存到下一次提问。
- **转录监听**（`antigravitySubagentTranscript.ts` / `antigravityTranscriptWatch.ts`）：成员转录文件切换时偏移复位，`brain` 根锚定 + `O_NOFOLLOW` 拒绝父级符号链接逃逸；Swarm 工具在过程流里显示为 `Swarm: <title>` / `Read swarm board #N+` / `Post to swarm board` / `Wait on swarm board #N+`。

## 5. 双端 UI（`src/shared/swarmRail.ts` 为唯一真源）

- **共享纯逻辑**：`SwarmMemberView` / `SwarmSnapshot` / `SwarmBoardView` 类型、`swarmRailVisible`、`swarmRailSignature`（关闭签名）、`countSwarmWorkers`、`swarmRailSummary`（运行 / 已停止 / 已完成 / 进度）、`swarmMemberDisplayState` 与 i18n key、降级原因、`isSwarmSnapshot` / `isSwarmBoardView` 形态守卫；两端组件零重复判据。
- **桌面 `SwarmRail.tsx`**（`Composer` 的 `swarm` 槽位，顺序见 `rails.conformance`）：折叠态一行「Swarm · N 在跑 / K 已停止 / done/total 完成」（2026-11-27 起不携带「N 条消息」，无业务成员时落「待命」）；展开显示协作计划、成员（状态符号 + 角色徽标，守护成员标「守护」）、最近消息；成员 `⤢` 打开执行过程，底部「打开消息板」。
- **消息板大窗**：`SwarmBoardModalHost` 常驻 `Composer` 根部（把弹窗从可收起行条提起，行条 snooze/卸载不会硬切关闭），`DialogFrame` 承载、Markdown 渲染、`#seq` 排序、`omitted` 提示、刷新按钮；打开期间按 3s（仅可见标签页）刷新，看板不在可见条件时自动收起。
- **成员过程流**：复用 `ExecTranscriptModalHost`（`kind: 'swarm'`）——顶栏模型 / 状态徽标，顶部置顶该成员的任务书（`brief`），下方完整工具 / 思考 / 回复流，运行中轮询、`waiting → working` 复醒继续拉；`undo`、整组清空或成员移出时自动关闭。
- **手机 `SwarmPill.tsx` + `SwarmPillSheets`**：胶囊显示同一摘要，左滑 snooze（Toast 提示「有新进展会自动出现」）；消息板走 `Sheet`、成员过程走 `SubagentTranscriptSheet`，两者互斥、支持系统返回键；`SwarmPillSheetHost` 随会话切换清理，抽屉打开期间同样 3s 刷新；推送换代（`expectedPushGen`）与 `readAt` 单调校验防止旧快照倒灌。
- **snooze 语义**：关闭签名只含标题 / 结项 / 成员状态 / `headSeq` / `postCount` / 实时在跑数，不含 `readAt`——同一态势保持隐藏，成员增减、新帖上板或整组结项自动重现；`undo` / 引擎或槽位切换时清隐藏记忆。
- **降级诚实**：`malformed` / `unreadable` 显示对应提示而不是空看板；`killed` / `stopped` 成员即使 `swarmDone` 也不显示绿色「已完成」；中文界面不残留裸 `worker`（角色徽标「协调者 / 守护」）。

### 5.1 协作计划区排版：内部键不上屏 + 长键上限截断（2026-11-23）

- **现场与判据**：用户附手机端截图问「rail 的 plan 那块换行怎么乱了」——`Plan` 区每行左侧被撑成 `t-` / `platform-` / `engines` 三行并横向溢出窄列，三条线程占掉九行，把下方「成员」区提前顶进滚动限高（手机 `max-h-[min(46dvh,400px)]` / 桌面 `max-h-[440px]`）裁切。根因是**显示列按理想样本规划**（功能设计遗漏）：行渲染照测试夹具的 `threads[].id = 'T1'` 规划了「左 id 列 + 右标题」，给 `th.id` 写死 `w-7`（28px）/ `w-8`（32px）且未挂截断，而 `swarm_pane` 规范产出的是 `t-platform-engines` 一类 kebab slug，浏览器按连字符折行，`items-baseline` 又让后两行悬在标题下方。`th.id` 在双端零下游消费（成员名与消息板 `@` 走 roster `name`），原生看板（`hive.js`）也只渲染 `title` 与任务数、`id` 仅作折叠态内部键——渲染它等同于把内部键当人读列（叠加**定宽列 + 缺截断**的纯实现缺陷）。
- **改法（双端同构）**：`plan.threads` 行只留 `th.title` + 右侧任务数，`id` 退化为 React `key` 与 `data-swarm-plan-thread` 锚点；手机端标题/描述用 `min-w-0 flex-1 break-words`（窄屏自然换行），桌面端保持 `truncate` + `<Tip onlyOverflow={!th.goal}>`（有 `goal` 时 Tip 常显）。`plan.tasks` 回退分支（`threads` 为空时按成员名成列）保留人读的成员名，写死的 `w-7` / `w-8` 换成 `min-w-0 max-w-[120px]`（手机）/ `max-w-[150px]`（桌面）`shrink-0 truncate` + `data-swarm-plan-task`，桌面另补 `<Tip content={taskKey} onlyOverflow>`。
- **回归锚点**：`mobile/src/components/SwarmPill.test.tsx` / `src/renderer/src/components/SwarmRail.test.tsx` 夹具换真实长 slug（`t-platform-engines` / `opencode-agy-dsh-fixer`），断言行文本不含该 slug、标题与计数在位、`plan.tasks` 键名走 `truncate` 且不再带 `w-7` / `w-8`；契约 655。
- **验证**：定向 3 文件 / **34 例全绿**（`SwarmPill` 5 / `SwarmRail` 6 / `rails.conformance` 23）；4 个改动文件 `oxlint` 0 告警 0 错误、`ui-guard` U1–U9 全 OK、`npm run typecheck` 四段全绿。按契约 417 **未跑全量**；双端观感与真机会话**待用户实测**。

### 5.2 协作计划标题 / 说明分块 + `Run /swarm board` 提示来源（2026-11-25）

- **现场与判据**：用户附双端行条截图连问两件事 —— 「那句 `Run /swarm board` 提示是正文里的？」「行条里开始加粗的是大标题，后面 extract xxx 应该换行不该同行吧？」。后半句是**呈现层层级规范缺失**（设计遗漏收口，非纯代码 bug）：`swarm_pane` 规范里 `goal.title`（4–8 词）是标题、`goal.line`（≤12 词）是副标题，行条却把两者用 ` · ` 拼进同一个 `<div>` 的同一行，副标题与标题同权重，窄屏折行位置不可控。
- **`Run /swarm board` 提示来源（本回合只核实，未改代码）**：该句在模型回复正文里（`agent_message_chunk` 文本），不是宿主拼接 —— `agy` 的 `swarm{action:"add"|"status"}` 结果自带 `open_board` 字段（值即 `Run /swarm board (default shortcut alt+s) to open the live board.`），其协调者指令要求模型把该值**单独一行原文**附在回复末尾（`headless -p` 不产出该值、IDE 侧为 `sidecar://` 链接）。适配器与渲染层均未截除该句，保持上游原文。
- **改法（双端同构）**：去掉 ` · ` 分隔符，`goalTitle` / `goalLine` 各自成块级 `<div>`，容器挂 `data-swarm-plan-goal="1"` 锚点；桌面 `space-y-0.5 py-0.5`（`text-[11.5px] leading-[18px]`）配 `font-medium text-ink` 标题 + `text-ink-soft` 说明，手机 `space-y-0.5 pb-0.5`（`text-[11px] leading-5`）配 `font-medium` + `var(--ink)` 与 `var(--ink-soft)`；两处均补 `break-words` 吸收长英文标题。
- **回归锚点**：`src/renderer/src/components/SwarmRail.test.tsx` / `mobile/src/components/SwarmPill.test.tsx` 夹具补齐 `goalLine`，断言容器不含 `·`、子节点恰为两个 `DIV`（先加粗标题、后说明）；契约 668。
- **验证**：定向 3 文件 / **34 例全绿**（`SwarmRail` 6 / `SwarmPill` 5 / `rails.conformance` 23）；4 个改动文件 `oxlint` 0 告警 0 错误；`npm run typecheck` 四段 + 全链静态守卫全过；`scope:check` 通过。按契约 417 **未跑全量**；双端观感**待用户实测**。

### 5.3 标题栏去冗余：主体名收为 `Swarm` + 主行不再报消息数（2026-11-27）

- **现场与判据**：用户附手机端 Swarm 行条截图问「swarm rail 标题栏，把「协作」和几条消息去掉？」。属**呈现层信息密度设计遗漏**（收口，非纯代码 bug）：① 主体名写成「Swarm 协作」，而 `swarmEn` 本来就只写 `Swarm`，同一控件双语不同构；② 主行又把展开区「最近消息」已单独计数的 `postCount` 拼成「N 条消息」，随刷新频繁跳动的量挤占主行；③ 手机端标题徽标还挂着 `max-w-[38%]` 死比例上限，长标题只剩 38% 宽、被压成 `Complete ...`，右侧态势旁反留空档。
- **改法（双端同源）**：`src/shared/i18n/swarm.ts` —— `swarmRailTitle` 中英统一为 `Swarm`，删 `swarmRailPosts`（中英各一条）。`src/shared/swarmRail.ts` —— `SwarmRailSummaryItem` / `SwarmRailSummaryKey` 删 `posts` 分支，`swarmRailSummary()` 不再收 `postCount`，`running === 0` 时统一回落 `{ kind: 'ready' }`（「待命」/ `Idle`），即使消息板已有记录也不拿消息数充当态势。**`swarmRailVisible` / `swarmRailSignature` 的 `headSeq` / `postCount` 判据原样保留**：展示裁剪不影响 snooze 隐藏语义——新帖上板仍自动重现。`mobile/src/components/SwarmPill.tsx` —— 标题徽标 `min-w-0 max-w-[38%] truncate` → `min-w-0 truncate`（与同级 `TowerPill` 同口径，宽度只受行尾态势占宽约束）。桌面与手机组件本身零改动，跟随共享层自然收敛。
- **回归锚点**：`src/renderer/src/components/SwarmRail.test.tsx` / `mobile/src/components/SwarmPill.test.tsx` 断言标题恰为 `Swarm`（且不含「协作」）、`[data-swarm-rail-summary="1"]` 不含「条消息」、零业务成员但消息板有记录时恰为「待命」、手机徽标类名含 `min-w-0` + `truncate` 且不含 `max-w-[38%]`；契约 701。
- **验证**：定向 `npx vitest run` **8 文件 / 101 例全绿**（`swarmRail` 纯逻辑 / `SwarmRail` / `SwarmPill` / `i18nParity` / `i18nEnglishPurity` / `rails.conformance` / `RailAlignment` / `mobileGuard`）；契约 203 可失败性自检：临时回退标题文案、「待命」回落、徽标宽度上限三处实现 → 3 个测试文件共 **8 例精准转红**，恢复即绿；改动文件 `oxlint` 0 警告 0 错误；`npm run typecheck:node|web|tests` 通过（web 含全链静态守卫），`typecheck:mobile` 仅被并行会话在途的 Race 测试 `aborted` 类型报错阻断、本改动文件零错误。按契约 417 **未跑全量**；双端观感**待用户实测**。

### 5.4 标题徽标去盒：主行标题只留文字（2026-12-08）

- **现场与判据**：用户附双端行条截图问「swarm rail，任务标题不要加四周边框啊」，并在澄清里选定范围「双端」、残留口径「底色也去掉，只留内容（靠间距分组）」。属**呈现层 Box-in-Box 规范缺失**（设计遗漏收口，非纯代码 bug）：行条主行本身已是行壳（桌面 `RAIL_HEADER_ROW` / 手机 `RailHeaderRow` 都自带左右 12px 对称内边距与槽间 gap），标题徽标却又在行内套了一层「1px 描边 + `rounded-md` + 输入框底色 + `px-1.5`」的小方框 —— 既读成「可点的独立控件」，框内留白又从窄屏可用宽度里再切掉一截（长标题只能更早被截断）。
- **改法（双端同构）**：`mobile/src/components/SwarmPill.tsx` 徽标 span 只留 `min-w-0 truncate text-[10.5px] leading-[16px]` + `style={{ color: 'var(--ink-soft)' }}`（撤掉 `rounded-md` / `px-1.5` 与内联 `border: 1px solid var(--line)`）；`src/renderer/src/components/SwarmRail.tsx` 只留 `min-w-0 max-w-[220px] truncate self-center text-[10.5px] leading-[16px] text-ink-soft`（撤掉 `rounded-md border border-line bg-bg-input px-1.5`），`<Tip content={view.title} onlyOverflow>` 原样保留（截断后仍可悬停看全文）。间距改由行壳既有 gap 承担（手机 6px / 桌面 8px），不再靠徽标自身的 `px-1.5` 造间隔。
- **回归锚点**：`mobile/src/components/SwarmPill.test.tsx` / `src/renderer/src/components/SwarmRail.test.tsx` 在既有「标题恰为 `Swarm`」用例上补断言 —— 徽标 `className` 不含 `rounded` / `bg-`（桌面另断言不含 `border`）、手机端 `getAttribute('style')` 不含 `border`；契约 789。
- **验证**：定向 `npx vitest run mobile/src/components/SwarmPill.test.tsx src/renderer/src/components/SwarmRail.test.tsx` **2 文件 / 13 例全绿**；`tsc -p mobile/tsconfig.json` 与 `tsc -p tsconfig.web.json` exit 0。按契约 417 **未跑全量**；双端观感**待用户实测**。

## 6. 行为口诀

**「磁盘只读投影、宿主发事件；一个真源两端口径，专属成员去重但仍保活；结项看板不看单帖，多波次必须复位」**。

**「主行只报主体与态势 —— 展开区已经数过的量不再上主行；标题不吃死比例，富余宽度全给标题」**。

## 7. 验证

- 定向 `CS_SNAPSHOT=replay npx vitest run --maxWorkers=4 ...`：**68 文件 / 795 例全绿**（含 `swarmRail` / `backgroundTask` / `backgroundRailState` / `sessionRuntimeFold`、`swarmSnapshot`、`antigravity` 全目录（含 `antigravitySwarm.test.ts`）、`SessionManager.swarmSnapshot.test.ts`、`SessionManager.contract448/antigravity/antigravityHardening`、`engineEventOwnership`、Remote/RPC、`SwarmRail.test.tsx`、`SwarmPill.test.tsx`、`desktopEventProjector*`、`chatStore.subagent`、`i18nParity`、`rails/capability/lifecycle/invariantMonitor/publicPipeline.antigravity/engineCompatibility*` 与 `antigravity.replay` / `productionComposition.smoke` / `engineParity` / `streamKernel` / `transcriptCrossEnd.parity` / `rpcClientMock.parity` / `crossEndApplication.contract` / `mobileGuard`）。
- `node scripts/test-platform.mjs`：**44 文件 / 817 通过 | 1 跳过（818）**。
- `npm run typecheck` 四段 + 全链静态守卫通过：`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard`（`SessionManager.ts` 仍 199928/200000 字节、`AntigravityAdapter.ts` 394/400 分支，均未涨越限）/ `agents-md` / `notes-guard` / `check-deps` / `engine-literals` / `contract-verify` / `test-policy-guard` / `xagent-boundary-guard` / `rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `pricing-check`。
- `engine:compat:guard`（470 文件 `added=0`）、`engine:lifecycle:guard`、`engine:contract-binding`、`verify:artifacts`、`conformance-provenance`、`engine-coverage-truth`、`engine-scenario-coverage --check --fail-on-drift`、`engine-onboard-inventory` 全部通过。
- 目标 66 个改动 `.ts/.tsx` 跑 `npx oxlint --deny no-unused-vars --deny typescript/no-floating-promises`：**0 警告 0 错误**；生产代码与新测试红线扫描（`as any` / `as unknown as` / `@ts-ignore` / `@ts-expect-error` / `console.*`）**0 命中**。
- 按契约 417 **未跑全量** `test:full`。

## 8. 关键文件

| 层 | 文件 | 职责 |
|---|---|---|
| 共享真源 | `src/shared/swarmRail.ts` | 类型、可见性 / 关闭签名 / 汇总 / 成员状态映射 / 形态守卫 |
| 共享投影 | `src/shared/backgroundTask.ts`、`src/shared/backgroundRailState.ts`、`src/shared/sessionRuntimeFold.ts`、`src/shared/sessionRuntimeSelect.ts`、`src/shared/engineEventOwnership.ts`、`src/shared/types.ts`、`src/shared/remote.ts`、`src/shared/ipc.ts` | 专属成员去重与在跑计数、运行时折叠与透出、`swarm.snapshot` host 归属、IPC/RPC 类型 |
| 只读读取 | `src/main/swarm/swarmPath.ts`、`src/main/swarm/swarmSnapshot.ts` | 锚定与有界只读、快照 / 消息板解析、任务书提取 |
| 会话协调 | `src/main/engine/session/sessionSwarmCoordinator.ts`、`SessionManager.ts`、`sessionRuntimeLifecycle.ts`、`sessionLifecycleOpsCoordinator.ts`、`sessionSwitchCoordinator.ts`、`sessionEventRouter.ts`、`sessionPersistenceHelpers.ts` | 单飞重读 / 代次守卫 / 保活护栏 / 挂起与换号刷新 / 成员转录 |
| 适配器 | `src/main/engine/antigravity/antigravityAcp.ts`、`antigravityToolPatch.ts`、`antigravityToolViews.ts`、`antigravityWireDecoder.ts`、`antigravitySubagentLifecycle.ts`、`antigravitySubagentController.ts`、`antigravitySubagentTranscript.ts`、`antigravityTranscriptWatch.ts`、`antigravityContinuation.ts`、`AntigravityAdapter.ts`、`dialect.ts` | 成员识别 / 账本保活 / 唤醒去重 / 空闲对账 / 过程流 / 工具语义标题 |
| 桌面端 | `src/renderer/src/components/SwarmRail.tsx`、`Composer.tsx`、`ExecTranscriptModalHost.tsx`、`store/chatStore*.ts`、`store/desktopEventProjector.ts`、`store/execTranscriptStore.ts`、`i18n/domains/antigravity.ts` | 行条 / 消息板大窗 / 成员过程流 / snooze / 轮询 |
| 手机端 | `mobile/src/components/SwarmPill.tsx`、`pages/SessionPage.tsx`、`store/remoteStore.ts`、`rpc/protocol.ts`、`rpc/client.ts`、i18n | 胶囊 / 抽屉 / 左滑 snooze / 推送护栏 |
| 门禁 | `test/conformance/rails.conformance.test.ts`、`src/renderer/src/test-utils/railAlignment.ts`、`scripts/ui-guard.mjs` | 双端行条顺序 / 同轴 / 图标纯净化 / EyeOff 唯一 |

## 9. 待用户实测

1. **复现截图会话（冷读）**：桌面端与手机端打开同一条跑过 `/swarm` 的会话。
   - 期望：输入框上方自动出现「Swarm · <标题>」行条（无需再输入 `/swarm board`）；右侧只报运行 / 已停止 / 完成进度（或「待命」），不再出现「N 条消息」；已退出的遗留 `working` 成员显示「已停止」而非「运行中」。
2. **原地展开 + 消息板 + 成员过程下钻**：点行条展开 → 点成员 `⤢` → 点「打开消息板」。
   - 期望：展开区显示协作计划 / 成员（守护标注）/ 最近消息；`⤢` 弹出成员执行过程并以任务书置顶；消息板大窗按 `#seq` 渲染完整 Markdown，支持刷新，`undo` 或成员移出时自动关闭。
3. **新发起 `/swarm` 实时协作与保活**：发送 `/swarm <多模块任务>`，让 Coordinator 进入 `swarm_wait` 等待超过 10 分钟。
   - 期望：成员卡实时滚动进展行，通用后台行条不重复报数；等待期间引擎不被空闲回收杀掉、消息板计数随落盘实时推进；成员卡与行条状态不长期停在旧快照。
4. **snooze 与重现**：桌面点眼睛隐藏 / 手机左滑隐藏。
   - 期望：同一态势保持隐藏（手动刷新不顶回），有新帖上板或成员状态跃迁时自动重现。
5. **多波次续派**：第一波全员 `[done]` 后再复派同一成员。
   - 期望：第一波结项态被复位，进度回到进行中；第二波全员结束才出现绿色「已完成」。
6. **协作计划标题与说明分块**：打开含 `plan.json`（`goal.title` + `goal.line`）的会话 → 展开行条看「协作计划」顶部。
   - 期望：标题加粗独立成行，说明文字从其下一行起排布，同一行内不再出现 ` · ` 分隔符。
7. **行条标题徽标（去盒）**：打开跑过 `/swarm` 且含 `plan.json` 的会话，看输入框上方行条主行。
   - 期望：「Swarm」右侧的标题只剩文字（次级墨色、长标题末尾省略），四周没有描边 / 圆角 / 底色；桌面悬停仍可看全文，与行尾态势之间的间距自然（不靠徽标自身内边距造空隙）。
