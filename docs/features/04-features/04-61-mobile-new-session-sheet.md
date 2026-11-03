# 4.51 手机端新建对话弹窗（桌面 NewSessionView 同构：引擎 + Chat/Project/Workspace + fs.browse）

> 手机端此前只能选引擎或拉桌面侧栏会话进。新建入口原本缺位：用户在桌面侧栏做的项目/工作区/信任目录，手机端只能「看不能用」——属「手机端只把桌面侧栏读过来、未把桌面『新建对话』三态分流同等搬过来」的功能设计补齐。本模块落地的就是桌面 `NewSessionView` 的手机端同构版（`mobile/src/pages/HomePage.tsx`「＋ 新对话」弹层）。

## 桌面同构三段

桌面 `NewSessionView` 的新建三段分流：

1. **引擎** —— 顶部引擎九宫格（按 `engineOrder` 顺序、未安装置灰、默认选中首位可用）
2. **目标** —— 三选一：`Chat`（不绑 cwd）/ `Project`（单目录项目，桌面 work 会话 cwd 去重集）/ `Workspace`（多目录工作区，folders 路径不外发只显示目录数）
3. **任意目录入口** —— 浏览桌面任意文件夹（`fs.browse`）作为项目

手机端对这三段 1:1 复刻，包括桌面仅桌面端展示的「未信任目录确认」弹窗（4030 → `trust.confirm` → 重试）。

## 数据预拉与状态

弹窗打开（`openCreate`）时一次拉三组数据：

```ts
client.call<EngineInfo[]>('engine.listAvailable', {})   // → engines
client.call<RemoteProjectEntry[]>('project.list', {})  // → projects
client.call<RemoteWorkspaceEntry[]>('workspace.list', {}) // → workspaces
```

引擎默认选中 `engineOrder` 首位可用（同桌面 `NewSessionView`）——已存在选中且仍可用则保留；用户可在弹窗内随时切引擎（再点所选项目/工作区即按新引擎创建）。

## RPC 与信任门

`session.create` 接受 `{engineId, cwd?, workspaceId?}`，命中未信任目录返回 `4030`，error.data 带 `{engine, cwd}` → 手机端就地弹确认条「目录尚未受信任 / 信任并创建」：

- 点「信任并创建」→ `trust.confirm(engine, cwd)` → 拿原 opts 重试 `createSession`
- 点「取消」→ 清 `trustAsk`，停留在弹层等待用户改选

未携带 `cwd`/`engine` 字段的 4030 → fallback toast「目录未受信任：请先在桌面端打开一次该项目」（与桌面报错文案对齐）。

## 引擎九宫格 = 桌面 EngineIcon 同源

引擎按钮复用 `EngineIcon`（与 §4.56 同份从桌面 `EngineIcon.tsx` 同源拷贝的品牌字形：codex/kim/opencode/omp/claude/dsh/antigravity），选中态金色填充（同桌面选中态），未安装项置灰（`opacity: 0.35`）且 `disabled`——避免点了又 4030。

## fs.browse 入口

弹窗内「Projects」段底部固定「📂 浏览电脑上的文件夹…」入口（同桌面「Open Folder」），点开 `FolderBrowser` 弹层（`mobile/src/components/FolderBrowser.tsx`，本对话前已存在）→ 选定目录 → 走既有 `createSession({cwd})`。路径不外发：手机端只列子目录名（`name`），完整路径仅在选定时由桌面返回。

## 手机端新建多目录工作区与全流程流转（WorkspaceCreateSheet + workspace.create）

### 1. 桌面端远程 RPC `workspace.create`

- **路由与入参校验**（`src/main/remote/rpcHandler.ts`）：
  - 路由：`workspace.create`，参数 `{ name?: string, folders: string[] }`；
  - 校验：`name` 可选（截断/限制 ≤80 字符），`folders` 必须为包含 2–32 个合法非空字符串路径的数组，过滤非法字符与 NUL 字节；
  - 业务委托：直接委托主进程 `SessionManager.workspaceCreate` 单点处理 —— 天然复用桌面端的跨平台路径规范化（`normalize`）、单目录去重、互相嵌套目录拒绝（`isSubpath`）、同目录集合指纹比对复用等全量规则；
  - 返回结构：`RemoteWorkspaceCreateResult`（`{ workspace: { id, name, folderCount }, reused: boolean }`），当目录组合完全匹配已有工作区时 `reused = true`，前端可针对性提示「该目录组合已有工作区，已直接打开」。

### 2. 手机端新建工作区抽屉 `WorkspaceCreateSheet`

组件位于 `mobile/src/components/WorkspaceCreateSheet.tsx`：
- **模式卡直达**：在新建对话抽屉（`HomePage.tsx`）顶部三卡分流中，点击 `Workspace` 模式卡直接唤起 `WorkspaceCreateSheet`；
- **自动命名与实时预览**：名称输入框支持留空；留空时根据当前已选目录自动拼接生成（如 `cyberslots + mobile`），并在输入框下方实时以高亮文本呈现预览效果（`例如: cyberslots + mobile`）；
- **远程目录浏览选择**：点击「＋ 浏览电脑文件夹添加」唤起 `FolderBrowser` 远程浏览宿主机文件目录，至少添加 2 个目录；
- **主目录高亮标识**：首个目录高亮标注「主目录（新会话默认工作目录）」，并允许自由移除或重新组织；
- **双重冲突防御**：客户端就地拦截重复添加相同目录以及互相嵌套的父子目录，服务端再次进行绝对路径规范化校验；
- **防误触与提交锁**：进入提交状态（`busy = true` + `busyRef` 瞬时硬锁）时，锁定关闭、返回与重复点击，防止弱网连点产生重复请求；
- **版本兼容处理**：当连接旧版本桌面端返回 `method_not_found` 时，优雅提示「桌面端版本较旧，请升级后再创建工作区」。

### 3. 创建成功后即刻开会话与代际保护

- **本地状态乐观同步**：创建成功后，乐观将新工作区写入 `workspaces` 状态与模块级缓存 `createCache.workspaces`；
- **立即发起会话**：直接使用新建/复用的 `workspace.id` 调用 `createSession({ engineId, workspaceId: workspace.id })`，无缝拉起会话并跳转至 `SessionPage`；
- **目录信任门联动**：若新工作区包含未受信任目录，服务端返回 `4030` 错误，手机端就地弹出信任确认条，点击「信任并创建」调用 `trust.confirm` 后自动无缝重试创建；
- **请求代际保护**：在 `HomePage.tsx` 中引入 `workspaceReqSeq` 代际序号，防止抽屉打开时在途的旧 `workspace.list` 响应覆盖新建产生的最新工作区。

## Workspaces 列表与创建入口收口（去冗余「+ 新建」）

手机端新建对话抽屉中：
1. **上方三卡分流**：`Chat` / `Project` / `Workspace` 三张模式卡常驻在抽屉顶部。其中 `Workspace` 卡点击即可直接唤起 `WorkspaceCreateSheet` 进行多目录工作区创建，并在创建后直接开启会话；
2. **下方列表消费区**：`Projects` 与 `Workspaces` 仅作为已有项目/工作区的快速开会话入口；
3. **去除重复入口**：移除 `Workspaces` 分组标题右侧原有的 `＋ 新建` 按钮，分组标题恢复为与 `Projects` 完全一致的纯文本小标题，消除单屏内功能入口重复与视觉混乱；
4. **空状态引导同步**：暂无工作区时的引导文案统一收口为引导点击上方 `Workspace` 模式卡（中：`暂无工作区 — 点上方 Workspace 卡创建` / 英：`No workspaces yet — tap the Workspace card above to create one`）。


## 常驻隔离 Worktree 开关与一步直达（2026-09-11，详见 §4.150）

对齐桌面端 `NewSessionView` 进行移动端抽屉同构：
1. **常驻隔离开关**：引擎选择器下方居中常驻 `WorktreeToggle` 幽灵行条，点击支持轻触振动反馈，用户偏好存入移动端 `localStorage`（`cyberslots:mobile-worktree`）；
2. **一步直达**：点击 Projects、Workspaces、或在文件浏览器中选定目录后直接发起创建并进入会话，移除中间确认条与开始按钮；
3. **非 Git 仓库确认弹层**：遇非 Git 目录统一弹出毛玻璃确认弹层 `ConfirmDialog`，可一键以普通模式直接创建或点击取消。

## 目标级创建状态分流与就地反馈（消除点项目误转 Chat 卡困惑，2026-09-11，详见 §4.150）

针对用户点击具体项目时上方 Chat 卡误冒出 BrandSpinner 与「正在创建…」的交互混淆收口：
1. **目标级追踪（`creatingTarget`）**：将全局粗粒度 `creating` 布尔值升维为 `{ kind: 'chat' | 'project' | 'workspace', id?, name? }` 结构体，全局 `creating` 派生自 `creatingTarget !== null`；
2. **Chat 卡互斥门禁**：仅当 `creatingTarget?.kind === 'chat'` 时才展示 20px `BrandSpinner` 与「正在创建…」；创建项目/工作区时，Chat 卡恒定保持气泡图标与「不绑定目录的普通聊天」文案，彻底消除误导；
3. **项目与工作区就地反馈**：被点击条目激活 `var(--accent)` 金色边框与微光底衬，按钮内就地渲染 `BrandSpinner`（项目 12px / 工作区 14px），其余未选项半透明置灰；
4. **底部提示动态命名**：底部全局提示动态带入目标名称（如「正在为「cyberslots」准备隔离工作区…」或「正在创建「cyberslots」…」），形成多层明确正反馈。
## 工作区新建弹窗就地闭环流转与常驻吸底状态栏（2026-09-17，契约 182）

针对用户在手机端新建工作区及在长项目列表中发起会话时反馈的交互断层与 loading 不可见问题收口：

1. **`WorkspaceCreateSheet` 就地两阶段闭环流转**：
   - 移除点击后立即关闭弹窗（`setShowWsCreate(false)`）的粗暴逻辑，弹窗在全流程未完成前保持打开；
   - 提交主按钮就地进入两阶段 `busy` 状态机：
     - **第一阶段（`busyStep === 'workspace'`）**：按钮展示白色 `BrandSpinner`（`size={13} color="#fff"`）与「正在创建工作区…」（`t('workspaceCreating')`）；
     - **第二阶段（`busyStep === 'session'`）**：工作区实体就绪后，无缝切为「正在准备隔离工作区…」（开 worktree 时 `t('worktreePreparing')`）或「正在准备对话…」（未开 worktree 时 `t('startingSession')`）；
   - 底层会话通过 `createSession` 真实创建完毕并跳转后，才一次性平滑收起所有弹层直达 `SessionPage`；若会话创建失败（返回 `false`），按钮即刻自愈复位，允许用户留在原处修正重试；
   - 提交期间输入框与各操作按钮自动锁定禁用，防止弱网连点重复提交。

2. **新建抽屉常驻吸底在途状态栏（Sticky Bottom Bar）**：
   - 将 `HomePage.tsx` 新建对话抽屉中的全局 `creating` 指示器移出内部 `overflow-y-auto` 滚动流，升格为独立的常驻吸底组件（`shrink-0 border-t` + 微通透背景 `var(--bg)` + `safe-area-inset-bottom` 适配）；
   - 彻底解决 Projects 与 Workspaces 列表较长时创建提示被推到可视区外（折叠线下方）的问题，无论用户在列表何处点击，屏幕底部恒定常驻展示 `BrandSpinner` 与精准的动态目标命名提示（如「正在为「agents」准备隔离工作区…」或「正在创建「agents」…」），创建结束自然隐去。

3. **新建工作区头部置顶（Highest Visibility）**：
   - `handleWorkspaceCreated` 回调更新本地 `workspaces` 列表状态时，由原先的末尾追加（`[...prev, workspace]`）改为头部插入置顶（`[workspace, ...prev.filter((w) => w.id !== workspace.id)]`）；
   - 新创建的工作区恒定排在 WORKSPACES 列表首位，为用户提供最高的近期可见性与即时操作反馈。

4. **国际化与响应类型防御**：
   - `mobile/src/i18n/` 新增 `startingSession` 词条（中：`正在准备对话…` / 英：`Preparing conversation…`）；
   - 对 `engine.listAvailable`、`project.list` 与 `workspace.list` 接口响应补齐 `Array.isArray(list)` 防御性校验，防止非标数据导致列表渲染异常。

## 验证

- **单元测试**：`mobile/src/pages/HomePage.worktree.test.tsx` 12 项用例 100% PASS（覆盖隔离 worktree 开关常驻、吸底状态栏可见性、动态命名与新工作区首位置顶）；
- **类型检查**：`npm run typecheck`（Node + Web 双配置 + 485 个文件 hooks-guard 校验）零错误；
- **生产打包**：`npm run build:mobile` 编译构建 100% 成功；
- 改动文件：
  - `mobile/src/components/WorkspaceCreateSheet.tsx`：工作区创建提交后保持抽屉开启，按钮两阶段状态机就地流转直至会话直达
  - `mobile/src/pages/HomePage.tsx`：创建在途指示升格为常驻吸底状态栏（Sticky Bottom Bar）；新工作区首位置顶；RPC 响应防御校验
  - `mobile/src/i18n/`（`types.ts` / `zh.ts` / `en.ts`）：新增 `startingSession` 词条及类型定义
  - `mobile/src/pages/HomePage.worktree.test.tsx`：补充吸底状态栏与首位置顶单元测试

## DeepSeek Harness 模式选择器一体化附翼收纳（2026-09-29，契约 265）

用户反馈在手机端打开新建对话抽屉时，选择 DeepSeek Harness 引擎后弹出的模式选择栏（`standard / ptc / minimal / cordis`）与上方的引擎选择器距离较远，视觉上完全看不出从属关系，容易产生困惑。

### 1. 根因分析（功能设计遗漏 / 格式塔主从层级断层）
- **双重平级底槽争夺视觉重心**：引擎选择器和下方的模式选择器原本各自渲染为独立的 `Segmented size="md"` 大卡片底槽（`rounded-2xl bg-bg-panel` 带外边框），视觉权重完全平级，直觉上呈现为两个互不相关的步骤，破坏了格式塔心理学的归属感知；
- **语义标记缺失**：模式条原本直接裸放模式单字，无任何「模式 / Mode」或 DSH 引擎标记，选项含义不明确；
- **孤立悬空与布局膨胀**：DSH 模式选择器原本直接平铺在引擎网格与 Worktree 隔离开关之间，切到 DSH 突然在外部插入大卡片，不仅高度跳变突兀，而且将下方的模式与目标选择卡片推离视线焦点。

### 2. 落地设计与实现细节
1. **一体化内嵌卡片（消灭 Box-in-Box）**：
   - 将原先在外部平铺的独立 `Segmented` 块彻底移除，并入 `EnginePicker` 复合组件；
   - 整个卡片外层统一由 `rounded-2xl bg-bg-panel/75 overflow-hidden` 闭环包裹，严格遵循**契约 53**（一体化内嵌分组卡片，去硬线，去嵌套框）。
2. **主从降阶与同心几何（契约 43）**：
   - 上半区引擎网格保持 `rounded-xl` 大按钮与白色滑块（Lv1 主入口，外框 `rounded-2xl p-1` 严格同心）；
   - 下半区模式选择降阶为 `Segmented size="sm"` 紧凑小胶囊（Lv2 次级附翼，外框 `rounded-xl p-0.5`，内层滑块与按钮严格锁定 `rounded-[10px]`），主从层级分明；
   - 左侧配备金色 `<EngineIcon engine="dsh" size={12} className="shrink-0 text-accent" />` 图标与 `t('agentPreset')`（“模式”/“Mode”），彻底根除语义缺失。
   - **2026-11-03 调整**：附翼不再渲染模式说明小字（用户裁决：面向专业用户，模式名已自解释），仅保留左侧引擎微标与「模式」标签 + 模式胶囊；生效态只看 `Segmented` 滑块高亮（`aria-pressed`）。
3. **微细线分割与物理平滑折叠（CollapsibleGroup）**：
   - 附翼顶部使用 `1px solid color-mix(in srgb, var(--line) 40%, transparent)` 半透明微细线自然划分；
   - 展开与折叠统一接入 `CollapsibleGroup`（240ms `grid-template-rows: 0fr ↔ 1fr` 贝塞尔过渡）；
   - 引入 `lastPresetsRef` 锁存机制，在切离 DSH 瞬间锁定非空清单，确保 240ms 折叠离场期平滑收拢不闪白。

### 3. 验证
- **单元测试**：新增 `mobile/src/pages/HomePage.dshMode.test.tsx` 4 项测试全部通过（覆盖非 DSH 不展示附翼、选 DSH 同卡展开、切换具体模式创建携带 `agentPreset`、切其他引擎平滑折叠且创建不带模式）；并通过修改断言完成契约 203 假绿自检；
- **全量测试**：`mobile/src/pages/HomePage*.test.tsx` 全量 11 个测试文件、67 个测试全部绿灯通过；
- **类型检查**：`npm run typecheck:mobile` 零错误通过。

## 引擎短名 DSH 采用与附翼模式选择器色彩层级纠偏（2026-10-02，契约 325 / 契约 261）

用户实拍截图反馈两处体验缺陷：1）“引擎是白色，模式是金色，看起来有点高亮效果，是不是有点反了？这块应该怎么设计？”；2）“DeepSeek harness 这个名字太长了，有些位置都有点摆不下，怎么设计呢？用缩写 dsh？”。

### 1. 根因分析
- **色彩层级倒错**：一级主维度（引擎网格）采用默认中性白底大滑块；二级次维度（模式附翼）此前误设 `variant="accent"` 柔金底色与金色文字，导致次级衍生选项比一级主入口更吸睛抢眼，视觉权重反客为主；
- **名称过长撑爆折行**：`DeepSeek Harness` 达 16 字符（其他引擎仅 5~11 字符），在手机紧凑视口下占用大量横向空间，导致网格第二行过宽不对称。

### 2. 落地设计与实现细节
1. **模式附翼色彩层级纠偏**：
   - 附翼内次级 `Segmented` 统一移除 `variant="accent"`，改回默认中性小滑块（`variant="default"`，`size="sm"`）；
   - 左侧保留 12px 金色小鲸鱼图标与软墨色「模式」标签作为身份点睛，右侧滑块回归纯净白底深灰字，与主维度保持一致材质；
   - 主次层级完全依靠 `size="md"` vs `size="sm"` 的尺寸与留白阶梯表达，安静协调。
2. **空间敏感位精简短名 `DSH`（3字符）**：
   - 在 `mobile/src/pages/HomePage.tsx` 的 `EnginePicker` 渲染中，通过 `@shared/types` 的 `engineLabel(id, { short: true })` 接入短名 `DSH`；
   - 原 16 字符缩短为 3 字符，彻底消除第二行被撑爆和折行，网格排版工整舒展。

### 3. 验证
- **单元测试**：`mobile/src/pages/HomePage.dshMode.test.tsx` 4 项测试全部通过（断言 DSH 短名与附翼交互）；
- **类型检查**：`npm run typecheck:mobile` 零错误通过。

## 移动端引擎选择器固定网格对齐与双端图标光学归一（对齐 DSH 鲸鱼标杆，2026-10-29，契约 265 / 契约 478）

用户实拍截图反馈两处体验缺陷：1）“怎么图标大小不一，还没对齐。要考虑调整引擎顺序后也能对齐”；2）拉满 100% 后进一步实测裁决：“现在太大了，dsh那个鲸鱼大小比较合适”。

### 1. 根因分析
- **换序后列轴漂移**：原引擎行采用 `flex-wrap`，每个按钮的宽度由自身图标与名字长度决定；列轴与换行点随前一个按钮的宽度动态位移，当用户在设置中自定义 `engineOrder`（重排展示顺序）后，网格纵向列轴剧烈错位，无法纵向同轴贯通；
- **各品牌官方 SVG 留白极悬殊**：`Pi` 官方 800×800 viewBox 中实际墨迹仅 469px（占比 58.7%，四周 ~41% 留白），`omp` 仅占 62.5%（上下 ~37% 留白），而 `codex` / `claude` 贴满 24 视窗；直接渲染时 `Pi` 与 `omp` 缩成一小坨（带着巨大虚白）；
- **一刀切拉满 100% 导致正方形实心图标过于臃肿**：正方形实心图标（Codex、Claude、Pi、Oh My Pi）的墨迹面积是横向扁平图标（DSH 鲸鱼）的 1.5 倍以上；简单粗暴将最大边撑满 14px 视窗会导致其视觉体量远超 12px 引擎名字体，笨拙粗大；
- **DSH 鲸鱼为最佳视觉尺度**：DSH 鲸鱼宽度 13.54px、高度 10.17px（占 14px 视窗的 72.6%），高度与英文字体大写字高自然对齐，视觉通透适中，被用户裁决为标准尺寸。

### 2. 落地设计与实现细节
1. **固定列等宽网格（`grid-cols-2 min-[360px]:grid-cols-3`）与定宽图标插槽**（`mobile/src/components/EnginePicker.tsx`）：
   - 废除 `flex-wrap`，改用严格响应式等宽网格布局（<360px 两列防长名挤压，≥360px 标准三列）；
   - 每个按钮内部设立 `w-4 h-4`（16px）定宽居中图标插槽，引擎文字设立 `min-w-0 truncate`；
   - 图标中心与文字起点完全由所在列决定，用户无论如何重排 `engineOrder`，各列纵向列轴绝对平齐锁定。
2. **基于 DSH 鲸鱼标杆的光学等重缩放体系**（`src/shared/engineGlyphs.ts`）：
   - 新增 `ENGINE_GLYPH_OPTICAL_SCALES`：DSH 鲸鱼保持原生 `scale = 1.00` 标杆体量；
   - 其余各引擎高度统一收敛至 **10.8px ~ 11.4px**，墨心绝对平移至视窗几何中心，切除虚白：
     - `pi`（`1.315`）：切除四周 41% 白边，墨迹从 8.2px 提升至 10.8px；
     - `omp`（`1.303`）：切除上下 37% 白边，高度提升至 11.4px；
     - `codex`（`0.786`）/ `claude`（`0.814`）：收缩至 ~11px，消除粗大黑斑；
     - `opencode`（`0.865`）：高度 11.6px，宽 8.1px；
     - `kimi`（`0.911`）/ `antigravity`（`0.935`）：高约 10.9px；
   - 官方 path 字节与 viewBox 原样不动（契约 478），仅外包呈现层 `<g transform="...">`；
3. **双端全场景统一**（`mobile/src/components/EngineIcon.tsx` / `src/renderer/src/components/EngineIcon.tsx`）：
   - 移动端选择网格、会话卡圆片、会话头，桌面端侧栏会话行、输入框等所有引擎图标渲染处统一接入同一份光学变换，杜绝跨端或跨场景标准分叉。

### 3. 验证
- **单元测试**：
  - `mobile/src/components/EnginePicker.test.tsx` 新增重排引擎测试（断言换序后 grid 结构与定宽插槽不变、无 flex-wrap 漂移）；
  - `src/shared/engineGlyphs.test.ts` 新增光学缩放表覆盖率与墨迹居中数学不变量校验；
  - `glyphs.render.test.tsx`（移动端与桌面端双端）断言 8 个引擎均渲染出对应的 `<g transform>` 与官方字形 path；
  - 定向 5 个测试文件 56 例全部绿灯通过；
- **类型检查**：移动端与桌面端 scoped `tsc` 零错误通过。

> [← 返回总览](../index.md)