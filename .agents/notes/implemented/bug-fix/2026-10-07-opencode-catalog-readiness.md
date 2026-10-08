# opencode 模型目录「就绪」判据：为何不用引擎自带的 activation 屏障

## 背景

用户报障：**opencode 引擎里自加的模型（`wb/*`、`qoder/*`）都选不了思考深度**。
排查确认配置无误（CLI `opencode models` 正常列出，`variants` 声明完整），故障在对接层。

根因链（逐环真机实测）：

1. opencode v2 的 provider 注册是**两阶段**的 —— 内置 `ModelsDevPlugin`（bundled
   snapshot，本地）在 `pre` 阶段注册，**用户配置的 provider** 在 `post` 阶段的
   `ConfigProviderPlugin` 才注册。故 `GET /api/model` 会经历
   `0 → 83 条（仅内置 opencode）→ 41 条 → 442 条（含用户 provider）`。
   引擎自己的 API 文档也承认：*"The snapshot may precede initial plugin settlement."*
   （`packages/protocol/src/groups/model.ts:21`）
2. 本程序旧实现把**首个非空**结果按 server 代次缓存 → 整个 server 生命周期返回残缺目录。
3. 渲染层 `effort.ts` 按**目录条目**取 `efforts` → 查不到 → 思考深度控件**整块消失**。
   而模型选择器另有兜底链（目录缺条目也会把当前模型塞进列表）→ **模型能选、档位没有**，
   症状极具误导性。适配器还会因「目录里没这个模型」把它静默重置成内置免费模型。

**约束**：判据必须（a）在真机上确定性地拿到完整目录；（b）不能挂死（目录可用性影响
Composer / 赛马 / 设置页 / 手机端聚合段多处）；（c）不能把用户 API key 带进日志。

## Alternatives considered

### 1. `/api/integration` 阻塞屏障（**最初选定，实测后否决**）

它的 handler 会 `yield* Plugin.awaitActivation`，语义上正是「等插件激活完」，
且引擎源码注释明确点名「读**模型目录**前必须等它」。初测 3/3 命中，看似理想。

**否决理由（对抗审核实测证伪）**：引擎的 `ready` latch 在 `activate()` 前 `closeUnsafe()`，
而 `activate()` → `PluginModule.load()` → `npm reify()` **没有任何 timeout 包裹**
（`util/src/npm.ts:209-247`），release 只在 activate 跑完后执行。于是
「`opencode.json` 声明了未安装的 plugin 包 + registry 不可达」时：

- `/api/model` **全程健康**（正常返回目录）；
- `/api/integration` **>81s 不返回**（已独立复现：barrier 39s 超时，同时 `/api/model` 正常）。

阻塞屏障会把 `getCatalog` 一起拖死。**且** v2.0.2~v2.0.9 的该端点**不** await activation
（专用端点是 `POST /api/plugin/await-activation`，v2.0.10 起才移除）—— 拿它判就绪会
**谎报**，产生「残缺目录 + 永久短路」，比原 bug 更难排查。

### 2. `/api/config` 的 `providers` 声明集包含判据

要求「配置里声明的 providerID ⊆ 目录里观测到的 providerID」。实测在正常/慢网/策略禁用
场景 5/5 正确，且完全不依赖 SSE 订阅时机。

**否决理由**：① 该端点响应**明文含用户 API key**（实测 `sk-or-v1-…`），把凭据拉进主进程
内存只为判就绪，收益不抵风险；② 用 `enabled_providers` 会死等（用户配置里
`traework`/`deepseek` 声明了却永不出现），必须改用 `providers` 键 —— 判据脆、依赖解析
用户配置的语义细节；③ 在「provider 被 `provider.use` 策略 deny」「模型全 disabled」
两类场景**100% 死等**，仍需硬上限兜底。

### 3. 纯稳定窗口（连续 N 次采样签名不变）

**否决理由**：实测 83 条残缺态**自身稳定约 1.2s**，而完整目录要到 1.6~2.1s ——
任何短于 ~2.5s 的窗口都会**在残缺态误判稳定**。更致命的是慢网反例：挂起代理下
83 态持续 **5.1s**，600/1000/1500/2000/3000ms 窗口**全部误判**。
任何窗口要么 <5.1s 漏判，要么 >5.1s 给每次正常启动白加 5 秒。

### 4. 用 `/api/plugin` 非空作**阻塞**屏障

**否决理由**：该端点在任何版本都**不** await activation（否则读不到空表，实测
626ms/1502ms 两次读到 0）—— 它是**观测点**，不是阻塞点。故只能轮询，不能 await。

## 结论

**取「非阻塞轮询 + 三条件就绪判据」**，`OpencodeServerHost.getCatalog`：

1. 目录非空；
2. `GET /api/plugin` **非空** —— 插件登记表非空 ⟺ `ConfigProviderPlugin`（`post`）已激活，
   正是注册用户 provider 的那一步。实测与目录完备性**同刻跃迁**（`plugin 0→86` 与
   `442 条` 落在同一采样点；挂起场景下同样成立，100ms 细采样**未观测到假阳性窗口**）；
3. provider 集合跨两次采样稳定（覆盖「插件表已非空但目录仍在长」的残余窗口）。

配套：

- **硬上限 8s**（`CATALOG_SETTLE_DEADLINE_MS`），**显著小于**聚合段的
  `OPENCODE_CATALOG_BUDGET_MS`(15s)，到点返回当前最好结果并置 `settled:false`，**绝不谎报**；
- **`settled:false` 的目录不得被代次缓存短路**（这是原 bug 的形态），但重拉要**节流**
  （`CATALOG_SETTLE_RETRY_MS`），否则多处并发调用会形成「每次都付轮询预算」的停顿风暴；
- 渲染层 `loadOpencodeCatalog` 同判据收紧（契约 173：未就绪不得短路后续拉取）；
- 适配器在目录 `settled:false` 时**不得**据「查不到」重置用户模型（残缺 ≠ 非法）。

**可观察影响**：真机实测（真实 `OpencodeServerHost` 打真 opencode serve）
`settled=true`、442 条、`[opencode,openrouter,qoder,wb]`，
`wb/global:deepseek-flash → [low,high,max]`、`qoder/Ultimate → [low,medium,high,xhigh,max]`
—— 思考深度档位恢复可见。

**顺带发现（本次未修，另行上报）**：`/api/model`、`/api/provider`、`/api/config`
的响应都**明文含用户 API key**。当前 `normalizeCatalog` 只取非敏感字段、
`host.opencode` 日志只记计数与摘要，故无落盘泄漏；但「引擎把 key 放进模型目录」
这一事实值得单独留意。
