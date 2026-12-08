# 4.285 电脑硬件性能监控与双端高负载告警

> 归属模块：主进程系统层（`src/main/system/`）+ 桌面渲染层 + 移动端 PWA + 桌面萌宠
> 相关文件：`src/shared/deviceMetrics.ts` · `src/main/system/deviceMonitor.ts` · `src/main/system/processDiagnosis.ts` · `src/main/system/diagnostics.ts` · `src/renderer/src/components/DeviceOverloadBadge.tsx` · `src/renderer/src/components/SettingsView.tsx` · `mobile/src/components/DeviceOverloadIndicator.tsx` · `mobile/src/components/DeviceOverloadSheet.tsx` · `mobile/src/pages/SettingsPage.tsx`

## 背景与诉求

用户提出：能否检测本机 CPU 与内存占用？当任一项超 90% 持续 15 秒，能否在桌面端与手机端展示设备性能数据？界面怎么设计？

落地口径（经用户逐轮确认与视觉重构）：

1. **桌面端指示器**：标题栏右上角铃铛左侧显示紧凑纯文字按钮 `⚡ CPU%/内存%`（与手机端指示器同构），**无任何背景色块**（仅 hover/展开时有低调 `bg-bg-hover`），仅 `⚡` 闪电点睛琥珀，数字回归清爽柔和的中性墨色（`text-ink-soft`）；**hover 不弹提示**，**点击弹出详情面板**；
2. **双端面板去黄化点睛排版**：大标题与指标标签（「CPU 使用率 / 物理内存」）恒定保持纯净中性墨色（`text-ink` / `text-ink-soft`），严禁染黄；核心数值与图标仅超载项点睛琥珀，未超载项保持低调中性灰；进度条仅超载项渲染琥珀色条（`var(--warn)`），**未超载项坚决废除金色 `var(--accent)`（在暗色模式下也是黄色导致全卡全黄的元凶），改为低调柔和的中性墨灰底条（`color-mix(in srgb, var(--ink) 25%, transparent)`）**；
3. **移除核数冗余噪音**：移除 CPU 旁的 `({n} 核)` 规格标注，排版更紧凑纯净；
4. **状态机断层重置与起算点自愈**：根治 CPU 100% 满载或休眠唤醒导致时长塌缩为 0s 或卡死在 15s 的缺陷，真实时长原样透传；
5. **手机端指示器与抽屉**：挂在网络延迟左侧，指示器与抽屉同构接入去黄化精准点睛排版。
6. **自定义阈值与持续时长（双端设置同构）**：触发阈值与持续时长全面开放用户自定义配置（阈值 1%~99%，默认 90%；持续时长 5s~600s，默认 15s），桌面端与手机端设置页通用分类完全对等，失焦即自动持久化；修改后即时热生效（免重启）；
7. **高负载全机进程归属诊断系统（`system.diag`）**：当系统硬件指标越过阈值时，自动抓取全机进程树快照并计算 CPU/内存占用差分，递归判定压力来自「本程序 vs 其余程序」，自动生成带人类可读结论的诊断报告，回答“究竟是本程序的问题，还是机器真需要消耗那么多”。
## 设计

### 采样与判定（主进程单例）

`DeviceMonitor`（`src/main/system/deviceMonitor.ts`）默认每 **2 秒**采样一次：

- **CPU**：`os.cpus()` 的 `times`（user/nice/sys/idle/irq）逐核做两次采样的差分，`busy / total` 得占用率（`calculateCpuUsage`）；
- **内存**：`os.totalmem()` / `os.freemem()` 求已用与占比（`calculateMemoryUsage`）。

判定与解除全部收敛在**纯函数状态机** `stepDeviceMonitorState`（`src/shared/deviceMetrics.ts`）：

- **触发**：任一项 $\ge 90\%$ 持续 $\ge 15$ 秒 → `isOverloaded: true`（`becameOverloaded` 上升沿）；
- **回差保护**：进入告警态后，跌到 $85\% \sim 90\%$ 区间**不解除**（避免临界抖动）；
- **解除**：两项均 $< 85\%$ 且持续 $\ge 4$ 秒 → 复位（`becameNormal` 下降沿）；
- 阈值等值取 `>=` / `<` 口径（恰好 90% 计为高负载、恰好 85% 不开启恢复计时）。

三项工程守卫：

- **观测断层守卫与完整重开**：休眠/待机期间墙钟照走而 `setInterval` 停摆，唤醒后首拍墙钟差可达数小时 —— 间隔超 3 倍采样周期即视为断层，作废本拍的超载/恢复计时窗并**同步重置 `isOverloaded: false`**（旧实现漏清告警位，导致时间戳清空而告警位仍为 true，时长塌缩为 0s），确保断层后窗口完整重开并重新累计；
- **起算点自愈保护**：`stepDeviceMonitorState` 状态机在处于告警态（`isOverloaded: true`）但 `overloadStartedAt === null` 时，自动以 `nowMs - minDurationSec * 1000` 补齐起算点，保证告警态下时长恒 $\ge \text{minDurationSec}$，绝不塌缩为 0；
- **墙钟回拨**：时长计算全程 `Math.max(0, …)` 钳位，回拨不误触发、不误解除、时长不为负；
- **采样失败留痕**：默认采样器 catch 内 warn（成功→失败翻转时记一次，防刷屏），不再静默失效。

### 自定义阈值与持续时长（双端设置同构）

硬件告警的阈值与持续时长不再写死，由 `settings.deviceMonitor` 持久化管理：

- **值域与边界**：由 `@shared/deviceMetrics` 单一真源导出 `DEVICE_THRESHOLD_MIN_PERCENT = 1`（支持低阈值，不设人为下限）、`DEVICE_THRESHOLD_MAX_PERCENT = 99`、`DEVICE_DURATION_MIN_SEC = 5`、`DEVICE_DURATION_MAX_SEC = 600`；**严禁端内写死任何字面量**；
- **动态回差保护**：回差阈值随配置动态派生为 `max(1, overloadThresholdPercent - 5)`（如设 70% 则回落到 <65% 解除；设 10% 则回落到 <5% 解除；设 1% 则回落到 <1% 归零但不塌陷为负数），无论阈值如何调整均保证不产生死锁；
- **双端热生效与回流**：桌面设置修改（`IPC.settingsSet`）与手机端 RPC（`settings.update`）均通过 `applyDeviceThresholds` 即时回流 `DeviceMonitor.setConfig`；`setConfig` 具备四字段全等无变化守卫（避免无关设置写入清零在途 15s 累计导致漏报）；配置变更时清空在途窗口并重置 `isOverloaded: false`（避免告警态残留旧时间戳导致显示「持续 0 秒」）；
- **非法输入保留原值**：`sanitizeDeviceThresholds` 携带 `fallback` 参数，用户在输入框误输非法值时保留当前有效值，严禁静默回退为编译期默认；
- **动态阈值载荷**：`thresholdPercent` 随每次指标快照下发，手机端抽屉内 CPU/内存进度条的警示设色动态对齐当前生效阈值。

### 高负载全机进程归属诊断系统（`system.diag`）

针对“电脑卡顿究竟是本程序造成的，还是系统其他程序本身就需要消耗那么多”的诊断诉求，主进程新增高负载全机进程归属分析器（`src/main/system/processDiagnosis.ts`）与采集落盘层（`src/main/system/diagnostics.ts`）：

- **触发机制**：复用设备监控的告警判定，当 CPU 或内存超标触发告警时自动起跑诊断；
- **双采差分与整机归一**：仅限 Windows 平台（利用 `Get-CimInstance Win32_Process`），通过两次间隔约 1.2 秒的进程快照，计算每个进程在采样窗口内的 CPU 耗时差分；CPU 占用率严格按整机逻辑核心数归一化（如 8 核机器上吃满 1 单核 = 12.5%），与任务管理器及系统整体占用绝对对齐；
- **进程树归属判定（拒绝纯名字匹配）**：从 Electron 主进程 PID 出发，沿 `ParentProcessId` 递归认领整棵后代进程树（含主进程、渲染进程、GPU 进程、各引擎 CLI、终端子进程及构建工具等全部子孙），其余归为外部程序；机器上跑有多个同名 `node.exe` 时仅凭名字无法区分，进程树是唯一能准确认领本程序真实消耗的方案；
- **智能裁决结论（DiagnosisVerdict）**：
  - `app-dominated`：本程序侧占整机当前已用资源的份额 $\ge 50\%$（确实是本程序主导的高负载）；
  - `external-dominated`：本程序侧占整机已用资源 $< 50\%$（明确回答“不是本程序造成的”，不推卸为不可判定）；
  - `inconclusive`：两拍采集均未采到有效样本时，不强套结论；
- **绝对安全红线（严禁采集命令行）**：CIM 采集脚本显式限定字段（`ProcessId`, `ParentProcessId`, `Name`, `WorkingSetSize`, `KernelModeTime`, `UserModeTime`），**坚决不采集 `CommandLine`**；引擎 CLI 的启动命令行通常携带 API Key、Token 或用户隐私，日志系统契约明令禁止任何凭据落盘，从数据源头杜绝泄密风险；
- **性能与防压垮守卫**：
  - **10 分钟节流与单飞**：自带 `THROTTLE_MS = 10 * 60 * 1000` 节流，持续高负载期间不频繁写盘；采集在途时挂载 `inFlight` 互斥，严禁在机器满载时并发叠跑多份 PowerShell 枚举；采集失败时自动退还节流位，避免单次瞬态偶发失败造成 10 分钟观测盲区；
  - **异步非阻塞执行**：快照采集通过 `execFile` 异步调用，采样等待窗口使用 `Promise.withResolvers` 与 `setTimeout` 异步挂起，严禁使用同步忙等阻塞主线程事件循环；
  - **剔除 System Idle Process（pid 0）**：系统空闲进程累积的是 CPU 空闲滴答，数值巨大，采样解析时严格整条剔除，防止空闲时间被计入外部程序造成外因虚增；
- **诊断报告落盘与过期清理**：报告落盘于 `userData/logs/diagnostics/`，包含 `diag-<时间戳>.json` 全量明细与 `diag-<时间戳>.txt` 人类可读结论（用户打开目录一眼看清结论，无需手工解析 JSON）；同时记一条 `scope: system.diag` 日志；诊断文件统一纳入 `src/main/log/logger.ts` 的 `sweepOldShards`，与主日志共享 `logRetentionDays` 保留期自动清理，杜绝无限堆积。
- **归属根锚定（`detectAppRoot`，2026-10-01 补）**：判定「本程序侧」需要一个根 PID。主进程内直接用自己的 PID 即可，但**命令行探针**（skill 的 `--live`）跑在「终端 → node」链上，若把根锚在探针自己身上，CyberSlots 的全部进程会被算进「其余程序」——**恰好把用户的问题答反**（实测 43 个应用进程全落外部侧）。故 `processDiagnosis.ts` 提供纯函数 `detectAppRoot(rows)`：取名为 `CyberSlots.exe` 且**父进程不是另一个 `CyberSlots.exe`** 的行（渲染 / GPU / utility 进程的父进程都是主进程），多实例时取常驻内存最大者；返回 `null` 表示应用没在跑，调用方须如实标注口径、不得假装知道。该函数置于受 `tsconfig.node.json` 覆盖的模块内，类型错误由 `npm run typecheck` 拦住。

### 诊断 skill（`perf-diagnostics`）

性能数据的消费侧固化为项目级 agents skill，见 [04-304-perf-diagnostics-scan-skill.md](04-304-perf-diagnostics-scan-skill.md)：聚合告警事件流与诊断报告、给出归因分布与外部占用者 TOP，并内置「数据在哪 / 按钮在哪」两张速查表；`--live` 现场诊断复用本模块的纯逻辑（esbuild 直接打包 `processDiagnosis.ts`）。
### 分发链路

```
DeviceMonitor.onMetrics
  ├─→ mainWindow.webContents.send(IPC.deviceMetrics)   → 桌面 DeviceOverloadBadge
  ├─→ remoteService.push('device.metrics')              → 手机端 remoteStore
  └─→ onOverload / onNormal                             → 桌面萌宠 PetWindow
```

- **IPC**：`IPC.deviceGetMetrics`（invoke，取最新快照）+ `IPC.deviceMetrics`（推送）；经统一 `handleIpc` 包装注册。
- **手机端推送门**：纯函数 `shouldPushDeviceMetrics`（`src/main/remote/remoteService.ts`）—— 超载期间每拍都推（手机端要看到实时读数与持续时长）、恢复正常补推一帧收口、正常期间不推（省流量与耗电）。**下降沿补推不可省**：漏了会让手机端停在告警态直到断连。
- **auth 补推**：手机端认证成功时单播最新快照，后连接的设备立即有读数。
- **断连清理**：纯函数 `connStatePatch`（`mobile/src/store/remoteStore.ts`）在链路非 `ready` 时清空 `deviceMetrics`；`unpair()` 重置同批清空。**指示器表达的是主机「当前」状态**，冻结的旧读数会把「电脑高负载」无限期挂在手机端（主机退出/崩溃后尤其误导）。

### 界面

**桌面端**（`DeviceOverloadBadge`，挂 `App.tsx` 标题栏铃铛左侧）：

- 平时**完全隐蔽**（返回 `null`），零视觉干扰；
- 触发时呈现与手机端同构的纯文字胶囊按钮 `⚡ 100%/77%`（`h-7 px-2 font-mono text-[11px] tabular-nums`，透明底无背景色块，仅 `⚡` 闪电点睛琥珀，数字为柔和中性墨色 `text-ink-soft`，仅 hover/展开时有低调 `bg-bg-hover`）；
- **点击弹出**轻量详情面板（`createPortal` + `pop-in/out` + `useMenuAnimation` + `useEscClose` + 1:1 正圆关闭钮）；
- **hover 无任何 tooltip**（交互心智聚焦于点击展开，移除多余提示噪音）；
- **面板内克制点睛排版（去黄化）**：大标题「电脑高负载运转中」回归纯净主墨色（`text-ink font-semibold`），持续时间为低调淡灰（`text-ink-faint`），仅 `⚡` 点睛琥珀；指标标签「CPU 使用率 / 物理内存」恒定保持中性，严禁染黄；核心数值仅超载项亮琥珀，未超载项保持中性灰；进度条仅超载项为琥珀色（`var(--warn)`），未超载项使用低调柔和的中性墨灰底条（`color-mix(in srgb, var(--ink) 25%, transparent)`），严禁使用金色 `var(--accent)`。

**手机端**（`DeviceOverloadIndicator` + `DeviceOverloadSheet`）：

- 挂在 `ConnIndicator` **左侧**（会话页输入框下方居中区、首页底栏右下角两处），用 `gap-1.5` 排布；
- 平时隐蔽；触发时指示器微调为仅 `⚡` 琥珀，数字回归中性墨色 `text-ink-soft`（`text-[9.5px]` / `leading-none`，与并排 `ConnIndicator` 同构）；
- 点击呼出贴底抽屉（`Sheet dock` + `portal` + `useBackIntercept` + 正圆关闭钮）：同步接入去黄化精准点睛排版（大标题与标签中性主墨色，未超标进度条为低调墨灰底条）；
- 触觉反馈 `haptics.impact('light')`；**超载解除时复位抽屉开关**（`useEffect`），否则组件因 early return 未卸载会保留 `sheetOpen`，下一轮告警在用户零操作下自行弹窗。

**桌面萌宠**（`PetWindow`）：主窗失焦/最小化时，超载触发 `setTempMood('error', 5000)` + 头顶气泡提示（`电脑高负载运转中 ⚡ / CPU xx% · 内存 xx%`），恢复时 `syncStatus()` 回落基准心境。

### i18n

键：`deviceOverloadTitle`（含 `{d}` 占位符，值为 `fmtDurationShort` 的紧凑时长，如 `45s` / `7m 41s` —— **严禁自己拼秒数**）/ `deviceOverloadCpu` / `deviceOverloadMemory` / `deviceOverloadCores`（`{n}`）/ `deviceOverloadUsedMem`（`{v}`）/ `deviceOverloadTotalMem`（`{v}`）/ `deviceOverloadTip`。桌面 `misc.ts` 与手机端 `types/zh/en` 四处齐备，占位符经 `test/i18nParity.test.ts` 双向校验；**无硬编码中文**（`已用 / 总计 / (N核)` 曾泄漏到英文界面，已收口）。**时长格式共用项目既有 `@shared/format` 的 `fmtDurationShort`**（契约 241 口径：`< 60s` 显秒、`≥ 60s` 转 `Nm Ns`），双端均不得在手写文案里追加「秒」单位。

## 测试与验证

| 套件 | 覆盖 |
|---|---|
| `src/shared/deviceMetrics.test.ts`（19） | CPU/内存计算、触发/不触发/恢复/回差、**阈值等值边界**（恰好 90% 触发、恰好 85% 不解除）、**墙钟回拨**不误触发不误解除、**告警态时间戳异常丢失自愈补齐**、**低阈值 1% 安全保留**、**下限不塌为负数** |
| `src/main/system/deviceMonitor.test.ts`（7） | 2s 节拍下的完整告警周期、`start()` 幂等 / `dispose()` 彻底停摆、**观测断层作废计时窗**、**已告警后发生观测断层完整重开并重新累计（时长持续攀升不卡死）**、`setConfig` 热更新重置与 no-op 守卫 |
| `src/main/system/processDiagnosis.test.ts`（24） | CIM 大小写兼容解析、剔除 System Idle Process（pid 0）、缺失 pid 丢弃、进程树 BFS 认领后代树、同名进程树内外区分、悬空孤儿进程安全归外、PID 循环防死循环、整机核数归一化、两次采样差分、智能裁决各分支、人可读摘要生成、**归属根锚定 `detectAppRoot`**（主进程识别 / 多实例取内存最大 / 大小写不敏感 / 应用未运行返回 null / 异常快照不误认） |
| `src/main/system/diagnostics.test.ts`（5） | 诊断触发器 10 分钟节流、超窗后再次采集、**单飞互斥防并发**（时间隔离断言）、采集失败退还节流位、平台非 Windows 守卫 |
| `src/main/remote/rpcHandler.settingsPatch.test.ts`（9） | 移动端 RPC 阈值补丁部分更新保留字段、数值区间钳位、**低阈值原样透传**、**非法输入保留当前值** |
| `src/main/remote/deviceMetricsPush.test.ts`（5） | 推送门四态 + 完整周期帧序列 `[true, true, false]`（上升沿推 / 超载中推 / 下降沿收口 / 正常静默） |
| `mobile/src/store/remoteStore.deviceMetrics.test.ts`（3） | 非 ready 态清空投影、ready 保留、`unpair` 清空 |
| `mobile/src/components/DeviceOverloadIndicator.test.tsx`（9） | 显隐、百分比、**抽屉断言收窄到抽屉节点**、**解除后不自动重开**、**英文环境无中文泄漏**、断连后消失、**抽屉内按真实水位独立精准着色（仅超标项 warn、正常项中性）**、**时长超 1 分钟分秒格式化**、**0s 时长原样透传不篡改** |
| `src/renderer/src/components/DeviceOverloadBadge.test.tsx`（4） | 显隐、数值、**⚡+数据胶囊与手机端同构**、**hover 无 tooltip（事件与延迟窗真实拦截）**、点击展开面板与精准着色、**0s 时长原样透传不兜底**、实时推送动态切换、**卸载即退订守卫** |
**可失败性自检（契约 203）**：逐条破坏实现确认变红 —— 断层守卫（泄漏 `7202s`）、断连清空（2 例红）、推送下降沿（帧序列不符）、抽屉自动重开、退订清理；全部还原后复验绿。

**验证命令**：`npm run typecheck`（Node + Web + Mobile + hooks-guard / check-reuse / ui-guard 四门禁）零错误；`npm run scope:check` 通过。**未实测**：真机负载告警链路（需跑满 CPU 触发，工具默认关）。

**2026-10-01 补测**：`processDiagnosis.test.ts` 24 例全绿（新增 5 条 `detectAppRoot`）；在 `detectAppRoot` 内注入类型错误后 `npm run typecheck:node` 报 `TS2339` 并 exit=1（证明该判定已受 typecheck 覆盖，此前它住在不受覆盖的 skill 脚本里）。

## 追加：主进程 `perfMonitor` 与三平台进程归属（2026-12-08，契约 785）

**背景**：既有监控只覆盖「整机 CPU/内存 ≥90% 持续 15s」。2026-12-02 整机仅 41% 但渲染单核 100%、12-06 V8 堆 3.3GB OOM、12-07 大会话切换阻塞 3–5 秒，三场均未触发告警 —— 说明硬件阈值无法覆盖单核空烧、V8 堆爬升与单会话卡顿。

**落地**：

- **主进程运行时探针（新增 `src/main/system/perfMonitor.ts`）** —— `monitorEventLoopDelay({ resolution: 20 })` + `eventLoopUtilization()` 采 Event Loop lag/ELU；`process.memoryUsage()` + `v8.getHeapSpaceStatistics()` 采 `oldSpace` / `largeObject`；`app.getAppMetrics()` 按 `Browser`/`Tab`/`GPU`/`Utility` 统计进程数与 CPU/内存。30s 内部轻采样（零子进程）与 5 分钟窗口落盘解耦：常态每窗口 1 条 `perf.main` `window` 摘要；`maxLagMs ≥ 200` / `p95 ≥ 80` / `elu ≥ 0.85`、`heapUsed ≥ 512MB`、`largeObject ≥ 128MB`、连续 3 个 30s 采样净增 ≥150MB（90s 捕获窗）或应用进程数 ≥24 时按 60s 节流打 `perf.main` 告警。
- **压力主动抓拍** —— `src/main/index.ts` 在 `initLogger()` 后启动 `MainPerfMonitor`，把 `memory pressure` / `process bloat` 接入既有 `createDiagnosisTrigger.onAppPressure`（共享 `inFlight` 单飞锁与 10 分钟节流），整机未到 90% 也能自动落 `diag-*.json`；退出前 `stop()`。
- **三平台进程采集（`diagnostics.ts` / `processDiagnosis.ts`）** —— 补 Linux `/proc/<pid>/{stat,statm,comm}`（按内核时钟与页大小归一、逐进程 `try/catch` 忽略 `ENOENT`/`EACCES`、不读 `cmdline`、`/proc/<pid>/exe` 剥 ` (deleted)`）；`detectAppRoot` 扩到 `cyberslots.exe` / `CyberSlots` / `cyberslots`（兼容 Linux AppImage 挂载基名与 macOS Helper，沿用「父进程不是另一个同类应用进程 + 多实例取最大常驻内存」拓扑判据，无法确认时 fail-closed 返回 `null`）；`DiagnosisReport` 增可选 `roleSummary`，仅应用内 `app.getAppMetrics()` 精确填充，外部采集不猜 Electron 内部角色。
- **日志口径（`docs/logging.md`）** —— 登记 `perf.main` / `perf.ipc` / `perf.store` / `perf.renderer` / `perf.mobile` 五个 scope 与节流/开关规范；`perf.main` 只记窗口摘要与阈值告警，不落进程命令行与正文。

**验证**：`npx vitest run src/main/system/perfMonitor.test.ts src/main/system/diagnostics.test.ts src/main/system/processDiagnosis.test.ts` → 3 文件全绿（含三平台解析、AppImage/多实例/fail-closed 与 `roleSummary`）；`node .agents/skills/perf-diagnostics/scan.mjs --selftest` 28 项全绿。按契约 417 **未跑全量**；真机压力告警与自动抓拍**待用户实测**（跑满单核/制造大对象后核对 `perf.main` 与 `diag-*.json`）。
