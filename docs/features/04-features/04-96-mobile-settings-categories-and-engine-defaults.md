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

---

## 改动文件

- `src/shared/remote.ts`（`PublicSettings` / `PublicSettingsPatch` 补充 `engineDefaults` 字段与目录类型定义）
- `mobile/src/rpc/protocol.ts`（移动端同步协议类型定义）
- `src/main/remote/rpcHandler.ts`（新增 `engine.settingsCatalog` RPC 路由；`settings.update` 支持 `engineDefaults` 白名单深层合并）
- `src/main/remote/settingsProjection.ts`（`buildPublicSettings` 投影 `engineDefaults`）
- `src/main/remote/remoteService.ts`（`RemoteServiceDeps` 扩展注入与透传）
- `src/main/index.ts`（注入 `opencodeServerHost` 与 `dshCatalogService`）
- `mobile/src/pages/SettingsPage.tsx`（新增 7 大分类导航栏、新增“引擎默认”卡片与模型/思考深度选择、深层 patch 合并；设备信息构建时间按手机本地时区 `YYYY-MM-DD HH:mm:ss` 自适应格式化）
- `docs/features/04-features/04-96-mobile-settings-categories-and-engine-defaults.md`（本模块功能文档）
- `docs/features/04-features/README.md`（模块总表追加 §4.96）
- `docs/features/04-features/04-53-mobile-pwa-remote-control.md`（移动端主模块追加对应章节引用）
- `docs/features/index.md`（总指引顶部追加条目并更新最后更新行）
- `docs/features/00-changelog.md`（变更记录顶部追加平行条目并更新最后更新行）

---

> [← 返回总览](../index.md)
