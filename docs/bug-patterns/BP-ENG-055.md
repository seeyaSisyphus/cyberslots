# BP-ENG-055：异步快照/查询内嵌同步探测导致主进程事件循环停顿

- **症状**：Windows 的 fnm 环境打开「设置 → 引擎」总览或 Pi 配置页时窗口进入“未响应”，10–30 秒后自行恢复。日志同步出现 `engine-configs:get` 慢 IPC（20.2346s、32.0672s）与 `event loop stall`（20.13266s、29.22591s）；`engine-cli:versions-get` 也有多秒慢查询。Pi 自身目录探测本身很快，问题不在某个引擎会话正在运行。
- **根因**：两处名为异步的链路只把最后的子进程执行改成异步，前置命令解析仍保留同步阻塞：
  1. `readPiSnapshotAsync` 先同步调用 `findPiBinary` → `resolvePiCli` → `nodeSpec`，其中 `resolveSystemNode('PI_NODE')` 与 `assertNodeVersion` 会执行 `spawnSync`；随后才 `await probePiVersionAsync`。
  2. `runNpmAsync` 与 `queryLatest` 调用 `npmLaunch`，后者同步调用 `resolveSystemNode()`；该函数会扫描候选路径并用 `spawnSync` 试跑 `node -p process.versions.node`。`npm prefix -g`、`npm config get registry` 与 `npm view` 因而都能在发异步请求前卡住主进程。
  3. 版本计划层 `computeEngineCliPlan` 仍直接调用 `spec.resolve(settings)`；快照超时或异步前置探测未完成时，也可能回落同步解析。外层 `settleEngineProbe` 的墙钟超时只是提前返回 Promise，不能中断已经占住事件循环的同步代码。
- **修复模式**：异步链路的「命令解析 + 运行时版本门 + 最终子进程执行」必须同层异步，不能只异步最后一跳；同时检查快照之后的计划推导出口。
  - npm 增加内部 `npmLaunchAsync`，使用 `resolveSystemNodeAsync()` 解析运行时，再复用同一套命令/env 构造；异步 npm 查询不再调用同步 `npmLaunch`。
  - 共享 `cliVersionProbe` 增加可选 `resolveAsync`，异步探测优先使用它；同步会话启动仍走原 `resolve`，不改变会话路径行为。
  - `EngineCliSpec` 与 `computeEngineCliPlan` 同样支持 `resolveAsync`；Pi 插件接入 `resolvePiCliAsync`，覆盖快照之后的版本计划推导。
  - Pi 增加 `assertNodeVersionAsync` / `nodeSpecAsync` / `resolvePiEntryAsync` / `findPiBinaryAsync`，Node 版本检查与 CLI `--version` 都通过 `spawnProbe` 执行；只保留纯文件系统读取同步执行。
- **错误示例**：
  ```ts
  export async function readAsync(): Promise<string | undefined> {
    const entry = findBinarySync(); // 内部执行 resolveSystemNode + spawnSync
    return probeAsync(entry); // 最后的 await 无法挽救前面的主线程停顿
  }
  ```
- **正确实现**：
  ```ts
  export async function readAsync(): Promise<string | undefined> {
    const entry = await findBinaryAsync(); // 运行时解析、版本门、入口解析全部可异步
    return probeAsync(entry);
  }
  ```
- **回归锚点/守卫**：
  - `src/main/engine/cliUpdateDiscovery.test.ts`：npm registry、prefix、latest 三条异步路径禁止回落同步 Node 解析，且验证单飞结果。
  - `src/main/engine/cliVersionProbe.test.ts`：异步路径优先使用 `resolveAsync`，不调用同步解析器。
  - `src/main/engine/cliUpdatePlan.async.test.ts`：版本计划层优先使用插件 `resolveAsync`，快照超时后也不回落同步 CLI 解析。
  - `src/main/engine/pi/resolvePi.spawn.test.ts`：真实子进程构造 Pi shim，禁止 `spawnSync` 时异步快照仍返回正确安装状态与版本。
  - 代码提交：`d460a457`（`perf(engine): 消除引擎配置与版本探测的同步阻塞`）。既有契约：`docs/agents/process.md` 契约 860。
- **相关模式**：无同根因合并项。与 `BP-ENG-050` 的 shim 参数展开问题不同，本模式是异步边界内残留同步探测。
