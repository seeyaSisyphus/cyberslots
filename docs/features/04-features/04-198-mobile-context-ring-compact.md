# 4.198 移动端上下文占用圆环（ContextRing）主动压缩与远程 session.compact 全链路闭环

## 1. 业务背景与用户诉求

在 CyberSlots 的双端交互体系中，桌面端与移动端（PWA / 移动浏览器）均配备了会话上下文占用环（`ContextRing`，位于输入框底栏），直观展示当前会话已消耗的 Token 比例与窗口余量。

在桌面端，用户点击 `ContextRing` 展开卡片后，不仅能查看当前上下文占用百分比与窗口大小，卡片底部还提供明确的上下文压缩交互入口，支持主动触发 `/compact` 会话压缩，收敛长会话的历史上下文占用。

然而此前在移动端，用户点击 `ContextRing` 打开上下文卡片后，底部仅有一行静态说明文本：
`「压缩上下文请在桌面端操作」`

这带来了极差的单向断崖式体验痛点：
1. **移动端无法就地自愈长上下文**：当移动端长会话上下文占用飙升至 85%（红环警示）或接近上限时，用户无法在手机上直接触发压缩，被迫放下手机回到电脑桌面端打开客户端执行压缩操作；
2. **双端能力不对齐与功能断层**：底层引擎层（如 Codex、OMP、Claude Code、Kimi KAP 等）已具备完善的压缩协议或 slash 命令处理能力，但桌面远程 RPC 服务未暴露 `session.compact` 接口，手机端无对应能力通道；
3. **状态机与长耗时等待未闭环**：会话在任务执行中（running/awaiting）或当前引擎本身不支持压缩时，缺乏就地状态机分流提示；且压缩作为完整回合处理耗时较长，普通 RPC 超时配置极易在压缩收尾阶段误报超时失败。

用户明确诉求：**移动端应与桌面端具备完全同构的上下文压缩能力，支持在 ContextRing 卡片内直接发起主动压缩并获得实时状态反馈**。

---

## 2. 根因剖析与功能设计遗漏

经排查，该问题属于**移动端与远程控制能力的功能设计遗漏与双端交互对齐**：

### 2.1 远程服务层设计遗漏：未暴露 session.compact 远程 RPC 接口
- 原设计在桌面端通过 `SessionManager.compact(sessionId)` 触发底层引擎的上下文压缩；
- 远程控制模块（`RpcHandler.ts`）实现了发送、打断、回退、改模型、设计划等绝大多数会话操作，但在会话生命周期方法集中遗漏了 `session.compact` 接口，导致移动端空有前端界面却无法向主进程派发压缩指令。

### 2.2 移动端交互设计遗漏：未规划主动压缩入口与状态流转
- 移动端早期实现 ContextRing（见 4.53 节）时，因远程通道缺失，直接将卡片底部硬编码为「压缩上下文请在桌面端操作」静态说明；
- 未规划压缩中动效、任务运行中互斥提示、不支持压缩引擎的友好提示以及压缩成功后的三段式消息落盘对账。

---

## 3. 核心落地细节

针对上述功能设计遗漏，我们在移动端与桌面远程 RPC 层打通了完整的端到端闭环：

### 3.1 移动端 ContextRing 展开卡片新增「开始压缩」交互与状态机（`mobile/src/components/SessionToolbar.tsx`）

在 `ContextRing` 弹出信息卡（`open`）底部，替换原有的静态桌面端引导注脚，新增动态操作区，精准响应当前会话与引擎的生命周期：

1. **执行态（`compacting`）**：
   - 用户点击「开始压缩」后，卡内就地切换为提示横条；
   - 挂载 14px 品牌金色星芒错峰脉冲動效 `<BrandSpinner size={14} color="var(--accent)" />` 搭配文本 `{t('compacting')}`（「正在压缩上下文…」）；
   - 外层环形按钮同步挂载 `aria-busy={compacting}` 无障碍标识。
2. **回合忙碌态（`busy`，running/awaiting）**：
   - 当会话正处于回合执行中或等待用户审批时，操作区展示轻柔警告色卡片（`var(--warn)`），文案提示 `{t('compactBusy')}`（「任务进行中，暂时无法压缩…」），防止并发打断正在进行的生成。
3. **引擎不支持态（`!supportsCompact`）**：
   - 基于 `runtime?.capabilities?.compact !== false` 自动识别引擎能力；
   - 若引擎明确不支持上下文压缩，展示浅底中性提示卡 `{t('compactUnsupported')}`（「当前引擎不支持上下文压缩」），消除无效操作。
4. **就绪态与触感交互（正常可压缩）**：
   - 呈现金色实色通栏大按钮 `{t('compactStart')}`（「开始压缩」），配置 `hover:opacity-90` 与 `active:scale-[0.98]` 按压反馈；
   - **卡片内不再有任何说明文案（2026-09-26 用户裁决）**：此前按钮上方还有一行「压缩会话上下文？将把较早历史归纳为摘要以释放窗口空间。」，与卡面的百分比 / 进度条 / 明细三行语义重复；桌面 `Composer.tsx` 与手机 `SessionToolbar.tsx` 同构删除，双端词典的 `compactConfirm` 键一并清除（手机端该键在 `def9833` 已先行移除，本次消除 `SessionToolbar` 里的悬空引用）。承载可执行性信息的两条分支（`compactBusy` / `compactUnsupported`）保留；
   - 点击时触发 `haptics.impact('light')` 轻微马达触感，调用 `compactSession(sessionId)`；
   - 压缩成功后自动收起上下文卡片（`setOpen(false)`）；若发生异常则保留卡片展示便于用户重试。

### 3.2 桌面主进程远程 RPC 层新增 `session.compact` 接口（`src/main/remote/rpcHandler.ts`）

在桌面端 `RpcHandler` 方法分发树中注册 `session.compact`，接入 `SessionManager.compact`：

1. **忙碌闸口与状态守卫**：
   - 检查会话是否存在（`requireRemoteSession`）；
   - 若会话处于归档状态，抛出 4011 错误（`session_archived`）；
   - 若会话处于 `running`、`awaiting`、主进程投递在途（`isSessionDispatching`）或提问回退在途（`isSessionUndoing`），统一实施 `4009 busy` 强拦截，阻断并发冲突；
2. **执行调用与异常友好化**：
   - 调用 `this.deps.sessions.compact(meta.id)`；
   - 捕获引擎底层抛出的非标异常（如引擎未暴露压缩能力、未找到 compact 命令等），友好映射为具体错误消息回传客户端。

### 3.3 手机端 RPC 客户端与状态管理（`mobile/src/rpc/client.ts` / `mobile/src/store/remoteStore.ts`）

1. **180s 宽裕超时配置（`mobile/src/rpc/client.ts`）**：
   - 引擎执行上下文压缩通常会启动一个完整的压缩子回合，生成会话摘要并持久化重写上下文；
   - 在 `TIMEOUT_OVERRIDES` 中为 `'session.compact'` 配置 `180_000`（180s）超时，避免因长耗时任务触碰默认的 20s 快速超时限制；
2. **状态更新与三段式消息重拉（`mobile/src/store/remoteStore.ts`）**：
   - 新增 `compactSession: async (sessionId) => { ... }` 方法；
   - 派发前置拦截与参数投递；
   - 压缩指令下发成功后，即刻调用 `get().invalidateMessages(sessionId)`，让压缩产生的新系统提示或压缩回合记录通过移动端既有的三段式渐进 refetch 管线顺畅收口；
   - 弹出轻量全局 Toast 提示 `{t('compactStarted')}`（「已发起上下文压缩」）；
   - 并发触发 `refreshSessions()` 与 `refreshDigests()` 确保双端用量水位与会话摘要最新对账；
   - 针对 4009 拦截精准映射 Toast 提示 `{t('compactBusy')}`，老版本桌面未实现该 RPC 时（-32601）给出版本兼容提示，其余异常透传真实错误。

### 3.4 移动端多语言 i18n 完整覆盖（`mobile/src/i18n/types.ts` / `zh.ts` / `en.ts`）

双端纯净语言包中补齐 8 项专属国际化词条，严禁硬编码：

| 词条 Key | 中文（zh） | 英文（en） |
|---|---|---|
| `compact` | 压缩上下文 | Compact context |
| `compacting` | 正在压缩上下文… | Compacting context… |
| `compactStarted` | 已发起上下文压缩 | Context compaction started |
| `compactFailed` | 压缩上下文失败 | Failed to compact context |
| `compactBusy` | 任务进行中，暂时无法压缩… | Turn in progress, cannot compact… |
| `compactUnsupported` | 当前引擎不支持上下文压缩 | Compaction not supported by engine |
| `compactStart` | 开始压缩 | Start Compacting |

### 3.5 压缩后上下文占用即时刷新（`mobile/src/store/remoteStore.ts`，2026-11-08 补齐）

**用户反馈**：手机端 Kimi 会话里，上下文弹窗显示 784.3k（窗口 1.05M），手动触发压缩后压缩卡从 312k 起算，起始水位与弹窗读数未对齐；压缩完成后弹窗仍停在压缩前占用，未即时刷新。

**根因（功能设计遗漏 · 双端事件面收口）**：桌面 `chatStore` 对 `usage.update` 有独立处理（更新 `ui[sessionId].usage` 并调用 `clearOverflowDismissIfResolved`），移动端 `remoteStore.handleEvent` 此前只处理 `session.runtime` 推送、没有 `usage.update` 分支 —— 压缩完成/换模型等水位变化在移动端缺少同口径落点。

**改法**：`handleEvent` 新增 `case 'usage.update'`：读取 `sessionId` / `used` / `size`，写回 `runtimeBySession[sessionId].usage`；写入后调用 `clearCtxOverflowDismissIfResolved(set, get, sid, { used, size })`，与桌面 `chatStore` 的 `usage.update` 处理器及手机端 `session.runtime` / `setRuntime` 同口径。runtime 缓存缺失时跳过，不伪造新快照；`session.runtime` 既有推送链保持不变。

**验证**：`npx vitest run mobile/src/store` → **14 文件 / 141 例全绿**；`mobile/src/store/remoteStore.ts` 无 TypeScript 错误（项目级 `typecheck:mobile` 当前被任务外 antigravity 未完成改动阻断）；`arch-budget-guard` 对本文件新增分支报棘轮超基线（branches 409 > 405 / statements 1389 > 1379 / bytes 152214 > 151372），需后续代码会话接受基线或压缩实现。**待用户实测**：Kimi 会话手动压缩前后打开上下文弹窗，读数应与压缩卡起止值一致，压缩完成后弹窗即时刷新。

---

## 4. 研发与设计契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中沉淀第 128 条规范：

> **128. 移动端会话上下文压缩主动触发与状态机闭环契约（强制）**：
> 移动端输入框 ContextRing 上下文卡片必须提供「开始压缩」交互入口并对齐桌面端闭环（消除「请在桌面端操作」单向死胡同）；远程 RPC（`session.compact`）必须对 running/awaiting/投递在途/回退中实施 4009 busy 互斥；对 `capabilities.compact !== false` 进行引擎能力识别并在不支持时显式提示；压缩过程由 `BrandSpinner` 行内指示，成功后自动收起卡片并触发三段式落盘消息重拉，超时配置 180s 宽裕余量以覆盖完整 `/compact` 长回合收尾。

---

## 5. 验证结果与质量保障

本次改动已通过全链路自动化测试与静态类型检查：

1. **移动端静态类型检查**：
   ```bash
   cd mobile && npx tsc --noEmit -p tsconfig.json
   ```
   输出：零错误通过。
2. **桌面端与主进程静态类型检查**：
   ```bash
   npm run typecheck:node
   ```
   输出：零错误通过。
3. **移动端生产构建打包**：
   ```bash
   npm run build:mobile
   ```
   输出：高分辨率 PWA 图标生成、TypeScript 编译与 Vite 生产产物打包 100% 成功。
4. **移动端与远程模块回归测试集**：
   - 移动端测试套件：24 个测试文件 / 97 个用例全部绿色通过；
   - 远程模块测试套件：9 个测试文件 / 40 个用例全部绿色通过。

> [← 返回功能索引](../index.md)
