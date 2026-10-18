# 4.96 手机端设置页分类导航体系与引擎默认配置（模型与思考深度 · 跨端同构与全链路持久化）

> 2026-08-29 落地 · 手机端（Mobile PWA）设置页体验重构与跨端配置同构：引入换行式 7 大分类导航 Tab，按分类按需呈现设置区块；同时新增桌面 RPC `engine.settingsCatalog` 与 `engineDefaults` 协议链路，使手机端完整支持对各引擎独立设置新建会话的默认模型与默认思考深度档位，全链路深层合并持久化。功能设计补齐与跨端能力同构（与 §4.10 桌面设置、§4.53 手机 PWA 远程控制、§4.61 手机端新建对话同源）。

## 背景与根因

### 1. 一页式超长列表信息过载

随着远程控制功能的不断演进（通用、权限、上下文压缩比率、超时、引擎排序、通知开关、Web Push 订阅设备、视觉转写、Browser/Computer Use、设备信息等），手机端设置页累积为一条从头滑到底的超长列表。用户在移动端查找和修改某个特定维度的配置极为繁琐，视觉层级扁平且缺乏组织。

### 2. 引擎默认配置能力缺失

桌面端设置页（§4.10）支持为每个引擎（codex、kimi、opencode、omp、claude、dsh）单独配置新建会话时的默认模型（`modelId`）与默认思考深度（`effort`）。此前手机端仅有引擎列表上下排序功能，无法配置各引擎的默认模型与思考档位，导致手机端新建会话时无法享受与桌面端一致的个性化默认参数。

### 3. 模型目录与思考档位需要真实动态解析

各引擎支持的模型列表及其思考深度档位（如 DeepSeek 的 `low/medium/high`、Claude 3.7 Sonnet 的档位等）属于桌面端动态运行时目录，必须通过远程 RPC 聚合桌面真实目录并下发，避免手机端硬编码造成模型列表过时或档位不匹配。

属「移动端设置页只按初版扁平列表规划、漏掉了『分类 Tab 换行导航架构 + 引擎默认模型与思考深度跨端同构配置』」的功能设计补齐与跨端能力同构。

---

## 落地细节

### ① 桌面端 RPC `engine.settingsCatalog` 与依赖注入

1. **服务层与 RPC 路由**（`src/main/remote/rpcHandler.ts` / `src/main/remote/remoteService.ts`）：
   - 新增 `engine.settingsCatalog` RPC 路由；
   - 统一遍历各可用引擎（`codex`、`kimi`、`opencode`、`omp`、`claude`、`dsh`），从各自的 Catalog 服务中收集模型列表；
   - 输出标准 `RemoteEngineSettingsCatalog` 字典，每项包含模型 ID、名称、描述及该模型支持的思考深度档位列表 `efforts: string[]`。
2. **依赖注入接入**（`src/main/index.ts`）：
   - 将 `opencodeServerHost` 与 `dshCatalogService` 注入 `RemoteService`，确保动态拉取的模型目录与桌面端完全同步。

### ② 协议与安全白名单持久化链路

1. **类型扩展与 SSOT**（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）：
   - `PublicSettings` 与 `PublicSettingsPatch` 扩充 `engineDefaults` 字段定义：
     ```ts
     engineDefaults: Partial<Record<EngineId, { modelId?: string; effort?: string; systemPrompt?: string }>>;
     ```
   - 新增 `RemoteEngineSettingsCatalog` 与 `RemoteEngineModelItem` 类型定义。
2. **投影与安全校验**（`src/main/remote/settingsProjection.ts` / `src/main/remote/rpcHandler.ts`）：
   - `buildPublicSettings` 安全投影桌面 `settings.engineDefaults`；
   - `settings.update` 严格限制只允许更新 `modelId`、`effort`、`systemPrompt` 白名单属性，并与既有配置进行深层对象合并写入 `settings.json`。
3. **手机端深层合并**（`mobile/src/pages/SettingsPage.tsx`）：
   - `applyPublicSettingsPatch` 实现 `engineDefaults` 按引擎维度的深层合并，防止部分更新时意外覆盖其它引擎的已保存默认值。

### ③ 手机端 7 大分类导航体系

1. **分类架构**（`mobile/src/pages/SettingsPage.tsx`）：
   - 规划 7 大分类：**通用** (`general`)、**权限** (`permissions`)、**上下文** (`context`)、**引擎** (`engines`)、**通知** (`notifications`)、**工具** (`tools`)、**设备** (`info`)；
   - 采用 `flex-wrap gap-1.5` 自适应换行布局，移动端自然排布，彻底消除横向滚动条；
   - 激活项以 `var(--bg-active)` + `var(--ink)` 突出，未选态以 `var(--bg-panel)` + `var(--ink-soft)` 呈现，点按切换平滑即时；
   - 下方设置容器根据选中的 `category` 条件渲染对应 `<Section>`，各分类聚焦明确。

### ④ 手机端“引擎默认”卡片与动态思考深度选择

1. **引擎默认配置卡片**（`mobile/src/pages/SettingsPage.tsx`）：
   - 切换到「引擎」分类时自动触发 `engine.settingsCatalog` 拉取最新目录；
   - 保留原有的引擎上下移动排序列表；
   - 新增「引擎默认」卡片，通过 Segmented 切换目标引擎；
   - 提供「默认模型」下拉选择器，首项为「跟随引擎默认」（`value=""`）；
   - 当选中的模型支持思考深度时，动态展开「默认思考深度」下拉选择器（支持 `low` / `medium` / `high` / `max` 等）；
   - 用户修改即刻触发 `commit({ engineDefaults: { [engine]: { modelId, effort } } })` 保存并广播。


### ⑤ 设备与主机信息「构建时间」手机本地时区自适应格式化（消除 UTC 偏差与原始 ISO 字符串）

1. **背景与设计遗漏**：
   - 移动端 PWA / Web 打包时在 `mobile/vite.config.ts` 中通过 `new Date().toISOString()` 注入构建时间戳 `__BUILD_AT__`，供客户端运行时版本比对与增量软重载（`useAutoUpdate`）；
   - 此前设置页「设备 (`info`)」分类卡片中的第一行「构建时间」直接透传并渲染了原始常量 `__BUILD_AT__`（例如 `2026-09-04T13:15:20.994Z`）；
   - 导致用户在移动端查看时，不仅带有生硬的 `T` 与 `.994Z` 毫秒零时区后缀，且时间始终停留在 UTC 零时区（如中国东八区实际时间为 21:15 时显示为 13:15），与手机状态栏系统时钟产生 8 小时视觉偏差，属功能设计遗漏与格式收口。
2. **本地时区格式化落地**（`mobile/src/pages/SettingsPage.tsx`）：
   - 新增 `formatBuildTime(raw: string): string` 纯函数，通过原生 `new Date(raw)` 解析 ISO 字符串，利用 `getFullYear()`、`getMonth() + 1`、`getDate()`、`getHours()`、`getMinutes()`、`getSeconds()` 等标准方法从手机宿主运行环境中提取当前本地时区的年月日时分秒；
   - 采用标准 `YYYY-MM-DD HH:mm:ss` 格式化输出（如东八区转换为 `2026-09-04 21:15:20`），配合 `font-mono text-[11px]` 等宽排版紧凑工整，既消除了生硬的技术符号，又完美自适应用户手机系统当前所在时区；
   - 渲染行 `span` 补充 `title={v}` 属性，兼顾长按及视口紧凑时的原生信息完整性。

### ⑥ 移动端设置页表单与列表一体化分组卡片重构（消除嵌套框与白底漏灰缝 · Inset Grouped Card 规范）

1. **背景与设计痛点**：
   - 用户在手机端（`mobile/` PWA / 浏览器）使用设置页时截取实机画面反馈排版体验痛点：「设置里这些表单项和表单背景，感觉有点杂乱，不够协调。就是表单项是白色，然后边缘透出灰色的背景。重新设计一下。」；
   - 根因分析：在「设备与主机信息」、「连接服务器」与「引擎优先级」等列表中，外层容器使用了带内边距与间距的浅灰底托盘（`rounded-2xl bg-bg-panel/75 p-1 space-y-0.5` / `space-y-1`），而内部各个数据项却单独包裹了白色背景与独立小圆角（`rounded-xl bg-bg px-3.5 py-2.5`）。导致白色条目在灰色底座上四周露出 4px 外围灰边与间隙灰缝，形成生硬且零碎的双层嵌套框（Box-in-Box），极易产生视觉杂乱感；且常规/权限/通知等各分类中的 `SettingRow` 彼此孤立分散，不同 Tab 间容器模式分裂。属功能设计遗漏与移动端视觉体验收口。
2. **一体化内嵌分组卡片落地（`mobile/src/pages/SettingsPage.tsx`）**：
   - **封装 `SettingGroup` 统一卡片容器**：`rounded-2xl bg-bg-panel/75 overflow-hidden divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]`，**彻底移除外层 `p-1` 内边距与条目间距 `space-y-*`**；
   - **移除条目独立白底与圆角**：行内条目直接融入卡片背景（透明底），行与行之间依靠半透明内嵌微细线自然划分，在浅色与深色模式下均细腻舒展，消除任何边缘漏灰缝隙；
   - **各设置分类全量收拢**：
     - 「设备与主机信息」：7 行参数在统一卡片中整齐对齐，左侧柔和标签，右侧等宽紧凑数值；
     - 「连接服务器」：全宽整行高亮响应（`hover:bg-bg-hover/40 active:bg-bg-hover/70`），状态绿点与当前胶囊徽标呼应；
     - 「引擎优先级」：引擎图标与名称占满左侧，上下移动箭头紧凑内嵌右侧操作槽；
     - 「通用 / 权限 / 上下文 / 通知 / 工具 / 引擎配置」：各配置行全部并入统一 `SettingGroup` 分组卡片，形成规整、纯净、无嵌套的现代移动端卡片布局体系；
   - **规范沉淀**：在 `AGENTS.md` 沉淀第 53 条「移动端表单与设置列表一体化分组卡片（Inset Grouped Card）规范（强制）」。

### ⑦ 手机端「模型展示管理」（桌面隐藏模型设置的跨端搬运 + 双向同步收口，2026-10-06，契约 346）

1. **背景与用户诉求**：用户要求「把桌面端设置引擎隐藏显示的模型那套页面和逻辑搬到移动端，要注意桌面和移动端的双向数据同步」。范围限 `opencode` / `omp`（`antigravity` 处于冻结期，未触碰）。
2. **根因（功能设计遗漏：跨端通道只按「桌面单端」规划）** —— 侦察确认**这不是纯 UI 移植**，原样搬会得到一个每次写入都被静默丢弃的界面，且存在一处**一次点击即单向门**的致命缺口。四处缺口叠加：
   - `sanitizeRemotePublicPatch` 无这两个字段 ⇒ 手机端写入被**静默丢弃**（不报错、不落盘）；
   - `toPublicSettings` 不投影它们 ⇒ 手机端**读不到**当前黑名单（既无法渲染状态，也无法算出正确的替换列表）；
   - `engine.settingsCatalog` 下发前已按黑名单过滤 ⇒ 手机端隐藏一个模型后该行**当场从列表消失、再也点不回来**；
   - 移动端 `RemoteEngineModelOption` 缺 provider 分组字段，且其 `label` 是预拼串 `provider / 模型`（切分会把含 `" / "` 的模型名劈成两半）。
3. **黑名单改增量写（经用户裁定）**：
   - **桌面侧的隐患（本次一并根治）**：`ModelVisibility.persist()` 原每次点眼睛都拿**本地目录**对**全局数组**做「清理不在目录里的残留」再整表写回；而本地目录**可以是残缺的**（`chatStore.loadOpencodeCatalog` 把加载失败也缓存成 `{models: []}`）⇒ 对端隐藏的模型会被一次**无关点击**静默 GC 掉，且两端会**一致地显示错误结果**（主进程是权威、两端都忠实投影），**任何「比对两端快照」的验收都抓不到**。
   - **改法**：两端都发 `{add, remove}` 增量，主进程对**权威当前值**合并 `(当前 \ remove) ∪ add`（`mergeHiddenModelsDelta`，`src/shared/remote.ts`），写者绝不触碰自己没点过的 slug；桌面 `IPC.settingsSet` 与手机 `settings.update` 共用同一份 `resolveHiddenModelsDeltaPatch`（命令字段落成最终数组后**从 patch 剥离**，绝不落盘污染 `settings.json`）。
   - **空结果语义**：合并后为空如实落 `[]` 而非 `undefined` —— 黑名单是**两态**（「全显示」≠「未配置」），与相邻 `sanitizeBuiltinAgentSwitches` 的 `length ? out : undefined` 惯例**刻意相反**（那边 `undefined` 与 `[]` 等价，照抄会让「全部显示」变成静默 no-op）。
   - **同一 slug 同时出现在 add 与 remove 时 remove 胜出**：矛盾的载荷只可能来自有 bug 的客户端，两个方向里「显示」是**可恢复**的那个。
4. **目录新增未过滤 `visibility.rows` 管理面（`src/main/remote/rpcHandler.ts`）**：`models`（选择面）继续滤掉黑名单，六处既有手机端消费点**零改动**；**另发一份未过滤的管理面行**（`RemoteVisibilityRow`：`{slug, providerID, providerName, label, contextWindow}`，`label` 取**裸展示名**，provider 分组靠 `providerID`/`providerName`、**严禁切分 label**），供手机端渲染「隐藏项仍在列表里、可随时点回来」。两份数据的语义分离是这条单向门的唯一解。
5. **跨端双向同步补齐（真实缺口）**：
   - **手机→桌面**已通：`settings.update` 落库后作废聚合目录缓存 + 逐会话重推 runtime。
   - **桌面→手机原本是断的**：`src/main/index.ts` 的广播闭包只推 `settings.updated`，既不动作废目录缓存也不重推 runtime ⇒ 桌面隐藏一个模型后，手机端在 60s TTL 内仍拿到旧目录，且会话内模型选择器**无限期**继续提供刚隐藏的模型（它读的是服务端过滤好的 `runtime.models.available`，只在 `models.update`/warmUp 时推，可能永远不来）。
   - **改法**：抽出 `applyHiddenModelsSideEffects(before, next)`（`rpcHandler.ts`）供**两条写入路径共用**，并把 `before` 透传到桌面广播闭包（`broadcastSettings(next, before)`）。
6. **目录缓存两处竞态（对抗审核逮出）**：作废只置空缓存**管不住在途加载** —— 在途那份 build 读的是作废前的 settings，落地时若只看「缓存为空」会把旧目录重新装回去、白拿 60s TTL；**合流分支**同理会把过期在途当作本次结果交出去。现引入 `engineCatalogGeneration` 世代号：在途落地前比对世代（不符即拒绝装缓存）、合流前比对世代（不符即拒绝合流、新开一次 build）。
7. **手机端 UI（`mobile/src/components/ModelVisibilitySheet.tsx` 新建）**：贴底抽屉（`Sheet dock` + portal + `useBackIntercept`），provider 可折叠分组 + 逐行眼睛开关（**隐藏行仍列出**、状态经 `aria-pressed` 暴露）+ 组级批量 + 搜索过滤（命中 slug / 展示名 / provider 名，搜索时全展开）。三处**触屏偏离桌面**：
   - 桌面组头批量按钮是 `opacity-0 group-hover:opacity-100`（hover 揭示）—— **触屏没有 hover，那等于按钮不存在** ⇒ 改**常驻双按钮**「全部隐藏 / 全部显示」；
   - 桌面隐藏行用 `opacity-45` —— 那是把**整行（含点击热区）**一起压暗，浅色主题下文字对比度反而更低 ⇒ 改**文字与图标降级**（`text-ink-faint` / `EyeOff`）、行底保持中性（契约 149）；
   - 行高抬到 `min-h-[46px]`（桌面 `py-2` 约 32px 是鼠标尺寸）。
   - **眼睛是状态指示而非独立按钮**（与桌面同构：一个动作一个触点，避免误触，状态经 `aria-pressed` 暴露）。
   - 入口为设置页「引擎」分类下的**独立 `Section`**（不塞进 `engineDefaults` 的 `SettingGroup` —— 目录 RPC 失败时那一整块不渲染，入口会连着重试按钮一起消失）。
8. **用户实测反馈的两处返工**：
   - 「全部显示和全部隐藏是两个按钮吧？怎么少一个？」—— 初版为「组头不至于变成双按钮条」做成了**单按钮按状态切换文案**（用户截图时 openrouter 行为 `0/561` 故显示「全部显示」，与其他行不同，看似少了一个）。**该理由被用户否掉**：切换式只呈现一个动作，另一个动作的存在与位置无从得知，用户得先反推当前态才知道点下去会发生什么。现改回**双按钮常驻**（与桌面一一对应，**可发现性优先**）。
   - 「按钮太大」—— 双按钮更宽，故收敛为紧凑胶囊 `h-7`（28px，本仓触控热区下限，见 [ui.md](../../agents/ui.md) 契约 296）/ `text-[11.5px]` / `px-2.5`；窄屏由 provider 名 `truncate` 让位（按钮 `shrink-0`），不折行。
9. **桌面侧同步收口**：`src/renderer/src/components/SettingsView.tsx` 的 `ModelVisibility` 改发增量（`onPersist` 由 `(next: string[])` 改为 `(delta: HiddenModelsDelta)`），**删除** `persist()` 里的隐式残留清理；组级批量只报本组 slug。
10. **研发规范沉淀**：`docs/agents/mobile.md` 沉淀第 346 条契约「移动端触屏无 hover 的批量操作必须常驻且动作齐全契约（强制）」。

### ⑧ omp-rpc 模型展示管理扩展与模型列表共享件 ModelList（2026-10-18，功能设计遗漏补齐）

1. **背景与根因**：⑦ 的「模型展示管理」只覆盖 `opencode` / `omp`；omp-rpc 与 omp 同二进制同目录，却被 16 处代码以「无隐藏模型面」明确排除 —— 用户在同一台引擎上隐藏模型的需求在 omp-rpc 页完全不可用。另一处不一致：手机端会话内模型抽屉、设置页子代理角色模型选择器、引擎默认模型选择器此前各写一份列表（子代理列表无 provider 分组、样式与对话选择器不同）。
2. **omp-rpc 判据扩三引擎（`mobile/src/pages/SettingsPage.tsx`）**：`visibilityEngine` 由双引擎扩为三引擎；`visibilityHidden` 按引擎分派（omp-rpc → `settings.ompRpcHiddenModels`，与 omp **互不套用**）；写入按引擎发各自的 delta（`{ompRpcHiddenModelsDelta: delta}`）；乐观投影 `applySettingsPatch` 解构剥离新 delta 键并按同一口径合并（`mergeHiddenModelsDelta(prev.ompRpcHiddenModels, …)`，漏改会让界面点一下回弹）。入口 `Section` 与计数随判据自动生效，hint 用新键 `ompRpcHideHint`（点明「只作用于 Oh My Pi RPC，与 Oh My Pi 各自独立」）。
3. **共享件 `ModelList`（`mobile/src/components/ModelList.tsx` 新建）**：provider 等宽分组标题 + 强调色 ✓ 选中态 + 禁用支持；`SelectSheet` 增 `listStyle?: 'default' | 'model'` 单点接入（`MobileSelect` 透传）。三处选择器同源：会话内模型抽屉（`SessionToolbar`）、设置页子代理角色、引擎默认模型。
4. **子代理角色列表跟随黑名单**：隐藏项不出现、**当前已选中的隐藏模型保留**（防受控选择器静默回退「引擎默认」），详见 [04-190](04-190-multi-engine-subagent-roles-and-builtin-models.md) §12。
5. **验证**：`SettingsPage.hiddenModels.test.tsx`（omp-rpc 入口 / 计数 / 写回新 delta / 乐观投影 / 桌面推送实时翻转 / 交叉不影响 omp）、`SettingsPage.engineDefaults.test.tsx`（provider 分组 / 当前值保留）、`ModelList.test.tsx`（分组 / 选中态 / 禁用）全绿；`npm run typecheck` 三配置通过。**待用户实测**：设置 → 引擎 → Oh My Pi RPC →「管理展示的模型」隐藏一项 → 返回计数即变、会话内选择器同步；omp 页黑名单不受影响（反向再验）。

---

## 验证

1. **构建与类型检查**：
   - 移动端编译 `npm --prefix mobile run build`（包含 `tsc --noEmit -p tsconfig.json` 与 Vite production build）零错误通过；
   - 根项目 `npm run typecheck`（node + web 双配置）零错误通过。
2. **测试套件运行**：
   - `npx vitest run mobile` 16 个测试套件全部 PASS；
   - 桌面端 Remote 模块测试全部 PASS。
3. **UI 与端到端交互实测**：
   - 手机端进入设置页，分类导航正常换行呈现，各分类切换无横向滚动条、内容瞬间切换；
   - 切换至“引擎”分类，成功拉取各引擎模型及思考深度档位；
   - 修改某引擎的默认模型及思考深度，刷新后状态完美恢复，桌面端 `settings.json` 正确持久化且未影响其他引擎配置。

3. **⑦ 手机端「模型展示管理」（2026-10-06）**：
   - **聚焦套件 9 文件 / 126 例全绿**：`mobile/src/components/ModelVisibilitySheet.test.tsx` 19 · `mobile/src/pages/SettingsPage.hiddenModels.test.tsx` 16 · `mobile/src/pages/SettingsPage.engineDefaults.test.tsx` 30 · `mobile/src/store/remoteStore.settingsPush.test.ts` 2 · `src/shared/remote.hiddenModels.test.ts` 19 · `src/main/remote/rpcHandler.settingsPatch.test.ts` 21 · `src/main/remote/rpcHandler.engineCatalog.test.ts` 5 · `src/main/remote/rpcHandler.engineCatalogBudget.test.ts` 10 · `src/renderer/src/components/SettingsView.modelVisibility.test.tsx` 4。
   - **契约 203 可失败性自检（四处，均实测转红后还原复绿）**：① 把双按钮改回「单按钮按状态切换」→ 2 例转红；② 把紧凑胶囊改回旧的大尺寸 `h-9` / `px-3` / `text-[12px]` → 1 例转红；③ `visibility.rows` 改用**过滤后**的 `models` 构建（即「隐藏项从管理面消失」）→ 1 例转红；④ 去掉目录缓存作废 / 去掉 `engineCatalogGeneration` 世代守卫 → 各自精准转红。
   - **Chromium 离屏探针实测**（真实构建 CSS + 真实组件，390px 视口，复刻用户截图数据）：双按钮各 **66×28px**、并排不折行（间距 8px）、批量区占组头宽 **36%**、provider 长名（`google-antigravity`）不截断；深色 / 浅色双主题实拍；只读态（桌面未投影该字段）两按钮**均不出现**。
   - **工程门禁**：`npm run typecheck`（Node + Web + Mobile）零错误；`hooks-guard` / `check-reuse` / `ui-guard` / `agents-md check` / `notes-guard` 全绿；`oxlint` 本对话三文件 **0 warning**；`npm run scope:check` 通过。
   - **待用户实测**：手机端打开设置 → 引擎 → opencode/omp →「管理展示的模型」，确认每个 provider 组头右侧「全部隐藏」与「全部显示」两个按钮**同时在场**、点哪个执行哪个、尺寸观感合适；桌面隐藏一个模型后手机端会话内模型选择器应在一个推送内移除它，且手机端管理页仍列出该项（灰显可恢复）；反向同理。

---

## 改动文件

- `src/shared/remote.ts`（`PublicSettings` / `PublicSettingsPatch` 补充 `engineDefaults` 字段与目录类型定义；**⑦** 新增 `HiddenModelsDelta` / `mergeHiddenModelsDelta` / `hiddenModelsDeltaForToggle` / `hiddenModelsChanged` / `resolveHiddenModelsDeltaPatch` / `RemoteVisibilityRow`，`RemoteEngineSettingsCatalog` 加 `visibility.rows`，`PublicSettings` 加两个黑名单字段）
- `mobile/src/rpc/protocol.ts`（移动端同步协议类型定义；**⑦** 镜像 `visibility` / 黑名单字段与 `HiddenModelsDelta`）
- `src/main/remote/rpcHandler.ts`（新增 `engine.settingsCatalog` RPC 路由；`settings.update` 支持 `engineDefaults` 白名单深层合并；**⑦** 黑名单增量校验与合并、`visibility.rows` 管理面构建、`invalidateEngineSettingsCatalog` + `engineCatalogGeneration` 世代守卫、`applyHiddenModelsSideEffects` 两条写入路径共用）
- `src/main/remote/settingsProjection.ts`（`buildPublicSettings` 投影 `engineDefaults`；**⑦** 恒下发两个黑名单数组 `?? []`）
- `src/main/remote/remoteService.ts`（`RemoteServiceDeps` 扩展注入与透传）
- `src/main/index.ts`（注入 `opencodeServerHost` 与 `dshCatalogService`；**⑦** 广播闭包透传 `before` 并调 `applyHiddenModelsSideEffects`）
- `src/main/ipc.ts`（**⑦** 桌面 `settingsSet` 走 `resolveHiddenModelsDeltaPatch` 原子合并 + 广播带 `before`）
- `mobile/src/pages/SettingsPage.tsx`（新增 7 大分类导航栏、新增“引擎默认”卡片与模型/思考深度选择、深层 patch 合并；设备信息构建时间按手机本地时区 `YYYY-MM-DD HH:mm:ss` 自适应格式化；**⑦** 模型展示管理入口 `Section` + 抽屉挂载 + 乐观投影剥离命令字段并按同一口径合并增量）
- `mobile/src/components/ModelVisibilitySheet.tsx`（**⑦** 新建：贴底抽屉 + provider 折叠分组 + 逐行眼睛 + 常驻双按钮组级批量 + 搜索）
- `mobile/src/i18n/{types,zh,en}.ts`（**⑦** 新增模型展示管理词条，四处齐备）
- `src/renderer/src/components/SettingsView.tsx`（**⑦** `ModelVisibility` 改发增量并删除隐式残留清理）
- `src/renderer/src/store/chatStore.ts`（**⑦** `saveSettings` 入参放宽为 `SettingsWritePatch`）
- `src/shared/ipc.ts`（**⑦** `settingsSet` 入参放宽为 `SettingsWritePatch`）
- `docs/agents/mobile.md`（**⑦** 沉淀契约 346）
- `docs/features/04-features/04-96-mobile-settings-categories-and-engine-defaults.md`（本模块功能文档）
- `docs/features/04-features/README.md`（模块总表追加 §4.96）
- `docs/features/04-features/04-53-mobile-pwa-remote-control.md`（移动端主模块追加对应章节引用）
- `docs/features/index.md`（总指引顶部追加条目并更新最后更新行）
- `docs/features/00-changelog.md`（变更记录顶部追加平行条目并更新最后更新行）

---

> [← 返回总览](../index.md)
