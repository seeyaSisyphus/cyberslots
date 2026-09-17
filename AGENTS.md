# AGENTS.md

CyberSlots（赛博老虎机）— Electron 多引擎 AI 赛马桌面客户端（codex / kimi / opencode / omp）。
主进程 `src/main`，渲染层 `src/renderer/src`（React + Tailwind + zustand），共享类型 `src/shared`。
`src/main/browser/` 是 browser use 工具服务层（受管 Chrome + playwright-core CDP + MCP server 喂给各引擎，`settings.browserUse` 全局开关默认关；工具含 navigate/click/type/scroll/eval + snapshot/find/fill_form，uid 回指，read/navigate/write 分级审批；token 工程：extract_content/get_console/get_network 超 60k 字符落盘 `userData/browser-payloads/<sessionId>/` 返路径+头部摘录、写动作后 ≤600ms DOM 静默 settle、snapshot 采集失败降级链=10s 超时→stale 缓存快照→结构态探针、find 输出带祖先路径行；内置浏览器面板不可见时静默改用 agent 后台 tab 运行，彻底废弃强弹面板 IPC 通道（不抢焦点不打扰用户），通过 CDP 注入 1280×800 虚拟桌面视口（DPR=1）保响应式与几何布局，无 rAF 环境自动 force 直投防挂死，后台运行明确降级截图并引导文本工具，观测旁路只复用已有后台页；数据访问审批（inspect 档）分级闸口：get_network(includeBody=true) 恒审批不吃 auto/yolo 全局免审批，但提供「本会话允许」（allow_session）按 inspect:get_network_body:host 单独精准归键授权，与网络摘要档及其他 inspect 互不连带；get_storage(values=true) 与密码/支付敏感输入作为安全底线保持 forcedApproval 逐次强制审批，绝不提供记忆）。`src/main/computer/` 是 computer use 工具服务层（C# UIA 侧车 `resources/computer-sidecar/DesktopSidecar.cs`（dist 打包期 `scripts/build-sidecar.mjs` 预编译随包分发——版本资源/asInvoker 清单/图标嵌入 + 全用户同哈希，降低杀软误报并支持厂商误报提交；运行时校验 `sidecar.dist.json` 源码 sha1，匹配直接拷贝、不匹配回退 csc.exe 运行时编译）+ SendInput 输入注入 + desktopCapturer 截屏，`settings.computerUse` 全局开关默认关，Windows-only；锁屏下 write 工具拒绝；screenshot 主屏取帧前先测锁屏直接硬拒（锁屏安全桌面必返空帧；窗口截图放行）、空帧 250ms 重试一次吸收驱动瞬态抖动；截图超 600k 预算先降 q60 再降 1024px 两档重编防白丢；侧车连续 3 次超时看门狗树杀自愈；推流日志节流（首条 warn + 恢复 info）；playbook 为 tree-first：写动作结果自带 screenDiff `[verify]` 像素 diff verdict，截图是按需兜底而非每步验证；前台坐标默认 screen 桌面物理像素（tree bbox 直接可用），用最近截图像素需显式 `space:"shot"`）。write 占用随回合结束释放（releaseOwnerForSession，SessionManager turn.ended 接线）；渲染层在占用期禁用图片灯箱点击放大作防自扰保护。（原 FocusGuard 主窗鼠标穿透机制已按用户决策整体移除，勿恢复。）敏感目录权限控制表：`settings.fsGuard` 规则 + `src/shared/fsGuard.ts` 纯函数匹配器，面板写文件（fsService.writeFileChecked）已接入闸口；工作区文件操作（fsService.copyEntry）遵循操作系统心智：复制冲突生成「name - 副本 (n).ext」自增防覆，移动（moveEntry）冲突阻断；删除（deleteEntry）与重命名（renameEntry）底层遇到 EBUSY/EPERM/EACCES 必须友好化为占用与权限提示；渲染层删除确认模态窗必须接入异步生命周期与 BrandSpinner 在途防重，删除失败弹窗不得自动关闭且就地展示错误卡片，严禁静默吞噬未捕获 Promise。新建条目（fsService.createEntry）严格受 assertInside 边界与 fsGuard 敏感闸口管控，flag:'wx' 独占创建同名防覆，目录不递归建树；文件树新建（FileTree）优先继承当前选区或所选节点父级路径，右键呼出菜单保持该行选中高亮。`src/main/notify/` 是系统通知层：`src/main/notify/ToastRegistrar.ts` 每次启动幂等注册带 AUMID 的开始菜单快捷方式（C# 侧车 `resources/notify-sidecar/ToastRegistrar.cs`，csc.exe 首发编译，同 computer-sidecar 模式）——早期 OS toast 方案遗留，当前通知走自绘悬浮窗不经 OS toast，该注册保留无害。`src/main/notify/NotificationCenter.ts` 是应用内通知中心单例（永不丢兜底通道）：taskComplete/question/error/goal/cron 事件无论如何都落库 `userData/notifications.json`（上限 200 条）+ 全量推送渲染层（`IPC.notificationCenterPush`），未读角标经铃铛查看（`src/renderer/src/components/NotificationCenterButton.tsx`）；失焦时弹自绘品牌悬浮窗（`NotifyPopupWindow` + `resources/notify-popup/`，非 OS toast；`focusedAtCreate` 控制——聚焦期由渲染层 `NotificationBanner.tsx` 浮出气泡）。悬浮窗整卡可点、悬停暂停自动消失（页面侧 4.5s、鼠标移出 1.5s 后关；主进程 30s 定时仅作页面卡死兜底）；点击经 `session:activate` 定位会话（主窗引用由 `initNotificationCenter(settings, () => mainWindow)` 注入，不靠 getAllWindows 顺序猜；渲染层 `activateSessionFromNotification` 关全部覆盖层与模态、`restoreRace:false` 不恢复停驻的赛马页、赛马角色会话快照缺失时兜底进会话本体）。侧栏定位信号 `chatStore.sidebarReveal`（`requestSidebarReveal` 触发，nonce 驱动）：退出搜索面板、展开目标所在顶层分组/嵌套分支祖先、「显示更多」分页放大、滚动到该行；sidechat 分支与赛马角色会话不入侧栏跳过，被筛选器滤掉的静默放弃。当前由通知定位与总控台打开对话（卡片点击/Enter/cron 最近会话钮）消费；`selectSession` 本体不内嵌，新导航入口需显式调用。统一出口 `src/main/notify.ts` 的 `notifyWithSession(opts)` 带 `kind`，先落库再判失焦弹悬浮窗；定时任务失败通知带执行会话 sessionId（还没建出会话就失败的除外）；定时任务直发新建会话必须复用 autoTitleFirstPrompt 自动生成标题，杜绝会话残留「新会话」默认哨兵标题。通知中心为唯一权威源（SSOT），源头消费即已读（进会话查看 markReadForSession、审批完成 markReadForRequest（requestId 精确消除）、归档/删除同步清理）；手机端系统通知栏（OS Web Push）与应用内权威状态自动对账销毁（pushDismiss.ts）。
`src/main/extension/` 是统一扩展管理子系统（skill / MCP）：注册表存 settings.json（`settings.mcpServers / skills` + `mcpManager / skillManager` flag，SSOT；`src/shared/extensionRegistry.ts` 运行时校验，非法条目丢弃计数不阻塞启动）；MCP 按会话投影（`mcpProjection.ts`：codex `-c mcp_servers.*` 走 smol-toml 序列化、长度上限显式报错 / kimi ACP / claude 合并 JSON 临时文件，同名 server 加 `origin__` 命名空间前缀；永不改写引擎 live 配置，opencode/antigravity/kimi-KAP 降级不报错）；codex 另有 Deferred 暴露补丁：确有 MCP 注入时 `src/main/engine/codex/directExposureCatalog.ts` 把用户 model_catalog_json 全部模型 supports_search_tool 显式置 false 写副本到 userData，`-c model_catalog_json=` 覆盖注入（codex 0.146+ 的 tool_search 延迟发现 + namespace 调用约定与三方代理/模型不兼容，Direct 前置暴露绕开）；引擎侧无「协议路由」：codex / kimi 恒定直连用户 `~/.codex` / `~/.kimi-code` 配置（无内置 ai-server 代理、无路由镜像 home、无 model_provider 覆盖），本程序只做进程级 `-c` 参数注入（MCP / developer_instructions / catalog 补丁）；托管 skill 在 `userData/skills/<name>/`，`skillProjector.ts` 单点投影引擎目录（symlink 优先 copy 回退、只增不覆盖、origin 自证 + projections 清单清理、copy 漂移检测一键重投影；omp 目标待实测暂不开放）。日志 scope `extension` / `extension.mcp`，只记 id/计数/耗时/成败摘要。设置页 UI：`src/renderer/src/components/SettingsExtensions.tsx`。
视觉 MCP（Vision Bridge，`src/main/vision/` + `src/main/engine/visionBridge.ts` + `src/main/engine/historySeed.ts`，设置 `settings.vision`，文档 `docs/vision-mcp.md`）：给纯文本模型补眼睛 —— 命中「引擎+模型名单」的新消息图片自动转写为文本注入（prompt/steer/command/skill 共用）；引擎切换/fork/回退的种子序列化（historySeed.ts，可单测）与模型切换/续接场景批量转写**历史**图片描述（转写成功登记 textedImages 防重复，VisionService 按 path+size+mtime 指纹缓存防重复 API 消耗）；转写失败在历史重建场景永远降级不阻塞；发送等待上限（`effectiveVisionDeadlineMs = max(deadlineMs, 2×timeoutMs)`，默认 90s）超限按 `degradeOnDeadline` 降级 = **移除图片 + 正文附注**（绝不把原图塞给命中名单的纯文本模型，block 策略阻止发送），转写进度经 `vision.progress` 事件 + 降级/失败 system 公告对用户可见（`SessionManager.announceVisionOutcome`）；主进程来源 prompt（cron/赛马/回退重放）经 `session.dispatching` 事件挂载「执行中」状态（渲染层 `chatStore.dispatching`，与 sending 同语义不同来源，busy 判定全量接入；投递期刻意不给中止钮）。精确属性走「感知/测量分离」：`sample_color`（color.ts，读原始字节像素级取色、零 API 零幻觉）、`measure`（measure.ts，视觉模型出 bbox JSON → 主进程算距离/对齐/尺寸，`origin=screen` 供 computer click 联动）、`compare`（多图同请求对比）+ 问题感知转写（visionQuery.ts 检测颜色/距离/对齐/布局关键词改写转写指令，`settings.vision.queryConditioned` 默认开；注入用户问题时前置转写器角色声明并紧跟负向约束禁止作答，防止视觉模型越界解答）——颜色像素级精确、距离/对齐 bbox 级近似，视觉模型不给 bbox 时降级纯描述绝不猜。模型名单从各引擎 catalog 目录精确勾选（matchVisionModel 大小写不敏感全等匹配，不兼容旧通配符防子串误串，就绪后清扫失效条目；弹层下方空间不足 240px 自动向上翻转展开且 maxHeight 动态夹紧防视口截断）；claude 别名槽位与第三方网关实际模型映射收敛至单一真源 `readClaudeAliasModelMap`（实际下发 ID `actualModels` 供快照展示与勾选，`SessionManager.visionModelId` 运行时同源精确匹配，否则别名永远命中不了纯文本 deepseek）。
影子 git（变更回退底座，`src/main/engine/shadowGit.ts` + `changeTracker.ts`）：影子仓库按 sha1(cwd) 组织、同 root 多会话共享；`SessionManager.delete` 在最后一个同 cwd 会话删除时整仓销毁（destroyRoot，归档会话仍占引用）；启动后 20s 延迟维护（`SessionManager.shadowMaintenance` 单飞，startup/clean/gc 三模式）= 孤儿仓库 + 陈旧 tmp_pack 残骸清扫（sweepShadow）+ 到期（7 天，`shadow-git/maintenance.json` 节流）安全 gc。**gc 红线：必须先把台账引用的 tree hash 落成 `refs/shadow/<hash>` 再 `gc --prune=now`**——快照对象对 git 本不可达，裸 prune 会把活会话的回退能力一起删掉（refs 每次全量重建为当前台账投影，已删会话旧快照随之清除；index 引用的当前工作树对象天然存活）。设置-存储页「存储占用」卡（`src/main/storage/storageUsage.ts` 分类字节统计带缓存 + `storage:usage-get / storage:shadow-clean / storage:shadow-gc` IPC）展示各类别磁盘占用 + 手动清理/压缩入口。容量闸门（防整盘 cwd 塞爆系统盘，阈值 `settings.shadowGit`）：cwd 为盘根（`E:\` / UNC 根）或工作树超阈值（默认 20 万文件 / 4GB，BFS 扫描跳过 exclude/.git/symlink、30s 超时保守拒）时影子 git 整体拒用并销毁遗留影子仓库释放磁盘；userData 盘空闲 <1.5GB 跳过快照（不判拒）；单库 >2GB 转拒绝态（保库，可存储页 gc）；拒绝态进程内缓存，判拒经 `ShadowGit.onRefused` → `SessionManager.announceShadowRefused` 按 root+会话去重落会话系统公告（任务照跑、该会话无回退保险）。数据目录切换（`src/main/config/dataDir.ts` 指针文件机制）支持迁移：选目录后弹确认框可选「迁移数据并重启」（`migrateDataDir` 全量复制 userData、`MIGRATE_SKIP` 跳过 Chromium 缓存/锁文件等纯易失顶级条目、`preserveTimestamps` 保 vision 指纹缓存、current↔target 嵌套拒绝、复制完成才写指针、旧目录保留不删；`data-dir:inspect / data-dir:migrate / app:relaunch` IPC）或「仅切换」写指针；迁移进度经 `data-dir:migrate-progress` 节流推送（cp filter 逐条计数 + 条目边界），中断安全 = 指针复制完成后才写，断在半途重试同名覆盖收敛。验证探针 `scripts/probe-shadow-maint.mjs`（esbuild + stub 跑真实代码）。
会话级 Git Worktree 隔离开发规范（WorktreeService.ts）：隔离检出目录必须落盘在 userData/worktrees/<repoHash>/<branch>/（源码仓库之外，绝不污染用户主工作树）；主仓工作树零接触原则 —— 在任务独立 worktree 内 merge 基分支（冲突留在隔离区），源侧基分支只做纯原子 fast-forward（基分支有检出 ff-only，无检出 update-ref CAS 防竞态）；所有只读 git 命令一律携带环境变量 GIT_OPTIONAL_LOCKS=0，杜绝与引擎并发 commit 争抢 .git/index.lock；远程与移动端合流规范：合流全链路动作（precheck/apply/abort/finalize）必须全量复用 SessionManager 既有编排（忙闸 4009、末引用卡口与回源热重启零分叉继承），AI 派发提示词（mergeDispatch）必须由主进程统一读取 settings 模板与语言拼装后走会话通道投递，移动端严禁硬编码或拷贝提示词模板，杜绝跨端模板漂移。回源/迁移热重启对 cwd 绑死会话存储的引擎（dsh 服务端 id↔cwd 焊死、omp/opencode 按 cwd 分目录存会话，名单 `src/main/engine/sessionCwdBinding.ts` 的 `CWD_BOUND_SESSION_ENGINES`；kimi/codex/claude 全局 id 恢复不受影响，勿加进名单）跳过必败的 resume：`meta.engineSessionCwd` 锚点与 cwd 失配即直接新建引擎会话，历史经 contextSeed 降级重播（note-only 种子前置全量历史、已是全量不重复灌），dsh 侧 session/conflict 另由 DshAdapter 换全新 UUID 重建兜底（服务端无释放端点）。合流脏阻断 AI 提交派发（mergeDispatch）必须在提示词中严格注入「只提交不修改任何代码/配置/注释、禁止格式化或 lint --fix」红线，发现问题只在回复中说明、严禁顺手修改；合流条在会话 busy 时仅切换 BrandSpinner 动效，文案恒定保持真实合流状态，严禁以「AI 正在处理」覆盖合流语义；工作区管理界面中隔离检出路径一律通过源映射还原为源仓库项目名展示，严禁向用户暴露无意义的临时检出分支目录名；隔离会话动态加目录演进为命名工作区（`settings.workspaces`）时，指纹查找与实体持久化前必须先通过 `mapWorktreeToRoot` 将检出路径反映射回用户侧源目录，启动期自动清扫（`sweepWorktreeWorkspaceEntities`）含 `userData/worktrees/` 的残留脏实体，严禁将临时检出路径或分支名落盘为命名工作区实体。删除检出或任何目录树前必须先摘除其中的 junction/symlink（只解链、绝不触碰链接目标，见 `stripLinks`）——Windows 上 `git worktree remove --force` 会穿透 junction 删除目标内容（本机实测；Node `fs.rm`、pwsh `Remove-Item`、Git Bash `rm -rf` 均不穿透），曾因检出内 `node_modules` junction 指主仓导致合流清理连环清空主仓依赖。隔离检出创建/重建（create/ensureAlive/forkFrom）自动建共享依赖软链（`src/main/worktree/sharedDeps.ts`）：检出内各 package 根（浅扫 ≤3 层）的 `node_modules` 在两侧 `package-lock.json`（任一侧缺则退比 `package.json`）逐字节一致时 junction 到源仓对应目录，检出开箱即可跑 typecheck/vitest；漂移（检出基于旧提交或分支改过依赖）/目标已存在/源仓无依赖一律跳过不阻断（漂移经创建/fork 警告透出），建链幂等只增不覆盖、失败只记日志。**红线：严禁经此 junction 执行 `npm install/ci/prune`**——junction 透明可写会穿透写源仓依赖造成静默漂移，任务需改依赖时必须先摘链再真实安装。会话分叉与换引擎独立检出历史种子路径重写契约：切换引擎（`forkToEngine`）同 fork 一律通过 `forkFrom` 派生全新独立检出与分支（携带未提交改动）；历史种子（`contextSeed`）必须按 `pathMap` 映射将父会话历史文本与工具调用中的旧工作区绝对路径全面转写为新工作区路径，并注入当前生效检出目录声明，严禁原样透传父会话绝对路径导致新引擎沿历史旧路径越界写回旧检出引发新检出虚假无变更。隔离检出写操作占用闸与跨会话互斥契约：`SessionManager.runWorktreeOp` 统一接管 quickCommit/mergeApply/mergeAbort/mergeFinalize/migrate 等隔离区写操作，执行期将会话加入 `worktreeOpsBusy` 并广播 `session.dispatching`（active: true）拦截 prompt/steer，cron 视忙改排队；同会话重入与共享同一检出的多会话并发写操作强阻断，杜绝 AI 在检出写文件撞上 cleanup 强删；`mergeCleanupEntry` 物理删除前增加 `git status --porcelain` 校验，在 finalize 到 cleanup 之间被塞入未提交改动时放弃删除并返回 `'kept'`，任务分支与物理检出完整保留并在公告点名，杜绝未提交代码丢失；主进程在隔离区写操作直写系统公告（`appendSystemNote`）后必须通过 `session.noteAppended` 事件即时同步渲染层内存，`chatStore` 折叠该事件按 id 去重追加进消息流且不重复触发落盘，杜绝桌面端打开中会话持旧内存副本在后续防抖落盘时将磁盘新公告抹除覆盖；未提交改动携带（carryChanges）补丁保真契约（强制）：Worktree 检出间迁移未提交改动（carryOne）生成 unified diff 补丁必须使用原样输出执行器（`gitExact`，`maxBuffer` 提升至 256MB），严禁对 diff 内容执行 `.trim()`——unified diff 规范下空上下文行（首字符空格或空行）及末尾换行是 hunk 行数声明（`在 -a,b +c,d 在`）的有机组成部分，`trim()` 截断末尾空行会导致 `git apply` 报 `corrupt patch` 进而引发 `WORKTREE_MIGRATE_FAILED` 迁移回滚。
会话级状态与待办回填规范：引擎恢复会话时的后台全量拉账（如 opencode resume 的 `GET /session/:id/todo`）属于会话级状态同步，严禁作为无回合或哨兵回合号（`turnId=0`）落成普通对话卡片（会导致恢复会话后在最后一回合统计行后追加陈旧内联卡）；必须携带 `sessionLevel: true` 标记，由渲染层 `buildStream` 彻底过滤对话流渲染，仅作为输入框上方 `PlanWidget` 或外部指示器的权威数据源；`chatStore` 归约时重挂数组尾部确保尾扫取到最新快照。
思考过程折叠展开契约：桌面端流式思考过程（独立 `ThinkingBlock` 与工具活动窗 `ActivityWindow` 内思考行）默认自动展开正文并自动贴底跟随，流式结束后平滑自动收起为 `Thought for Ns` 紧凑态；用户手动点按展开/收起具有最高优先级（覆盖自动状态机）；移动端因弱网流量与窄屏视口约束，流式期间保持单行状态条折叠（脑子图标 + 中性墨流光），支持用户按需手动展开；父级工具组（`ToolGroup` / `ActivityGroup`）跨 `active` 边界受控持有思考展开与摘要开合状态，防止活动窗与完成态摘要切换时因子树卸载重挂载导致用户展开丢失，组收拢为摘要时若用户正展开思考正文则同帧自动展开摘要外层确保连续可见；思考开合状态按 id 独立映射持有（`thinkOverrides: Record<string, boolean>`），支持多条历史思考及流式与历史思考同时独立并存展开，严禁手风琴式单选互斥顶折叠。移动端思考卡的收尾不得只依赖落盘快照（节流 refetch，最长滞后数秒）：实时正文一旦超出快照覆盖范围，即按桌面 `foldMessage` 同契约同帧收尾为 `Thought for Xs`（`mergeStreamEcho` 的 `endStaleThinking`，观测层 `LiveTicker` 同口径），严禁正文已开写而思考行仍挂 Thinking 流光。
多引擎切换与用量归属契约：会话支持跨引擎切换与分叉，用量行（`UsageRow`）与统计聚合必须基于回合实际发生时的引擎快照（`turn_end.engine`）逐行归属，严禁按会话当前引擎（`meta.engine`）对历史回合整会话粗暴过滤，防止早期消耗在原引擎标签下丢失或被新引擎冒领。
引擎协议假正常收尾改判与自动重试契约：上游引擎在模型生成失败（如畸形工具调用 `MALFORMED_FUNCTION_CALL`/`UNEXPECTED_TOOL_CALL`）时若作为普通文本流回且以 `end_turn` 正常收尾，适配层严禁盲目放行，必须通过文本缓冲区尾部特征后置改判为 `error` 结束态并派发 `provider` 错误（保留引擎上下文不发 `session.contextLost`）；`turnRetry` 必须将其纳为瞬时重试类，触发自动继续重试链，杜绝无人值守自动化任务静默停摆。
LLM 输出流速率（t/s）与耗时口径契约：模型生成速率（单回合 t/s 与会话聚合 tok/s）必须严格以 LLM 实际吐字流式耗时（outputDurationMs，首 token 至末 token 纯输出区间累加，由 TurnOutputDurationTracker 跨工具循环多段求和）为分母，严禁将首 token 延迟（TTFT）、网络接口建立、工具执行与审批等待等回合整墙钟混入计算导致流速严重拉低失真；无该值时方可按 apiDurationMs ?? durationMs 逐级向后兼容回退。
引擎进程销毁与热重启串行等死透契约：`adapter.dispose()` 杀子进程（Windows `taskkill` / POSIX 信号）属于异步派单，热重启（合流回源/工作区变更/迁移）紧跟重 spawn；若旧进程尚未退出，残留状态锁（如 codex sqlite state 锁）会导致新进程启动即崩（`code=1`）；`dispose` 必须通过 `awaitEngineTreeExit(child)` 串行等待子进程真正退出（超时兜底放行），严禁裸发信号立即返回。
赛马角色消耗归并宿主对话契约：赛马角色会话不入侧栏，其消耗在展示层作为宿主对话的一部分归并（`SessionUsageCost.race` 拆分：`{ sessions, calls, input, output, cached, costUsd }`），面板总额与模型分布含赛马且拆行展示「其中赛马」；主进程归并走只读投影（零转写、零复制 turn_end 行到宿主消息文件，确保全局统计与台账独立聚合零双计），角色会话自身（`meta.raceId`）不可递归归并，已删角色会话跳过；SessionManager 通过依赖注入 `RaceRoleSessionsResolver` 回调解耦 RaceManager 避免模块循环引用。
后台挂起账本终结减记与绝对超时契约：引擎后台任务挂起账本（如 CodexAdapter `bgAlive` 与 `backgroundActiveAgents`、OmpAdapter `bgJobs` 与 `sniffBackgroundSettle`）在启动嗅探后，必须在观测到子代理终态（completed/interrupted/turn_completed）或同回合 hub wait/jobs/cancel 终态快照时即刻精准减记，严禁仅依赖起跑清零或注入接续回合导致父回合内消费完成时发生假阳性无限挂起死锁（omp 模型同回合轮询消费会触发 acknowledgeDeliveries 抑制注入，必须依赖回执终态嗅探在途结清）；omp 另有收账路径④ 带内收账/守卫（`settleInBandBackground` + `sniffBackgroundDispatch` 守卫，2026-09-13 bash 作业前台返回致台账挂 1 整夜、等待队列死锁实证）：作业自动后台化后结果随原工具调用前台返回时（宿主卡终态且无 `Backgrounded as job` 回执标记）即时结清、并拒绝登记迟到的 running 残帧回执，task 型「派发即完成」回执卡同形态不收，全程只向「少计」方向容错（omp 修复回执语义后守卫自然失效，绝不向多计卡死方向错）；⑤ 生命周期上界兜底（2026-09-17 实证：omp 18.1.18 服务端不转发引擎自发接续回合、异步结果注入无 wire 事件，台账曾挂死显「后台任务运行中」假态）——按派发回执 `details.timeoutSeconds` 记作业硬上界（未声明者 15 分钟绝对上限）+15s 宽限到点自动收账，只向「少计」方向容错；`session/prompt` 被 `-32003 session_busy` 拒绝（引擎自发接续回合占用、消息尚未送达）必须退避原样重投，严禁判错丢用户消息；编排层（RaceManager `awaitingBgDrain`）后台挂起等待必须挂载绝对超时定时器（15 分钟），超时强制按已有产物交卷兜底防死锁；进程重启时判定初审在飞（`preJudgeInflight`）必须作为中断恢复以重启评审链。
用量与费用估算展示币种全局消费契约：全应用所有费用估算展示卡片与文本（含桌面端与移动端赛马统计卡 `RaceStatsCard`、会话顶栏 `SessionUsageChip`/`SessionUsageSheet`、用量看板等）严禁硬编码 `$` 美元符号或依赖缺省 usd 参数；必须统一消费 `settings.displayCurrency`（'usd' | 'cny'）与 `settings.cnyRate` 汇率折算，保证用户设置 CNY 时全链路展示人民币（`¥`）金额与 `<¥0.07` 极小额阈值。
权限弹窗异步辅助解读与零延迟出弹契约：安全审批弹窗（`ApprovalCard`）必须优先保证零延迟弹出展示原始代码/命令，严禁等待 AI 分析前置阻断弹窗渲染；辅助模型意图分析必须在后台异步发起，结合 `BrandSpinner` 脉冲与双层中性墨流光（`.activity-text`）指示分析进度、分析完成后就地平滑展开审计卡片，并在前端模块级内存缓存分析结果防止翻页与恢复时重复调用；未配置辅助模型或分析失败必须静默降级，绝不影响常规手动审批。
引擎上下文压缩后用量水位即时回填契约：引擎在 slash 命令路径（如 omp /compact）执行压缩后若不经协议层自推 usage_update，适配器必须在 compact 回合收尾前从命令回执文本解析压缩后 token 水位，主动回填 lastUsage 并即刻派发 usage.update 事件，严禁推迟至下个回合刷新导致 ContextRing 界面滞后或假满窗。
引擎上下文压缩结果展示与对称百分比契约（强制）：全引擎上下文压缩完成提示（omp / Codex / Claude / Kimi KAP）统一采用「前后成对绑定百分比 + 释放量」（`已压缩上下文：before (beforePct) → after (afterPct) · 释放 saved`，英文 `Context compacted: ...`）格式，严禁将单一百分比置于文末或紧贴 saved 产生释放率歧义，严禁透传未格式化的生硬英文串；持有 contextWindow 时展示对称百分比（极小值 `<0.1%` 防虚假 `0.0%`），缺失窗口时优雅降级为纯 Token 回退展示。
会话展示时间与家族排序键解耦契约：会话 `updatedAt` 恒定表达其自身真实的最后修改时间，严禁为了列表或侧栏排序沿 `parentId` 祖先链物理改写父级或祖先的 `updatedAt`（杜绝旧版 `bumpChain` 导致已完成的父会话在看板/列表中被冲刷为“刚刚”）；分支活动引发的整树上浮必须通过纯函数 `computeFamilyTimestamps`（`@shared/sessionFamily`）在排序期推导家族时间戳作为排序键，展示时间与排序键严格解耦；**家族宇宙必须取全量会话**（含 sidechat / 赛马角色 / 已归档 / 被筛选隐藏者），侧栏与看板会在排序前滤掉这些成员——用展示子集当宇宙会让不可见子孙的活动顶不起父行；归档页保持用户显式排序选择器口径，不套家族冒泡。**家族聚合仅限排序期时间推导（强制）**：对话集唯一的数据协同是排序时的家族时间戳——各端在排序期用 `computeFamilyTimestamps`（`@shared/sessionFamily`）内存实时推导（移动端在自有会话子集上计算），计算的排序键为内存衍生数据、严禁落盘写回 meta；「进行中/未读」排序键与未读黄点一律使用会话自身 `status` / `unread`（`SESSION_STATUS_RANK` 为状态权重 SSOT），严禁跨对话集聚合状态或未读（杜绝子孙未读在父行亮黄点），严禁服务端把任何家族键盖章进 `SessionSummary` 下发（不设 `familyAt` / `familyStatus` / `familyUnread` 投影字段）。
会话已读与被打断状态原子清理契约（强制）：查看会话（selectSession）、标记已读（markRead / session.markRead）或总控台点击已读时，主进程与渲染层必须原子同步清除 unread 与 interrupted 两项状态，严禁会话已阅后仍残留被打断琥珀点或中断卡片；主进程启动恢复历史会话（loadPersistedMetas）必须执行兼容自愈，对已读（unread === false）会话自动剔除陈旧 interrupted 标记。
跨端共享纯逻辑单实现契约（强制）：平台无关纯逻辑（如会话家族时间戳推导）单一实现放在桌面 `src/shared/`，移动端 PWA 经 `mobile/vite.config.ts` 的 `@shared` 别名（dev 需 `server.fs.allow` 放行仓库根）+ `mobile/tsconfig.json` 的 `paths` 复用同一份源码（构建期打包进产物、运行时无跨端依赖），严禁在 `mobile/src` 再抄副本；`include` 保持 `["src"]`，共享文件经 import 传递类型检查，不得把整个 `src/shared` 拉进移动端编译。
子代理与后台任务派发回执正名与活跃态防提前收敛契约：`ToolCallContent` 显式维护 `receipt` 与 `background` 跨引擎通用标记；上游引擎在派发后台任务或异步子代理时返回的系统派发确认（ack/XML/task_id）属于派发回执而非执行产物，适配层必须收敛为友好文案并标记 `receipt: true`，UI 展开摘要标签正名为「派发回执」，严禁作为执行结果混淆视听；真实在后台运行的独立子代理必须打上 `background: true`，回合结束（`turn.ended`）严禁因无增量输出将其粗暴收敛为已完成，真实终态恒由引擎后续异步事件驱动。
子代理任务卡展开内容状态机与等待卡具名化契约：双端任务卡（`TaskCard`）展开摘要标签必须随卡片生命周期状态机精准分流：进行中（running）且非回执时严格展示「任务 / Task」（此时正文为派发任务书，严禁提前显示「执行结果」造成认知倒错），终态完成时切换为「结果 / Result」，派发回执卡优先展示「派发回执」；Kimi 等引擎后台等待卡（`Waiting up to Ns for task <id>`）必须结合 `background.task.started` 与回执 `description` 具名映射为可读任务名（`等待后台任务：xxx`），严禁向用户暴露裸任务 ID。
引擎内置子代理角色模型覆盖与自定义角色分流契约（强制）：对具备固有内置角色的引擎（omp 5 角色（librarian/designer 已被上游移除）/codex 3 角色/opencode 2 角色），设置页与选择器统一通过 `mergedSubagentRoles` 直出内置角色列表，以只读卡片形式仅提供模型覆盖选择（「跟随主模型」不写覆盖保持引擎默认），严禁迫使用户重复手工新建内置角色；投影层（SessionManager）对内置角色严格保持原名 slug，且 opencode 等引擎仅注入 `{ model }` 覆盖项，严禁覆写引擎原生 prompt/description/mode/tools 造成内置行为断层；仅对 CLI 原生角色无法按角色绑定模型的引擎（Claude Code）开放完整自定义角色创建，并经 `initialize.agents` 动态下发。「不覆盖」的真实语义由单一真源 `BUILTIN_ROLE_INHERIT_PATTERN`（`@shared/subagentPresets`）如实标注：omp 的 scout/sonic 走 `@smol`、reviewer 走 `@slow`（均解析到该会话**进程启动时**的 `modelRoles.default`，运行时不跟随主模型切换），task 与 security-reviewer 才跟随当前主模型，双端 inherit 文案严禁笼统写「跟随主模型」。引擎级子代理配置（kimi 统一子代理模型、opencode 角色表）的改动必须在设置写入路径（桌面 IPC 与手机 RPC）显式请求「该引擎全空闲时换代重启」，严禁改回 host 内指纹自动换代（会打断在途回合）；待生效集合必须在后台账本归零与会话关闭时重新收敛，忙（running/awaiting/派发在途/goal/bgAlive/bgPending/race/sidechat）时绝不挂起。配置清空（改回「引擎默认」）必须是**显式清除**而非「不覆盖」：opencode 下次 spawn 不得再注入 `OPENCODE_CONFIG_CONTENT`，kimi 必须用 `KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL=0` 压过 config.toml 里 merge 语义清不掉的残留 `[secondary_model]`；共享 server 换代的安全判据以 `engineBusySessions` 为准（启动窗口算忙、`closed` 不挡换代），挂起后下一次 spawn 前必须串行等 dispose 死透；kimi 复用用户自跑的 web 实例时配置写不进去，必须推 `degraded` 明示「未应用」，严禁谎报已生效。跨端角色表一律逐引擎增量写（缺键=保留、空数组=清空该引擎，合并唯一真源在 `SettingsStore.set` 且必须先于 sanitize），角色模型值统一过 `isValidSubagentModel`（claude 的 `default` 槽位非法）；codex `agents.<slug>.config_file` 只覆盖文件里写了的字段（`description` 必填，缺则整角色被丢弃；`model` 生效，不写 `developer_instructions` 不会清空内置角色指令）。
子代理真实解析模型上报与卡片模型徽标回填契约（强制）：对具备原生执行进度与结果报告的引擎（如 omp ≥15.5 rawOutput.details 与 Claude tool_use_result），适配层必须实时提取 progress[].resolvedModel（及终态 results[].resolvedModel）并回填至 ToolCallContent.subagent.model；批量并行（fanout）拆卡分派必须结合 agentId 与槽位下标双级匹配，通过无 status 的 tool.upsert 增量推送模型徽标（杜绝触发虚假状态收敛），并在后续进度与终态收账时复挂徽标保常驻，杜绝仅凭静态配置推测导致重试回退等实际生效模型失真。
定时任务跨端归档联动与全端变更响应自愈契约：会话归档（桌面 IPC 与手机 RPC session.setArchived）必须跨端严格联动调用 cron.setSessionArchived 暂停绑定任务调度（enabled=false, pausedByArchive=true），还原时精准恢复，严禁跨端漏调导致失效任务挂起；定时任务列表变更统一经 CronService.onChanged（persist 落盘单点）向桌面推送 IPC.cronChanged 与手机端推送 cron.updated，杜绝各端持陈旧内存副本展示已失效的「即将触发」；CronService 启动期必须执行 reconcileArchivedBindings 自动扫描纠偏历史残留脏任务，总控台临近触发列表必须对绑定已归档会话的任务进行防御性过滤。
定时任务切换引擎增配模型与思考深度契约：定时任务绑定多会话配置统一切换引擎（switchEngine）时，表单必须动态展开目标引擎的模型与思考深度下拉，切引擎变动时原子重置 modelId/effort 防跨引擎残留；主进程 SessionManager.forkToEngine 与 CronService.switchTargetEngine 必须透传目标配置，同引擎调用 setModel、切引擎随 fork 生效；执行方式与失败策略各包裹为独立 flex 项，窄屏折行严禁键值跨行断裂。
会话选择器树形层级导轨与祖先穿透契约：桌面（SessionPickerModal）与移动端（SessionPickerSheet）选择会话弹窗呈现层级血统时，组内会话必须沿 parentId 链解析树形深度；父会话因搜索或时间筛选不可见时自动挂靠最近存活祖先、整链不可见时兜底 root 确保活跃子分支零漏单；移动端深度硬封顶 2 级防挤压，拐角导轨统一采用 1.5px 极简半透明圆角引线并保留独立盲操盲区；内置防环破环与孤岛遍历补全兜底；三态全选恒以当前组内可见有效全集为准。
定时任务中断恢复卡与执行中目标集动态对账契约：定时任务程序退出中断自愈（interrupted: true）必须在桌面总控台与移动端定时任务抽屉顶部挂载常驻恢复卡（InterruptedCronCard，展示任务名、已完成进度、点击查看详情与一键继续剩余目标），继续运行严格以未完成项生成全新 run 并自动消费原中断卡，暂缓仅当次运行期有效防遗漏；执行中编辑任务仅动态对账目标集（新目标追加 pending 串并行即时捞起、移除 pending 标记 canceled，去重双重比对当前与源会话 ID），Prompt 与执行策略严格维持起跑快照隔离；执行中严禁重复触发立即运行并升级删除二段武装确认。
桌面端变更 Diff 两栏视图对齐与滚动同步及批注等高契约（强制）：桌面端 DiffView 支持单栏（inline）、左右（side）与上下（stack）三档布局切换并持久化记忆；两栏模式下两侧必须保持纵向滚动实时同步（互锁防死循环）、横向滚动各自独立；行级排布通过 alignRows 配对保证逐行等高，对侧缺失行必须渲染斜纹占位行（.diff-filler）；行批注仅挂载在改后侧，改前侧必须渲染等高不可见副本占位，杜绝批注块展开导致两栏代码基线错位。
桌面端代码预览变更概览条短文件尺度映射契约（强制）：桌面端文件预览（FilePreview）右侧 DiffOverview 变更概览条按整文件行数等比映射变更标记时，每行映射步长（step）必须严格以单行编辑器行高（20px）为上限封顶（Math.min(height / total, 20)）；文档不足一屏时退化为 1:1 映射（minimap 语义），严禁在极端短文件（1~2 行）下无界放大导致单行修改占据半屏或全屏。
Claude Code CLI 协议演进与适配状态机契约（强制）：适配层必须通过 CLAUDE_CODE_ENABLE_TODO_TOOLS=1 环境变量兜底确保 Opus/Sonnet/Fable 等新模型下 Task* 任务清单工具族完整恢复以保障计划面板可用；CLAUDE_CODE_SUBAGENT_MODEL 覆盖警告必须加挂版本门控（>=2.1.251 降级为默认、逐角色配置优先，严禁误报覆盖冲突）；mcp_server_errors 必须与 mcp_servers failed 合并消费向用户透出配置无效被跳过的 MCP 服务；切模型或 spawn 时必须主动复位/同步 appliedEffort 记账，杜绝 CLI 按模型持久化 effort 引发的档位静默漂移。

## 常用命令

- 开发：`npm run dev`（HMR）/ `npm run dev:frozen`（关 HMR）
- 类型检查（改完代码必跑）：`npm run typecheck`（= node + web 双配置）
- 构建 / 打包：`npm run build` / `npm run dist`
- OS 图标重新生成：`node scripts/gen-icon.mjs` → 产出 `resources/icon.png`

## Antigravity 引擎冻结（强制）

- Antigravity 引擎后续不再保留，进入冻结期：**从现在起不要修改、重构、迁移或“顺手优化”任何 antigravity 功能**。
- 冻结范围包括但不限于：`src/main/engine/antigravity/` 全部文件、`resolveAntigravity`、`agyAccounts`、`src/shared/agyPolicy.ts`、设置/IPC/渲染层里所有 `engine === 'antigravity'` 分支、antigravity 相关文案与测试。
- 新功能（包括子代理派发与 swarm 相关改造）一律不覆盖 antigravity；antigravity 行为保持现状作为兼容底线。
- 除非 antigravity 导致全应用构建、启动或类型检查直接失败，否则不做任何修复；即使做兼容处理，也只做最小必要改动且不得改变其现有行为。

## 文档编写时机（用户决策，强制）

- **禁止在开发任务完成后自动写文档 / 自动更新文档**：除非用户本次任务明确要求，否则不要顺手补 `docs/`、`docs/features/`、`feature_list.md` 等说明文档。
- 文档由用户自己选择时机编写；用户会切换到便宜的模型专门写文档，执行开发任务的贵模型不负责写文档。
- 开发回合结束时不要额外产出文档改动。

## 快捷键体系约定

新增全局快捷键一律走 `src/renderer/src/shortcuts.ts` 的 `installGlobalShortcuts` 统一注册，守卫 predicate（`isEditableTarget` / `inTerminal` / `inCodeMirror`）复用该模块；弹层 Esc 关闭用 `src/renderer/src/hooks/useEscClose.ts` 共享 hook。不要再散落写 window keydown。完整键位表见设置页「快捷键」。

## 弹窗点击外部关闭策略（强制）

编辑/输入类弹窗（含表单、文本框、日期选择等有用户输入的弹窗）禁止 click-outside 关闭——防止误触丢失编辑中的数据，只允许通过取消/关闭按钮或 Esc 关闭。通知、只读详情、下拉菜单、图片预览等无输入数据损失风险的浮层允许 click-outside 关闭。确认对话框（纯按钮选择，无输入框）可保留 click-outside 关闭。轻量只读详情卡（如顶栏用量）的外部点击关闭优先采用 document 捕获阶段 pointerdown 坐标命中测试，避免使用全屏阻断遮罩影响底层正文或控件交互。

## React Hook 规则与静态守卫（强制）

所有 React 函数组件与自定义 Hook 必须在顶层无条件执行，严禁在 early return 之后或在 `if / switch / for / while / try` 等条件/循环块内部调用 Hook（违反会导致前后渲染调度链表错位引发 React #310 错误乃至整树黑屏卸载，2026-08-27 事故）；构建链已通过 `scripts/hooks-guard.mjs`（`typecheck:web` 挂钩）在静态 AST 层面硬性守卫，违规直接阻断编译。

## Tooltip 规范（强制）

所有悬浮提示一律使用本程序自己的 `src/renderer/src/components/Tip.tsx` 的 `<Tip content={…}>` 组件；禁止原生 `title` 属性，禁止再引入其他 tooltip 库或自造浮层。`content` 支持 `string | ReactNode`——多行/表格类内容直接传 ReactNode（自带布局），不要传 `\n` 字符串（Tip 不做 pre-line 处理，换行会被折叠成空格）。数据列表与文本行（如 Headers、URL、日志、键值等）上的文本 Tip 必须携带 `onlyOverflow` 属性，仅在文本实际发生截断省略时才弹出，未截断的简短内容严禁弹窗遮挡。超长截断文本（如侧栏会话标题）悬浮展示完整内容必须搭配 `delay={500}` 防抖延时与 `onlyOverflow` 门禁，避免鼠标划过列表频繁误触发遮挡；结构化浮层（如目录窥探器）严禁复读触发宿主行已有标题/数量等显性信息造成信息冗余，严禁套用带边框小方盒（Box-in-Box）导致浮层笨重；列表项采用极淡微细线（divide-y）一体化排版并依主次属性做视觉阶梯与超长省略保护，应按需声明 `maxWidth`（如 380px）与 `w-max` 动态自适应，保障路径等长内容舒展排版；动态变化内容（如二段确认文案切换）下 Tip 必须在绘制前（`useLayoutEffect`）按最新测量宽高自动重算锚定坐标，坐标未变时复用旧引用阻断重渲染死循环，严禁浮层沿用旧坐标产生错位悬空。

## 日志系统规范（强制）

本程序行为全量留痕、引擎行为归引擎。完整设计与 scope 表见 `docs/logging.md`，要点：

- 主进程用 `src/main/log/logger.ts` 的 `log.info/warn/error/debug(scope, msg, data?, err?)`；渲染进程用 `src/renderer/src/log/logger.ts` 的 `rlog.*`（经 IPC 批量转发主进程落盘）。
- 落盘：`userData/logs/main|renderer-YYYY-MM-DD.jsonl`（JSONL 按天切分，保留 14 天）；`compat-audit.jsonl` 是独立的协议审计通道，不混用。
- **禁止** `console.log/warn/error` 直接表达程序行为（logger 内部镜像除外）；新增模块必须接 logger。
- 引擎 CLI 自己的日志/stdout 正文不进本日志；只记本程序侧：生命周期、spawn 命令行摘要（脱敏）、exit code、意外退出时的 stderr 尾部、协议异常摘要。
- browser/computer 工具服务层用 scope `browser` / `browser.host` / `computer` / `computer.host`：只记动作摘要（动作类型/目标选择器或坐标/耗时/成功否）；截图、页面 DOM、页面正文、输入文本内容**绝不落盘**。
- `data` 只放摘要（id/计数/耗时/路径），禁止正文/payload/消息流（`text.delta` 等事件流绝不入日志）；敏感字段名自动打码，但密钥本身永不入参。
- IPC handler 抛错由 `src/main/ipc.ts` 的统一 `handle()` 包装自动记 error，handler 内不要重复记同一个错。

## 品牌 loading 动效规范（强制）

所有「进行中 / 等待 / 加载」指示一律使用品牌组件 `src/renderer/src/components/brand.tsx`，禁止通用 spinner。
实现任何 loading / 等待 / 进行中效果时，**必须先查本节**，按决策树选型，不得引入 lucide / 系统 spinner。

### 三级品牌动效层级

品牌动效共三级，级别越高视觉分量越重，按容器大小和场景语义选择：

#### Lv1 — BrandSpinner（行内脉冲）

```tsx
<BrandSpinner size={14} />           // 默认 14px，running 态
<BrandSpinner size={16} spinning />  // 显式 running
<BrandSpinner size={14} spinning={false} />  // 暂停/停止态：三星定格，不闪
```

- **动效**：三颗 AI 星芒 ✦✦✦ 错峰脉冲（1.2s 周期，各错开 0.4s），视觉语义 = 「三个 agent 轮流思考」
- **尺寸范围**：11–18px（`size < 11` 三星退化为灰点，失去品牌辨识度）
- **适用场景**：按钮进行中态、列表行 loading、输入框附属指示、Toast 角标、任何行内小图标位
- **典型写法**：`{busy ? <BrandSpinner size={14} /> : <OriginalIcon />}`

#### Lv2 — BrandHero（大场面全叙事）

```tsx
<BrandHero size={48} />   // 面板级，最小推荐
<BrandHero size={96} />   // 启动屏 / 空状态页，默认
```

- **动效**：完整拉霸仪式（3.2s 循环）— 拉杆下压 100° → 弹性回弹 → 机身微震 → 三颗星芒逐颗点亮 → 齐亮 → 同步熄灭；金色三档渐变（`--brand-hi/mid/lo`，暗色为 Onyx 香槟金）
- **尺寸范围**：≥ 48px（小于 48 细节退化，请降级到 BrandSpinner）
- **适用场景**：整页/面板级等待（面板宽 ≥300px 且高 ≥60px）、空状态占位、启动屏、仪式感操作（赛马开跑、会话 fork 等）
- **布局**：居中 flex 列，图标下方配说明文字（如 `正在加载…`）

#### Lv0 — BrandMark（静态 logo，非动效）

```tsx
<BrandMark size={16} />   // 程序名前缀，size < 20 自动省略窗内细节
<BrandMark size={24} />   // 含窗内细节的完整线稿
```

- **动效**：无，纯静态 SVG 线稿
- **用途**：标题栏 / 侧栏程序名前缀、关于页、版权行等**非 loading 场景**
- **注意**：不表达任何「进行中」语义，不要用于 loading

### AI 选型决策树

实现 loading / 等待效果时，按以下顺序判断：

```
需要表达「进行中 / 等待 / 加载」？
│
├─ 是会话/任务状态徽章（执行中 / 等待操作 / 被打断 / 已完成…）
│   └─→ 查「会话状态图标统一映射」表（执行中=BrandSpinner，纯状态=静态圆点）
│
├─ 容器宽 ≥300px 且高 ≥60px（面板级 / 整页占位）
│   └─→ BrandHero size={48~96}（Lv2）
│
├─ 行内 / 按钮 / 列表行 / 小区域（容器 < 60px）
│   ├─ running 态  → BrandSpinner size={11~18} spinning（Lv1）
│   └─ 暂停/停止态 → BrandSpinner size={11~18} spinning={false}（Lv1 定格）
│
└─ 非 loading（程序名 / 关于 / 版权等静态展示）
    └─→ BrandMark（Lv0，无动效）
```

### 会话状态图标统一映射（SSOT）

「会话/任务当前处于什么状态」的**状态徽章 / 状态指示**，与「操作进行中」的 loading 是两件事：
loading 按上方决策树选型；状态指示必须按下表，**全应用同一表达**（同一状态不得一处 spinner 一处圆点）。

| 状态 | 图标 | 写法 |
|---|---|---|
| running（执行中，含发送/投递在途 dispatching） | BrandSpinner（Lv1） | `<BrandSpinner size={12~13} />` |
|starting（引擎启动中；**不是对话进行中**）|桌面侧栏无图标（显时间） / 总控台金点 / 手机端无图标|桌面侧栏直接显示相对时间、不绘制任何图标与圆点（防与未读金点混淆）；总控台等面板单独出现用静态金点；手机端列表不绘制|
| awaiting（等待操作） | 黄问号呼吸 | `<CircleHelp size={13~14} className="animate-pulse text-warn" />` |
| interrupted（被打断） | 琥珀静态圆点 | `<span className="h-1.5 w-1.5 rounded-full bg-warn" />` |
| error（出错） | 红点或红叹号 | `bg-err` 圆点 / `<CircleAlert className="text-err" />` |
| idle / closed | 绿点 / 灰点 | `bg-ok` / `bg-ink-faint` |
| unread（未读） | 金色小圆点 | `<span className="h-1.5 w-1.5 rounded-full bg-accent" />` |

规则：

- 新增或修改任何会话状态展示（侧栏、总控台、计划面板、通知等），必须同步 `src/renderer/src/components/Sidebar.tsx` 的 `RowIndicator` 与 `src/renderer/src/components/mission/SessionCard.tsx` 两处既有实现，禁止同一状态在不同位置长得不一样。
- 「执行中」是对话进行中语义，一律用 BrandSpinner（Lv1）。**引擎启动中（starting）是引擎生命周期状态，与对话是否进行中无关**：桌面侧栏会话行单独出现时直接显示相对时间、不绘制任何图标与圆点（防误判为未读小黄点），总控台等面板单独出现时用静态金点（可配「正在启动」文字），不得用 BrandSpinner / 流光 / 呼吸动效；手机端列表一律不绘制指示图标（用户决策：移动端无人关注引擎握手进度，勿把金点移植回手机端）；仅当 `starting` 叠加发送或主进程投递在途（dispatching）时，才按对话进行中展示。
- 状态徽章行内 BrandSpinner 推荐 12–13px（侧栏 13 / 总控台 12），保持 11–18px 红线内；行内需配状态文字时保持 `gap-1` 混排。

### 硬性规则

- 禁止 `lucide Loader2` / `animate-spin` / `animate-pulse` 表达 loading；禁止无动效的纯文字「加载中…」——文字可保留，但必须搭配 BrandSpinner 或 BrandHero。
- 图标按钮的进行中态写法：`{busy ? <BrandSpinner size={n} /> : <原图标 />}`。
- 面板横幅类等待（宽 ≥300px、高 ≥60px）必须用 `BrandHero`，不要塞 15px 以下的 BrandSpinner（三星过小会退化成「三个灰点」，无品牌辨识度）。
- 暂停/停止态用 `<BrandSpinner spinning={false} />` 定格，不要让动画误导「仍在运行」。
- 品牌动画不加 `prefers-reduced-motion` 降级——loading 是运行状态语义而非装饰（历史决策，勿「规范化」回来）。
- 同一状态语义全应用必须同一表达（见「会话状态图标统一映射」），禁止一处 BrandSpinner、另一处呼吸灯圆点表达同一个「执行中」。
- 进行态文字禁止把 `background-clip:text` / `-webkit-background-clip: text` 渐变遮罩直接挂到正文：遮罩绘制路径丢 LCD 亚像素抗锯齿，文字发虚。如需流光动效，一律用 `.activity-text` + `data-text` 双层流光（底层 `ink-faint` 实色文字保 LCD 清晰，`::after` 以 `content: attr(data-text)` 复制一层、只让这层高光 ramp 到 `--shimmer-hi` 走遮罩流光——全主题 `--shimmer-hi` 统一为 `var(--ink)` 主墨色拉开对比度，波形统一为 `38%~62%` 紧凑短光束搭配 `44%/56%` 处 `color-mix 60%` 双翼羽化，光斑聚拢在 2~3 字符宽轻盈掠过，杜绝过宽大面积发黑或窄尖峰闪黑带）并搭配 BrandSpinner。进行态文字一律中性墨配色、不用金色。思考深度等静态配置文字严禁挂载流光动效（动效专属于在途进行态）；思考深度各档位（含最大档）双端同构统一采用中性墨色（`text-ink-soft`，与普通档完全一致），不加粗（保持 `font-medium`）、不带金色、无流光动效，界面克制纯净。
- BrandSpinner 内部默认绑定品牌主体色（`var(--accent)`），无需调用方手动传参；仅在定制语义（实色按钮 `color="#fff"`、警告 `text-warn`、错误 `text-err`、定格 `text-ink-faint` 或大占位 `var(--brand-star)`）时显式覆盖；文字与图标混排时，文字保持中性墨色流光，图标保持金色主体色，严禁把 BrandSpinner 与文字打包置于同色深灰容器中。
- **例外（不属于 loading，不受本规范约束）**：静态状态点与状态呼吸灯——仅限纯存在状态（被打断 / 出错 / 已完成 / 未读圆点）、引擎启动中（starting）、等待操作黄问号（`CircleHelp` + `animate-pulse`）、待回答提醒、当前阶段高亮等 `animate-pulse` 状态指示。「执行中」是进行中语义，必须用 BrandSpinner，不适用本例外。

### SVG 动效技术红线（改 brand.tsx 时）

- 渐变必须 `gradientUnits="userSpaceOnUse"`——纯横/竖线段的 objectBoundingBox 为零面积，渐变会失效导致线段不渲染。
- 定位平移必须放外层 `<g transform="translate(…)">`，动画类只挂内层元素——CSS 动画的 transform 会整体覆盖元素自身的 SVG transform 属性，同层会让图形飞回原点。



## 页面过渡动画规范（强制）

所有页面级视图切换（全屏覆盖层弹出/收起、模态弹窗开合）必须有优雅的进/出场动画过渡，禁止硬切（瞬间出现/消失）。

### 基础设施

- **`useOverlayTransition(open, duration?)`** — `src/renderer/src/hooks/useOverlayTransition.ts`：页面过渡状态机 hook。接管「关闭时保持渲染播离场动画」的生命周期，返回 `{ mounted, stage }`（`stage: 'entering' | 'visible' | 'leaving'`）。所有覆盖层/弹窗组件必须使用此 hook 而非直接 `if (!open) return null`。**内部状态翻转必须用 `useLayoutEffect`（勿改回 `useEffect`）**——见下方硬性规则「useLayoutEffect 红线」。
- **`useMenuAnimation(open)`** — `src/renderer/src/hooks/useMenuAnimation.ts`：下拉浮层/悬浮小窗开合状态机，返回 `{ menuOpen, leaving }`（`leaving` 期间挂 `pointer-events-none`）。默认时长 `MENU_SWAP_MS=160ms`（与 pop-in/out CSS 同步）。**同样必须用 `useLayoutEffect`**。
- **CSS 动画类** — `src/renderer/src/styles/index.css`：
  - 全屏覆盖层：`overlay-slide-in` / `overlay-slide-out`（右侧滑入 + 淡入，280ms）
  - 模态弹窗本体：`modal-scale-in` / `modal-scale-out`（中心缩放 + 轻浮，200ms）
  - 模态弹窗遮罩：`overlay-fade-in` / `overlay-fade-out`（纯淡入淡出，200ms）
  - 侧栏分组折叠/展开：`group-collapse` + `.expanded`（CSS grid-template-rows 0fr↔1fr，240ms，`cubic-bezier(0.32,0.72,0,1)`）
  - 主视图淡入：`view-enter`（淡入 + 轻微上浮，220ms）
  - 下拉弹出菜单：`pop-in` / `pop-out`（缩放弹入弹出，160ms，配合 `useMenuAnimation`）
  - RightDock tab 条开合：`tab-in` / `tab-out`（右滑入/滑出，160ms）
  - RightDock 内容面板切换：`panel-in`（右侧滑入 + 淡入，240ms，`cubic-bezier(0.32,0.72,0,1)`）
  - RightDock 展开/收合：`DockReveal`（CSS grid-template-columns 0fr↔1fr，280ms，`cubic-bezier(0.32,0.72,0,1)` + 外层 `justify-end` 轨道右对齐）

### 用法模式

#### 全屏覆盖层（设置页、用量统计等 `absolute inset-0 z-30` 的页面）

```tsx
import { useOverlayTransition } from '../hooks/useOverlayTransition';

const { mounted, stage } = useOverlayTransition(open);
if (!mounted) return null;

return (
  <div className={`absolute inset-0 z-30 … ${stage === 'leaving' ? 'overlay-slide-out' : 'overlay-slide-in'}`}>
    …
  </div>
);
```

#### 模态弹窗（定时任务、归档会话、赛马配置等 `fixed inset-0 z-40` + 居中卡片）

```tsx
import { useOverlayTransition, MODAL_DURATION } from '../hooks/useOverlayTransition';

const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
if (!mounted) return null;

return (
  <div className={`fixed inset-0 z-40 … bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
    <div className={`… rounded-2xl bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}>
      …
    </div>
  </div>
);
```

#### 侧栏分组折叠/展开（Workspaces / Projects / Chats 等分组）

```tsx
import { CollapsibleGroup } from './CollapsibleGroup';

<GroupHeader collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} />
<CollapsibleGroup expanded={!collapsed}>
  {/* 分组内容 */}
</CollapsibleGroup>
```

`CollapsibleGroup` 利用 CSS `grid-template-rows: 0fr↔1fr` 实现高度平滑动画，内容高度任意变化均可自适应。首次渲染 expanded=true 时跳过动画（避免页面加载时全部分组一起滑出）。

#### 主视图切换（NewSessionView / MissionControl / ChatView / RaceView）

主内容区域视图切换（条件渲染 unmount/remount）时，外层 div 加 `view-enter` 类即可获得淡入 + 轻微上浮动画：

```tsx
return <div className="view-enter flex h-full ...">…</div>;
```

#### 下拉弹出菜单（输入框 + 号 / 模型选择 / 思考深度 / 权限选择）

使用 `useMenuAnimation(open)` 管理离场动画生命周期，`pop-in` / `pop-out` CSS 类控制弹入弹出，`overlay-in` / `overlay-out` 控制遮罩淡入淡出：

```tsx
import { useMenuAnimation } from '../hooks/useMenuAnimation';

const [open, setOpen] = useState(false);
const { menuOpen, leaving } = useMenuAnimation(open);

{menuOpen && (
  <>
    <div className={`fixed inset-0 z-10 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={close} />
    <div className={`… ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>…</div>
  </>
)}
```

#### RightDock tab 条与内容面板（右侧辅助面板开合 / 切换）

- **tab 条开合**：`DockTab` 始终挂 `tab-in`（新增 tab 滑入）；关闭走延迟卸载——先把 tab id 记入 `closingTabs` 集合播 `tab-out`（160ms），动画结束后才真正调 `onCloseTab`，两处卸载时机与 CSS 时长同步（RightDock 内 `requestCloseTab` 已封装，新增 tab 关闭必须走它）。
- **内容面板切换**：条件渲染的面板（SideChat / PlanDoc / Browser / Computer / pending）根元素挂 `panel-in`，随挂载播放滑入动画；终端面板用 `hidden` 保活缓冲，可见时挂 `panel-in`（display:none→flex 会重新触发 animation，每次唤起都重播）；WorkspacePanel 内部文件↔变更切换用 `key={tab}` + `panel-in` wrapper 重播。
- **RightDock 下拉**（「全部标签页」列表 / "+" 菜单）：同 `useMenuAnimation` + `pop-in`/`pop-out` 模式。

### 硬性规则

- **禁止硬切**：新增任何全屏覆盖层或模态弹窗时，必须使用 `useOverlayTransition` + 对应 CSS 动画类。直接 `if (!open) return null` 无过渡的写法会被 review 打回。
- **时长同步**：CSS keyframes 时长必须与 hook 的 `OVERLAY_DURATION`（280ms）/ `MODAL_DURATION`（200ms）保持一致。修改任一处时必须同步另一处。
- **离场期 pointer-events**：离场动画期间 CSS 类已自带 `pointer-events: none`（`overlay-slide-out` / `modal-scale-out` / `overlay-fade-out`），不要重复添加。
- **缓动曲线**：全屏滑入用 `cubic-bezier(0.32, 0.72, 0, 1)`（与侧栏滑动同曲线），模态弹入用同一曲线，弹出用 `ease-in`。结构性位移与大面板开合（DockReveal / group-collapse / panel-in / sheet-dock / Segmented 胶囊）一律采用平滑减速贝塞尔曲线（`cubic-bezier(0.32, 0.72, 0, 1)` 或移动端 Decelerate `cubic-bezier(0.22, 1, 0.36, 1)`），严禁使用末端缺乏阻尼刹车的裸 `ease-out` 或线性动画。
- **useLayoutEffect 红线**：`useOverlayTransition` / `useMenuAnimation` 的状态翻转**必须保持 `useLayoutEffect`（勿改回 `useEffect`）**——`useEffect` 在浏览器绘制后才跑，open→false 时派生值（`menuOpen=open||leaving` / `mounted=open||stage==='leaving'`）会先变 false 把浮层**硬切卸载一帧**、effect 再置 leaving 重挂载播离场动画——表现为「闪一下 + 离场动画根本没播」（pop-out/slide-out 每次都是先硬切消失再重挂载）。`useLayoutEffect` 绘制前同步跑、二次渲染合并进同一帧。改回 `useEffect` 会重新引入此 bug（实测踩坑）。
- **动画只用 transform/opacity；will-change 只给离场类**：进场/常驻类（`view-enter` / `panel-in` / `tab-in` / `pop-in` 等）不再挂 `will-change`——它们常在动画结束后继续留在 DOM，常驻 `will-change: transform, opacity` 会让整棵子树停在 GPU 合成层，小号文字纹理化后丢失亚像素抗锯齿、表现为发虚（Windows 低 DPI 尤甚，2026-08-18 清晰度收口）。只有 `*-out` 离场类（动画结束即随 DOM 卸载）保留 will-change 防首帧掉帧。新增动画**只用 transform/opacity 两个 compositor 可处理属性**（不触发 layout/paint），禁止动画 layout 属性（margin/top/width/height 等；侧栏折叠的 `grid-template-rows` 是唯一例外，见下条）。
- **group-collapse 禁 opacity（侧栏分组折叠）**：`.group-collapse` 容器**禁止加 opacity 过渡**——侧栏频繁重渲染（会话状态变更等 store 更新）时 `opacity 0→1` 过渡会被样式重算意外重播、分组内容闪烁；`grid-template-rows: 0fr` + 内层 `overflow:hidden` 已足够隐藏折叠内容。内层 `.group-collapse-inner` 已挂 `contain: layout style` 隔离 grid 过渡的重排范围，勿移除。
- **大小窗串行衔接**：`fixed z-50` 浮层与 `z-30` 覆盖层同屏时，浮层层级更高会叠在覆盖层之上——浮层收起与覆盖层开启动画必须**串行**（先播完浮层收起再开覆盖层，延迟 = 浮层收起动画时长）；悬浮触发的浮层在「覆盖层已打开、或正等串行开覆盖层的窗口期」内不得弹出（守卫在 show 的延迟回调里查覆盖层 open 状态 + 等待定时器，按同类实现`show()`/`openBig()` 的 `bigTimer` 模式）。
- **fixed 定位必须 portal 到 body**：主视图根挂 `view-enter` 动画类；虽然该 class 已不再常驻 will-change（见上条），但动画运行中的 transform 仍会暂时让 fixed 后代相对该元素定位，按视口坐标（getBoundingClientRect）定位的浮层会偏移。主视图内任何 `position: fixed` 浮层（下拉、tooltip 等）一律 `createPortal(…, document.body)`（RightDock 下拉、DotMenu、Sidebar 菜单已接入）。
- **已应用的组件**：SettingsView / UsageView（全屏覆盖层）、ScheduledView / ArchivedView / RaceSetup / RoleTuneDialog（模态弹窗）、Sidebar 四大分组 + WorkspaceGroup / ProjectGroup（折叠展开）、NewSessionView / MissionControl / ChatView / RaceView（主视图淡入）、Composer 全部弹出菜单（pop-in/pop-out）、RightDock tab 条 + 内容面板 + 下拉（tab-in/tab-out/panel-in/pop-in）、用量悬浮小窗（pop-in/pop-out + 大小窗串行）已全部接入。新增同类组件必须遵循。
- **主视图动态列表独立限高与内部滚动防顶出**：主视图（如 `NewSessionView`）整体居中且主视口 `overflow-clip` 时，内部动态衍生列表（Projects/Workspaces 等）严禁无界平铺；必须抽取常量显式封顶（`maxHeight`）并开启内部静默滚动（`overflow-y-auto overscroll-contain scroll-quiet`），确保顶部引擎选择器等核心入口在任何条目数量下均锁定在可见视窗。
- **滑动高亮胶囊几何与宽度同构（导航/分段选择器）**：选项切换的平移高亮胶囊（如 `SettingsView` 侧栏导航、`NewSessionView` 引擎选择、`Segmented` 组件）必须严格基于选中按钮真实 DOM 测量（`left: el.offsetLeft, width: el.offsetWidth`）并保持 `rounded-lg/rounded-md` 圆角；严禁改写为 `left: 0; width: 100%` 直角通栏或添加单边偏移（如 `PILL_PAD_L`），确保未选中 hover 态与选中态的背景尺寸、位置与圆角 100% 同构对齐，切项与悬停期间宽度恒定无跳变。
- **浮层防悬空 scroll 监听与内部滚动穿透隔离**：为防止页面滚动时 fixed 浮层与锚点脱节悬空而在 `window` 上捕获监听 `scroll` 关闭浮层时，回调必须首先判断事件源是否位于浮层内部（`popRef.current?.contains(e.target as Node)`），若在内部必须直接忽略，严禁将浮层自身内容滚动误判为页面滚动而意外收起；同时浮层内可滚动列表必须挂载 `overscroll-contain`，杜绝边缘滑动穿透联动外部页面。
- **下拉浮层二级导航头规范（Header Bar）**：从主菜单深入二级子视图（如子代理模型选择）时，顶部严禁使用普通菜单项或名词（如「主模型」）充当返回按钮（易被误判为页面标题或选项引发层级倒错）；必须采用带返回箭头的二级导航头（`‹` + 当前视图标题，如 `‹ 子代理模型`）并配合整行点击大热区与底部分割线，与主菜单入口文案 100% 同构，消除操作歧义。
- **输入框底栏响应式收纳与平滑动效规范**：控件条挤压收缩时，核心认知资产（模型名与发送按钮）死守到底，严禁无视可用宽度对模型名施加 `max-w-[100px]` 等死板截断限制；左侧低频与模式开关必须按留存优先级（Plan > Permission > Swarm > Race > Goal）单项精确识别逐个收纳进 `+` 菜单，禁止一锅端打包粗暴收起；收纳与展开必须通过 `AnimatedBarItem` 包装实现 200ms 平滑进出场动效（宽/透明度/微缩放协同），并以负 margin 消除 Flex 容器 gap。
- **文件树与上下文浮层菜单防遮挡与锚定规范（强制）**：无论向上翻转还是向下展开，右键菜单等上下文浮层任何时候都严禁遮挡触发目标所在行（`rect.top` ~ `rect.bottom`）：向下展开时顶部锚定在目标行底边下方（`top = rect.bottom + GAP`），向上翻转时底部锚定在目标行顶边上方（`bottom = vh - rect.top + GAP`），两向均留 $4\text{px}$ 呼吸间隙，目标行完整高亮暴露；下方可用高度不足（$< 430\text{px}$）且上方空间更充裕时必须自动向上翻转（Flip-Up），并结合 `maxHeight` 约束与 `overflow-y-auto overscroll-contain scroll-quiet` 确保不溢出视口。
- **桌面萌宠与伴随气泡进离场与视口边界守卫**：萌宠（PetWindow）与伴随气泡（PetBubbleWindow）全链路严禁瞬间显隐硬切；萌宠出现必配果冻冒泡弹入（`pet-spawn`），离场（恢复主窗、失焦复原、点击萌宠）必须经主进程状态机下发 `pet:leaving` 播完 200ms 潜水钻回动画后再调用 `win.hide()`（支持重入打断自愈）；气泡全量隐藏（超时、鼠标离开、任务切换）必须走 160ms `bubble-out` 柔和渐隐收拢后再隐藏窗口；伴随气泡指示箭头必须按目标中心与气泡视口的绝对几何差动态 clamp 锚定在安全圆角内（`[33, BUBBLE_W-33]`），严禁硬编码固定百分比导致边缘脱节；紧凑独立小窗（如 100×96 萌宠）内部件旋转必须结合透视形变（scaleY+translateY）严格收在物理包围盒内（如拉杆旋转约束在 $\le 10^\circ$ 并伴随透视缩短），严禁大幅甩出窗口透明边界导致光栅化硬切。

## 行内混排对齐规范（强制）

单行内混排「图标/刻度/spinner + 不同字号、不同字体（sans/mono）的文字」时（工具行、状态行、卡片头、队列行等），一律按此配方，已全量实测（基线 delta = 0，图标/文本中心差 ≤1px）：

1. 行容器用 `items-baseline`；**非文本项**（图标、刻度条、BrandSpinner、徽章 chip、按钮）一律加 `self-center`。
2. 当行内最高项不是文字（图标按钮 19/20px、或定高行）时，**主文本 span 的行高必须设为行内容高**（如 20px 行用 `leading-[20px]`，GoalBar 用 `leading-[19px]`）让文本盒填满行——否则 baseline 文本组顶格打包、图标却居中，二者错位（竖线与 Ran 错位、loading 与 Exploring 错位都是这个病）。
3. 文本天然是最高项的行（`text-ui` 13/20、卡片标题行）直接 `items-baseline` 即可，无需改行高。
4. **禁止用 `leading-none` 修混字号对齐**——em 盒居中 ≠ 基线对齐，sans/mono ascent 比例不同，实测反而更糟（-1.5px → -1.75px）。
5. svg 直子的图标按钮一律 `flex items-center justify-center`（inline 按钮里 svg 按基线排版会偏高 ~2px）。
6. 输入框胶囊（`.oc-file-chip`）：外对齐 `vertical-align: text-top`（不能用 baseline——首 flex 项有无基线三种胶囊各不相同）；内部小字（`</>`、行号）`line-height: 1`。
7. 聊天正文行内代码胶囊（`.md-body :not(pre) > code`）：居中校准 = `inline-block + line-height:1` 收行盒 + 上下对称 padding（0.3em；旧版上薄下厚 0.2em/0.4em 实测过度补偿，墨迹心偏高 ~1–1.2px）+ `vertical-align: 0.10em` 上抬至 CJK/拉丁视心中点（0.2em 时 CJK 偏高 1.9px、拉丁偏高 0.6~0.9px；0.10em 后 CJK 收敛 ≈0、拉丁偏低 ≤1.3px——CJK 为用户主感知路径，优先收敛）+ 回退栈插 DengXian（等线墨迹心天然低 ~0.5px，拉丁/CJK 同收敛 ±0.5px 内；非 Windows 无等线落回 monospace 原行为）。**禁止加 `overflow:hidden`/`text-overflow`**——overflow 非 visible 的 inline-block 基线退化为盒底边，胶囊整体飞天 ~11px；超长胶囊用 `max-width:100%` 盒内换行兜底。完整实测推理见 index.css 该规则上方注释。
8. BrandSpinner 全实例相位已由 `animationstart` 监听把 `startTime` 钉零全局同步——不要在实例上用 `Date.now()` 之类重算 `animation-delay`（重渲染会重定时导致漂移）。
9. **行内胶囊与正文语种混排的纵向对齐（强制）**：胶囊（`.md-body code` / `.file-chip` / `.oc-file-chip` / 任何新增行内胶囊）插入正文中与 CJK/拉丁文字混排时，胶囊墨迹质心相对邻居文字的纵向偏差收敛到 ±1px 内是**设计契约**——任何「魔法贴里文字偏高/偏低」的反馈都属本契约被打破，需以「按语种微调 vertical-align / transform」收口而非修邻居文字：① 行内代码胶囊 `.md-body code` 走 `rehypeCodeContext` 注入 `code-latin-ctx` 区分上下文 = CJK 邻居保持 `vertical-align: 0.10em`，**纯拉丁上下文降至 0.06em**（实测 0.10em 英文偏差 −1.2px、0.06em 收敛 −0.2px——详见 index.css ⑤ 号注释与 2026-08-13 复测）；② FileChip（AI 正文可点文件 chip，`align-baseline` 锚定 = 图标 border box 底边）：15px/1.7 真实正文实测锚定几何居中（混合字形 ≈+0.1px、纯小写路径串 −0.03px），但人眼对「纯小写拉丁串 x-height 带 vs CJK 中间带」仍有亚像素级偏高感知（用户实拍裁决「还要再低一点」）——最终定案 **`.file-chip` 基础下移 1px + `.md-body button.code-latin-ctx` 同值 1px 覆盖**（latin 场景**勿叠加成 2px**：latin 只需补拉丁视心天然低 ~1px 的差额，实测 −0.21px 收敛）；实现用 `position: relative; top: 1px` 而非 translateY——2026-08-20 文字模糊排查定案：1px 整数档二者视觉位移相同，但常驻 transform 会让胶囊进合成层、文字丢 LCD 亚像素抗锯齿变灰阶 AA 发虚，relative 不产合成层保 ClearType；**dpr=1 下无稳定 0.5px 中间档**（transform 0.5px 被光栅化吸附成整 1px、relative top 0.5px 按各行 y 坐标小数部分随机吸附 0/1px 行级混沌）——0/1px 二选一，0px 已被实拍判偏高，取 1px（纯小写路径质心 +0.93~0.99 贴契约上限、混合字形 +0.49~+1.10）；此前曾因 13px 孤立测试页失真误判「偏高 −0.8/−1.9px」加过「基础 1px + latin 2px + 组件内文字 span translate-y-px」共三层下移，真实环境叠加偏低 +2.1px（用户实拍「明显偏低」），已撤除——组件内文字 span **禁止 translate-y-px**（同属 13px 失真校正）；③ `.oc-file-chip`（输入框 + 用户气泡共用，`text-top` 盒几何对齐）实测无明显语种偏差，**不要画蛇添足加 transform 上移补偿**——曾误判偏下加 `translateY(-2px)` 导致真实输入框里偏高，已回滚；其**内部**小字（`</>` 图标 / 行数徽标）则是另一回事——10px Consolas 字形墨迹心天然高于 12.5px 纯小写文件名（app-ui/main.ts）~1.2~1.9px（2026-08-14 用户实拍「app-ui 偏低」复测确认，em 盒同心 ≠ 墨迹同心），已统一下移 1px（relative top，同上不产合成层）向文件名收敛（两两差 ≤0.9px，整簇相对盒心仅低 ~0.6px）——该 1px 是内部重平衡、不碰外部 text-top 对齐，勿回退；实测基建 `scripts/oc-chip-probe.cjs` + `oc-chip-test.html`（双墨迹检测：浅色文字 + accent 金徽标分通道识别）；④ 新增行内胶囊**必须在真实环境实测**（墨迹质心差 ≤1px）才能认为对齐合格：真实编译产物 CSS（`npm run build` 后 `out/renderer/assets/*.css`）+ 完整复刻组件真实 DOM/类名 + 真实字号上下文（`.md-body` = 15px/1.7，`text-ui` = 13px/20px）——**孤立手写测试页两次失真**（13px 页面测 oc-file-chip 误判偏下、测 FileChip 误判偏高，方向均与真实环境相反），实测基建 `scripts/chip15-probe.cjs` + `chip15-test.html`（Electron 离屏截屏按 probe rect 分离墨迹算质心，ToolLine 另有 `scripts/_align-probe.cjs`）；⑤ 改动任何胶囊对齐值前先看 `index.css` 注释链（已含实测推导），不要凭直觉调 padding/margin；⑥ 工具明细行与活动窗行（`ToolLine` / `ToolRow` / `CompactRow` / `ThinkRow`，统一定高 20px）：行容器统一用 **`items-center gap-2`**，文本 span 挂 **`leading-none`**（em 盒与 20px 容器同心）；左侧刻度条高度统一为 **`h-[9px] w-[3px]`**（精准匹配 12px 字体大写 Cap-height ~8.5px，严禁 11px/12px 过高导致顶端耸出悬空），在 14px `<RowIconSlot>` 中依靠自然居中，**严禁添加 `translate-y` 手动补丁**；整行刻度条中心、动词中心与命令行 mono 文本中心在 $y=10.0\text{px}$ 一线贯穿（垂直中心残差 $0.00\text{px}$，彻底根除竖条浮空错位感）。总控台定时任务行（CronRow，MissionControl.tsx）同法实测收口：行 `items-baseline` + 全部文本 `leading-[19px]`（行内容高 = 19px 图标按钮）+ cron chip / 按钮组 `self-center`；chip 挂 `relative top-px` 补齐 self-center 盒中心与 baseline 文本墨迹低 ~1px 差额；一次性任务（`task.onceAt != null`）自然语言标签用 `font-sans` 避免 monospace 中文字形回退上浮失真（修复后一次性/普通/多 cron 残差均在 ±0.59px 内）；mono 的 `*` 字形天然上浮 2.7px（相对 eta 文字质心），拆成 `inline-block translate-y-[1.5px]` 后与同行数字质心残差 0.1px；lucide Power 图标弧线底部墨迹重、质心偏下 1.03px，svg `-translate-y-[1px]` 收敛到 0.03px（Search/Play 图标在 baseline 配方下本就 ≤0.31px，**不要**套 ToolLine 的图标统一下移）；实测脚本 `scripts/_cron-align.cjs` + `_cron-once-probe.cjs`。
10. 上文 6/7/9 条背后的共性原则——**box 几何 / baseline / vertical-align 数值三种对齐方式会因中英文墨迹视心高度不同产生不同方向的偏差**：盒几何对齐（text-top）对齐到 em 盒顶，与语种无关；baseline 锚定胶囊位置固定、视觉偏差全由邻居文字视心差异承担（胶囊内 mono 文字自身视心低 + 基线衰退会偏移）；vertical-align 数值（N em）相对基线抬高 N em 同样受基线位置影响。**选哪种对齐 + 需不需要数学校准 = 取决于胶囊是否与外语种混排**——纯中文环境三类等价；中英混排必须按第 9 条实测校准。
11. **单行左侧图标/刻度与展开时间线中心对齐（强制）**：工具行（`ToolLine` / `ToolRow`）、思考行（`ThinkingBlock` / `ThinkRow`）、摘要行（`ToolSummary`）左侧一律使用 14px 定宽定高居中插槽 `<RowIconSlot>`，使 13px 图标、12px/14px spinner 与 3px 竖刻度在同一垂线上绝对中心对齐（残差 0.0px）；其下级展开手风琴容器的左边框统一为 `border-l-2` + `ml-[6px] pl-3.5`，使 2px 边框中心（x=7px）与上方 14px 插槽中心线（x=7px）精确贯通。
12. **编辑卡片行数统计与 DiffStat 双列网格规范**：文件编辑卡片（`EditCard`）与输入框上方变更卡（`ChangesBar`）共享 `DiffStat` 双列网格（`gridTemplateColumns: ${colCh.addsCh}ch ${colCh.delsCh}ch`，保底 `4ch 4ch` + `gap-x-2` 8px 恒定间距）；严禁倒退为平铺的 `min-w-[3ch]` 伪对齐（会产生单数字 13.2px 幽灵空格及三位数挤推错位）；`EditCard` 折叠箭头左置于文件名前（旋转 90°，与全应用 Collapsible 规范一致）；卡面采用纯净整卡交互与 `px-3` 对称内边距（已按用户明确裁决移除右侧在变更面板中打开的独立冗余按钮与 32px 动作槽位，有明细展开卡内 diff、无明细回退跳变更面板）；单边增删时缺失列采用 `invisible` 占位保列位不塌缩；减号一律使用数学真减号 `−`（U+2212）+ `top-[0.3px]` 相对平齐。
13. **句子内按键胶囊与文字混排规范（`<kbd>`）**：在自然语言句子中混排 `<kbd>` 按键小胶囊时，胶囊必须使用定高 `inline-flex h-4 items-center justify-center leading-none px-1.5`（严格定高 16px，严禁依赖字体默认 line-height 导致 21px 盒体外凸下垂）+ `relative -top-px`（补偿汉字字形墨迹天然偏上的视心差额，使字母基线与汉字基线、质心绝对横向贯通），提示文本严格按分段 i18n key（如 `pressKey`/`toStartOr`）拼接，杜绝硬编码。
14. **桌面侧栏状态指示与操作槽位 17px 定宽贯通及二段确认规范（强制）**：侧栏会话行（`SessionRow`）右侧状态指示器（`RowIndicator`）为所有状态图标与圆点（未读金点 `bg-accent`、被打断琥珀点 `bg-warn`、BrandSpinner loading、CircleHelp 问号、CircleAlert 叹号等）统一采用 `w-[17px] h-[17px] flex items-center justify-center` 定宽居中插槽，与悬浮归档按钮（13px 图标 + `p-0.5` 2px 内边距 = 17px）中线绝对重合（距行右内边缘恒定 8.5px，残差 0.0px），彻底消除未读金点裸放贴右（4.0px）导致的 4.5px 横向锯齿参差；悬浮归档与取消置顶按钮显式声明 `h-[17px] w-[17px]`，归档二段确认按钮显示类名严格采用条件分支 `${confirming ? 'flex' : 'hidden group-hover:flex'}` 消除 Tailwind 静态 `hidden` 与 `flex` 同级权重覆盖冲突，并在确认态互斥隐藏 `RowIndicator`；空闲已读相对时间保持自然文本排版。
15. **检索弹窗同轴对齐、同心圆角与清空/退出双 X 交互分流规范（强制）**：全局检索弹窗（`GlobalSearchDialog`）宽度必须与下方会话输入框（Composer）及正文列严格保持同宽同轴（`w-[768px] max-w-[calc(100vw-32px)]`），杜绝因定宽过窄导致居中视线错位与长文本截断；输入框右侧严禁并排堆叠两个裸 X 图标（杜绝清空与关闭产生视觉隐喻冲突与误触），输入内容一键清空必须使用微型圆圈叉（`CircleX` + `Tip`「清空」）且仅在有内容时浮现，视窗级关闭必须使用微型键帽退出按钮（`<kbd>Esc</kbd>` + `Tip`「退出 (Esc)」），二者在形态、语义与交互反馈上严格分流；搜索高亮项严禁使用边缘描边（`ring-*`）与左侧竖向黄条（消除多余视觉干扰），一律采用温润的 `bg-bg-hover` 纯背景色指示；右上角必须配备清晰直观的 `X` 关闭按钮，且外层遮罩必须支持点击外部（`closeOnBackdrop: true`）自然关闭退出；主进程全文搜索必须基于文件修改时间戳（`mtimeMs`）建立 `searchIndexCache` 纯内存纯文本索引，严禁每次打字同步读盘与 JSON.parse 阻塞主线程事件循环；空状态标题行必须与下方卡片保持相同内边距（桌面 `px-3.5` / 移动 `px-3`）及相同图标定宽插槽与间距（`gap-2.5`），使图标垂线与标题首字绝对贯通，严禁右侧堆叠冗余说明小字；列表项右侧元信息（项目名胶囊、相对时间、操作指示）必须解耦独立于左侧弹性容器，相对时间严格定宽右对齐（桌面 `w-[62px]` / 移动 `w-[58px]` + `text-right tabular-nums`），回车图标定宽居中，杜绝因字符长短导致项目名锯齿漂移与列错位；列表项一律使用现代饱满大圆角 `rounded-2xl`，内部命中条目升阶为 `rounded-xl`，保持 `外框 24px → 卡片 16px → 条目 12px` 递进同心圆角韵律。
16. **完成态工具摘要（`ToolSummary`）全文字号统一与状态词契约（强制）**：完成态工具折叠摘要行（`Explored N files · M searches` / `Ran N commands`）中，紧随其后的失败统计文本（`N failed`）与前置摘要文本构成连续单行阅读短语，必须统一继承整行标准字号（桌面端 `text-ui` 13px / 移动端 `text-[13px]`），严禁在此类无底衬裸文字混排中降级为 11.5px/10.5px 等小号角标字号导致整行字号断层与基线塌陷；失败警示级别完全由红色（`text-err` / `var(--err)`）承担，杜绝过度弱化。
17. **待办清单图标定宽插槽与文字左侧绝对贯通对齐（强制）**：双端待办清单卡片（`TodoCard`，移动端与桌面端同构）条目行状态图标一律使用 14px 定宽定高居中插槽 `<RowIconSlot>`（`h-3.5 w-3.5` + `items-center justify-center self-center`），严禁将图标裸放于 flex 容器中；待处理空心圆（`CircleIcon` / `Circle`）尺寸收敛为 13px，与已完成状态 `CircleCheck` 外圆同构（相同的圆心与 10px 半径）；确保已完成、进行中与待处理三类条目的图标中心线（$x=7.00\text{px}$）与右侧文字起始位置（$x=22.00\text{px}$，`gap-2` 8px 恒定间距）绝对贯通对齐，根除待办圆圈缺少 2px 物理宽度导致的文字左侧内缩参差。
18. **嵌套矢量图（SVG）flex 容器与普通文本混排防基线塌陷规范（强制）**：当行内容器首项为包含 `<svg>` 图标的嵌套 flex 容器（如总控台 `SessionCard` 的 `FileDiff` 11px 图标 + 文件数），而后续项为普通 inline 纯文本（如 `+N / −N`）时，**外层容器必须使用 `items-center` 垂直居中对齐，严禁滥用 `items-baseline`**（Flexbox 规范下嵌套无基线 SVG 的 flex 容器基线定格于底边，与后方文字基线强行对齐会导致文字下沉整整 2.00px 出现严重视觉台阶，整行行高亦被虚高撑大）；仅当行内所有文本项均具备有效字体基线且非文本项严格挂载 `self-center` 时方可使用 `items-baseline`。
19. **桌面账号配额卡片数据列定宽成列与全行基线贯通规范（强制）**：桌面用量统计/配额卡片（如 `OmpAccountsGrid`）展示时间窗、剩余百分比与重置倒计时多行并列时，严禁使用未定宽内联容器加 `justify-between` 粗暴推向右侧（会导致因百分比与倒计时字符数动态浮动产生明显的水平锯齿错位，且行内字号字重不同破坏垂直基线）；剩余百分比必须定宽右对齐并开启等宽数字（`w-[34px] shrink-0 text-right font-mono font-semibold tabular-nums`），倒计时定宽右对齐（`w-[48px] shrink-0 text-right text-[10px] tabular-nums`），并以账号级 `hasCd` 保位防止无倒计时行百分比右跳；容器与文本统一采用 `items-baseline`，时间窗图标挂载 `self-center`，实现全行文本基线水平绝对贯通（残差 $\le 0.5\text{px}$）。
## 移动端无硬线/无生硬嵌套框一体化规范（强制）

移动端（Header、Sheet 抽屉、弹出菜单、确认弹窗等）严禁使用生硬分割线（`border-b`/`border-t`）与层层嵌套的带实线边框小方盒（`border` + `bg-input/bg-panel`）：
1. **去硬线**：页面顶栏、抽屉头尾、菜单项之间严禁使用任何 `border-b` / `borderBottom` 水平实线分割线，依靠自然留白、字阶或高通透毛玻璃（`color-mix` + `backdrop-filter: blur(20px)`）过渡；
2. **去嵌套框**：弹窗正文、说明文字、回顾信息优先采用纯净排版（`text-ink-soft leading-relaxed`），次级容器仅允许轻柔无边框底衬（`bg-bg-panel rounded-2xl`），禁止套层带实线边框的小方盒；
3. **操作按钮**：取消/辅助类使用无边框浅色底钮（`bg-bg-panel text-ink`），强调类使用实色危险/品牌大钮，按压统一 `active:scale-[0.98]`。
4. **滚动守卫与等高骨架**：切会话/恢复滚动等程序化贴底守卫必须在用户主动触控/滚轮（`pointerdown`/`wheel`）介入或物理滚动向上移动（`step < -2` 且非高度收缩与离底）时即刻解除，防执行中流式推流或渐进式前插将用户上划视口强拽回底部；异步加载资源（如图片附件）占位必须与真实已加载网格完全同构（同容器/间距/单格尺寸），保证尺寸逐像素等高，防回包布局突变顶偏视口；切会话首屏历史位置恢复必须在 `useLayoutEffect`（Paint 之前）同步应用且首屏提交需尊重非贴底缓存，严禁在 `useEffect`（Paint 之后）跳变产生首帧正文至工具调用区的闪变；长会话已结束回合首屏必须持续补页至包含本回合 `user` 提问，严禁半截正文先上屏再被前插冲跑。
5. **顶部 UI 取色跟随主题（独立窗口防锁死兜底）**：浏览器标签页模式下 Chrome 顶部工具栏/状态栏必须跟随当前主题实时取色（`theme/index.ts` 的 `statusBarColorFor` 单点派生：浅色 `#ffffff` / 深色 `#1b1814`，`index.html` 首帧预载脚本同口径），禁止固定单一颜色造成深浅主题下的白条/黑条断层；已安装 PWA（WebAPK standalone）存在 Chromium 缺陷（issue 554055703：状态栏锁死安装期 manifest 色、忽略运行时 meta 变更），该模式下 `setStatusBarThemeColor` 必须识别 `display-mode: standalone` 且状态栏未覆盖页面（`statusBarOverlayInset() = 0`）时降级为 manifest 烘焙兜底色 `#1b1814`（manifest `theme_color` 与 `background_color` 保持同色），防止误设纯白导致系统选用深色图标压深底不可读；若该独立窗口已进边到边（状态栏透明、页面铺到状态栏之下，如开启 `chrome://flags/#web-app-short-edges-cutout-mode`），则必须跟随主题色，且应用外壳须以 `env(safe-area-inset-top)` 预留顶部安全区（与底部 `env(safe-area-inset-bottom)` 对称）。
6. **操作菜单图标对称与纯净单行**：移动端 Popover 菜单项（如会话操作弹窗）严禁裸放 emoji 与文本混排，必须使用定宽居中图标插槽（`w-5 flex items-center justify-center`）配合对称内边距与间距（`px-2.5` + `gap-2.5`），确保图标距边框与距文本左右对称等距且文本起始列严格左对齐；禁止在右侧堆叠次级小字或冗余箭头，保持单行纯左对齐，防止窄屏下主文本被挤压折行。
7. **消息流与输入框呼吸间距**：移动端会话流底部（`session-scroll`）与输入框外层容器保持 12px 标准呼吸留白（`pb-3` + `pt-1`），消除输出过程与回合统计栏贴紧输入卡片的局促感，兼顾视觉舒展与小屏空间利用。
8. **多阶段状态指示分层与互斥**：移动端会话状态呈现严格分层 —— 头部胶囊承载全局粗粒度阶段（派发中/排队中/启动中/执行中），消息流尾指示器（`BrandSpinner` + `activity-text`）严格绑定真实回合执行（`turnBusy` = running/awaiting/dispatching/sending，排除纯冷启动 `starting`），且必须受 `tailLoaded && items.length > 0 && !hasVisibleActivity(shown)` 门控约束，禁止与首屏加载中、空会话引导卡或流内既有活动块共现造成虚假 Working… 或多重 loading 污染。
9. **极简轻量通透滚动条（强制）**：桌面端与移动端统一采用 4px 极细纯视觉位置指示尺寸与低不透明度半透明滑块（`color-mix(in srgb, var(--ink) 12%~14%, transparent)`）+ 胶囊全圆角（`border-radius: 9999px`）；严禁在需自绘样式的容器上挂载 `scrollbar-width: thin` 或 `scrollbar-color`（Chromium/Blink 在 Windows 等平台会因此抑制 `::-webkit-scrollbar` 并退化为 12~17px 原生粗边、直角矩形与带箭头小三角控件，导致自绘圆角全盘失效），必须坚决采用 WebKit 伪元素自绘闭环并显式隐藏上下箭头按钮（`::-webkit-scrollbar-button { display: none; width: 0; height: 0; }`），彻底消除系统原生粗实线对界面的视觉分割与压迫感。
10. **折叠列表展开箭头与项手柄同轴对齐**：移动端折叠/展开行条卡（如等待发送队列）头部展开箭头（ChevronRight）与列表项首位手柄/图标（GripVertical）必须使用统一尺寸的定宽居中插槽（`h-5 w-5 flex items-center justify-center`）并保持同款间距（`gap-1.5`），严禁头部裸放小图标而列表项带 button 内边距导致纵向中心轴横向错位。
11. **控件行单行自适应与延迟分级**：移动端 Composer 底栏严禁使用 `flex-wrap` 导致模型与思考深度折行，必须保持单行（`flex min-w-0 items-center`）并由 ModelPicker 自适应 `truncate` 截断；已连接延迟指示器统一按三级颜色分级（$\le 1500\text{ms}$ 绿、$>1500\sim 3000\text{ms}$ 黄、$>3000\text{ms}$ 红），首页与会话页全局同构。
12. **多语言均衡排版与状态栏/启动屏消线**：移动端分段 Tab 栏等分宽度时，英文标签须采用字符长度均衡的精炼词汇（如 Sessions / Approvals / Crons / Usage，4 Tab 黄金等分）；PWA manifest 与 index.html 预载脚本须在首帧前将 theme-color 与 html 背景同步染为当前主题色，彻底消除 Android Chromium 状态栏 1dp 对比 Hairline；部分 Android 系统（如小米澎湃 OS/MIUI）在浅色状态栏下由 SystemUI 强制绘制 2~3px 灰色对比度分割线（`statusBarContrastEnforced` 机制，采样均匀 `#e6e6e6`），虽两侧均为纯白但该线由系统在 WebView 外层绘制、Web 端无权关闭，严禁盲目篡改 theme-color 或在页面顶端追加负边距试图修线导致更大色带割裂。
13. **PWA 图标与启动屏苹果风分工规范**：`any` 图标保持纯透明底金标（`icon-512.png`，内缩 62% 精致比例）；`maskable` 必须指向实底深色自适应图标（`icon-maskable-512.png`，满铺 `#1b1814` + 金标 74% 安全区）——WebAPK 自适应图标背景层是 Chromium 壳模板写死的纯白（`white_adaptive_ic_launcher_background`），透明 maskable 会让桌面图标呈现白底，故 maskable 必须自带不透明深底；`manifest.background_color` 与 `theme_color` 必须同为 `#1b1814`（前者=启动闪屏底色、后者=启动屏状态栏色，与 maskable 底色三者同源，杜绝启动时顶部白条或深色方块边界），代码侧 `FIXED_STATUS_BAR_COLOR` 也必须与该烘焙色一致（Chromium 锁色缺陷下状态栏底色锁死、仅图标跟随 meta，两者不同色会导致同色压同色不可读）；严禁外溢半透明 glow 漫射光晕导致浅色底泛黄发虚与顶部模糊；移动端 PWA 禁止声明桌面端 `window-controls-overlay`，杜绝系统冷启动 1dp 标题/导航分割线。
14. **Header/Footer 悬浮去线与幽灵控件流**：移动端顶部 Header（Logo 标题 + Tab 栏）与底部 Footer 严禁使用 100% 满宽水平实线（`border-b`/`border-t`），一律采用 `backdrop-filter: blur(16px)` 半透明悬浮底（`color-mix` 92% 主底色）；Tab 栏采用整体圆角内嵌底槽（Segmented Track）搭配绝对定位滑动高亮胶囊（`transition-all 200ms ease-out`）；Composer 内部子控件（模型选择、思考深度）严禁在卡片内再套小圆角边框（Box-in-Box），一律采用无边框幽灵触发器（Ghost Pill，`text-ink-soft` + 极淡微箭头 + `active:bg-bg-hover`），彻底释放 20% 横向排版空间防文字截断。
15. **单行折叠摘要箭头紧随文字（防右边缘漂移）**：移动端完成态工具摘要（`ToolSummary` / `WorkedForRow` / `ThinkingBlock`）等单行折叠条，标题文本严禁加 `flex-1` 且外层按钮严禁加 `w-full`；折叠箭头（`chevR`/`chevD`）必须紧挨摘要文本与状态徽标之后（`gap-2`），保持内容紧凑整体感，杜绝箭头被推至视口右边缘产生视觉断层。
16. **微型辅助状态指示与垂直留白压缩**：输入框底栏或辅助状态指示（如延迟 RTT、小字说明等）必须使用极微字号（`text-[9.5px]`）搭配 `leading-none` 消除 em 盒行高撑高，状态圆点采用定尺寸 CSS 徽标（`h-1.5 w-1.5`）而非文字字符；容器外边距严格控制（`mt-1` + `pb-1.5`），确保附加指示器后输入区底部总高度不膨胀，避免侵占上方消息可视流。
17. **新建会话即时快照与启动态直发投递**：远程新建会话 RPC（`session.create`）必须随响应携带完整会话投影（`SessionSummary`），移动端收到后先就地插入列表（`upsertSession`）再切路由，杜绝二次往返与白屏卡顿；发送入口排队忙碌判定（`queueBusy`）必须排除 `session.status === 'starting'`，启动期消息直接走 `session.send` 由服务端后台自动投递，杜绝首条消息滞留排队队列。
18. **锁屏/后台回前台重试对账与僵尸 Socket 探活（强制）**：移动端检测到回前台（`visibilitychange`/`pageshow`）时，严禁盲信 `connState === 'ready'` 假就绪态（锁屏挂起会导致底层 TCP 掐死但未派发 `onclose` 的僵尸连接），必须先以 2.5~3s 短超时探活（`probeAlive`）；探死立即强刷重建（`forceReconnect` 须预先摘除旧 socket 的全部事件监听防污染新连接，并清空在途请求），严禁放任尾窗请求在黑洞连接中耗满 20s 超时；对账循环（`syncForeground`）在连接未就绪时主动踢掉重连退避，对账失败以浮动悬浮胶囊提示重试，严禁插入文档流破坏滚动锚点；Header 刷新按钮 loading 必须持续锁定至网络与数据真实落地，并给出成功/失败触感与 Toast 反馈。
19. **远程隐藏会话定位与通知跳转文案精细化**：手机端可见性白名单（`isRemoteVisible`）过滤的会话（已归档/赛马/分支）在通知跳转与直达页缺失判定时，严禁使用粗暴笼统的「不可在手机查看」或误报「会话已删除」；必须通过 `session.locate` 轻量 RPC 精确查询生命周期类别（`archived`/`race`/`sidechat`），针对已归档明确提示「该会话已归档，请在电脑端还原后再查看」，杜绝把归档误报为删除或不可见。
20. **独立 PWA 杀后台多层持久化保障**：移动端独立 PWA 凭据持久化（`dualStorage`）必须采用 `localStorage + IndexedDB + Secure Cookie` 三层冗余架构；Cookie 仅保留必要凭据安全子集（`cookieSubset`，过滤易膨胀队列/草稿以严格满足 4KB 限制），在 Web Storage 被移动操作系统激进回收时作为底层降级自动双向水合回填，杜绝杀后台后凭据丢失掉回配对页。
21. **首页品牌大标题常驻与 Tab 切换拉霸动效联动**：移动端首页左上角严禁随 Tab 切换将大标题替换为汉字分区名（Tab 栏已承载导航心智），必须恒定常驻展示品牌 Logo + CyberSlots 文本；Logo 尺寸必须使用 36px 与 21px 半粗体文本墨迹（~20.5px）严格居中齐高（并与右侧 36px 搜索圆钮对称）；切换 Tab 必须通过 `pullingNonce` 驱动 3.2s 单次拉霸仪式动效（拉杆下压 100° → 回弹微震 → 三星依次爆亮），动效收敛后平滑切回常亮静态 BrandMark，赋予分段导航鲜活品牌互动反馈。
22. **移动端图片发送压缩与动态超时及队列自动补发保障**：移动端选图发送必须在前端经 Canvas 统一重采样压缩（最大边长 2048px，JPEG q0.9，PNG 预填白底防透明转黑；GIF/WebP 动图保留原样），严格将单图体积控制在 1MB 内；RPC 超时时间必须按载荷体积动态缩放（`15s + 8s/MB` 动态阶梯，上限 120s 对齐服务端去重 TTL）；超时退入本机兜底队列的消息必须挂载 5s 周期定时扫描器（`setInterval`）进行指数退避自动重派（5s→10s→…→120s）并复用原 `nonce` 幂等去重，杜绝因会话 idle 导致兜底消息永久卡死不再发送。
23. **流式正文滴漏平滑与回合收尾无缝交接**：移动端正文流式输出严禁以大块 dump 形式粗暴跳动，必须通过客户端滴漏缓冲区（`useDripText`，40ms 匀速释放 + ~320ms 有界排空）实现平滑打字机观感；严禁在构建展示列表时将同回合已落盘文字整段过滤置底（必须通过 `mergeStreamEcho` 分段前缀对齐原位保留已落盘正文并原位并入/追加流式尾巴；分叉退避模式下落盘正文仍原位不动、从尾部精准定位，保证文字与工具交错时序与桌面绝对一致）；思考过程（`ThinkingBlock`）在流式中默认折叠为单行状态条（脑子图标 + 中性墨流光 + 走表）降噪并支持手动展开；回合收尾（`turnEnded`/`updated`）严禁立即删除 `streamBySession` 实时气泡，必须标记 `ended` 定格并交由 `mergeStreamEcho` 与三段式落盘 refetch 逐步自然让位替换，杜绝收尾期消息列表回跳闪烁与正文短暂消失。
24. **远程发送队列操作回环确认与状态自愈**：跨端排队操作（enqueue/remove/move/steer）必须携带 `opId` 走渲染层 `remote:queue-op-ack` 真实双向回环确认，严禁在渲染层未实际落地前向手机返回假成功；遇到渲染重载/销毁必须立即失败触发手机端本机兜底队列，杜绝丢单；计划实施标记（`markPlanImplemented`）必须主进程落盘并广播渲染层双向对账，消除二次防抖覆盖。
25. **移动端国际化分流与内嵌选项分段 i18n 规范**：移动端中英文语言包必须严格纯净分流，中文文案禁止携带英文括号后缀（如 (Vision Bridge)/(STT) 等）以保持紧凑排版；设置页与表单内所有分段选择器（Segmented）与二级弹层（PushSettings/PushDeviceManager/SlashSheet）选项/提示/按钮必须全量接入 i18n 字典，严禁硬编码英文或写死中英混合；开启子项后的次级设置行必须使用独立语义标题（如「浏览器实例」/「运行模式」），严禁复用父级总开关 label 导致重名。
26. **移动端流内审批待办引导与计划评审全链路闭环**：流内等待审批行（`PermissionWaitRow`）严禁使用单薄易被忽略的纯文字行，必须采用微光底色胶囊卡片（`BrandSpinner` 脉冲 + 双层中性墨流光 + 副标题请求描述 + 右侧「去审批 →」快捷按钮）；计划评审抽屉卡（`ApprovalCard`）必须采用富文本 Markdown 排版（代码高亮与表格）并以金色宽幅主按钮（批准并执行）与次级线框按钮分层呈现；消息流内 Plan 计划卡（`PlanDocCard`）文末必须提供「按此计划实施」执行入口；计划实施（`markPlanImplemented`）必须与桌面端同构维护 `planImplemented` 状态机（未实施可点 -> 执行中 busy 置灰防重 -> 已实施 Check 勾选永久禁点），经 RPC 持久化与广播全端对账。
27. **会话锁定防误归档与跨端置顶状态机（强制）**：会话锁定（`meta.locked`）是核心防御性状态 —— 桌面端与移动端锁定会话一律禁用归档（悬浮/滑动提示「对话已锁定，请先解锁后再归档」），批量归档自动跳过；主进程 `SessionManager.setArchived` 与远程 RPC `session.setArchived` 统一硬拦截（RPC 拒绝并回 4011 错误码，前端回滚乐观移除）；移动端置顶会话从 Project/Chat 分组提出，归入列表最顶部独立 `PinnedGroup` 区块并与桌面同构展示 📌 徽标，锁定会话双端展示 🔒 徽标；跨端文案统一规范为「置顶对话 / 取消置顶」与「锁定对话 / 解锁对话」。
28. **移动端语音输入轻量微抽屉与单手黄金操作区规范（强制）**：语音转写浮层（`VoiceInputOverlay`）严禁使用多行分割、独立大停止按钮与绝对定位（`bottom-28`）悬空魔法值，必须作为输入卡片正上方的附着微抽屉（随输入框高度自然自适应升降，杜绝断层与遮挡）；一律采用轻柔通透毛玻璃卡片（`color-mix` + `backdrop-filter: blur(24px)` + 顶边高光内描边 `inset 0 1px 0`）；音频声浪柱（`VoiceWaveform`）采用 5 根对称高斯正弦分布，静音/倾听态挂载错峰微波呼吸动效（`.voice-wave-bar`，严禁缩退为点状横排省略号），发声随音量弹性拉伸；倾听态接入 `.activity-text` 双层流光，转写态尾随 2px 细圆角发光金色胶囊光标（`.voice-cursor`）；录音期间严格不回显至输入框（避免跳字干扰），仅在抽屉流式预览，结束录音时由 `finishVoiceInput` 一次性回显至输入框；录音控制按钮必须布局在输入框右侧（发送按钮左邻）大拇指单手舒适热区（Thumb Zone），录音中就地变形为红底白方块并挂载双层同心雷达波纹（`.voice-recording-active`），支持点按原位停止录音，发送按钮保持激活且录音中点击发送自动收敛语音并投递；表单/子抽屉/长文放大框（ExpandedInputSheet/CronSheet/RaceFireSheet）接入语音输入必须同构遵循此规范；录音期间直接点击保存/提交/发送按钮必须同步收录在途已识别与临时文本（finishVoiceInput），杜绝文本丢失；弹层关闭或组件卸载必须主动 abort 客户端连接并递增 epoch 销毁生命周期，防麦克风与异步回调悬挂。
29. **子代理任务卡动效赋能与极简紧凑状态机（强制）**：子代理卡片（`TaskCard`）双端严禁堆叠 `Delegating`、`Done` 或免审批（`autoApproved`）等冗余标签；执行态统一通过左侧 Bot 圆片挂载微型金色引力星轨 + 3 颗错峰脉冲星芒公转绕转（`engine-orbit-ring` + `brand-sparkle`），将 50~60px 横向空间全量释放给任务标题防截断；完成态静默收敛为纤细边框与静态中性浅底图标（去 Done，仅异常显式标红 Failed/标灰 Canceled），展开首位呈现性能指标与结论摘要。
30. **语音转写直连握手与错误透传规范（强制）**：移动端实时语音识别（STT）严禁在 WebSocket `onopen` 未确认阶段立即推送音频分片，必须等待服务端首帧确认（`code === 0`）后方可开启麦克风推流，防止触发服务端协议违规断连；连接关闭（如 1006 异常断开）时严禁以通用错误覆盖服务端下发的业务错误帧，必须优先透传 `lastServerError` 真实原因；腾讯云 ASR 等 URL 路径含参数的协议必须前置强校验必填参数（如 AppId），杜绝因参数残缺导致握手静默掐断。
31. **移动端 Markdown 裸围栏代码块解析与节点提取规范（强制）**：在 Markdown 围栏代码块渲染（`MdPre`/`MdCodeBlock`）中，裸 ``` 围栏（不带语言标识）由 react-markdown 产出的 `<code>` 子节点其 `className` 为 `undefined` 而非字符串；查找代码子节点时严禁按 `typeof className === 'string'` 过滤（会导致裸围栏子节点被判空、触发空块过滤而整块消失），必须统一取首个有效 ReactElement 子节点（`isValidElement(c)`），仅当 className 为 string 时再做 `language-` 解析，确保 ASCII 结构图、纯文本与无语言标记代码块完整渲染。
32. **移动端语音输入光标定位与选区智能替换规范（强制）**：移动端语音识别（STT）结束写回输入框时，严禁无脑追加拼接到文本末尾；必须优先基于用户当前光标位置插入（双重守卫：输入框交互实时记录 + 开始录音瞬间快照），存在选区时精准替换选中文本；纯中文相接严禁插入多余空格防汉字断裂，仅当英文/数字相接时智能补充单空格防单词粘连；写回后必须通过 setSelectionRange 将光标自动同步至插入内容末尾，实现连续无感输入。
33. **网络延迟卡片极简化与多链路选择抽屉（强制）**：移动端连接指示器（`ConnIndicator`）在已连接（`ready`）状态下严禁堆叠冗余「已连接」文字，仅保留状态圆点与延迟数（`● Nms`）；当可用连接服务器数量 $>1$ 时，首页底栏延迟卡片自动赋予微胶囊按钮交互与微型下拉箭头（`ChevronDown size={11}`），点击通过 `ServerSelectSheet` 悬浮抽屉即时切换网络链路；选择器抽屉严禁堆砌冗余解释说明文字，严格遵循去硬线纯净排版。
34. **跨端设置重写白名单透传守卫（强制）**：桌面端处理移动端心跳、设备注册或局部配置更新（如 `touchLastSeen` 重写 `settings.remote`）时，严禁使用排他性白名单重建配置对象，所有非受管扩展字段（如 `lanRelayEnabled`、`relayExtraUrls`、主题/语言偏好）必须全量透传保活，防止心跳节流回写时静默抹掉用户在桌面配置的独立开关与地址列表。
35. **移动端草稿图片自包含 Data URL 闭环与按会话纯内存生命周期（强制）**：移动端输入框图片附件（相册选图/剪贴板粘贴）经重采样压缩或 FileReader 读取完成后，必须同步将预览 URL（`previewUrl`）由临时的 `blob:` 升级为自包含 Base64 Data URL（`data:${mime};base64,...`）并主动调用 `URL.revokeObjectURL` 释放临时句柄，杜绝会话切换/DOM 卸载后因临时文件授权过期导致缩略图破裂或 `onerror` 误删；草稿图片仅在 `useRemoteStore.draftImages[sessionId]` 纯内存按会话隔离维护，严禁持久化至 localStorage（防超额撑爆），确保切会话原样恢复、发送成功即时清空、关闭应用自然释放。
36. **移动端输入框自适应撑高与长文放大快捷直达规范（强制）**：输入框采用 `scrollHeight` 动态撑高（初始保底 2 行 56px，对齐桌面端黄金触控比例防过矮失衡），最大高度封顶在 6 行（`max-h-44`）；双端会话、分支及展开模态输入框一律强制挂载 `.no-scrollbar` 视觉隐藏滚动条（严禁裸露细滑块破坏输入卡片一体感），同时完整保留手势与滚轮平滑滚动能力；内容超过五行（`input.split('\n').length > 5 || scrollHeight > 108`）时加号右侧默认直显放大按钮（`Maximize2`，`h-7 w-7` 圆角方块），点击直达长文全屏编辑弹层（`ExpandedInputSheet`），退回 $\le 5$ 行自动隐藏；长文编辑抽屉必须采用 `Sheet dock` 通栏贴底大抽屉模式（`h-[82vh]`）且 `textarea` 铺满整屏剩余高度，顶部增设把手与标题栏，底部关闭操作统一正名为「收起」（`collapse`），杜绝「取消」误导丢稿，与原输入框草稿无损保留心智严格对齐。
37. **移动端文件编辑卡片专属分派与长路径截断（强制）**：文件编辑工具（`toolKind === 'edit'`）必须在 `ToolStandalone` 中独立分派为 `EditCard` 矩形卡片（展示 `FileTypeIcon` 官方品牌图标与纯文件名截断，支持卡内展开 diff/patch 与 `+N / −N / A·M·D` 行数变更），严禁回退为普通工具行；`toolLabel` 与 `ToolLine` 动词与对象严格分工：存在独立对象时动词位恒定 `shrink-0` 绝不参与 flex 收缩与省略号截断（杜绝动词被压缩打上省略号如 `Searc...`），变长内容由对象位独占 `min-w-0 truncate` 吸收溢出；仅无独立对象时动词位才挂载 `min-w-0 truncate` 防撑宽单行推挤折叠箭头；行数变更必须采用 `inline-grid` 双列网格（`gridTemplateColumns: '4ch 4ch'` + `gap-x-2` 8px 恒定间距，单边增删缺失项以 `invisible` 占位保列位，杜绝单边增加时加号跑入减号列），折叠箭头必须使用 `w-4` 定宽右插槽恒定占位（无 detail 时留白保槽位），确保所有卡片右基准与数字列绝对垂直贯通。
38. **移动端 Popover 操作菜单等高与单容器纵向网格节奏（强制）**：移动端浮层选项菜单（如会话选项 ＋ 菜单）内部所有选项无论交互形式（整行点击按钮或内嵌胶囊选择器），必须使用统一的单项对称内边距（`px-2.5 py-2`）与绝对等高设计（`h-5` 插槽 + 内边距 = 36px），消除上疏下密；所有选项必须平铺在同一个父级单层容器下（`space-y-0.5` 统一 2px 垂直间隙），严禁在中间套层或硬塞额外的 `mt-*`/`pt-*` 导致行间距断层与不规则视觉断裂；纯文本标题（如「会话选项」）必须使用 `pl-[13px] pr-2.5` 精准补偿下方 `h-5`（20px）插槽居中 14px 图标带来的 3px 留白，使首字与首列图标墨迹在垂线上绝对贯通对齐（残差 0px），严禁直接套用 `px-2.5` 导致文字向外凸出；底部严禁常驻低频说明注脚，保持菜单轻量纯净。
39. **移动端提问卡单行贯穿与双端同构规范（强制）**：向用户提问卡片（`card.isQuestion`）严禁复用权限审批的横向挤压按钮（`flex-wrap flex-1`），每个预设选项必须独立占满一行（`w-full`），左侧统一为 22px 序号徽标（单选 1,2,3... / 多选未选序号、已选实色 `<Check>` 勾选），中间方案文本允许自然换行（`break-words leading-snug`）杜绝截断变形，右侧单选常驻浅色向右箭头；跳过选项（`reject_once`）自动抽离移至底部输入栏右侧，与自定义回答输入框（带文字变金色发送，空文字展示跳过/确认）动态联动。
40. **供应商凭据链探测与用量配额跨端同构（强制）**：供应商套餐余量与余额探测（`providerQuota`）由主进程作为 SSOT 统筹拉取，密钥只读探测必须覆盖全量受支持引擎配置链（含 DSH `.credentials.yaml`），严禁向渲染层或移动端泄露密钥明文；远程 RPC（`usage.providerQuota`）必须与桌面 IPC 保持同构参数透传（如 `dshEnabled`），确保双端配额展示数据源与生命周期绝对一致。
41. **已归档会话远程搜索白名单放行与归档专属作用域（强制）**：移动端检索已归档会话时严禁破坏 `isRemoteVisible` 普通活跃会话安全白名单；必须通过 `SearchSheet` 的 `archivedOnly` 模式携带归档 `sessionIds` 作用域向服务端发起 `session.search`，RPC 服务端定向放行该作用域内的已归档普通会话（仍排除 sidechat 与 race 角色会话）；正文命中跳转至 `#session/:id?archive=1` 携带 `searchHighlight` 实现只读消息平滑滚动与高亮引导。
42. **移动端半屏抽屉与弹窗手势关闭防误触规范（强制）**：移动端所有贴底抽屉与小弹窗（`Sheet dock` / 模型与思考深度 / 工作区文件 / 导出等）一律**彻底移除并禁用下拉拖拽手势关闭**（`Sheet` 底层彻底移除 touch 拖拽监听与橡皮筋阻尼）；`dismissable` 默认收拢为 `false` 杜绝点击外部遮罩误触关闭，弹窗**只能通过点击关闭按钮或系统回退键（`useBackIntercept`）关闭**；所有弹窗必须配备显式关闭按钮（X 或取消）；抽屉顶部严禁渲染多余的指示下拉小横杠手柄（handlebar/grabber/pill），顶栏保持平整纯净。
43. **圆角同心与药丸（rounded-full）准入契约（强制）**：嵌套容器内外圆角必须满足几何同心 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$（外层 `rounded-2xl` 必配内层 `rounded-xl`，外层 `rounded-xl` 必配内层 `rounded-lg`）；三级尺度阶梯：大容器/底槽 `rounded-2xl`、交互项/分段选项/过滤标签 `rounded-xl`、微角标 `rounded-md`；`rounded-full` 仅限 1:1 正圆（图标圆钮/状态点）与独立悬浮岛（如 FAB 坞），严禁在 `flex-wrap` 折行容器、`grid` 网格或矩形底槽选项卡内使用，多选/分段一律使用 `rounded-xl` 软圆角矩形并优先复用 `Segmented` 组件。
44. **移动端画面观测层零权限 CSS 横屏与双端钟差消除（强制）**：全屏画面观测（`LiveScreenOverlay`）横屏严禁依赖 `requestFullscreen` 与 `screen.orientation.lock`（在 iOS/非 PWA/系统方向锁下必挂且伴随系统提示弹窗），必须采用容器宽高互换与 `rotate(90deg)` 的纯 CSS 旋转方案铺满长边；手势落点、捏合平移与滚轮注入坐标必须同步执行逆旋转变换（$R(-90^\circ)$）防触控错位；手机物理旋转进入真横屏时自动退出 CSS 旋转防双重旋转；跨设备帧延迟计算严禁裸减时钟（双端非 NTP 对齐会产生负数延迟或误判超时丢帧），必须以观测到的最小滞后为动态物理基线（`skewRef`）做归零对齐，有效延迟与降级统计恒严格计算为 $\max(0, \text{rawLag} - \text{skewRef})$。
45. **移动端发送与在途操作 BrandSpinner 动效与状态机分流规范（强制）**：输入框发送按钮在消息派发或排队入队期间（`sending || enqueuing`）必须作为顶层在途分支渲染实色背景与白色 `BrandSpinner size={15}`，严禁仅以 `opacity` 变淡维持静态发送箭头，严禁因 `turnBusy` 粗暴包揽 `sending` 导致清空输入框瞬间误判闪现黑底「停止」方块按钮；仅当服务端确认接单且回合真实进入 `running/awaiting` 后方可平滑切入「停止」按钮；新建抽屉（`HomePage`）创建在途期间严禁使用全局粗粒度 `creating` 盲目触发 Chat 卡 loading，必须按目标级别（`creatingTarget`：chat/project/workspace）精确分流：仅当创建普通 Chat 时 Chat 卡展示 20px `BrandSpinner` 与「正在创建…」；点击项目或工作区时由被点击条目就地呈现 `BrandSpinner` 与金色高亮，Chat 卡恒定保持静态气泡与普通聊天文案，杜绝点项目引发 Chat 卡假 loading 错觉。
46. **跨端设置增量合并与主进程实时广播防覆盖规范（强制）**：复合配置对象（如 `engineDefaults`）在跨端修改时必须通过纯函数（`mergeEngineDefaultsPatch`）按引擎等逻辑维度细粒度合并，严禁使用端侧快照整表覆盖；空值（`''`/`null`）显式清空，`undefined` 保留原值防序列化丢键；所有修改 `settings` 的远程 RPC 入口（含 `settings.update`、`workspace.create` 与 `session.workspaceUpdate` 等）在落盘后必须统一通过 `broadcastSettings` 向桌面渲染层（`IPC.settingsChanged`）与移动端（`settings.updated`）即时广播最新快照，渲染层 `chatStore` 必须即时同步快照，彻底根除桌面端持陈旧快照在后续保存时回写覆盖踩踏，防止远程新建工作区被桌面侧栏降级为普通项目丢失命名。
47. **普通对话与工作区会话元信息分流与防内部临时路径暴露（强制）**：非代码项目的普通聊天会话（`chatMode !== 'work'`）底层在主进程会分配临时隔离 scratch 目录（如 `userData/scratch/<uuid>`），移动端全应用列表与卡片（会话卡片 `SessionCard`、搜索列表 `SearchSheet`、已归档列表 `ArchivePage`、首页项目分组 `HomePage`）严禁无守卫直取 `cwd` 导致 36 位内部 UUID 乱码暴露；必须以 `session.chatMode === 'work'` 为门禁分流：工作区会话显示文件夹图标（`folder`）+ 真实项目名，普通对话统一展示对话气泡图标（`MessageSquare`）+ `chat` 标识（项目分组展示 `聊天` / `Chats`），全端彻底杜绝底层临时路径与 UUID 泄露。
48. **双端 Markdown 技术排版与版面灰度平衡规范（强制）**：移动端正文行高恒定 1.78 + 93% 中性墨色，次级嵌套列表缩进紧凑收紧至 1.15em 防窄屏技术长句碎折行；桌面端段间距 0.7em（~10.5px）+ li 项间距 0.45em，表格去除封闭竖网格，仅保留极淡行横线 + 桌面端专属 tr:hover td 鼠标悬停行追踪防宽屏多列串行；坚决严守 Windows ClearType LCD 亚像素抗锯齿红线，禁止在正文使用产合成层的常驻 transform。
49. **移动端输入框上方 Rail 行条交互与同轴贯通对齐规范（强制）**：输入框上方可交互行条（待办 `PlanWidget` / 变更 `ChangesStatusPill` / 合流 `mergeBar` / 画面观测 `LiveScreenPill`）严禁右侧裸放生硬常驻 `X` 按钮破坏行动引导与视觉整洁；最右侧统一采用 `flex h-5 w-5 shrink-0 items-center justify-center` 定宽居中插槽内置 12px 浅灰微箭头（`ChevronRight`），箭头中心线固定在 $x = \text{width} - 22.0\text{px}$；箭头左侧附属文本统一采用 `gap-1.5`（6px 间距，严禁叠加 `mr-*`），右边缘绝对锁定在 $x = \text{width} - 38.0\text{px}$；关闭/忽略统一采用向左轻滑手势（`SwipeRail`，左滑露出胶囊形隐藏按钮或贯穿长滑直接隐藏，并带 4.5s 撤销 Toast 安全网）；待办展开子项图标槽规格必须与 Header 折叠箭头插槽（`h-5 w-5`）与间距（`gap-1.5`）严格同构，图标统一使用 13px `CircleCheck` / `Circle` / `BrandSpinner` 与正文 `TodoCard` 双端像素级同调，消除绿色裸勾与子项对号偏左错位。
50. **移动端会话首屏加载期发送与排队禁用守卫（强制）**：移动端切入会话在首屏消息拉取完成前（`!tailLoaded`），输入框虽可键入文字但底栏发送与在途排队按钮必须恒定保持禁用（`disabled={!tailLoaded}` + 半透明 `opacity: 0.3` + `disabled:pointer-events-none`）；全屏放大输入框（`ExpandedInputSheet`）与分支对话（`SideChatOverlay`）同构增加 `tailLoaded` 门控；`send()` 函数与键盘 Enter 发送必须前置 `if (!tailLoaded) return` 硬拦截，杜绝首屏未就绪时抢发消息造成在途乱序与视口竞态冲突。
51. **卡片进行态动效去边缘重叠与品牌星芒脉冲规范（强制）**：小卡片（如 `EditCard`）执行态严禁在外层已具边框时在内层边缘叠加相同色系 1px 扫描线（如 `card-sweep`），防止线条同位重影与圆角生硬切割；统一采用轻柔微金描边（`border-accent/25`）+ 柔焦底衬光晕（`shadow-[0_2px_12px_rgba(212,168,83,0.06)]`），进行态指示由 12px `BrandSpinner` 搭配中性墨流光（`.activity-text`）行内承载。
52. **客户端与移动端构建时间与元数据本地时区自适应规范（强制）**：移动端与桌面端展示系统构建时间、编译时间等生命周期元数据时，严禁直接透传展示构建期生成的原始 UTC ISO 字符串（如带 `T`/`.xxxZ` 零时区后缀）；必须统一通过运行设备宿主原生 `Date` 提取本地年月日时分秒并按 `YYYY-MM-DD HH:mm:ss` 格式化，自适应对齐用户手机/设备当前所在时区，保证多端排版紧凑整洁与时间感知无偏差。
53. **移动端表单与设置列表一体化分组卡片（Inset Grouped Card）规范（强制）**：移动端设置页与表单列表严禁使用「灰底外层容器（如 `p-1`/`space-y-1`）套白色独立圆角条目（`bg-bg rounded-xl`）」的双层嵌套框（Box-in-Box）模式，杜绝白条四周透出灰底边框与粗细不一的缝隙；必须采用一体化内嵌分组卡片（`rounded-2xl bg-bg-panel/75 overflow-hidden`）容器，移除外层内边距，内部行自然继承卡片背景并通过半透明微细线（`divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]`）分割，触碰整行高亮响应，实现全应用设置表单纯净、规整、无缝贯通。
54. **移动端重度任务顶格全屏沉浸与吸顶毛玻璃规范（强制）**：长文输入编辑（`ExpandedInputSheet`）、大表单向导（`RaceFireSheet`）与多维数据大看板（`UsageSheet`）等强输入态或多屏重度交互组件，一律禁止采用不满屏的贴底半窗抽屉（防软键盘弹起挤压剩余视口及顶部蒙层割裂），必须声明 `fullHeight: true` 顶格铺满 100% 视口（`h-[100dvh]`）；顶部统一配备吸顶高通透毛玻璃 Header（`backdrop-filter: blur(20px)` + `color-mix(var(--bg) 88%, transparent)`），内容区在其下方穿过隐去，关闭/操作入口恒定吸顶可达。
55. **移动端全屏弹层 Portal 顶层提升与图片手势缩放规范（强制）**：全屏模态弹窗与图片查看器（如 `Lightbox`）必须通过 `createPortal(..., document.body)` 挂载至顶层，严禁就地内嵌于消息列表等带 `mask-image` / `transform` 的包含块中导致底部被输入框等兄弟节点遮挡；移动端看图必须完整支持双指捏合缩放（Pinch-to-zoom 1x~4x）、双击放大至 2.5x / 还原、放大态单指平移（Pan）与打开即时收起软键盘，并在 1x 预留安全区（safe-area）保护。
56. **移动端 PWA 非侵入式更新与视口溢出防沉底规范（强制）**：移动端 PWA 严禁在检测到新版本构建戳时强行调用 `window.location.reload()` 粗暴重载正在运行的界面（会导致用户打字、阅读消息或对话在途时被打断，并在软键盘弹起态重载引发 WebKit/Chromium 视口错位冻结）；必须采用非侵入式悬浮更新胶囊（「发现新版本 · 立即更新」）交由用户自主掌控更新时机；主动触发更新重载前必须前置 `document.activeElement?.blur()` 失焦收起软键盘并预留布局平复期；顶层根容器（`html, body, #root`）必须声明严格的 `height: 100%; max-height: 100%; overflow: hidden`，严禁 `overflow-y` 默认 visible 或使用 `min-height: 100dvh` 导致 Standalone 模式下软重载因系统导航条/手势横条计算偏差产生纵向不可逆溢出与底部输入框沉底截断；会话页输入框容器底部必须挂载 `paddingBottom: 'max(6px, env(safe-area-inset-bottom, 0px))'` 确保在全面屏手势横条上方保持舒适安全呼吸感。
57. **移动端抽屉与弹出菜单同心圆角几何规范（强制）**：贴底抽屉（`Sheet dock`）顶部默认圆角收敛为 20px（`rounded-t-[20px]`），`cardClassName` 自定义圆角通过 `hasCustomRounded` 绝对穿透保护，严禁底层写死 28px 强制覆盖；搜索输入框必须采用标准 `rounded-[14px]` 圆角矩形，与外层顶部构成同心几何并辅以 `pt-3 pb-2` 舒适留白，严禁在方形外壳内使用两端全半圆胶囊（`rounded-[22px]`）造成弧线挤压打架；移动端 Popover 操作菜单（会话选项/标题操作/引擎切换/模型/思考深度/首页更多等）外层统一收敛为饱满克制的 `rounded-[20px]`，配合 `p-2`~`p-2.5` 内边距与内层 `rounded-xl`（12px）选项按钮达成黄金同心圆角（$R_{\text{outer}} - \text{padding} \approx R_{\text{inner}}$）；单行提示浮层（如 `planTipMenu` / `goalTipMenu`，高度 $\le 48\text{px}$）严禁套用 24px 大圆角导致两端挤压退化为畸变胶囊，必须使用 `rounded-2xl`（16px）+ `px-3.5 py-2.5` 保持自然平整卡片质感；网格按钮一律使用 `rounded-xl`，严禁在小尺寸上套用 16px 矮胖胶囊。
58. **双端输入框底栏首位等距与控制流去文字纯图标契约（强制）**：会话输入框底栏首位引擎图标与次位加号按钮的物理间距必须严格以引擎距输入框左内边缘间距为基准保持绝对等宽（桌面端 $12\text{px}$ `px-3 + ml-1.5` / 移动端 $8\text{px}$ `px-2 + ml-1`）；模式修饰开关（如 PlanToggle）在未激活与激活态下均保持纯图标呈现（严禁开合时冒出文字标签），彻底根除开合时的尺寸突变与推挤邻居按钮抖动；权限选择器在模式切换期间保持恒定常驻（严禁按 `isPlan` 生硬隐藏造成布局跳动 Layout Shift）；右侧多功能控制组（思考深度、上下文环、语音、发送按钮）必须由同一级 flex 容器统一持有相同的 gap 间距（$6\text{px}$），消除子容器嵌套导致的间隙失衡。
59. **多层嵌套弹层系统返回键自包含入栈与独立栈帧契约（强制）**：任何具备独立全屏或遮罩层级的二级/子级弹层（如目录浏览器 `FolderBrowser`、日期时间选择器、灯箱、确认框），必须在**组件内部自包含声明 `useBackIntercept(open, onClose)`** 挂载独立返回键栈帧，严禁依赖外层父组件拼凑拦截逻辑；父级弹层**严禁使用单 entry 复合判断**（如 `if (childOpen) setChildOpen(false); else onClose();`，这会导致关闭子级时父级唯一 history 栈帧被提前消费，二次返回直接击穿退出整个应用）；父子弹层各自持有独立生命周期 entry，返回键严格遵循先进后出（LIFO）逐级回退。
60. **移动端列表双向手势与动作圆盘安全边距契约（强制）**：卡片滑动手势露出动作圆盘时，背景圆盘尺寸（如 34px）加文字与外扩发光总高度必须严格小于卡片内容高（上下至少预留 $>6\text{px}$ 呼吸留白），深滑贯穿放大（$\le 1.08\text{x}$）与发光光晕（`box-shadow \le 3.5px`）在 `overflow: hidden` 容器内严禁顶格或被外壳截断；卡片滑动防抖（`onClickCapture`）必须放行露出按钮（`button[aria-label]`）点击，二次确认删除弹窗点击后必须立即关闭（零卡顿），严禁卡在后台网络 RPC 等待中造成界面假死。
61. **移动端高危不可逆操作管理专区卡片规范（强制）**：破坏性不可逆全量操作（如清空全部归档/全量清理）严禁以单行裸文本或孤儿小字随意散落在抽屉或浮层底部，必须采用结构化独立高危专区卡片（Danger Zone Card，`bg-err/5 border-err/20 rounded-2xl`）承载，左侧呈现标题、影响数量与不可逆风险提示，右侧配置规范线框胶囊按钮，点击触发二次确认弹窗，兼顾操作安全与视觉高级感。
62. **引擎会话级状态跨端投影规范（强制）**：桌面端 Composer 级引擎状态面（如 GoalBar 的 goal 状态）在手机端的可见性必须经 `SessionRuntimeView`（或专用 RPC 推送）投影同语义数据——引擎事件喂值、complete/clear 置 null、生命周期（展示/互斥/收起）双端同语义，严禁只做桌面渲染层本地态导致手机端状态面整体缺失（2026-09-06 GoalStatusPill 补齐前即此病：goal 只能在手机端发出、发出后无任何在途感知）。
63. **跨端目录选择器平滑过渡与多选分流契约（强制）**：目录浏览器在下钻或切换路径时，旧列表必须保留在 DOM 原位（仅挂载半透明 `opacity-40 pointer-events-none` 渐变指示），严禁按 `loading` 状态将旧列表整体卸载替换为居中 Spinner（会导致视口剧烈塌陷、白屏与闪烁）；多选操作必须采用独立 Checkbox 盲操区与下钻进入解耦，已选项跨层级持久暂存至购物车；桌面端全场景（新建对话、侧栏、工作区、定时任务）必须统一尊重 `settings.folderPickerMode` 偏好分流，多选选定自动智能提升为工作区。
64. **双端代码块折叠阈值与剩余行数对账契约（强制）**：AI 回答围栏代码块折叠（`MdCodeBlock.MdPre`）必须以用户配置的行数阈值（`codeCollapseThreshold`，默认 20）作为展示基线：折叠态必须完整展示阈值内的前 $N$ 行代码（`maxHeight` 精准补偿顶部内边距 `threshold * 1.55 * fontSize + 10px`），超出阈值的部分才折叠隐藏，严禁将阈值降格为布尔开关而将折叠态粗暴硬缩为 3~4 行预览；底部展开按钮文案必须精准对账超出阈值的真实剩余行数（`lines.length - threshold`），严禁与阈值脱节。
65. **双端 Markdown 表格容器防溢出与单元格元素列宽契约（强制）**：所有 Markdown 表格（`.md-body table`）必须声明 `display: block; width: max-content; max-width: 100%; overflow-x: auto;`，严格死守父级包含块（桌面 `max-w-3xl` / 移动全宽）边界，小表格紧凑自适应、超宽表格内部平滑横向滚动，严禁无界撑破外层布局；表格内可交互胶囊（如 `.file-chip`）必须声明独立最大宽度约束（`max-width: 18rem`），严禁依靠 `max-w-full` 在 auto-layout 表格计算中凭单行长路径独占列宽挤压邻列；表头单元格一律声明 `white-space: nowrap` 搭配轻量背景衬托，杜绝表头汉字被挤碎为单字竖排。
66. **移动端计划评审贴底大抽屉与主次操作收口契约（强制）**：技术实施方案评审（`card.planReview` / `planDocument`，如 `ExitPlanMode`）属于决策型重度长文阅读，一律禁止使用居中狭小浮动卡片（float Modal）与固定 `max-h-60` 盒体；必须自动升格为 85vh 贴底通栏大抽屉（`Sheet dock`，`h-[85vh] max-h-[88vh]`），正文声明 `flex-1 min-h-0 overflow-y-auto` 自适应撑满视口；坚决杜绝 Box-in-Box 多层嵌套实线边框，计划正文直接通铺在抽屉底色上；顶栏清洗底层方法名英文噪音（如 `ExitPlanMode...`），右置复制方案与关闭；操作区主次分明：首行单颗金色实色通栏大按钮「批准并执行」，次行横向双列并排「拒绝」与「总是允许」轻量线框按钮，严禁多颗全宽大按钮纵向堆叠抢占视口。
67. **跨端编辑态 git gutter 口径统一契约（强制）**：移动端文件编辑器（`CodeEditor`）的 git 行级色条必须复用只读 `CodeViewer` / 桌面 `FilePreview` 的同一套 `diffRows.computeLineDiff` + `sourcePreview.gutterKind` + `pv-diff-gutter-add/mod/del` 口径（add 绿 / mod 琥珀 / del 红，inset box-shadow 不占布局宽），严禁在编辑态另起一套 diff 或配色；编辑态 `lineDiff` 必须对未保存草稿实时重算，行号列以内容相等比较做 `memo`，草稿逐键变化但变更行集合未变时不得重排整列。
68. **双端 Mermaid 语法容错自愈与沙盒校验契约（强制）**：双端 Markdown 中的 Mermaid 流程图渲染（`MdMermaid`）必须接入 `mermaidRepair` 统一容错管线，坚持「原始源码优先」原则（原图合法绝不篡改）；初次 `mermaid.parse` 失败后由管线按序生成修复候选（方括号节点文本安全补引号并放行嵌套中括号与特殊形状、带空格/冒号/括号的 `subgraph` 标题分配安全显式 ID 并同步改写后续边引用、二者叠加）；所有修复候选必须在沙盒中再次经 `mermaid.parse` 校验通过方可送入渲染引擎，严禁向 `mermaid.render` 灌入未经校验的源码；全量候选校验失败后安全回退展示 `<pre><code>` 源码并保留一键复制，严禁在渲染组件内部散落硬编码正则临时补丁。
69. **移动端派生会话（Fork/切引擎）历史栈覆盖与草稿继承契约（强制）**：移动端由当前会话派生新会话（`forkChat`/`forkToEngine`）完成跳转时，严禁使用 `location.hash = ...` 产生额外历史压栈（会导致新会话中按物理返回键倒退回溯至原主会话，打破移动端返回直达首页的心智模型）；必须通过 `history.replaceState(null, '', '#session/' + newId)` 原位覆盖当前主会话历史并派发 `HashChangeEvent`，切换引擎抽屉必须在发起 RPC 前置收起以确保虚拟历史干净出栈；切换引擎（`forkToEngine`）派生新会话前必须将原会话输入框正文草稿（`drafts`）与图片附件（`draftImages`）无损复制迁移至新会话，原会话草稿原位保留，杜绝切引擎后输入框清空造成用户打字与配图丢失。
70. **移动端输入框内嵌图片草稿与顶栏 Rail 咬合契约（强制）**：图片附件草稿预览（`images`）在 DOM 层级上必须严格置于输入框卡片本体（`rounded-[24px]` / `rounded-2xl`）内部顶端，严禁外挂于输入卡片与上方 Rail 之间导致上方 TopRail Pill（等待发送队列、赛马、合流、Goal 状态）的 `-mb-px` 与 `border-b-0` 悬空断裂；缩略图统一定格为 `h-11 w-11`（44px，`rounded-lg`）+ 横向滚动，删除按钮统一采用极简暗色磨砂微胶囊按钮（`bg-black/65 text-white/90 backdrop-blur-md` + 9px 细线叉号），严禁高饱和度红圈；有图片时 `textarea` 顶部 padding 动态切换为 `pt-1.5`（无图片 `pt-3`），保持缩略图与文字正文 8px 呼吸间距，双端主输入框与分支对话严格同构。
71. **移动端赛马全链路天体星轨动效与去文字噪声规范（强制）**：赛马进行中状态指示严禁使用脱节的独立黄色/彩色状态圆点；进行态赛马图标圆片（`RaceHorseOrbitIcon`）、选手引擎图标（`RacerEngineBadge`）与赛程进度节点一律挂载顺时针金色引力公转星轨动效（`PlanetOrbit`，`engine-orbit-ring` + 错峰脉冲星芒）；首页赛马卡与 Rail 行条严禁堆叠「赛马进行中」、「进入赛场」或「赛马 · 」等冗余文字噪音，优先展示赛马任务标题并在右侧展示精炼环节名；首发赛马宿主会话必须复用 `autoTitleRemote` 自动截取前 24 字或异步生成 AI 标题，杜绝宿主残留「新会话」哨兵标题。
72. **首屏加载窗口触控意图捕获契约（强制）**：在会话数据加载中或整页 Loading 期（`!listLoaded || !session`），滚动容器尚未挂载（`listRef.current === null`）时，触摸跟踪器（`onTouchStart`）仍必须精准记录手势起点坐标与累计位移；严禁因容器未就绪直接 bail 导致加载期上滑对打断机制不可见，确保首屏消息上屏、恢复定时器与 ResizeObserver 均能感知打断信号保持视口位置并露出「回到底部」按钮，杜绝内容落地瞬间强拽回底部。
73. **移动端赛马初审实时预览、断连状态保留与完赛冲线契约（强制）**：AI 初审评审等待卡（`RaceDecisionCard`）必须周期拉取 `preJudge` 角色会话最新流式正文/思考行并以紧凑滚动区展示，桌面投影与 RPC 校验严禁排除内部临时角色 `preJudge`；锁屏/断连期间 `refreshRaces` 失败必须保留上一次成功列表快照，回前台三通道（`visibilitychange/pageshow/online`）与全量刷新（`refreshAll`）必须即刻补拉，详情页以 `racesLoaded` 区分同步中与真不存在以杜绝误报；完赛态（`stage === 'done'`）跑过角色（`sessions[role]` 存在）必须统一冲线收尾，泳道抽屉拉取严格分流加载中、加载失败与无内容三态，严禁将网络错误或加载中误显为「等待中」。
74. **移动端赛马决策闭环、人工放行二段确认与按需快轮询贴底契约（强制）**：移动端赛马全链路操作（采纳/批注/定稿/剔除/重试/放行）必须在 RPC 层与编排器同构状态门槛（不满足回 4009）；审计未通过人工放行（`RaceAuditCard`）与选手剔除（`EliminateLaneButton`）属于破坏性/交付级关键动作，必须采用 3s 武装自动复位的二段确认交互防误触；角色会话消息拉取（`race.messages`）在长回合场景必须支持末尾切片模式（`tail: true`，取末尾 limit 条），严禁仅从头部 offset 分页导致永远看不到最新输出；lane 直播抽屉打开期间对该角色消息执行 2s 按需快轮询并在关闭时立即停止，页面开起期间赛马投影轮询提速至 2.5s；直播抽屉必须挂载触控距离守卫：内容增加自动平滑贴底，用户主动向上翻看历史（距底 $>40\text{px}$）即刻解除跟随防强行拽回，滚动回到底部（$\le 40\text{px}$）自动恢复贴底。
75. **跨端 RPC 结果 null 语义保真与移动端数据容错契约（强制）**：跨端远程派发层（`RemoteService.handleClientRpc`）处理客户端 RPC 响应时，必须将 `null` 视为合法返回结果原样下发（仅在 `result === undefined` 时才补空对象 `{}`，严禁使用 `result ?? {}` 将 `null` 隐式篡改为 `{}`）；移动端各类消费抽屉与组件（如 `UndoSheet`、`SlashSheet`）必须遵循防御性编程，对非标、历史版本或空快照场景严格校验嵌套字段（如 `Array.isArray(preview?.files)`），未命中合法结构统一优雅降级（如无快照分支），杜绝因上游响应形态偏差直接穿透引发未捕获 `TypeError` 导致 ErrorBoundary 整页崩溃。
76. **赛马结果汇报跨端投影与宿主回看入口存续契约（强制）**：桌面 `UnifiedMessage.raceResult` 必须随远程消息投影（`RemoteRaceResult`）下发并在手机端以同构结果卡渲染，严禁在 `toRemoteMessages` 中剥离该字段导致手机端把最终方案降级为普通用户气泡；宿主会话的赛马入口生命周期必须覆盖正常交付态（`stage === 'done'` 且已产出最终方案时常驻「最终方案 vN」入口并可直接开抽屉回看），严禁赛马跑完即入口消失。
77. **待合流分支徽标无界纯色块与去描边契约（强制）**：桌面与移动端会话列表待合流分支徽标（`.wt-branch-badge`）一律采用轻柔清透的 18% 无界纯色块（待合流金色 `var(--accent)` / 冲突琥珀 `var(--warn)`），严禁添加实线边框或内描边（`box-shadow: inset` / `border`）导致白底卡片呈现生硬深色圆圈，保持全界面无硬线与纯净留白。
78. **跨平台项目路径身份与会话分组归一规范（强制）**：跨端会话列表与分组（`HomePage`/`ArchivePage`/桌面 `Sidebar`）严禁直接以未处理的原始 `cwd` 或 `worktreeSource` 字符串作为分组/折叠 Key（跨平台与不同调用栈会产生正反斜杠、大小写或尾斜杠差异，导致同一项目分裂为多个同名分组）；必须通过归一化函数 `projectPathKey`（正斜杠 + 去尾斜杠 + 小写）作为唯一比较键，标题展示保留原始真实基名；主进程新建会话落盘前必须经 `normalizeWorkspacePath` 原生分隔符归一，从源头消灭脏路径。
79. **移动端会话列表引擎启动态去金点降噪契约（强制）**：移动端会话列表卡片（`SessionCard`）严禁在引擎握手冷启动态（`starting`）下绘制状态圆点或指示图标（用户决策：移动端无人关注底层引擎握手进度，单独金点易被误读为未读消息或进行中任务造成视觉噪音）；该状态在手机端列表静默呈现、不绘制任何状态图标，左滑归档拦截（`archiveStartingToast`）与会话内顶栏启动中胶囊保持不变；桌面端侧栏与总控台静态金点映射不受影响。
80. **输入框上方叠层行条（TopRails）层级顺序与赛马横条原地展开契约（强制）**：桌面端（`Composer.tsx` 的 `TopRails`）与移动端（`SessionPage.tsx`）输入框上方叠层行条卡片必须保持严格一致的垂直视觉层级：隔离检出合流行条具有最高优先级置于最首位，整组行条严格按 `Worktree 合流 → 定时任务去向 → 等待发送队列 → 待办清单 → 赛马状态 → 文件改动 → 目标/画面观测` 依序向下堆叠；赛马状态（`RaceStatusPill` / `MobileRaceStatusPill`）必须作为标准行条嵌入输入框上方叠层上卡（容器内缩、底边 `-mb-px` 紧贴输入框顶边），严禁使用绝对定位悬浮药丸；点击头部必须通过 `CollapsibleGroup` / `.collapsible` 在原地平滑展开/收起成员态势网格，严禁在外部唤起遮挡正文的 Popover 浮层或全屏/半屏底部抽屉。
81. **双端工具与任务卡片失败态去红框与中性边框收敛契约（强制）**：文件编辑卡（`EditCard`）、子代理任务卡（`TaskCard`）与工作流卡（`WorkflowCard`）等卡片容器在终态失败时（`status === 'failed'`）外层一律使用中性纤细边框（`border-line`），严禁使用带色的红色边框（`border-err` / `border-err/30`）造成刺眼视觉重心与版面割裂；失败语义完全由右侧显式标红的 `Failed` 状态文字（`text-err`）承担，卡片外框双端恒定保持纯净克制。
82. **移动端手势深滑与按钮归档状态解耦契约（强制）**：移动端会话卡（`SessionCard`）两段式归档生命周期中，「松手归档」是手势长距离深滑（`dist >= COMMIT_DEEP`）时未松手阶段的手势操作提示，严禁与展开态点击「归档」按钮混淆；执行归档离场动画（`executeArchive`）必须显式解耦触发来源（`fromDeepSwipe`），点击按钮归档期间按钮文案与状态必须恒定保持「归档」（`t('archive')`），严禁跳变为「松手归档」；相关提示全量接入双端 i18n 字典（`releaseToArchive`），杜绝原生 DOM 字符串硬编码。
83. **移动端合流抽屉极简无感闭环与就地微动效契约（强制）**：移动端 Git Worktree 合流抽屉（`WorktreeMergeSheet`）严禁硬编码死板最小高度（如 `min-h-[30vh]`）导致大按钮悬浮下方留出大块空白死区，必须采用随内容自然包裹（Hug Content）并由 `px-4 pb-4` 优雅收口；合流与提交过程中严禁提前清空提交结果横幅导致卡片高度剧烈坍塌与抖动（Zero Jitter）；执行完成必须采用就地微动效（Button Morphing）与轻震反馈（按钮平滑过渡为翡翠绿 `var(--ok)` 并原地突变为 Check 成功态、条目点亮绿勾并展示提交短哈希）；保持 600ms 定格确认期后自动触发顺滑离场动效（`sheet-dock-out` 240ms）并由顶层弹出全局 Toast 提示，严禁迫使用户二次点击多余的「完成」按钮，达成无感优雅闭环。
84. **移动端会话列表树形血统导轨与折叠高亮契约（强制）**：移动端会话列表（`sessionTree.tsx` / `HomePage.tsx`）分支导轨（`BranchRail`）必须外置于卡片行的父级容器（脱离 `.collapsible` 的 `overflow:hidden` 裁剪范围），从上一卡片底边（`top: -8px`）无缝垂直延伸至本卡底边（`bottom: 0`），杜绝间隙断裂与双重半透明叠加变色；主干线严格锚定在 `left: 1px` 与主对话卡片左边缘共线贯通，拐弯严格采用符合卡片大圆角规范的 16px 弧度（`rounded-bl-[16px]`），导轨色彩恒定收敛为 11% 极淡微墨色（`color-mix(in srgb, var(--ink) 11%, transparent)`）；多级分支（`depth >= 2`）仅连接直接父级（`left: 18px`），最左侧严禁绘制孤立悬空的贯穿断头线；父会话折叠子分支后，折叠图标必须自动激活金色品牌 Accent 高亮（`var(--accent-soft)` 柔金底、`var(--accent)` 文字与 1px 金环轮廓），展开态保持低调中性灰，提升可感知性。
85. **移动端横向滚动容器角标零溢出与防裁剪契约（强制）**：包含悬挂角标（如缩略图右上角删除按钮、未读/操作徽章）的横向滚动容器（`overflow-x-auto`，W3C 规范下纵向隐式产生裁剪边界）中，子项内部绝对定位角标严禁使用负坐标（如 `-top-1 -right-1`）向外探出容器内容区导致顶部或右侧被削平截断；子项外包层必须通过正向内边距（如 `pt-1 pr-1` 或 `pt-1.5 pr-1.5`）开辟专属呼吸槽，角标正向锚定在 `top-0 right-0`，使角标像素全部收敛在子项边界内；滚动容器挂载 `.no-scrollbar` 隐藏原生粗边，并在垂直方向保留充裕内边距（`py-1`），彻底根除各端切头截断。
86. **移动端套餐余量网格对齐与重置倒计时纵向贯通契约（强制）**：移动端套餐余量（`ProviderQuotaRow`，如 Kimi 5小时与7天窗口）多时间窗并列时，严禁使用单行 `justify-between` 将百分比与恢复时间作为一个整体内联 Flex 容器粗暴右对齐（会导致不同字符长度的倒计时将「恢复」二字向左反向推挤形成视觉台阶）；必须采用 CSS Grid 弹性三列排布（`grid-cols-[1fr_auto_auto]` 或无倒计时自适应 `grid-cols-[1fr_auto]`），第 1 列标签左对齐撑满剩余空间，第 2 列百分比 `justify-self-end text-right` 保证 `%` 号绝对右对齐，第 3 列恢复时间 `justify-self-start text-left` 保证多行「恢复」二字在同一垂线基准绝对对齐（残差 0px），彻底消除字符长度漂移带来的排版锯齿。
87. **移动端时间与日期选择主题化抽屉契约（强制）**：移动端表单（定时任务 OncePicker / CronBuilder 等）严禁直接使用 HTML 原生 `<input type="date">`、`<input type="time">` 或 `<input type="datetime-local">` 控件（移动浏览器与 PWA 会唤起操作系统白底灰框原生滚轮或表盘，严重割裂暗黑/明亮主题与通透设计）；必须统一采用项目自研的贴底主题化抽屉（`DatePickerSheet` / `TimePickerSheet`），提供平滑滚动列、常用快捷时段 chips、大字符居中预览与触觉反馈（haptics）；会话顶栏定时任务角标（CalendarClock）与桌面端保持同构，只要绑定任务数 $>0$ 必须恒定展示图标与数量数字（如 1、2），严禁因仅 1 个任务隐藏数字。
88. **隔离工作区快速提交零产出（noop）中性反馈契约（强制）**：隔离区脏改动在点击立即提交前若已被外部或 AI 提交或还原，提交结果为零产出（`noop`）时，双端界面必须以中性信息横幅显式告知隔离区已是干净状态，严禁仅置灰按钮让用户无法判定成败，严禁误弹「已提交」成功 Toast。
89. **内置浏览器弹出窗双层顶栏对齐与书签条心智契约（强制）**：内置浏览器必须严格遵循 Google Chrome 经典顶栏层级架构（顶层 36px 页签条 + 次层 38px 导航工具栏 = 74px，总高严格与主进程 `POPUP_CHROME_TOTAL_H` 对齐），严禁将工具栏/地址栏置于页签栏上方造成层级倒错；活动页签贴底与工具栏背景同色融合，原生窗口控制三键（`titleBarOverlay`）高度严格对齐顶部页签条（36px）；次层工具栏搭载大圆角全圆胶囊 Omnibox 地址栏（`border-radius: 9999px`，高 28px）；书签条在内嵌与弹出模式下均恒定置于工具/地址栏下方，贴合桌面浏览器标准操作心智。
90. **移动端整页/面板级等待与大场面拉霸动效契约（强制）**：全屏或容器宽高 $\ge 300\text{px} \times 60\text{px}$ 的整页未就绪态（如用量统计 `UsageStatsTab` 首次加载、会话详情 `SessionPage` 冷启动/重连握手 `!listLoaded`/`!session`）必须使用 `BrandHero size={56}` 搭配 `.hero-in` 错峰入场动效，与桌面端 `UsageView` 及移动端 `HomePage` 首屏占位保持同构；行内 `BrandSpinner`（推荐 11~18px）严禁放大至 32px 充当大场面等待导致视觉空旷单薄；切入会话时的毫秒级瞬态消息拉取（`!tailLoaded`）维持轻量指示，防 3.2s 长周期动效被腰斩闪烁。
91. **移动端二级抽屉高抽屉压制与防底层透出契约（强制）**：在已有抽屉（如新建工作区、定时任务、导出）之上弹出的二级/子级全功能抽屉（如目录浏览器 `FolderBrowser`），卡片容器必须声明固定的高抽屉规格（`h-[88vh] max-h-[88vh]`）与 `z-50` 顶层遮罩（`bg-black/50 backdrop-blur-sm`），严禁未设固定高度仅凭 `max-h` 随内容自适应缩放（在少项或空列表时卡片高度塌缩，导致底层高达 82vh 的一级抽屉 Header 顶栏及关闭按钮在二级抽屉上方大面积透出造成视觉混乱）；高抽屉卡片顶部（12vh）在几何上必须绝对高出并压制一级抽屉（18vh），从物理上彻底遮蔽一级抽屉 Header，确保上方露出的背景纯净虚化。
92. **移动端下拉浮层零文档流挤占与绝对定位契约（强制）**：抽屉与卡片内的下拉/弹出菜单（如排序选项、筛选菜单），必须采用绝对定位浮层（`absolute right-0 top-full mt-2 z-40`）结合全屏透明遮罩（`fixed inset-0 z-30`，点击外部自然关闭）与 `pop-in` 动效；严禁作为普通块级元素插入 DOM 文档流（会挤压推移下方的列表项，并将贴底弹性抽屉的高度撑大导致整个抽屉顶栏瞬间向上窜升数十至上百像素产生恶性视觉跳动）。
93. **跨端图片灯箱受控画廊与多图切换契约（强制）**：全应用图片放大预览（`Lightbox`）必须统一接入受控多图画廊契约（`srcs: ReadonlyArray<LightboxSlot>` + `index: number | null` + `onIndexChange`），严禁单图孤立查看；同组多图时桌面支持悬浮翻页箭头、等宽 `n / m` 计数与键盘 ←→ 键（焦点在输入框等可编辑区必须守卫让位），移动端 1x 原始大小时支持单指水平手势滑动换图（松手 $\ge 60\text{px}$ 或 $v \ge 0.4\text{px/ms}$ 切换，边界施加 0.35 柔和阻尼跟手反馈，放大态 $scale > 1$ 严格锁定平移），单图时彻底隐去箭头与计数；损坏/丢失图片槽位统一标记为不可用特殊值（`LIGHTBOX_FAILED`）并渲染「图片不可用」占位，左右导航自动跳过损坏槽位，绝不无限转圈。
94. **赛马环节重跑与改选手入口上下文收归契约（强制）**：赛马重跑与选手配置调整严禁在顶栏等全局位置悬挂脱节按钮；必须严格收归环节上下文（选策略页「重跑规划/调整选手」、方案评审页「重新出方案/调整选手」、错误横幅「重选策略/调整选手/重试当前阶段」）；选手改动保存后由编排器感知停摆状态自动重跑，与桌面 RaceView/JudgePanel 保持统一心智。
95. **移动端赛马执行过程抽屉与主对话统一流渲染管线契约（强制）**：赛马角色执行过程抽屉（`RaceLaneSheet`）与主对话（`SessionPage`）必须全量共享同一条流渲染出口（`StreamItems`：`buildRenderItems` / `StreamItemNode` / `RenderItemNode`）；严禁在泳道抽屉中将 `thinking`、`tool_call`、`text` 拍平成裸文字单行；已结束回合过程块必须统一折叠收起为 `Worked for Xs`（思考原文不裸露），进行中回合保持活动窗与思考块动态展开；赛马泳道通过 `{ hideTurnStats: true }` 过滤掉各回合 token 统计行（由抽屉头部统一展示累计 token，保持折叠边界有效）；抽屉内必须集成流式贴底跟随、上划解锁、回到底部悬浮钮（`BackToBottom`）以及角色审批直通横幅（解决角色会话不入侧栏导致审批卡死问题），离场动画期间通过 `lastRoleRef` 锁定最后一份渲染上下文杜绝闪空白屏。
96. **移动端列表容器滚动条槽位恒定防抖规范（强制）**：包含动态展开/折叠、筛选或分页切换的长列表容器（如首页 `HomePage` 会话列表、`ArchivePage` 归档列表），必须挂载 `.scrollbar-stable`（`scrollbar-gutter: stable`）常驻预留滚动条槽位，并搭配 `pl-4 pr-3` 对称呼吸留白补偿；严禁因内容动态增减导致垂直滚动条出现/消失引发容器可用宽度突变（4px~12px 剧烈横向抽搐或宽度缩放），确保各端在折叠/展开与切 Tab 期间排版宽度绝对恒定。
97. **移动端变更对比在途状态保持与关闭按钮视觉对齐契约（强制）**：移动端工作区代码差异视图（`ChangeDiffView`）首次定位第一个 hunk（`data-first-hunk`）必须限定在首次载入且数据归属匹配时（`loadedPathRef.current === path` 且首次触达），在途数据刷新（AI 执行推进 `workspaceRefreshKey`）严禁重复触发 `scrollIntoView`，杜绝用户横向浏览时长代码被暴力拉回最左侧，且刷新期间必须保留用户已手动展开的代码折叠上下文；头部文件统计（`DiffStat`）必须按详情栏关闭按钮内居中图标的可见墨迹右缘（约 25px）做等幅内缩补偿（`mr-2.5`），确保 `−N` 墨迹绝对不越过右上角关闭按钮。
98. **定时任务绑定目标不设限与并行全局并发窗口信号量受控契约（强制）**：定时任务绑定多会话目标时，串行与并行均不设绑定目标数量上限（彻底撤销 `CRON_PARALLEL_MAX_TARGETS` 限制）；为防止并发执行耗尽系统资源、本机内存与供应商并发限制，底层并行派发严禁 Promise.all 全量瞬时并发，必须通过全局信号量（`settings.cronParallelConcurrency`，1–20，默认 5）控制在途并发峰值（所有并行 run 共享槽位，两任务同时触发也不超额，等槽 item 保持 pending 不伪造进度，空出即派、其余原地等槽）；并发窗口设置由双端定时任务编辑表单在「执行方式=并行」旁就地展示与输入，失焦即存入全局配置持久化记住，新建/编辑自动继承；移动端按设置准入契约严禁放入设置页通用区。
99. **移动端设置项准入与桌面专有入口彻底下架契约（强制）**：移动端设置页（`SettingsPage`）必须严格恪守「手机端设置项准入原则」——仅展示手机端能实际触发/参与且直接影响移动端体验的设置项；严禁将 Windows 桌面窗口专有行为（如 `closeBehavior` 缩到托盘/退出）或桌面独占重度配置（如 `vision` 视觉 MCP 转写模型/超时）在手机端保留任何交互入口造成认知割裂；为兼容历史 PWA 离线/缓存包（防止旧包读不到 `settings.closeBehavior` 或 `settings.vision.enabled` 发生白屏），公共投影（`settingsProjection.ts`）与协议类型（`protocol.ts`）必须保留只读字段打标兼容，无写入入口。
100. **会话专属定时任务视图精简与去向抽屉信息/操作层级分流契约（强制）**：会话专属定时任务视图（桌面 `ScheduledView` 与移动端 `CronSheet` 的 `scoped` 模式）严禁复读宿主会话已知上下文：任务卡片必须隐藏「绑定对话名」与「工作区 cwd」chip，仅展示任务自身核心配置；会话专属视角严禁提供逃逸到全局「全部任务」的跳转入口或切换器，恒定锁定当前会话任务范围。贴底把关/去向抽屉（如 `CronRail`）中，待处理任务清单必须采用扁平无外框信息区与极淡细线分隔，严禁使用带描边卡片、独立图标方块或伪跳转箭头导致信息条与操作按钮视觉混淆；底部操作按钮必须建立严格的视觉层级分流（实色 accent 强化主操作、轻量描边次级操作、浅底无边框中性操作），达成一目了然的信息与操作分水岭。
101. **移动端弹出菜单测量式锚定与实体背景遮蔽契约（强制）**：移动端基于 `useEnterLeave` 状态机弹出的所有锚定菜单与操作浮层（如会话选项 ＋、切换引擎、标题操作、Plan/Goal 提示等），内层卡片容器必须严格挂载测量式定位样式（`style={{ ...popupStyle(), background: 'var(--bg)', ... }}`）与实体主题底色（`var(--bg)`）；严禁漏传 style 导致卡片回退至 `fixed inset-0` 遮罩左上角（跑顶）或背景透明透视底层消息文字产生混淆；`popupStyle` 必须内置视口越界夹紧与 `!r` 几何缺失安全兜底。
102. **桌面端模型选择器统一与单体算力卡归口契约（强制）**：全引擎（codex / omp / claude / kimi / dsh / opencode）必须统一复用 `ModelPicker` 复合算力仪表盘，严禁针对单个引擎另起专属选择器组件造成架构与交互割裂；多 Provider 分组、悬浮能力详情卡、快捷键循环切模型（`Ctrl+M`）与思考深度星尘能量轨必须在统一组件内就地内嵌收口；主输入框与 Sidechat 严禁添加引擎特定选择器条件分支。
103. **双端 Sidechat 分支输入框圆角同构与幽灵语音按钮契约（强制）**：桌面与移动端 Sidechat 分支对话输入框外层卡片圆角必须与主输入框严格同构（`rounded-[24px]`，严禁残留 16px `rounded-2xl` 或 `rounded-xl`）；移动端语音按钮在未录音态必须保持透明幽灵按钮，严禁误设灰底色；底栏各控件统一以 32px 齐高，并在右侧统一收拢于单一 Flex 容器保持 `gap-1.5`（6px）等距排布。
104. **内置浏览器弹出窗会话微胶囊归属标识与点击定位契约（强制）**：弹出浏览器独立窗口（`popup.html`）顶部页签栏（`#tabs`）最左端首位必须挂载所属会话微胶囊（`.session-pill`，对话图标 + 标题截断 + 右侧半透明分割线），防止多会话并发时弹窗归属迷失及批注/报错路由混淆；胶囊必须支持双语 Tooltip 悬浮展示完整会话名与工作区路径，设置 `-webkit-app-region: no-drag` 并绑定点击事件，通过 `webFocusSession` 唤回主程序前台并广播 `session:activate` 自动在侧栏展开定位该会话；内嵌面板书签栏支持在更多菜单中按需折叠并持久化记忆（`cs.webShowBookmarks`），默认释放垂直空间给网页视图。
105. **移动端赛马全链路回路与克制苹果风规范（强制）**：输入框上方赛马条（`MobileRaceStatusPill`）必须覆盖 `delivered === false` 意外终结态防蒸发，并在角色会话内自适应提供「返回宿主」与「查看赛马」双回路；加号菜单根据活跃状态智能分流（活跃直达赛场免阻断 Toast，已完赛分流发起与回看）；首页专属看板条必须严格排除所属对话已归档或已删除的赛马（`parent.archivedAt` 或不存在），与桌面总控台口径绝对对齐；赛马页面坚决贯彻极简克制苹果风（统一 `bg-bg-panel`，严禁页游式彩色渐变、大发光阴影与 Emoji 堆砌，采纳方案仅以静默浅灰淡金微胶囊提示），阶段轨道贯穿横线必须与圆圈中心几何绝对重合（$y=15.0\text{px}$ 残差 $0.0\text{px}$），角色末尾与统计卡保持 `mb-3` 呼吸留白，彻底废除「直播」术语并统一正名为「执行过程」。
106. **移动端滚动容器顶部动态羽化渐变遮罩与上下对称契约（强制）**：移动端首页（`HomePage`）、会话页（`SessionPage`）与分支抽屉（`SideChatOverlay`）的滚动容器在向上滚动（`scrollTop > 2`）时，必须动态挂载 36px 顶部线性渐变羽化遮罩（首页与底部 36px 遮罩形成完全同宽的上下对称：`linear-gradient(to bottom, transparent 0px, #000 36px, #000 calc(100% - 36px), transparent 100%)` 双轨 WebkitMaskImage / maskImage）；严禁直接由 `overflow-y-auto` 容器边界在 Header/Tab 底边硬切削平内容字头与卡片；处于或滚回最顶端（`scrollTop <= 2`）时顶部遮罩必须自动收回恢复 `#000`（或 `undefined`），确保首屏卡片与文本 100% 实色清晰。
107. **移动端模型与思考深度纯净微排版与色彩契约（强制）**：移动端输入框底栏模型与思考深度选择器（`ModelEffortPicker`）严禁使用斜线 `/` 符号分割，严禁包裹外层底色胶囊（去 Box-in-Box 盒套盒），严禁在 compact 底栏中展示下拉箭头（全量释放宽度防截断）；两者并排使用 `gap-1.5` 自然留白；模型名称严禁使用常驻渐变遮罩（如 `.fade-text-right` 会无条件遮罩末尾 14px 导致末尾字符虚化缺损），必须使用标准 `truncate` 实色保真并在 compact 模式放宽至 `max-w-[44vw]`；思考深度严格遵守色彩契约：所有档位（含最大档 Max）双端统一保持中性墨色并微调为小半号字阶（`text-[10.5px] font-medium text-ink-soft`），不加粗、不带金色、无流光动效，在各主题下保持纯净自然；模型选择器弹层搜索输入框占位符必须统一使用专属国际化词条 `modelSearchPlaceholder`（中文「搜索模型…」/ 英文「Search models…」），严禁复用或混用首页会话/工作区搜索词条（`searchPlaceholder`）导致语境割裂。
108. **向用户提问自定义回答全链路持久化与状态机闭环契约（强制）**：向用户提问卡片（`ask_user`）支持自定义自由文本作答（`note` / `Other`），在主进程（`SessionManager.answerPermission`）、引擎适配层与渲染层（`chatStore`）必须形成完整闭环：用户未选预设选项直接提交自定义回答时，主进程必须持久化 `answeredNote` 并赋予 `'__note__'` 哨兵状态（`answeredOptionId = '__note__'`），引擎适配器（如 `KimiKapAdapter`）在派发 `permission.resolved` 事件时必须完整透传 `note` 字段，渲染层必须优先按 `effectiveNote` 定格展示为自定义回答内容，严禁因缺省选项 ID 将用户的自定义输入误判为取消或已跳过（`__cancelled__`）。
109. **移动端提问回退原图恢复与草稿闭环契约（强制）**：移动端执行提问级回退（`session.undo` / `handleConfirmUndo`）时，必须将原提问文本与图片附件完整恢复至输入框；服务端必须将物理路径图片转为 Base64 Data URL（`images` 字段）下发，移动端前端必须将 `images` 解析为 `LocalImage` 注入 `draftImages` 并立即聚焦输入框，严禁仅回填正文而丢弃配图草稿导致还原断层。
110. **双端代码编辑卡片真实数据呈现、去伪 M 与 Hunk 折叠契约（强制）**：文件编辑卡片（`EditCard`）展现的行数与状态必须忠实反映事实；主进程适配层（omp / kimi / claude）在持有 `diff.oldText/newText` 但缺失行数时统一通过 `editCounts` 计算 `additions/deletions` 补齐；状态字母仅在引擎显式上报 `changeKind` 时展示（`add → A` / `modify → M` / `delete → D`），未上报时必须以 `invisible` 占位保三槽列位对齐，严禁使用兜底 'M' 伪造修改事实；卡内展开 diff 统一采用与变更面板同构的 LCS 行级 diff + hunk 折叠（`diffRows.ts`），未改动行折叠为「N 行未改动」，严禁无折叠全文平铺。
111. **双端现代几何层级与输入框同心贯穿对齐契约（强制）**：宏观内容容器（输入框外框、会话卡片、模态大窗）统一规范为 20px~24px 饱满大超椭圆，悬浮交互与辅助状态控件严格收敛为 rounded-full 纯药丸胶囊，彻底消除 8px/12px 小方块中间态；输入卡片内嵌正圆/胶囊按钮与外角圆心必须严格同心（R_outer - R_btn = Padding，桌面端 pr-2 pb-2 恒定 8px 环带）；输入区文本首字与底栏首位引擎图标必须垂直贯穿对齐（桌面端 X=16px、移动端 X=16.25px，残差 0px）；移动端输入底栏左侧三段墨迹间距（边框到引擎、引擎到加号、加号到扩展槽位）严格等距恒定为 16px（加号及后续扩展槽位统一设置 -ml-1，杜绝多重 gap 挤歪加号）；通栏贴底抽屉顶部圆角收敛为 rounded-t-[20px] 黄金尺度，杜绝 28px 挤压 Header 标题与关闭按钮；移动端未安装引擎全量过滤并固化 font-medium，根除点击加粗导致的 2 行暴增为 3 行跳行。
112. **双端全局搜索视窗交互与直达高亮闭环契约（强制）**：桌面端全局搜索彻底解耦侧栏子视图，升维为 700px 居中 Spotlight 模态视窗（`GlobalSearchDialog`），侧栏导航保持常驻；结果列表必须按会话（Session）智能聚合，严禁同一会话重复平铺多个标题头；子项清晰标注提问/回复角色胶囊并前后截取 45 字宽幅上下文；移动端（`SearchSheet`）直连 `session.search` RPC（受 `isRemoteVisible` 守卫），点击正文命中项必须精准透传 `(sessionId, messageId)`；进入会话后必须即刻解除 500ms 切会话强制钉底守卫（`stickToBottomRef.current = false; userInterruptRef.current = true;`），自动调用 `scrollIntoView({ block: 'center', behavior: 'smooth' })` 平滑居中定位并执行 2 秒 `@keyframes search-flash-pulse` 柔和脉冲闪烁，历史缺口自动触发 `loadOlder()` 回填。
113. **桌面端网页外链点击与内置浏览器修饰键分流契约（强制）**：全应用正文 Markdown 链接（`MdLink`）与内嵌终端（`TerminalLinkProvider`）外链点击交互必须严格对齐：普通单击与 Ctrl+单击保持 `target="_blank"` 交付主进程 `setWindowOpenHandler` 交操作系统外部默认浏览器打开；Alt+单击必须调用 `chatStore.webOpenInPanel(sessionId, href)` 在右侧 Dock 内置浏览器面板打开该网页；Ctrl+Shift+单击必须在内置浏览器打开并同步进入全屏放大模式（`expand: true`）；严禁在网页 URL 上调用 `e.preventDefault()` 破坏外部浏览器默认导航。
114. **移动端工作区代码在线编辑与防丢防冲突保护契约（强制）**：移动端工作区文件（`FilePreviewView`）支持只读预览与在线编辑严格分离；大文件（$>512\text{KB}$）进编辑态必须前置 `fs.read({ full: true })` 全量拉取，超过 $2\text{MB}$（`FS_EDIT_MAX_BYTES`）强制硬拦截，严禁以预览截断文本充当草稿写回覆盖原文件；轻量编辑器（`CodeEditor`）采用透明原生 `textarea` 叠加底层 `highlight.js` 高亮与独立行号列，行号列保持实体底色遮蔽横滑代码，超过 $60\text{KB} / 3000$ 行安全降级纯文本；未保存草稿必须接入三层安全防护（内存 Map 快照防抽屉关闭或切文件丢失、返回/关闭/系统返回接入 `leaveGuard` 二次三选确认、外部磁盘修改变更弹冲突条绝不盲目覆盖）；顶栏操作按钮统一定格为 28px 纯图标按钮（`h-7 w-7` Pencil 与 MessageSquarePlus），全量释放移动端紧凑顶栏横向排版空间。
115. **桌面端文件预览容器全选收敛与大文件降级复制契约（强制）**：桌面端文件预览/阅读面板（`FilePreview`）在预览/查看态（非编辑态）处理 Ctrl+A 时，必须严禁放任浏览器默认行为导致选中侧栏、文件树与顶栏等文档外外壳；源码与纯文本模式必须通过 `selectAllChildren` 将 DOM 选区精确限制在代码行内容容器（`[data-pv-code]`）并排除 `select-none` 行号列，Markdown 模式限制在 `.md-body`；DOM 虚拟化大文件（>400 行）因视口外未渲染无法构建真实完整选区，必须自动降级为将全文复制到系统剪贴板并浮出轻量反馈胶囊（「已复制全部 N 行」）；输入框、终端或全屏/模态覆盖层打开时必须守卫放行，不得抢占全局全选。
116. **工作区变更清单多端并发消费与全局刷新闭环契约（强制）**：工作区文件变更清单（`useChangedFiles`）由右侧面板（RightDock / WorkspacePanel）、输入框上方改动行条（Composer / TopRails / ChangesBar）等多个独立视图并发消费；接受、回退（单文件/全部回退/撤销回退）等写改动操作触发的变更刷新信号（`changesRefreshTick`）严禁作为局部组件状态（`useState`）自闭环持有；必须提升至 `chatStore` 全局统一持有（`refreshSessionChanges(sessionId)`）并在 `useChangedFiles` 内部直接订阅，保证全应用所有变更消费端、徽标及磁盘重读信号在操作后 100% 同帧重拉，杜绝局部操作后其他视图滞留旧清单。
117. **各类魔法贴快照查看与提问回退选区保真契约（强制）**：代码选区、终端选区与页面批注等各类魔法贴在输入框与气泡正文中必须双向支持交互式点击唤起快照大窗（`SelectionViewerModal`），查看添加时的静态快照全文、行号列对齐、折行切换与完整复制；超过 `MAX_SELECTION_CHARS`（12,000 字符）截断必须在胶囊与弹窗底栏显式给出黄色警告标与知情提示；提问级回退（`undoToMessage`）全链路（主进程→IPC→chatStore `composerDrafts`→Composer `restoreMessage`）必须完整透传 `selections: ChatSelection[]`，严禁遗漏快照数据导致输入框回填时标记失效退化为纯文本并彻底丢失选区快照。
118. **移动端长对话首屏加载与流式上滑两级打断与回滚复挂契约（强制）**：移动端会话（`SessionPage` 与 `SideChatOverlay` 同构）触控打断跟随必须解耦为两级信号：`upwardGesture`（手势进行中）与 `userInterrupt`（粘性打断，手势结束仍生效），触摸监听挂载在 window 捕获阶段防止容器未就绪或 DOM 节点替换吞掉事件；首屏消息提交决策、500ms 二次校准与 ResizeObserver 追高均必须查验粘性打断，加载期已上滑的用户首屏绝对不得强制钉底；`onScroll` 的 `near=true` 严禁单凭读数重挂贴底跟随（防止惯性残帧或前插布局调整假贴底），打断后必须满足「用户明确的向下回滚手势（`downwardIntent`）或点击回到底部按钮」方可恢复贴底跟随。
119. **双端会话操作菜单四大功能区块分组与通透分隔线契约（强制）**：桌面端（`ChatView` 标题 `⋯` 菜单 / `DotMenu`）与移动端（`SessionPage` 标题操作菜单）更多操作菜单必须严格遵循「基础配置与工作区 $\to$ 状态分支与生命周期 $\to$ 定时任务自动化 $\to$ 数据导出与统计」四大逻辑区块；`DotMenu` 通用组件通过 `divider?: boolean` 属性在各类别前自动渲染通透微线（`border-line/50`）；移动端遵循去硬线规范采用同构微线（`border-line/40`）分区并补齐会话内归档出口；严禁将破坏性/移出性的「归档对话」插在日常高频配置之间破坏操作心智流向。
120. **回合错误自动重试生命周期与未读防打扰及就地取消契约（强制）**：AI 回合遇到瞬时可重试故障（网络抖动/5xx/超时/假正常改判）调度指数退避续跑时，退避期间会话 `meta.unread` 恒为 `false` 且静默不弹 OS 通知，侧栏/总控台消除未读红点（自愈中非新消息，杜绝打扰）；双端未读判定严格以真实活跃重试条目为准（`turnErrorRetryInFlight`，无重试条目的终态错误与 `exhausted` 均如实点亮未读，杜绝 `undefined?.phase !== 'exhausted'` 假阳性压灭红点）；退避等待期（`waiting`）对任何外部或后台并发回合收尾事件实施绝对事件隔离，严禁推进重试计数或误判 `recovered` 提前清空重试链；仅在重试耗尽（`exhausted`）或终态错误时方可标未读并弹通知；错误卡（`ErrorCard`）在 waiting/running 期间必须提供「取消」按钮，waiting 时清理退避定时器，running 时顺带中断在途回合以撤销整条重试链；重试期间与耗尽后强力阻断后续发送队列（`canDispatchQueuedNow = false`），严格锁定引擎/模型与思考深度，绝不自动切换模型。
121. **计划批注重审与计划审批卡生命周期闭环契约（强制）**：用户在计划预览面板（`PlanDocPanel`）发起「根据批注重审方案」（`reviewWithAnnotations`）时，系统必须在发送批注前按 `m.body === text` 精确配对当前会话挂起的未答计划审批卡，以 reject 类选项（`reject_once`/`Refine plan`/`reject`）应答结束旧卡，严禁未作答旧卡永久占位待批弹层首位；Claude 引擎回合在途无法并发投递 prompt，批注原文必须作为 `note` 透传随 `deny message` 喂回模型（等同 Claude Code 原生「拒绝并附反馈」在回合内直接修订），其余引擎应答后按计划模式等待规则投递批注 prompt。
122. **移动端 Sidechat 语音输入闭环与删除应用内弹窗契约（强制）**：移动端 Sidechat 迷你 composer（`SideChatOverlay`）语音输入必须与主会话同构接入 `VoiceInputOverlay` 附着微抽屉与录音状态机，发送或切分支时自动结束录音并回显完整文本，系统返回键优先拦截停止录音；删除分支严禁调用系统原生 `window.confirm`，必须采用应用内自定义居中模态弹层（`showDeleteConfirm`），并由 `useBackIntercept` 挂载独立返回键栈帧安全退出。
123. **跨端纯图片无文字消息发送与全链路放行契约（强制）**：双端主会话、Sidechat 与长文放大输入框（`ExpandedInputSheet`）发送状态机严禁将纯文本非空作为排他性条件，持有图片附件且转写/上传就绪时（`images.length > 0`）必须放行发送按钮；服务端远程 RPC 校验（`session.send` / `session.enqueue` / `session.steerQueued`）必须同时放行 `hasAttachments`，严禁在包含图片附件时因空文本报 `-32602 invalid_params: text` 阻断纯图片 Prompt 投递。
124. **视觉转写提示词注入守卫与角色防越界契约（强制）**：视觉 MCP 在问题感知转写（`buildConditionedPrompt`）中注入用户提问原文时，必须强约束模型单一职责：前置「你是图片转写器，不是问答助手」角色定位，并在用户问题后紧跟「禁止回答、解释或尝试解决，禁止给建议、判断或结论」负向守卫，明确问题仅用于提示重点转写哪些视觉属性，严禁视觉模型在图片描述中越界解答用户问题。
125. **悬浮提示动态内容重定位与全等防抖契约（强制）**：悬浮提示（`Tip`）组件在内容（`content`）动态更新（如二段确认文案切换）时，必须通过 `useLayoutEffect` 在浏览器绘制前（Paint 之前）按宿主与浮层最新尺寸同步重算锚定坐标；坐标未变时必须保留既有对象引用以阻断「新 pos $\to$ 重渲染 $\to$ 再触发」死循环，严禁因内容动态变化残留旧坐标导致浮层与箭头错位悬空。
126. **定时任务管理面板全局运行态聚合与编辑态互斥契约（强制）**：桌面端（`ScheduledView`）与移动端（`CronSheet`）定时任务管理面板在未编辑状态下，必须响应式监听全局运行中任务（`cronRuns.some(r => r.status === 'running')`）并在列表标题旁呈现 13px `BrandSpinner` 动效；进入具体任务编辑表单态时必须严格互斥隐藏，杜绝全局运行态与具体任务表单语义产生混淆。
127. **移动端全面消除系统原生单选与确认弹层契约（强制）**：移动端严禁调用浏览器原生 `window.confirm()` / 系统 AlertDialog 与使用原生 `<select>` 控件（会唤起 Android/iOS 白底原生系统弹框，严重割裂暗黑/明亮主题与毛玻璃一体化设计）；单选选择一律统一使用应用内 `SelectSheet`（贴底抽屉，支持触觉反馈、分组展示、选项 $\ge 7$ 自动开启即时搜索，挂载 `useBackIntercept` 拦截物理返回键）或内联触发器 `MobileSelect`（支持 default 边框卡片与 ghost 幽灵按钮双样式，截断保护与 ChevronDown 指示）；二次确认一律使用应用内 `ConfirmDialog`（居中模态卡片 `rounded-[22px]`、毛玻璃深色遮罩、实体主题底色 `var(--bg)`、触感反馈、危险动作红底按钮分级、物理返回键拦截且在 busy 态防打断关闭）；全场景（引擎默认模型/思考深度、定时任务模型/思考深度/运行位置/执行后去向、会话权限模式、推送设备移除、推送关闭、解除配对等）全面收口应用内组件，杜绝系统白底弹窗。
128. **移动端会话上下文压缩主动触发与状态机闭环契约（强制）**：移动端输入框 ContextRing 上下文卡片必须提供「开始压缩」交互入口并对齐桌面端闭环（消除「请在桌面端操作」单向死胡同）；远程 RPC（`session.compact`）必须对 running/awaiting/投递在途/回退中实施 4009 busy 互斥；对 `capabilities.compact !== false` 进行引擎能力识别并在不支持时显式提示；压缩过程由 BrandSpinner 行内指示，成功后自动收起卡片并触发三段式落盘消息重拉，超时配置 180s 宽裕余量以覆盖完整 /compact 长回合收尾。
129. **移动端网络层性能优化与静态缓存契约（强制）**：移动端静态资源必须在构建期执行零依赖预压缩（生成 .br 质量11 与 .gz 级别9），服务端 Caddy 启用 precompressed 与细粒度 Cache-Control（/assets/* 强缓存 1 年 immutable、入口文件 no-cache 回源 304、静态图标 7 天）并注入 HSTS；中继服务与桌面端必须开启 WebSocket perMessageDeflate 帧压缩（双端 noContextTakeover + 1KB 阈值，保护大 JSON 传输）；路由级页面与重型低频依赖（xterm / jsQR）必须采用 React.lazy 按需加载并拆分 react-vendor 独立 chunk，将首屏 JS 传输体积严格控制在 200KB（br）以内并放行 UDP 443（HTTP/3）。
130. **移动端远程终端触控原生滚动穿透与包含块遮罩 Portal 提升契约（强制）**：手机端远程终端全屏覆盖层（`TerminalOverlay`）内部的 xterm 容器（`.mobile-term-host`）必须声明 `.xterm-screen { pointer-events: none; }`，使触摸手势直接穿透至屏下原生滚动容器（`.xterm-viewport`），由浏览器 1:1 原生手势滚动与平台惯性 fling 接管，严禁依赖 xterm 自带的 touchmove 兜底逻辑（在移动端会被浏览器祖先滚动系统截断饿死，导致滑动投递率骤降至 8% 且无法回滚）；点按聚焦唤起软键盘由宿主点击事件（`onClick -> term.focus()`）补偿且仅限非只读视图；覆盖层内部的所有二级浮层与菜单（如设计说明浮层与桌面终端列表）必须通过 `createPortal(..., document.body)` 提升至顶层 body 并挂载 `z-50` 遮罩，严禁内嵌于带 `backdrop-filter: blur(...)` 的毛玻璃 Header 内部（防止浏览器形成包含块导致 fixed 遮罩塌缩为窄条，引发点击外部无法关闭及误穿透聚焦呼出键盘）。
131. **内置浏览器弹出页与原生客窗策略决策及生命周期契约（强制）**：内置浏览器 `window.open` 与 `target="_blank"` 必须由纯函数决策模块（`windowOpenPolicy.ts`）集中判定并严格分流：空白窗（`about:blank` / 空串）、进程内协议（`blob:` / `data:`）、带 `postBody` 表单、SSO 登录及带尺寸/popup 标记的对话框窗口必须放行真实原生客窗（BrowserWindow），由同 partition session、沙箱及独立窗口句柄承载以保真 `document.write`、`postMessage` 与尺寸心智，严禁粗暴压扁成标签页或静默拦截返回 null；同源与工程外部 HTTP(S) 外链弹窗默认在应用内开新标签页（标签超限时外链回退系统浏览器打开），严禁随意弹出桌面系统浏览器中断应用内工作流；原生客窗必须经 `did-create-window` 事件纳入 WebGroup 生命周期纳管（每组设上限 `POPUP_LIMIT = 4`、监听 `closed` 摘除、组销毁统一关闭防孤儿、嵌套弹窗递归同一策略），严禁裸放行失控。
132. **安全敏感凭据交互反馈与空态显式化契约（强制）**：桌面端与移动端涉及系统级安全敏感凭据（如远程控制 Host Secret、系统安全存储密钥、API Token）的展示与交互时，读取或轮换失败必须在界面提供明确可见的就地错误反馈，严禁仅打印控制台/日志导致用户点击静默无响应；当凭据未配置或不存在时，必须明确展示空态占位（如「未配置」），严禁使用掩码圆点（••••）伪造已有密钥假象；凭据未展开查看时必须前置提供重新生成或自愈入口，确保在读取故障时仍具备凭据重置与恢复通路；地址与敏感凭据输入框严禁使用具有实际指向性的示例占位符（placeholder），防止用户与真实配置产生认知混淆。
133. **局域网内置中继端口自愈与父进程看门狗契约（强制）**：桌面端内置局域网中继（LanRelayService，固定端口 9190）启动子进程时必须注入 `RELAY_PARENT_PID` 环境变量，`relay.js` 启动 5 秒周期探活定时器（`process.kill(PARENT_PID, 0)`），主进程崩溃或强杀时子进程自行退出，严禁残留孤儿长期霸占端口；遭遇 EADDRINUSE 时必须经 `reclaimOrphanedRelay` 执行异步节流回收（每分钟最多 1 次），通过 PowerShell 区分孤儿进程（直接杀）、无渲染窗口僵尸实例（8 秒复探确认后连树强杀）与健康/外部进程（绝不误杀），随后退避重试自然接管。
134. **侧栏会话成员谓词与展示集同源契约（强制）**：赛马角色会话（`raceId`）与 Sidechat 临时分支（`sidechat: true`）永远不入侧栏；分组管理（成员判定 `isSidebarMember` / 工作区移除守卫 `isLiveWorkspaceMember` / 项目移除守卫 `isLiveProjectMember` / 批量归档 / 空项目组常驻）以及快捷键导航序列（`orderedSessionIds`）必须与侧栏展示集严格同源，严禁将不入侧栏的隐藏会话计入组内活动成员导致工作区/项目永久无法从侧栏移除，严禁快捷键导航跳入侧栏不可见的会话。
135. **总控台会话卡片操作栏悬浮置换与键盘流一键追加契约（强制）**：总控台（MissionControl）会话卡片快捷操作按钮（追加 Prompt、停止、标已读）必须作为右上角悬浮微胶囊绝对定位呈现，平时完全不占卡片垂直高度，hover 或打开弹窗时平滑淡入原位置换常规状态与时间文本，严禁在卡片底部堆叠独立操作行导致高度跳动（Zero Height Jitter）或常驻空白占位；追加指令输入完成后回车发送自动收起并恢复紧凑排版；卡片列表必须支持单键快捷流（j/k 导航、Enter 打开、a 归档、s 键直达追加提示词弹层 `mc:steer`），状态指示器必须与侧栏规范完全同构。
136. **轻量详情卡锁定常驻与外部点击关闭契约（强制）**：会话顶栏用量等轻量详情卡（SessionUsageChip）在 hover 或自动弹出展开态下点击触发器，必须升级为锁定常驻（`pinned = true`），处于锁定态时移出鼠标严禁调度自动关闭定时器；光标移入悬停定时器（如 180ms）抢跑与随后点击发生时序竞态时，点击必须统一收敛为升级常驻而非反向翻转关闭，根除先弹后关闪退缺陷；外部点击关闭优先采用 document 捕获阶段 pointerdown 坐标命中测试，避免使用全屏阻断遮罩影响底层正文或控件交互；Esc 键、切会话或再次点击触发器原子释放锁定并关闭。
137. **移动端软键盘动态避让与盲区内核兜底契约（强制）**：移动端软键盘避让（`useKeyboardInset` / `KeyboardInsetSpacer`）必须以真实 `document.body.getBoundingClientRect().bottom` 与 `visualViewport` 差值测算实际遮挡，自动扣除页面滚动平移与安全区，严禁使用随视口缩小的 clientHeight 作为被减数；对不派发任何视口变化几何信号的边缘 Android 安装形态（盲区内核），在粗指针触屏设备且输入焦点位于屏幕下半区（>60%）时施加 700ms 探测保底（按 40% 屏高垫高并夹紧在 220~340px），一旦捕获真实视口缩小或平移立即让位精确值，失焦即刻归零。
138. **输入框文件与目录胶囊多处引用与去重拦截放开契约（强制）**：输入框（`ChipInput`）在插入文件/文件夹魔法贴胶囊（`insertFileChip`）与粘贴还原（`restoreChip`）时，严禁施加「同路径已存在即阻断」或「重复粘贴降级纯文本」的人为单路径去重限制；用户正文中多处引用同一文件或文件夹属合法多段引用场景，气泡渲染（`splitChipMarkers`）与还原序列（`setSegments`）按 DOM 标记与下标一一映射；图片附件去重策略保持独立，严禁将图片缩略图防重逻辑误泛化至行内富文本胶囊。
139. **全端动效平滑缓动曲线与 DockReveal 轨道右对齐锁死契约（强制）**：右侧面板开合过渡容器（`DockReveal`）外层 Grid 容器必须声明 `justify-end`（`justify-content: flex-end`）且内层挂载 `overflow-clip`，杜绝外层缺省导致轨道在 `0fr↔1fr` 插值期间因默认 `start` 发生二次分数缩放引发右边缘向左抽搐与双向收拢假象；全端所有结构性位移、面板进退、高度伸缩与导航交互（`DockReveal` / `.group-collapse` / `.panel-in` / `.sheet-in` / `Segmented` 胶囊）一律统一为平滑减速贝塞尔曲线（`cubic-bezier(0.32, 0.72, 0, 1)` 或移动端 Decelerate `cubic-bezier(0.22, 1, 0.36, 1)`），严禁使用末端缺乏阻尼刹车的裸 `ease-out` 或线性动画。
140. **屏幕边缘发光指示（ControlGlow）控制源分流与安全兜底契约（强制）**：屏幕四周自动化脉冲指示光晕（`ControlGlow`）必须受 `settings.controlGlow`（`both` / `browser` / `computer` / `off`，默认 `both`）门控，仅在对应控制源处于 `acting` 激活态时点亮全屏覆盖层；启动首帧配置尚未回流（`settings === null`）时必须通过 `?? 'both'` 优雅兜底，杜绝组件崩溃或异常闪烁；`off` 档位下严禁透出任何发光图层；全屏图层恒定挂载 `pointer-events-none` 确保绝不阻断用户鼠标穿透交互。

141. **引擎思考档位值域的模型归属契约（强制）**：运行时推送的档位值域（`thinking.update`）必须携带所属模型 `model`；值域随模型变化的引擎（omp `thinking[]`）切模型后不保证回推 `config_option_update`，桌面（`effort.ts` / `chatStore` / `Composer`）与远端（`remoteService.buildRuntimeView`）必须按归属比对 —— 不符即整份作废并回退「该模型」的目录值域（手机端经 `SessionManager.engineEffortsFor` 重新水合），严禁旧模型档位继续污染滑轨展示、下发值与回合盖章。目标模型值域未知（目录未就绪）时不得清空用户档位或猜档；空 `available` 一律视为无更新，不得覆盖已知模型列表与档位值。

142. **双端已归档会话批量多选与按项目全选交互契约（强制）**：归档管理（桌面 `ArchivedView` 与手机端 `ArchivePage`）开启批量模式后，会话卡片左侧统一挂载圆形复选框（未选细环、全选中 Check 勾选、项目组头部分选中 Minus 横线）；项目组头点击勾选框通过 `e.stopPropagation()` 阻止触发折叠动画并在该组内一键全选或取消全选；移动端多选开启期间必须硬拦截左右滑动手势（`onTouchStart`）避免滑动与点击勾选冲突，整卡可点（大触控区）；底部操作栏采用毛玻璃与 safe-area 贴底，挂载系统物理返回键拦截（`useBackIntercept`）退出多选；批量删除操作必须接入应用内二次确认弹窗防误触。

143. **定时任务编辑表单选择引擎紧凑同构与滚动条消除契约（强制）**：定时任务编辑弹窗（`ScheduledView`）中引擎选择器（`SlideTabs`）必须采用 `small` 紧凑档位（`text-[11px] px-2 py-0.5`）与表单内其他选项卡同构自适应单行排齐，表单外框宽度保持 `w-[800px] max-w-[calc(100vw-32px)]` 预留呼吸留白，严禁滥用 `scrollable` 导致容器底部露出多余的横向滚动条。


144. **系统窗口控制三键区（WCO）全透明与拖拽标题条安全区让位契约（强制）**：桌面端无边框窗口原生三键覆盖层（`titleBarOverlay`）背景色必须统一保持全透明（`WCO_OVERLAY_COLOR = 'rgba(0, 0, 0, 0)'`），严禁使用不透明画布底色导致全屏发光提示（`ControlGlow`）在右上角被实心方角截断；所有顶部通栏拖拽条（主窗 40px 标题条与内置浏览器 36px 页签条）右侧必须挂载让位样式（`.titlebar-right-inset`：`calc(100% - env(titlebar-area-width, 100%) + 8px)`），使标题栏右上角按钮（如通知中心铃铛）物理排布在三键左侧并保持安全呼吸间隙，严禁让交互控件被系统三键覆盖层遮挡导致不可见或点击失效。

145. **子代理委派交由模型自主与 Capability 开关三原则契约（强制）**：Swarm 等子代理能力只保留引擎原生协议面（如 kimi KAP `agent_config.swarm_mode`，会话级显式控制），严禁再引入全局提示词前缀或"软引导"开关向发送正文注入委派指令（污染引擎消息历史且与现代模型自主性冗余）；无原生面的引擎不渲染该类控件，子代理派发交由模型按任务自主决策，需要委派偏好时走核心 prompt / 子代理角色配置表达。

146. **Codex 原生协作 Plan 模式与正文启发式门禁契约（强制）**：Codex 计划模式必须通过 turn/start 原生 `collaborationMode`（mode: plan/default，effort 随 settings 下发）开启通道，并由原生 Plan item（`item/completed`）权威全文触发 `plan.document`；严禁依赖文本长度等前端启发式（`looksLikePlanDoc` 对 codex 必须保持关闭）把普通长回复误提升为 PlanDoc 卡片；协作模式属线程 sticky 状态，退出 Plan 模式必须显式下发 `mode: default` 复位线程。

147. **HTML 代码块沙箱预览与双端同策契约（强制）**：聊天 ```` ```html ```` 围栏的实时预览必须走 `src/shared/htmlPreview.ts` 单一真源（三态分类 + CSP 生成 + 片段脚手架），桌面经 `cs-preview://` 自定义协议以**响应头 CSP** 承载、手机经 `iframe srcdoc` + 文档内 meta CSP 承载，两端策略串逐字一致；iframe 恒 `sandbox="allow-scripts"`，永不加 `allow-same-origin`（亦不放 popups/forms/modals/downloads/top-navigation），不向预览帧注入任何主进程桥，量高消息必须双闸校验（`event.source === iframe.contentWindow` + `data.source === 'cs-preview'`）；流式期 `script-src` 恒 `'nonce-…'` 只放行量高 runtime、作者脚本一律不执行，收尾才切 `'unsafe-inline'` 且该分支绝不带 nonce；外部资源默认全禁、放开也只追加 `https:`，`eval` 恒 false 并由主进程强制裁决。

148. **预览放大画布手势与滚动契约（强制）**：放大弹窗的缩放/平移数学必须复用 `src/shared/zoomPan.ts`（内容中心 = 舞台中心，`x/y` 是内容中心相对舞台中心的**向下**平移量）；长文档打开 / 适应宽度 / 重置 / 双击回 1× 一律**顶边对齐**（`topAlignedTransform`，`y = +溢出/2`，取负会落到文档末尾），用户未交互期间任何尺寸或真实高度变化都重算到顶部、交互后只做边界夹紧；「交互模式」必须用舞台尺寸 iframe 保帧内原生滚动（撑成整篇高度即成不可滚动死面板），仅「手势模式」用整页画布做平移/缩放，缩放类按钮在交互模式点击须自动切回手势模式再执行。

149. **列表选择态指示单一真源与去彩色行底契约（强制）**：全应用所有列表式单选/多选交互（含归档管理 `ArchivedView`/`ArchivePage`、文件目录选择 `FolderBrowserModal` 列表模式、会话选择器 `SessionPickerModal` 及后续新增列表选择）必须将左侧 Checkbox/Radio 控件（金色圆片打勾/实心金圆点）作为选中状态的单一权威真源（SSOT）；行卡片本体恒定保持中性底板与 `border-transparent`（仅 hover 触发轻微浅灰 `hover:bg-bg-hover` / `hover:bg-bg-panel/70` 反馈），严禁在选中时对行容器叠加彩色边框（如 `border-accent`）或大面积高亮底色（如 `bg-accent/10`）——彻底杜绝多选时整屏金黄的视觉过载，彻底消除紧凑 0 间距相邻行上下边框重叠造成的 2px 粗边及圆角拼接凹槽缺陷；仅四周带有独立间隙（`gap >= 8px`）的网格大卡片（Grid Tiles）允许采用独立外框微弱高亮。

150. **子代理执行过程转录流与双端对话视图渲染契约（强制）**：子代理卡片（`TaskCard`）展开查看过程流必须全量复用 `@shared/subagentTranscript` 与主对话流渲染管线（`buildStream`/`foldFinishedTurns`/`StreamItems`）；整段子代理执行严格归属单一逻辑回合（`turnId: 0`），进行中保持展开，终态方可封闭 `turn_end` 折叠为 `Worked for Xs`；条目身份由 `seq` 承载并按最新全文整体替换（幂等抗丢帧）；工具条目 `kind` 必须恒定保持 `tool_call`（结果就地回填 `output` 与 `ok`，严禁改写 kind 导致工具名解绑）；折叠态必须与旧版完全同构（标题行、星轨、进度行不变，转录与收卡摘要严禁泄漏至卡外，折叠区内仅终态且展开时才展示结论）；双端大窗交互统一收敛为桌面卡内限高内滚加 ⤢ 全屏模态（`SubagentTranscriptModal`）、移动端内嵌限高加 ⤢ 贴底大抽屉（`SubagentTranscriptSheet`，`h-[82vh]` 配 `useBackIntercept`）。

151. **页面操作录制采集与人机区分契约（强制）**：录制与批注共用同一注入层但**行为相反**——批注靠拦截页面交互工作（crosshair + `preventDefault`），录制**必须零干扰**（不拦 contextmenu、不 preventDefault）；注入层激活守卫**必须同时比对模式**（仅判 `on === active` 会让「批注激活时切录制」静默失效且假报成功）；**原始事件流严禁外传**，`mousemove`/逐字符 `input`/`scroll` 必须在页面侧丢弃、逐字符输入按 `blur`/`Enter`/600ms 封口合并为一步 `fill` 取最终值；敏感字段（`type=password|hidden`、`autocomplete` 前缀 `cc-*|one-time-code`、`inputmode=numeric|tel`、字段名含密码/验证码/银行卡/身份证语义）的值**必须在采集时刻就地剥离**（值不进内存、产物为 `<redacted>`），严禁依赖发送闸 `gateWebSend` 事后补救（它管不了落盘与入上下文）；人机区分**只能在主进程按单条 CDP 命令打标**（页面侧 `isTrusted` 实测恒为 `true`，且不可用工具级 `ActingLedger` 窗口以免吞掉用户手动步骤），并承认事后删除误录步骤是设计的一部分、不追求精确过滤；录制**不得在切 tab 时取消**（取消 = 丢数据，只卸监听暂停捕获），跨导航必须重挂并回灌计数/计时/暂停态；录制产物消息必须整块包裹为 `<browser-recording>` 不可信数据块（元素文本/标题/URL/表单值均攻击者可控）；全分辨率裁图仅交付时生成，未交付中转区按登记回收、已交付永久保留。录制收口必须**先收口在途聚合再翻转标志**（`fill` 600ms 封口窗、单击 240ms 双击窗、`pagehide` 三条链都要收；主进程权威标志的翻转放在 evaluate 之后并留采信窗；`recordClear` 先停录再清清单，否则最后一步整步静默丢失）；步骤清单以主进程**按 tab 持有**为唯一权威——删除 / 排序 / 交付顺序都必须同调主进程、交付返回**全量**清单（`stepIds` 只决定补图范围）、渲染层按 `tabId` 过滤增量并在切 tab 时由快照整体换源，同组同时只允许一个 tab 在录。裁图登记按 tab 分账、**交付确认才脱离登记**（send 与 tochat 两条交付路径同源且同过 `gateWebSend` 脱敏闸），关 tab / 重新起录 / 丢弃 / 组销毁逐 tab 回收未交付目录。

152. **本地文件「打开到浏览器」类型闸门契约（强制）**：只有浏览器能当文档/资源渲染的类型（`html/htm/xhtml`、`svg`、`xml`、`pdf`、图片）才允许进浏览器，md / txt / 代码 / json 等一律回落文件预览面板（工作区外回落资源管理器定位）；判定真源恒为 `@shared/localLinks` 的 `isBrowserDocumentPath` / `isBuiltinBrowserDocumentPath`，渲染层（`linkActions`）与主进程（`fsService.openIn('browser')`、`webbrowser/fileNavGuard`）必须双闸；PDF 不给内置浏览器（WebContentsView 未启用 Chromium PDF 阅读器，导航只会触发下载）。

153. **跨文档滚动条真源与手机端非网页 href 禁导航契约（强制）**：任何新增独立文档载体（HTML 预览沙箱、内置浏览器本地文件页等）的滚动条必须复用 `@shared/appScrollbar`（4px 胶囊 + 透明轨道 + 明度自适应墨色，严禁 `scrollbar-width` / `scrollbar-color`），严禁各写一份；移动端 PWA 的 Markdown 链接必须走 `MobileMdLink` 语义 —— 本地文件引用拦下后进预览面板，**非网页 href（相对路径 / 自定义协议 / 空 href）一律不导航**（相对路径会被解析成站点自身 URL 触发整页刷新）。
154. **子代理转录与增量过程流下发契约（强制，2026-09-17 收口）**：子会话（子代理）事件按 `properties.sessionID` 分发到**独立 listener**，角色登记、`<think>` 分流器等**有状态解析器必须按会话独立持有**，严禁与主会话共用（会导致转录恒空或文本串台）；part 的角色过滤只丢**确知 `user`** 的（未知角色 fail-open，宁可多画不得丢空），子会话终态以引擎自身 idle 信号为准（先冲刷尾段再释放订阅）。转录/过程流文本条目必须**长度封顶（8KB 头 + … + 尾截断）并走尾沿节流（300ms）**下发（`@shared/subagentTranscript` 的 `SUBAGENT_TRANSCRIPT_TEXT_MAX` + `createTailCoalescer`：结构事件与终态 `flush`、卡销毁 `cancel`、`onFlush` 现场读回当前全文），严禁逐 delta 直发全文造成 O(n²) 放大；结构事件须**先 flush 旧尾条再 push 新条目**。增量事件携带的进度行必须是**卡内当前真值**，严禁以空串占位（渲染层浅合并会把卡面实时行冲空）。
155. **自绘标题栏窗口落位校验与拖拽条可达契约（强制）**：所有 `titleBarStyle: 'hidden'` 无边框自绘标题/页签窗口（主窗 40px `.drag` / 弹出窗 36px 页签条）的位置还原与弹出落位，**严禁仅凭整窗与屏幕的粗粒度交集放行**（防止交集落在窗口底部而顶部拖拽手柄与窗口控制三键越界悬空，导致窗口永久失联无法拖动/关闭）；必须通过 `windowPlacement` 严格校验顶部条带可达性（宽 ≥100px 且整条高在工作区内），未通过或显示器拔掉必须收敛滑回交集最大的工作区并封顶尺寸，合法摆放（含跨屏与底部出屏）原样保留；内置浏览器弹出占位态必须配备实色主按钮「激活窗口」（`popupFocus`：show/restore/focus 三连），确保窗口被最小化或遮挡时可一键唤回前台。
