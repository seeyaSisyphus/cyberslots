# 4.205 内置局域网中继端口占用自愈与父进程看门狗（EADDRINUSE 自动回收 · 孤儿与僵尸两级处置 · 父死自杀看门狗 · 回归单测保障）

## 1. 业务背景与用户诉求

在 CyberSlots 的移动端 PWA 远程控制架构中，系统支持两种网络拓扑：公网中继（VPS Relay Server）与内置局域网中继（LAN Relay）。内置 LAN 中继服务由主进程的 `LanRelayService` 统管，在桌面本地以子进程形式通过 `child_process.spawn` 启动 `resources/relay-server/relay.js`，默认监听本地固定端口 9190。

在 Windows 操作系统中，若 CyberSlots 主进程遭遇异常闪退、系统崩溃、被用户从任务管理器直接强杀，或者在多开调试场景下退出：
1. **孤儿进程霸占端口**：Windows 的子进程默认脱离父进程生命周期独立运行，主进程死亡后，原 `relay.js` Node 子进程仍常驻后台并持续监听 9190 端口；
2. **启动陷入退避死循环**：用户重新打开 CyberSlots 时，新启动的主进程尝试再次拉起 `relay.js`，子进程立即抛出 `listen EADDRINUSE: address already in use :::9190` 异常退出；`LanRelayService` 随后进入退避重试，退避期间反复撞占用，内置局域网中继功能永久不可用，手机端在局域网内无法直连桌面端。

---

## 2. 根因剖析与功能设计遗漏

经排查 `src/main/remote/lanRelay.ts` 与 `resources/relay-server/relay.js`，确认该缺陷属于**长生命周期子进程管理与本地端口冲突恢复机制的功能设计遗漏**：

### 2.1 缺乏子进程级生命周期约束（父死子不亡）
原生 `relay.js` 作为通用的独立 WebSocket 中继服务，自身并未与桌面客户端主进程建立心跳或探活机制。主进程异常崩溃时没有机会触发 `child.kill()`，子进程失去父进程后沦为孤儿进程（Orphan Process），继续死锁端口。

### 2.2 启动故障缺乏端口抢占识别与自愈通路
`LanRelayService` 此前在捕获子进程退出时，仅记录日志并触发 `scheduleRestart()` 指数退避重启。面对端口已被自身旧实例占死的情况，退避重试只是机械地反复报错，缺少主动探测端口占位者身份并实施针对性回收的自愈链路。

### 2.3 无窗口僵尸实例的幽灵干扰
在特殊异常场景下，桌面主进程可能因渲染层全部崩溃而进入无任何窗口界面的僵尸状态（Zombie Instance），原看门狗无法感知父进程崩溃（因为父进程 PID 仍然存活），但该僵尸实例会无限重复拉起 relay，与新启动的健康实例激烈争抢 9190 端口。

---

## 3. 核心落地细节

针对上述痛点，构建了「第一防线（看门狗自动殉爆）+ 第二防线（EADDRINUSE 自动回收分流）」的双层高可用自愈架构：

### 3.1 第一防线：父进程探活自杀看门狗（`relay.js`）
```ts
const child = spawn(process.execPath, [script], {
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    RELAY_HOST_SECRET: secret,
    RELAY_PORT: String(LAN_RELAY_PORT),
    RELAY_TLS_CERT: this.certPath,
    RELAY_TLS_KEY: this.keyPath,
    RELAY_STATIC_DIR: staticDir,
    // 父死自杀看门狗：主进程崩溃/强杀时 relay 子进程探活失败自行退出，不留孤儿占端口。
    RELAY_PARENT_PID: String(process.pid),
  },
  stdio: ['ignore', 'ignore', 'pipe'],
  windowsHide: true,
});
```
在 `resources/relay-server/relay.js` 中接入看门狗逻辑：
```javascript
const PARENT_PID = Number.parseInt(process.env.RELAY_PARENT_PID || '', 10);
if (Number.isInteger(PARENT_PID) && PARENT_PID > 0) {
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
    } catch (err) {
      // ESRCH = 进程不存在；EPERM 等 = 存在但无权限，视为存活
      if (err && err.code === 'ESRCH') {
        console.log('parent gone, relay exiting');
        process.exit(0);
      }
    }
  }, 5_000).unref();
}
```
当主进程崩溃或被强杀后，`relay.js` 最多在 5 秒内通过 `process.kill(PARENT_PID, 0)` 探测到父进程消亡（`ESRCH`），主动释放 9190 端口并退出。

### 3.2 第二防线：EADDRINUSE 自动回收与占位者身份判定（`lanRelayReclaim.ts`）
新建 `src/main/remote/lanRelayReclaim.ts` 端口自愈回收器，在 `LanRelayService` 监测到 `EADDRINUSE` 时异步触发：
```ts
// 增加 60 秒节流阀，防止退避循环高频探测争抢
private lastReclaimAt = 0;
private maybeReclaimPort(): void {
  const now = Date.now();
  if (now - this.lastReclaimAt < 60_000) return;
  this.lastReclaimAt = now;
  void reclaimOrphanedRelay(LAN_RELAY_PORT).catch((err) => {
    log.warn(SCOPE, 'lan relay reclaim failed', { port: LAN_RELAY_PORT }, err);
  });
}
```

### 3.3 占位者四态纯判定模型（`judgeHolder`）
通过单条 PowerShell 脚本（`queryPortHolder`）精确查询 9190 端口的 `OwningProcess`、命令行以及父进程的存活状态与渲染进程（`--type=renderer`）数量，并通过纯函数进行严格分流：
- **`foreign`（外部非 relay 进程）**：若占位进程命令行不包含 `relay-server/relay.js`，判定为用户其他软件占用，**绝不强杀**，退避告警；
- **`healthy`（正常运行实例）**：若占位者就是当前主进程刚刚派生出的子进程，或其父进程是带有活动渲染进程的健康 CyberSlots 实例，判定为健康实例，**绝不互杀**；
- **`orphan`（孤儿进程）**：占位者是 `relay.js`，但其父进程已不存在（`!parentAlive`）→ 判定为主进程崩溃残留，立即执行 `taskkill /F /PID <pid>` 释放端口；
- **`zombie`（无窗口僵尸进程）**：占位者是 `relay.js`，父进程属于本程序（`CyberSlots.exe` / `electron.exe`）但其活动渲染子进程数为 0（`parentRenderers === 0`）→ **延时 8 秒复探确认**（防止误判窗口崩溃后秒级重载过程中的健康实例）；若 8 秒后复探仍为无窗口僵尸，则执行 `taskkill /F /T /PID <zombiePid>` 实施主进程与子进程连树强杀，彻底根除死锁源头。

---

## 4. 关键改动文件清单

- `resources/relay-server/relay.js`：新增 `RELAY_PARENT_PID` 父进程周期探活看门狗，父死自杀；
- `src/main/remote/lanRelay.ts`：注入 `RELAY_PARENT_PID` 环境变量；优化 `stderr` 尾行错误提取识别 `EADDRINUSE`；接入节流自愈回收器 `maybeReclaimPort()`；
- `src/main/remote/lanRelayReclaim.ts`：实现基于 PowerShell 的端口占位者查询（`queryPortHolder`）、四态决策判定（`judgeHolder`）与孤儿/僵尸回收（`reclaimOrphanedRelay`）；
- `src/main/remote/lanRelayReclaim.test.ts`：针对 `judgeHolder` 四态分流矩阵编写完整单元测试（7/7 PASS）；
- `scripts/probe-lan-relay.mjs`：用于脱机模拟崩溃场景下孤儿与僵尸进程探测回收的测试探针。

---

## 5. 验证结果

1. **单元测试矩阵覆盖**：
   - 运行 `npx vitest run src/main/remote/lanRelayReclaim.test.ts`，7 项判定测试全量通过：
     - 非 relay 命令行正确识别为 `foreign`；
     - 本身子进程正确识别为 `healthy`；
     - 父进程已死正确判定为 `orphan`；
     - 父进程为 CyberSlots 但无渲染窗口正确判定为 `zombie`；
     - 包含活动渲染窗口的实例正确判定为 `healthy`。
2. **集成探针与崩溃模拟验证（`scripts/probe-lan-relay.mjs`）**：
   - 运行 `node scripts/probe-lan-relay.mjs` 验证 12 项断言全量绿灯：
     - **探针 A**：父进程已死时 relay 看门狗 5 秒内自杀退出（exit=0）并打印 `parent gone, relay exiting`；
     - **探针 B**：父进程存活时 relay 看门狗不误动作，保持正常监听；
     - **探针 C**：人为构造的孤儿 relay 进程被精准识别并回收（`result=killed`），占用端口立即释放；
     - **探针 D**：当前运行的健康客户端实例被判定为 `healthy`（`renderers > 0`），绝不误碰误杀；
     - **探针 E**：非 relay 外部监听进程判定为 `foreign`，绝不误杀；
     - **探针 F**：主进程无 renderer 假主进程与孤儿 relay 构成的僵尸实例被连树回收（`result=killed`），彻底根除死锁源头。
3. **类型检查**：
   - 运行 `npm run typecheck`（Node + Web 双配置）100% 零错误通过。
