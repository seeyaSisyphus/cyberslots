# 工程流程 / 门禁 / 测试 — CyberSlots 规则

> 本文件是根 `AGENTS.md` 的分域正文（由 `scripts/agents-md.mjs` 拆分而来）。
> 契约编号为全局稳定 ID，代码中以「契约 N」引用；**编号不随分域改变**。
> 修改后运行 `node scripts/agents-md.mjs sync` 同步 `AGENTS.md` 索引区。

## 具名规范

## 可点元素的「可点性」与「点击目标」同源（强制）

任何「点了会发生什么」由运行时状态决定的可点元素（回看入口、条件按钮、按状态切换目标的入口），其**可点性判定**与**点击处理的目标选择**必须抽成同一个纯函数（或同一次求值结果），严禁在两处各写一遍判据——两处判据分叉会产生只有上手才发现的错位：看着能点却点不动、或点了立刻被状态归位弹回等于没点。同时，「当前/正在进行的对象」不算可回看/可重进的历史目标（它是现场不是历史），入口应在无历史目标时保持可见但不可点（`onClick` 不挂），而不是藏起来让人以为功能不存在。2026-09-26 赛马修复回环逐轮回看入口实测踩坑（`@shared/raceTranscript.repairReviewRound`）。

## 契约

4. **滚动守卫与等高骨架**：切会话/恢复滚动等程序化贴底守卫必须在用户主动触控/滚轮（`pointerdown`/`wheel`）介入或物理滚动向上移动（`step < -2` 且非高度收缩与离底）时即刻解除，防执行中流式推流或渐进式前插将用户上划视口强拽回底部；异步加载资源（如图片附件）占位必须与真实已加载网格完全同构（同容器/间距/单格尺寸），保证尺寸逐像素等高，防回包布局突变顶偏视口；切会话首屏历史位置恢复必须在 `useLayoutEffect`（Paint 之前）同步应用且首屏提交需尊重非贴底缓存，严禁在 `useEffect`（Paint 之后）跳变产生首帧正文至工具调用区的闪变；长会话已结束回合首屏必须持续补页至包含本回合 `user` 提问，严禁半截正文先上屏再被前插冲跑。

124. **视觉转写提示词注入守卫与角色防越界契约（强制）**：视觉 MCP 在问题感知转写（`buildConditionedPrompt`）中注入用户提问原文时，必须强约束模型单一职责：前置「你是图片转写器，不是问答助手」角色定位，并在用户问题后紧跟「禁止回答、解释或尝试解决，禁止给建议、判断或结论」负向守卫，明确问题仅用于提示重点转写哪些视觉属性，严禁视觉模型在图片描述中越界解答用户问题。

146. **Codex 原生协作 Plan 模式与正文启发式门禁契约（强制）**：Codex 计划模式必须通过 turn/start 原生 `collaborationMode`（mode: plan/default，effort 随 settings 下发）开启通道，并由原生 Plan item（`item/completed`）权威全文触发 `plan.document`；严禁依赖文本长度等前端启发式（`looksLikePlanDoc` 对 codex 必须保持关闭）把普通长回复误提升为 PlanDoc 卡片；协作模式属线程 sticky 状态，退出 Plan 模式必须显式下发 mode: default 复位线程；settings 必须采用 snake_case（`reasoning_effort`、`developer_instructions`）对齐 Rust 反序列化结构。

166. **Windows 桌面客户端 PE 品牌版本资源注入与开机自启品牌注册表值名及自愈迁移契约（强制）**：为规避 winCodeSign 联网与权限问题而声明 `signAndEditExecutable: false` 时，打包后置钩子（afterPack）必须通过 `resedit` 离线向 exe 注入完整 PE 版本资源（FileDescription / ProductName / CompanyName / 版权 / 数值版本号），严禁以未改写的原始 Electron 资源作为最终分发产物；Windows 开机自启（`setLoginItemSettings`）必须显式声明品牌值名（`name: 'CyberSlots'`），严禁缺省使用 AUMID 导致任务管理器「启动」页暴露内部 bundle ID；自启状态读取必须基于 `launchItems` 动态按名称对账（绕过 Chromium `GetLoginItemSettings` 仅匹配 AUMID 键名的内核硬编码缺陷）；主进程启动必须调用 `migrateLoginItem()` 幂等检测并迁移历史 AUMID 注册表条目且继承既有启闭状态（已禁用的不复活），用户关闭自启时全量清理旧键杜绝开机双重启动。

202. **公共件提取的「收口」契约：禁止半迁移（强制）**：把重复实现下沉到唯一真源（`src/shared/`、`src/main/util/`、`src/main/infra/`）时，**必须在同一次改动内删除全部本地旧实现**并全仓 grep 确认无第二份定义 —— 只加 `import`、留旧写法等于把「一个真源」变成「两个」，正是提取要消灭的漂移。最典型的漏网形态是**同一文件内 import 与内联旧写法并存**（实测：`UsageView.tsx` 已 `import { two }`，第 460 行仍内联 `padStart(2,'0')`；`planDoc.ts` 与手机端 `SettingsPage.tsx` 各持一个本地 `pad`，逐字等于 `two`；桌面 `UsageView.fmtTipHour` 与 `SettingsView.fmtHour` 是同一实现的两份拷贝，已并成 `@shared/dates.hourLabel`）。**刻意分叉的实现必须登记**到 `scripts/check-reuse.mjs` 的 allowlist 并写明理由（范例：手机端 `CronBuilder` 的 `WD_EN` 单字母表），裸留会被后续读成漏迁移。收口后用 `node scripts/check-reuse.mjs --dupes`（端内重复）与 `--parity`（跨端投影覆盖面）看剩余清单。

203. **测试必须「能红」：可失败性自检与逐出口覆盖（强制）**：新增或修改测试后，**必须实际把被测实现改坏一次**确认用例会红（做不到的在用例注释里写明为何不可行）—— 「全绿」本身不是完成证据。**严禁用「`console.error`/`warn` 未被调用」当判据**：React 18.3 已移除「卸载后 setState」告警，这类断言**恒真**（实测：两条「定时器随卸载清理」用例删掉 cleanup 照样全绿，改用挂起定时器数 `vi.getTimerCount()` 才有判别力）。**一个函数有几个出口就要有几条用例**：上轮 hook 的 `copyRich` 出口零覆盖，于是「局部 `const` 遮蔽同名 import → 体内自调用无限递归」这一阻断缺陷被 typecheck 与 32 条绿灯一起放行（桌面「复制提问」点了完全无反应）。`catch` 兜底路径同样要有能触发它的用例（本轮补的「前置步骤同步抛」此前不存在，删掉外层 catch 整份测试仍绿）。

204. **共享测试替身 + 「真实类公开面」parity 守卫（强制）**：单测 mock 工厂一律用共享替身（如 `test/rpcClientMock.ts`），**严禁各文件手抄类定义**（本轮清掉 38 份，最后一份因双引号写法漏网：`RaceLaneSheet.test.tsx`）。跨文件共享的替身**必须配一条与真实类公开面的 parity 测试**（范式：`test/rpcClientMock.parity.test.ts`，从真实类源码抽公开面、排除 `private`/`#`、断言替身一个不缺），否则只是把 37 份漂移收敛成 1 份**无人看守**的漂移源（实测：该替身自称「按完整公开面」却缺 `latencyMs`/`pairWithInvite`/`pairWithTransfer`，`PairPage` 一写用例就 `is not a function`）。**迁移替身时逐个核对被删手写工厂的默认返回值**：某用例靠 `isConnected → false` 走离线分支，被统一默认值盖掉后就成了假通过。

205. **护栏/门禁自身的四条纪律（强制）**：①**反例自检** —— 每条规则配 `--selftest` 合成反例证明它真会拦（`check-reuse` / `ui-guard` / `engineParity` / `skillDocCounts` 统一此纪律）；②**反垃圾** —— allowlist 条目在两端已一致后必须报「该删了」，否则只能进不能出、终成永久豁免；③**覆盖面自陈** —— 门禁必须打印「比对了多少、跳过了多少」（实测：R3 原只比对同名交集，移端 144 个导出里仅 70 个在比对面，而 OK 行只写「已登记 11 条分叉」，读者会以为它管着全部；`check-reuse --parity` 即为摊开覆盖面的模式）；④**棘轮只降不升** —— 存量基线调大必须留下带日期的记录行（`ui-guard` 已改为由历史表推导，使「只改数字不留记录」不可能）。新增门禁必须接进 `npm run typecheck` 链路，并验证它**真编译了目标文件**（`typecheck:mobile` 实测 334 个文件；根目录 `npx tsc --noEmit` 编译 0 个文件是假绿）。另：只比对「两文件都自己声明」的规则会漏掉「一方 import、另一方手抄」的链路——跨端约定检查要显式声明成对来源（本轮 R3 因此只覆盖了同名交集，补第二条链路后字段级比对 70 → 105）。

206. **i18n 新增键四处齐备 + 占位符双向一致（强制）**：任何新增/改动的文案键必须同时落在**四处**——桌面 `src/renderer/src/i18n/domains/*.ts` 的 zh 与 en、手机端 `mobile/src/i18n/zh.ts`/`en.ts`（外加 `types.ts` 声明）；两端措辞可以不同（紧凑排版，见第 25 条），但**占位符集合必须一致，且同一端内 zh↔en 也要一致**（端间检查管不到「桌面 zh 有 `{base}`、桌面 en 漏了」——两侧都是 string，类型系统不报，界面只是静默少一截）。**严禁内联 `isZh ? '中文' : 'English'` 或硬编码中文**（实测：`ExportSheet` 复制按钮写 `isZh ? '已复制' : 'Copied'` 且定时器不随卸载清理；`CronCard`/`CronSheet` 整行硬编码中文，英文界面直接显示「上次 … ✓ 成功」；`CronCard` 改 i18n 时又把「时间 + 状态」写成二选一，常态下把成功/失败文案整个吃掉——双端同口径的文案改动要拿另一端逐字对照）。守卫：`test/i18nParity.test.ts`（双端 + 端内占位符）。

223. **诊断数据的判据必须用「与样本长度无关」的口径（强制）**：任何把「次数」换算成「速率」的探针/告警，严禁用 `总次数 / 存活时长`（短命样本会被除爆：活 2 秒打 20 次 → 600/min 的假风暴，实测 58 条连接全被误标红、毫无区分度），必须用**滑动窗口峰值**（如 60 秒窗口内最大计数）；判据类脚本必须为这条口径写回归。同理，**量「某个环节自身耗时」必须让测量与业务路径分离**（如量中继自身停顿要用另一条连接的协议级 ping/pong，且在业务大帧发出后**延时再打**——否则响应抢在大帧到达前返回，量到假的 0ms）。**判据本身错了比没有判据更危险**。

238. **浮点刻度的跨运行时确定性契约（强制）**：凡以幂运算产出**数量级基准量**再做相等/边界比较的代码（如 `niceCeil` 的轴刻度取整），**负指数严禁裸写 `10 ** -k`** —— `Math.pow` 舍入随 V8 漂移（实测 Node 22 上 `10 ** -4` 比字面量 `1e-4` 低 1 ulp，恰好等于刻度的输入被误判进档、该用例 v22 恒红而 v24 恒绿），必须改走 `1 / 10 ** -k`（IEEE 除法正确舍入，两引擎逐位一致）；**加相对容差只能掩盖不能消除**（实测 `1e-12` 仍漏 `5e-6` 一档）。此类边界的「能红」自检（第 203 条）**必须在出问题的运行时上执行** —— 本地版本与缺陷版本不同时，把实现改坏照样全绿、红检静默失效。

252. **静态托管的 hash 产物回落契约（强制）**：任何托管移动端 PWA 构建产物的静态服务（VPS 的 Caddy 模板 `install.sh` / `deploy-standalone.sh`、局域网中继 `resources/relay-server/relay.js` 的 `serveStatic`）**严禁对缺失的带扩展名产物回落 `index.html`** —— 回落会把入口 HTML 以 `text/html` 顶替 JS/CSS 的位置：ES module 被 MIME 校验直接拦下（`Failed to load module script`）**应用根本不启动**，且该响应被打上 `immutable` 后浏览器缓存一年、**产物补齐也无法自愈**（2026-09-26 用户报障「PWA 打开就闪退、网页端可以」的根因：发版窗口期旧 hash 已删、新 hash 未落盘，手机端恰好冷启动命中）。**只有无扩展名的路径才回落入口页**（SPA 虚拟路由），缺失产物一律 `404` + `Cache-Control: no-store`（404 也绝不可缓存，否则发版窗口落下的 404 会被存住顶替后续补齐的产物）。Caddy 侧两条指令序红线：`/assets/*` 的 `try_files {path} =404` 块必须与 SPA 回落 `handle` **同级并列**（`try_files` 在 Caddy 指令序中先于 `handle`，嵌套会让外层回落先命中而 `=404` 永不生效），`handle_errors` 必须置于**站点级**（不允许嵌套在 `handle` 内）。静态托管行为（回落规则 + 缓存头）的模板改动**必须同步进 `deploy-all.mjs` 的自动对账部署**（否则模板改了线上不部署，修复永远不生效），且双端部署脚本收尾必须核验「入口 HTML 引用的 hash 产物可取且 MIME 为 JS/CSS」。

298. **原子写 tmp 唯一化与写失败不丢数据契约（强制）**：所有 tmp+rename 原子写（`writeFileAtomic` / `writeFileAtomicSync`）的临时文件路径**必须按次唯一**（pid + 自增序号），严禁共用 `${file}.tmp` —— 并发写同一目标时先完成者的 rename 会吃掉 tmp、后到者报 `ENOENT`，任一方失败时的 `rm(tmp)` 还会删掉对方正在写的文件（本机实测 55 条 `persist failed` 与某会话缺失整个 turn 的实证）。同理，**先清空缓冲再写盘**的追加型落盘（如 journal）在写失败时**必须把内容放回缓冲**交下次冲刷重试，严禁清空即丢弃；Windows 下占用类错误（`EPERM`/`EACCES`/`EBUSY`）一律退避重试后再判失败。

301. **系统右键菜单状态查询三态分流与启动静默自愈及偏好持久化事务契约（强制）**：Windows 资源管理器系统右键菜单（`contextMenu.ts`）状态查询严禁将 `reg.exe` 失败（超时/安全软件拦截）吞成未启用，必须三态分流：退出码 1 判定为确定未注册（`missing`），进程被杀/超时判定为查询失败（`failed`，重试 1 次后向前端透出 `queryFailed` 未知态并回退用户偏好展示，严禁谎报为关）；免安装版（`app.isPackaged`）主进程启动期必须调用 `ensureContextMenuRegistration`：偏好开启但键丢失或命令路径漂移时静默重注册对齐，查询失败或偏好关闭不触碰注册表；IPC set 操作必须在注册表写入成功后才持久化偏好 `contextMenuEnabled`，失败回传错误不落盘，彻底杜绝偏好与真实注册表状态撕裂。

306. **瞬态 UI 反馈禁持久化与存量自愈契约（强制）**：**一次性**的用户操作反馈 —— 点击本地文件链接/路径 chip 的解析或打开失败（not-found / not-work / outside-workspace / 定位失败）、切引擎（失败与预检失败）、上下文压缩（不支持与失败）、中止（失败 / goal 暂停失败 / 引擎长时间未确认停止）、提问回退失败、切模型 / 子代理模型 / 权限模式 / 计划模式失败、Goal 操作失败、导出回执（成功与失败）—— **严禁调用 `announceSystem` 往会话历史消息流（`messages.jsonl`，`kind: 'system'`）持久化落盘**（这类句子只对「刚刚那一次点击」有意义，落盘后翻旧对话是一串与上下文无关的报错，且跨重启重刷）；一律走全局轻量 Toast / Message（`showToast`，`src/renderer/src/store/toastStore.ts` + `Toast.tsx`）浮层瞬态提示并自动收起，`kind` 反映成败（warn / error / success）。**保留面**：会话事实/持久成果类公告仍必须落库并经 `announceSystem`（赛马交付与人工放行、额度耗尽/将尽的自动切号、自动切号熔断、上下文降级重播披露、排队消息因压缩失败未发送）—— 判据是「翻旧对话时这条还有没有意义」，不是「谁调用的」。历史已误写入的该类公告由 `@shared/legacyNotes` 的 `isLegacyStrippedNote`（文件链接报错 ∪ 瞬态反馈两族前缀的联合判据）在主进程 `SessionManager.reconcilePersistedMessages` 加载期收敛阶段自动幂等剥离自愈；**未驻留会话的搜索面（`SessionManager.search` 磁盘直读分支）必须复用同一判据过滤** —— 剥离只标脏不等写盘，不过滤会「搜得到、点进去没有」。**判据只认精确前缀**，用户正文引用这些句子不受影响；新增瞬态出口必须同步登记前缀并补一条保留面反例。**清单维护（两处硬纪律）**：① 压缩失败的历史形态是 `⚠️ `（VS16）+ 任意引擎错误原文，无法逐条枚举，故清单含**裸 VS16 前缀 `'⚠️ '`** —— 其安全性建立在「VS16 警告字形只属于瞬态回执，会话事实公告一律单码位 `⚠ `」这条不变量上，由 `test/vs16Census.test.ts` 普查门禁硬性守卫（生产源码新增 VS16 生产者即红；白名单文件须附理由且无 VS16 时报过期）；② 前缀清单必须与**真实历史文案**逐字对应（曾出现 4 条幽灵前缀 + 漏 4 条真实形态的漂移，测试同时钉住真实正例）。

322. **Vite 工具链升级兼容与 Vitest 4 仿真时钟守卫契约（强制）**：全工程单测环境严禁任由 Vitest 3+ 默认 `fakeTimers` 接管 `performance.now` 与 `requestAnimationFrame`（否则会破坏滚动定位事务等依赖真实墙钟与物理渲染帧的测试分支）；`vitest.config.ts` 必须显式固定 `fakeTimers.toFake` 白名单（仅放行 setTimeout / clearTimeout / setInterval / clearInterval / setImmediate / clearImmediate / Date），保持时间测量真实性；Vitest 4 起 `new` 调用的构造函数 Mock 必须使用 `function` 关键字（禁用箭头函数）；对既有 Mock 重复挂载 `spyOn` 必须在用例起跑前显式调用 `mockClear()` 清除历史记录，防跨用例累积污染。

