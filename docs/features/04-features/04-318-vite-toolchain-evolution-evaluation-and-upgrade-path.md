# 4.318 Vite 工具链演进评估与升级路线（Vite 5 EOL 评估 · Vite 7 升级全链路验证 · Vitest 4 破损自愈 · A/B 性能基准 · 补丁就绪 · 契约 322）

## 1. 背景与诉求

用户提问：「项目应该做个 vite 版本升级？」「这样跑 vitest 的性能会提升吗？」。
本工程当前根目录锁定 `vite@5.4.11`、`electron-vite@2.3.0`、`vitest@2.1.9`、`@vitejs/plugin-react@4.3.4`，移动端子工程 `mobile/` 声明 `^5.4.11`。随着时间推移，工具链面临安全公告累积、上游生态脱节与测试执行效率等一系列技术决策。

---

## 2. 演进评估与路线权衡

### 2.1 Vite 5 EOL 与安全漏洞普查
- **支持周期终止**：Vite 5 已于官方生命周期终止（EOL），仅 Vite 6（安全维护）、Vite 7 与 Vite 8（活跃维护）接收安全补丁。
- **OSV / GHSA 漏洞库比对**：
  - `vite@5.4.11`（当前）：存在 **12 条未修补安全公告**，包括 `GHSA-vg6x-rcgg-rjx6`（任意网站向 dev server 发送请求并读取响应，5.4.12 修复）与 `GHSA-93m4-6634-74q7`（Windows 下反斜杠绕过 `server.fs.deny`，5.4.21 修复）。
  - `vite@5.4.21`（5.x 终版）：仍遗留 3 条 5.x 无法向后移植的公告（如 `GHSA-4w7w-66w2-5vf9`、`GHSA-fx2h-pf6j-xcff`、`GHSA-v6wh-96g9-6wx3`）。
  - `vite@6.4.3` / `7.3.6` / `8.3.1`：均为 **0 条漏洞**。
- **风险定性**：CyberSlots 桌面端 `renderer.server` 默认未开启 `host` 广播，仅限本地开发期回环可达，因此不构成生产发布态安全漏洞，属于**中优先级工程架构技术债**。

### 2.2 三条升级路线对比与决选

| 方案 | 工具链组合 | 架构影响与风险 | 结论 |
|---|---|---|---|
| **A · 保守修补** | vite 5.4.11 → 5.4.21 | 仅修 9 条漏洞，仍在 EOL，剩 3 条无解 | 治标不治本 |
| **B · 稳健升级（推荐）** | vite **7.3.6** + electron-vite **5.0.0** + plugin-react **5.2.0** + vitest **4.1.11** + @types/node **20.19.43** | 0 漏洞，脱离 EOL；维持 Rollup/esbuild 架构，无打包器换代断层；所有脚本与插件向下兼容 | **全链路实测验证通过，产出就绪补丁** |
| **C · 激进跃进** | vite 8.3.1 + electron-vite 6.0.0-beta.5 + vitest 5.0.3 | 破坏性过大：1) electron-vite 6 尚在 beta；2) Vite 8 彻底换代为 Rolldown/Oxc，`mobile/vite.config.ts` 的 `manualChunks` 对象形态被硬性移除；3) esbuild 降为 optional peer，导致本工程 28 个直接 `import 'esbuild'` 的探针脚本集体断裂 | 当前时点严禁执行 |

---

## 3. 隔离验证与四大破损自愈

### 3.1 兄弟 Worktree 软链隔离守卫
- 调查发现 `cs-1001-94xj`、`cs-1001-pavk` 等多个活跃 worktree 的 `node_modules` 为指向主仓的 **NTFS Junction**。
- 为恪守 AGENTS.md 红线「严禁经此 junction 执行 npm install/ci/prune 穿透污染」，全量验证在独立隔离工作树 `D:\ai-agent\cs-vite7`（分支 `cs/vite7-upgrade`）建立独立 `node_modules` 进行，主仓保持 0 字节改动。

### 3.2 升级踩坑与四大破损自愈

1. **`@types/node` 依赖版本冲突（ERESOLVE）**：
   - Vite 7.3.6 的 `peerOptional` 强制要求 `@types/node` 为 `^20.19.0 || >=22.12.0`。
   - 原工程钉死 `20.17.10` 触发安装阻断。升级至 `20.19.43`，完美对齐 Electron 33.2.1 内置的 Node 20.18 运行时，兼顾 Vite 7 与 Vitest 4。
2. **Vitest 4 构造函数 Mock 构造签名破损**：
   - Vitest 4 严格区分普通函数与构造函数，`new BrowserWindow()` 无法再使用箭头函数 mock（抛 `() => { ... } is not a constructor`）。
   - 自愈：`src/main/pet/PetLiveAndBubble.test.ts` 的 `BrowserWindow` 构造函数由箭头函数改为可构造的 `function` 关键字声明。
3. **Vitest 4 `restoreAllMocks()` 行为变更与历史累积**：
   - Vitest 4 中 `vi.restoreAllMocks()` 不再重置 automock 状态，且对已 mock 的方法重复 `spyOn` 恒定返回同一实例。
   - `mobile/src/pages/SessionPage.forkBack.test.tsx` 中 `callMock` 跨用例累积，断言期待 2 次调用实际收到 11 次。
   - 自愈：在 `beforeEach` 中显式补挂 `callMock.mockClear()` 权威清除上一用例调用历史。
4. **Vitest 3+ `fakeTimers` 默认接管 `performance.now()` 与 `requestAnimationFrame`**：
   - Vitest 2.1.9 默认仅 mock 定时器与 Date（`performance.now` 维持真实墙钟，增量 ~0.29ms）。
   - Vitest 4 默认接管 `performance.now`（与虚拟时钟绑定，时间步进 1000ms 导致 `performance.now` delta 跃升 1000ms）并接管 rAF，直接破坏 `mobile/src/pages/SessionPage.questionJump.test.tsx` 依赖真实墙钟微秒差的吸顶胶囊回跳定位事务与飞行窗口计算（`withinWindow` 误判超时，导致 19 项用例假红）。
   - 自愈：`vitest.config.ts` 显式声明 `fakeTimers.toFake` 白名单（仅放行 `['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date']`），将 `performance.now` 与 `requestAnimationFrame` 归还真实运行时，19 项用例同帧自愈全绿。
5. **Vitest 4 `Mock<T>` 泛型签名收敛**：
   - 裸 `vi.fn()` 在 Vitest 4 下推导为 `Mock<Procedure | Constructable>`，无法再直接赋值给组件 Props 中未声明构造签名的回调函数。
   - 自愈：`ChipInput.restore.test.tsx`、`RaceStatusPill.render.test.tsx`、`Sidebar.enginePickDshPreset.test.tsx`、`WorkspaceDialog.test.tsx`、`WorkspaceCreateSheet.test.tsx` 与 `rpcHandler.workspaceBroadcast.test.ts` 显式标注 `vi.fn<Signature>()` 泛型。

---

## 4. 全链路工程验证

| 验证项 | 验证命令 | 结果与指标 |
|---|---|---|
| **类型检查与 AST 守卫** | `npm run typecheck` | **全部通过**（Node + Web + Mobile 0 错误；hooks-guard 699 文件、check-reuse 1324 文件、ui-guard 4 项硬门禁全绿） |
| **测试套件回归** | `npm test`（698 文件，7230 测试） | **7215 项通过**；剩余 13 项失败经 `Compare-Object` 逐字比对，与基线（Vite 5）完全一致，**0 升级引入退化** |
| **桌面生产构建** | `npm run build` | **通过**（main 3.05MB / preload 0.06MB 保留 CJS 格式与 webview.cjs / renderer 16.17MB 双入口） |
| **移动端 PWA 构建** | `npm run build:mobile` | **通过**（`react-vendor` 独立 chunk 保留，precompress 产出 61 个 `.br` 与 61 个 `.gz`，PWA 资源完备） |
| **整包打包预检** | `npm run pack:dir` | **通过**（全流程跑通，产出 `CyberSlots.exe` 180MB + `app.asar` 290MB，locales 55 项校验一致） |
| **Watcher 故障守卫** | `node scripts/probe-vite-watch-guard.mjs` | **12 项断言全通过**（证实 Vite 7 仍内联 chokidar 且未挂 error 监听，`cs:watcher-error-guard` 与 `watch.ignored` 必须常驻） |
| **开发服务实测** | `npm run dev:frozen` | **成功启动**（7777 端口就绪，HTTP 200，HTML 正常注入 `vite/client`，popup.html 正常加载） |

---

## 5. Vitest 执行性能 A/B 配对实测

针对用户关心的「升级后跑 vitest 是否会变快」，采用**严格配对交替设计（Paired Alternating Benchmark）**，在同一台机器的同一物理负载窗口内对 baseline（Vite 5/Vitest 2）与 upgraded（Vite 7/Vitest 4）交叉跑批，剔除后台进程引起的全局 CPU 漂移：

### 5.1 实测数据汇总

| 样本档位 | 基线（Vite 5 / Vitest 2） | 升级后（Vite 7 / Vitest 4） | 配对差异中位数 | 符号一致性 | 结论解读 |
|---|---|---|---|---|---|
| **单文件启动档**（1 文件 × 15 轮配对） | 2.82s | **2.13s** | **−24.5%**（快 0.69s） | **12/15 轮更快** | **启动固定开销真实下降**（Vitest 4 原生 Module Runner 替代 vite-node 的结构性收益） |
| **多文件小批档**（25 文件 × 7 轮配对） | 28.55s | 27.34s | −4.2%（快 1.21s） | 4/7 轮更快（抛硬币） | 处于机器瞬态波动噪声内，**稳态吞吐无显著差异** |
| **全量工程套件**（698 文件） | 143.7s ~ 240.4s | 138.3s ~ 303.3s | 样本区间完全重叠 | — | **测试吞吐主要受机器 CPU/IO 与子进程争用主导，升级对全量测试耗时无明显影响** |

### 5.2 核心结论
- **改单文件单测更轻快**：单文件调试执行（`vitest run foo.test.ts`）因启动开销下降，体感每次节省约 0.7 秒。
- **全量执行时间未变**：若需治理全量测试耗时（~5 分钟），核心手段在测试用例并发度编排与 IO 争用分层，而非期望升级 Vite/Vitest 带来灵丹妙药。

---

## 6. 交付物与使用指南

升级变更已整洁收敛为单一补丁文件：`.dev/vite7-upgrade.patch`（11 个文件，通过 `git apply --check` 严格校验）。

### 涉及文件清单
1. `package.json`（devDependencies 版本提升）
2. `mobile/package.json`（devDependencies 版本对齐）
3. `vitest.config.ts`（锁定 `fakeTimers.toFake` 白名单防时钟失真）
4. `src/main/remote/rpcHandler.workspaceBroadcast.test.ts`（Mock 签名强类型化）
5. `src/main/pet/PetLiveAndBubble.test.ts`（BrowserWindow 构造函数 mock 升级为 function）
6. `src/renderer/src/components/ChipInput.restore.test.tsx`（Mock 签名强类型化）
7. `src/renderer/src/components/race/RaceStatusPill.render.test.tsx`（Mock 签名强类型化）
8. `src/renderer/src/components/Sidebar.enginePickDshPreset.test.tsx`（Mock 签名强类型化）
9. `src/renderer/src/components/WorkspaceDialog.test.tsx`（Mock 签名强类型化）
10. `mobile/src/components/WorkspaceCreateSheet.test.tsx`（Mock 签名强类型化）
11. `mobile/src/pages/SessionPage.forkBack.test.tsx`（beforeEach 补齐 `callMock.mockClear()`）

### 后续应用命令
如需在主仓切到该版本，直接执行：
```bash
git apply .dev/vite7-upgrade.patch
npm install
npm install --prefix mobile
```

---

## 7. 研发规范沉淀（AGENTS.md）

根目录 `AGENTS.md` 沉淀第 322 条契约：
- **契约 322【Vite 工具链升级兼容与 Vitest 4 仿真时钟守卫契约（强制）】**：全工程单测环境严禁任由 Vitest 3+ 默认 `fakeTimers` 接管 `performance.now` 与 `requestAnimationFrame`（否则会破坏滚动定位事务等依赖真实墙钟与物理渲染帧的测试分支）；`vitest.config.ts` 必须显式固定 `fakeTimers.toFake` 白名单（仅放行 setTimeout / clearTimeout / setInterval / clearInterval / setImmediate / clearImmediate / Date），保持时间测量真实性；Vitest 4 起 `new` 调用的构造函数 Mock 必须使用 `function` 关键字（禁用箭头函数）；对既有 Mock 重复挂载 `spyOn` 必须在用例起跑前显式调用 `mockClear()` 清除历史记录，防跨用例累积污染。
