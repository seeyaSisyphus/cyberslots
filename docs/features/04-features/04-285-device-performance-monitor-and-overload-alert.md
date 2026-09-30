# 4.285 电脑硬件性能监控与双端高负载告警

> 归属模块：主进程系统层（`src/main/system/`）+ 桌面渲染层 + 移动端 PWA + 桌面萌宠
> 相关文件：`src/shared/deviceMetrics.ts` · `src/main/system/deviceMonitor.ts` · `src/renderer/src/components/DeviceOverloadBadge.tsx` · `mobile/src/components/DeviceOverloadIndicator.tsx` · `mobile/src/components/DeviceOverloadSheet.tsx`

## 背景与诉求

用户提出：能否检测本机 CPU 与内存占用？当任一项超 90% 持续 15 秒，能否在桌面端与手机端展示设备性能数据？界面怎么设计？

落地口径（经用户逐轮确认）：

1. 桌面端：标题栏右上角显示 CPU / 内存图标与百分比，**hover 显示说明**；
2. 手机端：挂在**网络延迟左侧**，点击弹出说明；
3. 首页也放在右下（与延迟同处），**不在输入框上方挂 Rail**。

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

- **观测断层守卫**：休眠/待机期间墙钟照走而 `setInterval` 停摆，唤醒后首拍墙钟差可达数小时 —— 间隔超 3 倍采样周期即视为断层，作废本拍的超载/恢复计时窗，**杜绝「持续 7200 秒」这类荒谬时长**（实测泄漏过 `overloadDurationSec: 7202`）；
- **墙钟回拨**：时长计算全程 `Math.max(0, …)` 钳位，回拨不误触发、不误解除、时长不为负；
- **采样失败留痕**：默认采样器 catch 内 warn（成功→失败翻转时记一次，防刷屏），不再静默失效。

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
- 触发时滑出琥珀微胶囊 `⚡ CPU 90% · 内存 96%`（`pop-in` 动效 + `text-warn` / `bg-warn/15` 无界底衬 + `tabular-nums`）；
- hover 用项目 `Tip`（`side="bottom"`）展示详情卡：已持续秒数、CPU 占用与核数、内存已用/总计、以及降载提示；
- 快照回填按 `timestamp` 比新旧，防「较新推送被较旧快照盖回」。

**手机端**（`DeviceOverloadIndicator` + `DeviceOverloadSheet`）：

- 挂在 `ConnIndicator` **左侧**（会话页输入框下方居中区、首页底栏右下角两处），用 `gap-1.5` 排布；
- 平时隐蔽；触发时显示微型胶囊 `⚡ 90%/96%`（`text-[9.5px]` / `leading-none`，与并排 `ConnIndicator` 同构）；
- 点击呼出贴底抽屉（`Sheet dock` + `portal` + `useBackIntercept` + 正圆关闭钮）：CPU / 内存双轨进度条（警示色阈值取自共享配置 `DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent`，不写死 90）、核数、已用/总计与降载说明；
- 触觉反馈 `haptics.impact('light')`；**超载解除时复位抽屉开关**（`useEffect`），否则组件因 early return 未卸载会保留 `sheetOpen`，下一轮告警在用户零操作下自行弹窗。

**桌面萌宠**（`PetWindow`）：主窗失焦/最小化时，超载触发 `setTempMood('error', 5000)` + 头顶气泡提示（`电脑高负载运转中 ⚡ / CPU xx% · 内存 xx%`），恢复时 `syncStatus()` 回落基准心境。

### i18n

键：`deviceOverloadTitle`（含 `{s}` 占位符）/ `deviceOverloadCpu` / `deviceOverloadMemory` / `deviceOverloadCores`（`{n}`）/ `deviceOverloadUsedMem`（`{v}`）/ `deviceOverloadTotalMem`（`{v}`）/ `deviceOverloadTip`。桌面 `misc.ts` 与手机端 `types/zh/en` 四处齐备，占位符经 `test/i18nParity.test.ts` 双向校验；**无硬编码中文**（`已用 / 总计 / (N核)` 曾泄漏到英文界面，已收口）。

## 测试与验证

| 套件 | 覆盖 |
|---|---|
| `src/shared/deviceMetrics.test.ts`（11） | CPU/内存计算、触发/不触发/恢复/回差、**阈值等值边界**（恰好 90% 触发、恰好 85% 不解除）、**墙钟回拨**不误触发不误解除 |
| `src/main/system/deviceMonitor.test.ts`（4） | 2s 节拍下的完整告警周期、**`start()` 定时器接线与幂等 / `dispose()` 彻底停摆**、**观测断层作废计时窗**（断言的正是「不得报出休眠时长」） |
| `src/main/remote/deviceMetricsPush.test.ts`（5） | 推送门四态 + 完整周期帧序列 `[true, true, false]`（上升沿推 / 超载中推 / 下降沿收口 / 正常静默） |
| `mobile/src/store/remoteStore.deviceMetrics.test.ts`（3） | 非 ready 态清空投影、ready 保留、`unpair` 清空 |
| `mobile/src/components/DeviceOverloadIndicator.test.tsx`（6） | 显隐、百分比、**抽屉断言收窄到抽屉节点**（防恒真）、**解除后不自动重开**、**英文环境无中文泄漏**、断连后消失 |
| `src/renderer/src/components/DeviceOverloadBadge.test.tsx`（3） | 显隐、数值、实时推送动态切换、**卸载即退订守卫** |

**可失败性自检（契约 203）**：逐条破坏实现确认变红 —— 断层守卫（泄漏 `7202s`）、断连清空（2 例红）、推送下降沿（帧序列不符）、抽屉自动重开、退订清理；全部还原后复验绿。

**验证命令**：`npm run typecheck`（Node + Web + Mobile + hooks-guard / check-reuse / ui-guard 四门禁）零错误；`npm run scope:check` 通过。**未实测**：真机负载告警链路（需跑满 CPU 触发，工具默认关）。
