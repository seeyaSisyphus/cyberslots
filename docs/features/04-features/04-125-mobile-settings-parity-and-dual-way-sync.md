# 4.125 手机端与远程设置跨端能力对齐与双向防覆盖机制（Settings Parity & Dual-way Sync）· 6大核心设置补齐 · 每引擎默认配置跨端同构 · IPC settingsChanged 实时广播防覆盖

## 1. 需求与背景

在移动端（`mobile/` PWA）远程协同 CyberSlots 桌面端日常开工时，设置体系长期存在两大结构性缺陷：
1. **核心配置跨端能力严重缺失（能力断层）**：
   - 桌面端已成熟的**错误自动重试**（`errorRetry`，无人值守长任务自动重试防挂起）、**费用显示与美元汇率**（`pricingDisplay`/`usdCnyRate`，用量与成本核算）、**自动信任新目录**（`workspaceAutoTrust`，手机端建会话免桌面弹窗确认）、**代码折叠行数**（`codeCollapseThreshold`，窄屏下长代码折叠）、**满窗降切规则**（`contextFallbackRules`，达压缩阈值时热切目标模型续跑）、**终端滚动历史**（`terminalScrollback`，终端面板重开还原历史；2026-10-26 已下架，见 2.1 第 6 条），以及**每引擎默认配置**（`engineDefaults`，各引擎新会话默认模型、思考深度与系统提示词定制）等，在手机端设置页中全部缺失；
   - 与此同时，手机端又残留了诸如**关闭窗口行为**（`closeBehavior`，仅 Windows 桌面端生效）与**视觉 MCP**（`vision`，桌面环境独占）等桌面专有入口，造成认知割裂。
2. **跨端并发回写踩踏（致命数据覆盖 bug）**：
   - 当用户在手机端通过 RPC `settings.update` 修改公开设置后，主进程虽已落盘 `settings.json`，但**桌面渲染层并未收到任何事件通知**；
   - 桌面端常驻内存的 `chatStore.settings` 仍保留着旧快照。一旦用户后续在桌面端打开设置页并触碰任何保存动作（例如在引擎配置卡片中切换了某一引擎的默认模型），桌面端就会拿着包含了旧数据的本地快照**整表写回**，瞬间将手机端此前辛苦配置的全部字段完全抹杀；
   - 此外，`engineDefaults` 存储结构在桌面与远程缺乏细粒度的合并契约，未做分引擎局部 patch，直接整表替换极易洗掉其他引擎的配置。
3. **RPC 超时短打导致目录偶发成空表**：
   - 移动端引擎默认配置需加载各引擎模型/思考档位目录（`engine.settingsCatalog`），桌面主进程在冷启动时需要探测 opencode/dsh 并执行 `omp models --json`，耗时可达 4~46s。客户端使用默认的 20s RPC 超时，常在目录尚未返回前即掐断报错，导致手机端模型与思考档位下拉框退化为空表。

用户诉求：**手机端能够无缝查看与调整桌面端的所有核心设置；各引擎默认模型、思考档位与系统提示词跨端同构；手机端修改后桌面端必须即时同步，彻底根除桌面旧快照覆盖手机配置的严重隐患。**

---

## 2. 核心设计与技术方案

```
手机端 (mobile/ SettingsPage)            主进程 (Electron Main)               桌面渲染层 (Renderer chatStore)
┌────────────────────────────┐       ┌────────────────────────────┐       ┌───────────────────────────────┐
│ ① 手机修改设置:              │       │ ② rpcHandler 处理:         │       │                               │
│ settings.update(patch)     │──────>│   mergeEngineDefaultsPatch │       │                               │
│ - 6大设置项 (errorRetry等)   │  RPC  │   sanitizeRemotePublicPatch│       │                               │
│ - engineDefaults 增量提交   │       │   SettingsStore.set(clean) │       │                               │
│                            │       │   落盘 settings.json        │       │                               │
│                            │       │                            │       │                               │
│                            │       │ ③ onSettingsChanged 广播:  │       │ ④ 渲染层监听:                 │
│                            │       │   mainWindow.webContents   │──────>│   IPC.settingsChanged         │
│                            │       │   .send(settingsChanged)   │  IPC  │   set({ settings: next })     │
│                            │       │                            │       │   ★ 快照即时更新，杜绝覆盖!    │
└────────────────────────────┘       └────────────────────────────┘       └───────────────────────────────┘
                                                                                          │
                                     ┌────────────────────────────┐                       │ ⑤ 桌面后续修改:
                                     │ SettingsStore.set          │<──────────────────────┘   只提交本引擎增量
                                     │ 单引擎 merge，不冲其它引擎 │
                                     └────────────────────────────┘
```

### 2.1 手机端设置能力补齐与纯净排版（6 大核心模块）
在 `mobile/src/pages/SettingsPage.tsx` 中全面补齐桌面端关键配置，严格遵循移动端去硬线与分组卡片规范：
1. **错误自动重试（errorRetry）**：提供总开关与重试次数（1~10 次）数值步进器，无人值守长任务自动重试防卡死；`applyPublicSettingsPatch` 接入显式深合并，防止部分字段 patch 导致对象回退；
2. **费用显示与美元汇率（pricingDisplay）**：支持显示币种切换（CNY/USD）及自定义汇率（`usdCnyRate`），`NumberField` 扩展支持 `decimals=2` 小数点输入（`inputMode="decimal"`）；
3. **自动信任新目录（workspaceAutoTrust）**：开启后打开未信任项目时不再弹确认框，大幅平滑手机端远程创建会话流程；
4. **代码折叠行数（codeCollapseThreshold）**：数值步进器（0~200 行，0=不折叠），小屏视口友好；
5. **满窗降切规则（contextFallbackRules）**：
   - 提供当前模型匹配词元（Match）与目标模型降切词元（To）的动态规则列表；
   - 规则行组件 `FallbackRuleRow` 采用「本地草稿 + 失焦提交」模式，杜绝频繁击键触发网络回流打断输入；
   - 纯函数 `sanitizeContextFallbackRules` 硬性守卫：去除前后空格、过滤相同/空值、去重，并严格约束上限 16 条；
6. **终端滚动历史（terminalScrollback，2026-10-26 下架）**：该开关自始未接线（全仓无消费者），面板重开还原实际由 `src/main/terminal/TerminalService.ts` 的内存回放缓存无条件提供（每 PTY 保留 ≤400 万字符，重启或 shell 退出即清空，不写磁盘）；字段、跨端投影、RPC 白名单、手机端设置行与 i18n 三处词条均已删除，回放行为零改动；
7. **每引擎默认配置（engineDefaults）**：
   - 顶部提供引擎横向分段选择器，展示各引擎图标与名称；
   - 选项联动：选择引擎后展示其默认模型、思考深度（`EffortPicker`）及系统提示词；
   - 系统提示词多行文本采用本地草稿状态管理，输入完成失焦后自动持久化；
   - 支持显式清空回到「跟随引擎默认」（`engineDefaultFollow`）；
8. **下架桌面专有配置**：严格恪守「手机端设置项准入原则」，从手机端 UI 彻底下架「关闭窗口行为」（`closeBehavior`，Windows 专有行为）与「视觉 MCP」（`toolVision`，桌面端重度配置且手机发图自动复用服务端策略），并在 `PublicSettings` 协议投影层保留只读字段打标兼容历史 PWA 离线/缓存包（视觉 MCP 子系统已于 2026-11-03 整体移除，`settings.vision` 字段仅存只读桩 `{enabled:false}`）。

### 2.2 跨端增量合并与显式清空规范（`mergeEngineDefaultsPatch`）
`engineDefaults` 是按引擎划分的配置表（`Partial<Record<EngineId, EngineDefaults>>`）。为解决跨端修改时整表覆盖踩踏：
- **纯函数合并器**（`src/shared/engineDefaults.ts`）：
  - 遍历已知合法引擎 ID，只有 patch 中显式包含的引擎才进行合并，未包含的引擎完全保留原值；
  - **显式清空契约**：字段为 `''` / `null` / 纯空白字符串时，执行 `delete entry[field]`（回落引擎默认）；若值为 `undefined` 则代表未提供，保留原值（解决 JSON 序列化丢失 `undefined` 导致无法表达清空意图的难题）；
  - **空条目自动修剪**：若某引擎的所有字段均被清空，则整条移除，避免在配置文件中留下无意义空对象；
  - 字段长度防御性截断：`modelId` ≤ 200 字、`effort` ≤ 100 字、`systemPrompt` ≤ 20,000 字；
- **桌面端增量提交改造**（`SettingsView.tsx`）：
  - 废除原先读取 `settings?.engineDefaults` 本地快照再展开合并整表的旧写法；
  - 改为只提交当前正在编辑的单引擎条目：`void saveSettings({ engineDefaults: { [engine]: { ...def, ...p } } })`，彻底消除用桌面本地陈旧快照冲掉手机端最新配置的根因。

### 2.3 主进程实时广播与桌面快照自愈（`IPC.settingsChanged`）
建立全链路从手机端到桌面渲染层的实时通知闭环：
1. **主进程钩子注册**（`src/main/remote/remoteService.ts`）：
   - `RemoteServiceDeps` 扩展 `onSettingsChanged?: (settings: AppSettings) => void`；
   - 当手机端通过 RPC `settings.update` 成功落盘新配置时，即刻触发 `deps.onSettingsChanged?.(next)`；
2. **IPC 广播接线**（`src/main/index.ts` / `src/shared/ipc.ts`）：
   - 主进程在 `onSettingsChanged` 回调中，向当前主窗口广播 `mainWindow.webContents.send(IPC.settingsChanged, next)`；
   - `src/preload/index.ts` 暴露 `window.cyberslots.onSettingsChanged` 安全监听接口；
3. **桌面渲染层即时跟手**（`src/renderer/src/store/chatStore.ts`）：
   - 渲染层在 `init` 阶段订阅 `onSettingsChanged` 事件；
   - 收到推送后直接执行 `set({ settings: next })`，即时无感更新渲染层 Zustand store；
   - 桌面端内存快照恒定与磁盘绝对一致，后续无论何时在桌面改设置，都绝不会发生陈旧覆盖。

### 2.4 引擎目录探测防超时与单飞缓存
1. **RPC 显式超时放大**（`mobile/src/rpc/client.ts`）：
   - 将 `engine.settingsCatalog` 超时阈值显式提升为 `60_000ms`（60 秒），对齐 `CronSheet` 与 `RaceFireSheet`，彻底消除 cold start 耗时引发的误超时；
2. **进程级目录单飞缓存**（`src/main/engine/omp/resolveOmp.ts`）：
   - 引入 `fetchOmpCatalogCached(force = false)`，建立进程级缓存与并发 `ompCatalogInflight` 单飞 Promise 保护；
   - 桌面 IPC `omp:catalog-get` 与远程 RPC `engine.settingsCatalog` 共享同一缓存通道，杜绝短时间内并发多次 spawn `omp models --json` 压垮 CPU。


### 2.5 手机端设置项准入收口与桌面专有入口彻底下架（2026-09-12 追加）

1. **用户反馈与认知割裂排查**：
   - 用户在手机端实测设置页时先后反馈并截图指出：① 工具设置中包含「视觉 MCP」开关行，但转写名单与参数均在桌面端维护，手机发图自动由服务端按桌面策略转写，手机侧开关形同虚设且引发误解，明确要求「手机端不需要配置视觉转写，去掉」；② 通用设置中包含「关闭窗口时（缩到托盘 / 直接退出）」选项，提示文案甚至标有「Windows 桌面端生效」，在手机 PWA 环境下完全脱节无意义，用户反馈截图要求「手机端不要这个」。
2. **物理剔除与死词条彻底清扫**：
   - 从 `mobile/src/pages/SettingsPage.tsx` 中彻底删除视觉转写与关闭窗口行为的 `<SettingRow>` UI 代码与交互绑定，通用与工具分组彻底纯净；
   - 从 `mobile/src/i18n/types.ts`、`zh.ts`、`en.ts` 中彻底删除 `toolVision`、`closeBehaviorLabel`、`closeBehaviorHint`、`closeBehaviorTray`、`closeBehaviorQuit` 5 个死词条，杜绝无效文本打包进静态资源；
3. **PWA 旧缓存包只读投影兼容防护**：
   - 移动端作为 PWA 具备强缓存特性，若直接从服务端投影中剔除字段，用户手机端未更新的旧版 JS 将因读取 `settings.vision.enabled` 或 `settings.closeBehavior` 触发未捕获异常导致设置页白屏；
   - 主进程 `src/main/remote/settingsProjection.ts` 与移动端协议 `mobile/src/rpc/protocol.ts` 刻意保留只读字段，显式打标为「桌面专有配置，手机端无入口，保留字段仅为兼容旧版缓存包」，下架写入入口，待旧版缓存自然换代淘汰；
4. **研发契约沉淀与部署验证**：
   - 在根目录 `AGENTS.md` 移动端无硬线规范第 99 条沉淀「移动端设置项准入与桌面专有入口彻底下架契约（强制）」；
   - 重新执行 `npm run build:mobile` 与 `npm run deploy:lan` 编译部署，自动化扫描静态 bundle 产物确认无残留下架文案。

### 2.6 远程新建与更新工作区即时广播设置快照（2026-09-13 追加）

1. **问题排查与根因分析**：
   - 用户在手机端通过 `workspace.create` 新建多目录工作区（例如命名为 `agents`，包含 5 个子目录），或者通过 `session.workspaceUpdate` 调整工作区根目录时，主进程虽已将新生成的 `WorkspaceInfo` 实体写入 `settings.json` 并持久化，但仅返回给手机端，**漏掉了向桌面渲染层触发 `onSettingsChanged` 广播**；
   - 桌面渲染层 `chatStore.settings` 依然持有冷启动时的旧快照；
   - 当侧栏（`Sidebar.tsx`）按会话的 `workspaceId` 归类时，`wsIds.has(s.workspaceId)` 判定为 false，会话被降级归入以 `cwd`（源仓库路径）命名的普通项目（Projects）分组中，导致用户自定义的工作区名称 `agents` 在桌面端完全消失；必须手动重启桌面端才能重新从磁盘加载。
2. **统一广播出口 `broadcastSettings` 改造**：
   - 在 `src/main/remote/rpcHandler.ts` 中提取私有统一广播方法 `broadcastSettings(next: AppSettings): void`：
     - 同时调用 `this.deps.onSettingsChanged?.(next)`（触发桌面端 `IPC.settingsChanged`，实时刷新渲染层 Zustand 快照）以及 `this.deps.service.broadcastSettings(toPublicSettings(next))`（向所有连接的移动端推送 `settings.updated`）；
   - 在 `workspaceCreate` 与 `sessionWorkspaceUpdate` 核心落地链路中，检测 `r.settings !== before`，实体落库后即刻调用 `this.broadcastSettings(r.settings)`；指纹命中复用已有工作区时保持静默不发空通知；
   - 桌面端侧栏即刻感知新的 `workspaceId`，会话在不重启客户端的前提下无感留在 `Workspaces > agents` 分组中，彻底解决自定义名称丢失与分类降级问题。
3. **研发契约沉淀与回归覆盖**：
   - 在根目录 `AGENTS.md` 契约第 46 条【跨端设置增量合并与主进程实时广播防覆盖规范】中明确要求：所有修改 `settings` 的远程 RPC 入口（含 `settings.update`、`workspace.create` 与 `session.workspaceUpdate` 等）在落盘后必须统一通过 `broadcastSettings` 向桌面渲染层（`IPC.settingsChanged`）与移动端（`settings.updated`）即时广播最新快照；
   - 新增针对性回归测试 `src/main/remote/rpcHandler.workspaceBroadcast.test.ts`（4 项用例全绿），覆盖新建多目录工作区广播、会话更新工作区广播、复用已有工作区不重复广播及无设置变更不广播。
---

## 3. 涉及文件与改动清单

| 文件 | 改动性质 | 关键改动说明 |
|---|---|---|
| `src/shared/engineDefaults.ts` | **新建** | `mergeEngineDefaultsPatch` 纯函数，定义每引擎增量合并、显式清空与长度截断规则 |
| `src/shared/engineDefaults.test.ts` | **新建** | 10 项单元测试，覆盖保留原值、显式清空、部分字段覆盖、非法入参防御 |
| `src/shared/contextFallback.ts` | **新建** | `sanitizeContextFallbackRules` 纯函数，过滤无效/重复规则并封顶 16 条 |
| `src/shared/contextFallback.test.ts` | **新建** | 8 项单元测试，覆盖去重、自环过滤、上限截断、空值防御 |
| `src/main/config/settings.ts` | 核心改造 | `SettingsStore.set` 引入 `mergeEngineDefaultsPatch`，实现配置层增量合并 |
| `src/main/config/settings.test.ts` | 新增单测 | 验证 `engineDefaults` 合并与显式清空不冲其他引擎配置 |
| `src/main/remote/remoteService.ts` | 接口扩展 | 注入 `onSettingsChanged` 回调并在 RPC 更新成功后触发 |
| `src/main/remote/rpcHandler.ts` | 接口改造 | `sanitizeRemotePublicPatch` 接入 `errorRetry` 深合并、`contextFallbackRules` 校验及 `mergeEngineDefaultsPatch` |
| `src/main/remote/rpcHandler.settingsPatch.test.ts` | **新建** | 7 项 RPC 级单测，验证各公开设置 patch 消毒与增量合并逻辑 |
| `src/main/remote/settingsProjection.ts` | 投影补齐 | `toPublicSettings` 补齐 6 大设置投影，桌面专有字段打标说明 |
| `src/main/remote/settingsProjection.test.ts` | **新建** | 验证 `toPublicSettings` 投影完整性与默认值防御 |
| `src/main/engine/omp/resolveOmp.ts` | 缓存优化 | 封装 `fetchOmpCatalogCached`，实现进程级缓存与并发单飞防重 |
| `src/main/ipc.ts` | 接入缓存 | `IPC.ompCatalogGet` 改用 `fetchOmpCatalogCached` 共享缓存 |
| `src/main/index.ts` | 广播接线 | 接通 `onSettingsChanged`，向渲染层推送 `IPC.settingsChanged` |
| `src/preload/index.ts` | API 暴露 | 暴露 `window.cyberslots.onSettingsChanged` 订阅通道 |
| `src/shared/ipc.ts` | 协议定义 | 定义 `IPC.settingsChanged` 常量与 CyberSlotsApi 接口签名 |
| `src/renderer/src/store/chatStore.ts` | 状态监听 | 订阅 `onSettingsChanged`，收到主进程推送后即时更新本地 store 快照 |
| `src/renderer/src/components/SettingsView.tsx` | 防踩踏改造 | `EngineDefaultsCard` 改造为单引擎增量提交，杜绝整表覆盖 |
| `mobile/src/rpc/protocol.ts` | 类型补齐 | `PublicSettings` / `PublicSettingsPatch` 补齐 6 大字段与 `ContextFallbackRule` 定义 |
| `mobile/src/rpc/client.ts` | 超时优化 | `engine.settingsCatalog` 显式配置 60s 超时时间 |
| `mobile/src/pages/SettingsPage.tsx` | UI 重构 | 补齐 6 大设置卡片与 `engineDefaults` 引擎配置联动，接入草稿失焦提交 |
| `mobile/src/pages/SettingsPage.parity.test.tsx` | **新建** | 验证移动端设置项对齐渲染与提交完整性 |
| `mobile/src/pages/SettingsPage.engineDefaults.test.tsx` | **新建** | 验证移动端引擎默认模型、思考档位切换与清空回落逻辑 |
| `mobile/src/store/remoteStore.settingsPush.test.ts` | **新建** | 验证移动端设置保存与远程同步状态机 |
| `mobile/src/i18n/zh.ts` / `en.ts` / `types.ts` | 国际化 | 补充错误重试、费用汇率、自动信任、代码折叠、满窗降切等中英文词条 |
| `src/main/remote/rpcHandler.workspaceBroadcast.test.ts` | **新建** | 4 项单元测试，验证远程新建工作区与会话工作区更新时即时广播 settings 快照 |

---

## 4. 验证与测试结果

1. **纯函数与主进程单元测试**：
   - `npx vitest run src/shared/engineDefaults.test.ts`（10/10 PASS）
   - `npx vitest run src/shared/contextFallback.test.ts`（8/8 PASS）
   - `npx vitest run src/main/config/settings.test.ts`（全部 PASS）
   - `npx vitest run src/main/remote/settingsProjection.test.ts`（全部 PASS）
   - `npx vitest run src/main/remote/rpcHandler.settingsPatch.test.ts`（7/7 PASS）
   - `npx vitest run src/main/remote/rpcHandler.workspaceBroadcast.test.ts`（4/4 PASS）
2. **移动端单元测试**：
   - `npx vitest run mobile/src/pages/SettingsPage.parity.test.tsx`（全部 PASS）
   - `npx vitest run mobile/src/pages/SettingsPage.engineDefaults.test.tsx`（全部 PASS）
   - `npx vitest run mobile/src/store/remoteStore.settingsPush.test.ts`（全部 PASS）
3. **跨端防覆盖闭环实测**：
   - 验证场景：手机端修改某一设置（如启用 `errorRetry`）→ 主进程落盘 → 桌面渲染层同步收到 `settingsChanged` 并更新 `chatStore` → 随后在桌面端修改另一引擎默认模型 → 提交后检查 `settings.json`：手机端修改的 `errorRetry` 依然完好保留，其他引擎默认配置均未被冲刷；
4. **类型检查与静态守卫**：
   - `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫）全量通过，无类型错误，无违规 Hook 调用。

## 5. 2026-12-24 追加：手机端新增「外观」分类并与桌面同序

桌面端已将「详细过程（CLI 风格）」与「输入框功能区设置」从「通用」移入「外观」页后，手机端同步新增 `appearance` 分类（`通用 → 外观 → 权限`），承载 **主题 + 输入框功能区设置（含显示 Provider / Host）+ 详细过程（CLI 风格）**；「通用」页摘除这三项。两端「外观」页顺序统一为 主题 → 输入框功能区设置 → 详细过程（CLI 风格），详细过程排页末。i18n 新增 `catAppearance`（外观 / Appearance）；settings 字段与落盘路径零改动，无迁移。验证：`mobile/src/pages/SettingsPage.verboseTranscript.test.tsx` 与 `SettingsPage.composerLayout.test.tsx` 先切「外观」并断言页末顺序；桌面 `SettingsAppearance.test.tsx` 同步加顺序断言；定向 20 例、`npm run typecheck:quick`、接缝回归 `top-rails-composer` 全绿（按契约 417 未跑全量）。详见 [04-10-settings.md](04-10-settings.md) 同日条目。
