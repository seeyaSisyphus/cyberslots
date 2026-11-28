# 04-138 跨端文件夹选择器升级 · 应用内置多选与购物车体系 · 桌面端拖拽导入 · 通用设置双模切换 · 移动端列表化与无缝下钻防闪烁

> 归属模块：设置 / 工作区 / 远程移动端 PWA / 会话管理  
> 相关源文件：`mobile/src/components/FolderBrowser.tsx`、`src/renderer/src/components/FolderBrowserModal.tsx`、`src/renderer/src/components/WorkspaceDialog.tsx`、`src/renderer/src/components/NewSessionView.tsx`、`src/renderer/src/components/Sidebar.tsx`、`src/renderer/src/components/ScheduledView.tsx`、`src/renderer/src/components/workspace/SessionWorkspaceDialog.tsx`、`src/renderer/src/components/SettingsView.tsx`、`src/main/ipc.ts`、`src/main/remote/fsBrowse.ts`、`src/preload/index.ts`、`src/shared/ipc.ts`、`src/shared/types.ts`、`src/main/config/settings.ts`、`src/renderer/src/i18n/domains/settings.ts`

---

## 1. 业务背景与用户痛点

在多目录工作区（Workspace）创建与管理、新建会话绑定目录以及定时任务配置等场景中，用户面临以下交互瓶颈：
1. **Windows 操作系统底层限制（强制单选）**：Windows 原生文件夹选择器（基于 `IFileDialog` 的 `FOS_PICKFOLDERS` 模式）在操作系统底层即锁死了单选能力，无法像选文件一样框选多个目录。用户在桌面端创建一个包含 3~5 个子工程的工作区时，被迫连续点击 3~5 次原生对话框，每次均需重新寻址，交互严重割裂；
2. **移动端 Tag 式排版严重截断且无暂存机制**：移动端原有的远程目录选择器采用 3 列横向 Tag 网格，稍长的目录名被强制截断为 2~3 个字，且一次只能进入某一目录点击「选择此文件夹」，缺少同级批量复选与跨盘符暂存能力；
3. **移动端下钻加载高度塌陷与闪烁**：点击文件夹或上级按钮时，原逻辑因 `loading === true` 暴力卸载整个目录列表 DOM 并替换为居中的 Spinner，导致抽屉视口高度骤变塌陷、白屏闪烁；
4. **移动端返回键手势误关抽屉**：用户在子目录下按手机系统返回键（或左滑边缘返回手势）期望返回上一级目录，但旧拦截器直接绑定了弹层关闭动作，导致意外闪退；
5. **桌面端硬编码原生调用且缺乏选择权**：桌面端所有目录选择入口硬编码调用系统原生弹窗，缺少「应用内置多选」与「系统原生」切换开关，且工作区弹窗不支持桌面端特有的直接拖拽文件夹导入能力。

---

## 2. 架构设计与核心契约

### 2.1 状态与购物车数据流模型
- **自绘目录浏览器（双端同构）**：彻底脱离对操作系统原生文件选择框的依赖，通过本地 IO（桌面端 `IPC.fsBrowse`）或远程 RPC（移动端 `fs.browse`）自绘目录树；
- **购物车持久状态机（Cart）**：内部维护 `cart: Map<string, { name: string; path: string }>`，跨层级、跨盘符持久保活；当用户重新浏览至已选目录所在的父级时，勾选圆点自适应高亮；
- **双模切换设置项（`folderPickerMode`）**：在「设置 - 通用」持久化 `folderPickerMode: 'builtin' | 'native'`（默认 `builtin`），全应用目录选择入口统一消费该设置分流。

---

## 3. 落地细节与关键实现

### 3.1 移动端目录选择器列表化与触控分区（`FolderBrowser.tsx`）
1. **去 Tag 纵向列表**：重构为纯净垂直列表（`space-y-1`），主标题字号 `text-[13px] font-medium` 舒展呈现，长名字自动截断；
2. **左侧圆点 Checkbox**：
   - 独立配置 44px（`w-11 h-11`）黄金盲操触控热区，伴随 `active:scale-90` 弹性按压缩放；
   - 未选中为 `size-[18px]` 极淡通透圆环（`border-line/90 bg-bg-panel/40`）；
   - 选中态呈现香槟金实心圆底（`border-accent bg-accent text-bg`）与加粗白色对勾（`<Check size={11} strokeWidth={3} />`）；列表视图下依循 `AGENTS.md` 第 149 条规范，行容器恒定保持中性底板与 `hover:bg-bg-panel/70`，移除整行 `bg-accent/10` 底衬，由左侧勾选框单一真源表达选中态；
   - 点击触发勾选/反选与原生微触感（`haptics.selection()`），不触发目录跳转；
3. **右侧行主体下钻**：右侧区域承载 Lucide `<Folder size={16} />` 品牌图标与浅淡 `<ChevronRight />`，点击下钻进入子目录；
4. **购物车抽屉与无滚动条设计**：
   - 点击底部胶囊 `[ 🛒 已选文件夹 (N) ▴ ]` 升起 `rounded-2xl bg-bg-panel` 购物车面板，支持单项 `✕` 剔除与一键清空；
   - 滚动容器挂载 `.no-scrollbar` 类，彻底消除移动端灰色系统滚动条；
5. **移除冗余小字**：在会话工作区调整抽屉（`WorkspaceSheet.tsx`）中彻底移除底部 `只影响本会话；新增目录会触发引擎热重启...` 冗余引导文案。

### 3.2 目录切换防闪烁与三级返回键拦截（`FolderBrowser.tsx`）
1. **原位平滑过渡（Zero Height Collapse）**：
   - 区分初次加载与下钻切换：初次加载且无数据时展示居中 BrandSpinner；
   - 下钻切换时，**旧目录列表停留在 DOM 原位不卸载**，仅挂载 `transition-opacity duration-150 opacity-40 pointer-events-none` 变淡指示正在读取，顶部路径栏右侧微旋小星芒；新数据到达瞬间原地 patch 替换，消灭高度塌陷与白屏闪动；
2. **三级返回键拦截状态机（`useBackIntercept`）**：
   - 购物车展开时：按系统返回键优先收起购物车面板；
   - 处于子目录（有 parent 且非盘符层）：按系统返回键精确返回上一级目录（`load(listing.parent)`）；
   - 处于最顶层（盘符列表或根目录）：按系统返回键才退出目录选择器。

### 3.3 设置 - 通用新增「文件夹选择器」配置（`SettingsView.tsx`）
1. **配置字段**：`AppSettings.folderPickerMode?: 'builtin' | 'native'`（默认 `builtin`），支持中英双语国际化词条；
2. **搜索索引与主题适配**：注入 `CATEGORY_SEARCH_TERMS.general` 支持设置页关键字检索；通过 `Segmented` 组件内置平移高亮胶囊切换，全量使用 Tailwind 语义变量，在所有明暗及高对比度主题下视觉协调。

### 3.4 桌面端应用内置多选选择器与全链路接入
1. **桌面端自绘模态窗（`FolderBrowserModal.tsx`）**：
   - 基于主进程 `IPC.fsBrowse`（`listRoots` 盘符枚举 + `listDirs` 子目录读取）提供毫秒级本地 IO；
   - 严格遵循模态弹窗规范：`useOverlayTransition(open, MODAL_DURATION)` 托管生命周期（200ms `modal-scale-in/out` + `overlay-fade-in/out`），`useEscClose` 快捷退出，`z-50` 顶层遮罩防误触；
   - 同步具备列表化下钻、圆点 Checkbox 多选、购物车面板、单选向下兼容与加载防闪烁机制；
2. **桌面端工作区弹窗（`WorkspaceDialog.tsx`）双轨升级**：
   - 规范化接入 `useOverlayTransition` 与 `useEscClose`，消除旧版直接 `if (!open) return null` 的硬切；
   - 「添加文件夹」按设置分流：`builtin` 唤起 `FolderBrowserModal` 批量录入，`native` 唤起原生对话框；
   - **外部拖拽导入（Drag & Drop）**：列表区域支持直接将 Windows 资源管理器中的多个文件夹拖入，通过 `getPathForFile` 与 `fsIsDir` 批量识别并追加；
3. **全场景统一切换**：
   - **`NewSessionView.tsx`**：主页「打开文件夹」大卡片接入分流，多选时自动将其封装为命名工作区；
   - **`Sidebar.tsx`**：侧边栏 Projects 分组「＋」快捷新建项目接入分流；
   - **`SessionWorkspaceDialog.tsx`**：会话内工作区管理「浏览」入口接入分流；
   - **`ScheduledView.tsx`**：定时任务表单自定义工作目录接入分流。

### 3.5 严格单选模式与双视图/四档排序机制（桌面/移动端同构）
1. **严格单选模式契约（`multi={false}`）**：
   - 桌面端 `FolderBrowserModal` 与移动端 `FolderBrowser` 统一新增 `multi?: boolean`（默认 `true`）；
   - 在选择单一目录的项目（Project）入口（新建对话页、侧栏新建、定时任务工作目录、会话导出目录）传 `multi={false}`，隐藏 Checkbox 多选框与购物车抽屉，分流为独立单选 Radio 机制（详见 3.7 节）；
   - 废除原先多选选定单目录时隐式将 Project 提升为命名工作区的侵入性越界逻辑，单选只返回选中路径，职责纯净；
2. **Windows 资源管理器同款双视图模式（Details ↔ Grid）**：
   - **详细信息视图（details，默认）**：横向单行，包含文件夹图标、文件名（单行截断）、修改时间列（格式化 `YYYY/MM/DD HH:mm` 单独右对齐）与下钻指示符；
   - **大图标视图（grid）**：自适应网格卡片，居中展示大号文件夹图标与文件名；
3. **4 档灵活排序（Sorting）**：
   - 名称 (A 到 Z)（默认，自然升序）、名称 (Z 到 A)（字母降序）、修改时间 (从新到旧)（最新目录优先）、修改时间 (从旧到新)；
   - 底层 `fsBrowse`（及手机端 RPC 数据源 `RemoteFsEntry`）扫描目录时同步采集 `mtime`（毫秒级修改时间戳），零额外 IO 开销；
4. **偏好配置持久化与开窗重水合**：
   - 视图模式与排序偏好持久化至 `localStorage`（`cyberslots:folder-browser:view` 与 `cyberslots:folder-browser:sort`）；
   - 开窗时通过 `useEffect` 重新从本地存储水合状态，保证关闭重启或重新打开均无缝保留用户上一次偏好。

### 3.6 移动端高抽屉压制、排序浮层 Popover 与中性墨视觉重构
1. **移动端二级抽屉高抽屉压制（解决透出一级抽屉 Header，设计遗漏收口）**：
   - 根因：原 `FolderBrowser` 仅设置 `max-h-[82vh]` 未指定稳定高度，在盘符根层或空目录时高度塌缩至约 40vh，而底层一级抽屉（`WorkspaceCreateSheet`、`CronSheet` 等）高达 82vh，导致半截二级抽屉的遮罩上方大面积透出底层一级抽屉 Header（「新建工作区 ✕」），造成严重视觉层级冲突；
   - 落地：统一升格为固定高度规格 **`h-[88vh] max-h-[88vh]`**，实体卡片顶沿（12vh）在几何上直接高出一级抽屉顶沿（18vh）达 6vh（约 50~60px），从物理上彻底遮蔽一级抽屉 Header 与关闭按钮；遮罩升级为 `bg-black/50 backdrop-blur-sm`，顶部露出的背景只呈现纯净虚化的应用底层；
2. **排序菜单绝对定位 Popover 脱离文档流（彻底根除高度上窜）**：
   - 根因：原排序菜单被写成普通流式 `div` 插入在导航栏与文件列表之间，展开时挤压外层弹性容器将贴底抽屉顶栏瞬间向上顶高 180px；
   - 落地：重构为绝对定位 Popover 下拉浮层（`absolute right-0 top-full mt-2 z-40 w-48 pop-in`）+ 全屏透明遮罩（`fixed inset-0 z-30`，点击外部自然收起）；完全脱离普通文档流，展开或收起时弹窗高度与列表位置 0 偏移；
3. **大图标 2 列舒展卡片（根除 3 列窄卡片折行撕碎）**：
   - 针对手机窄屏将大图标网格从 3 列（单卡宽不足 100px）优化为 **2 列横向大卡片（`grid grid-cols-2 gap-2.5`）**，单卡宽达 170px，采用左侧图标胶囊 + 右侧双行文字（文件名 + 日期）排布，彻底消除长文件名暴力折行与版面割裂；
4. **列表视图 52px 黄金触控双行**：
   - 升级为双行信息流（上行 13.5px 文件名，下行 10.5px 等宽时间），右侧带轻柔引导箭头，告别单薄寡淡；
5. **去黄降噪与中性墨素雅重塑（消除大面积金色视觉疲劳）**：
   - 移除原先每一个文件夹图标背后的黄色底块（`bg-accent/10`）与亮黄浓金填充（`fill-accent/25`），全量换用极具亲和力的**轻柔中性底衬（`bg-bg-panel text-ink-soft`）**与细腻中性墨线条；
   - 仅多选勾选时激活金色提亮，金色视觉焦点唯一归还给底部的核心行动按钮**「选择此文件夹」**；
6. **底部 Dock 一体化重塑**：
   - 增加顶沿微光分隔线 `border-t border-line/40` 与底衬毛玻璃，左侧展示带图标路径胶囊，右侧配置品牌色大按钮，左右重心稳健对称。


### 3.7 单选 Radio 机制与选定下钻热区物理解耦（双端同构，功能设计遗漏收口）
1. **痛点与设计遗漏根因**：
   - 此前在实现严格单选模式（`multi={false}`）时，为移除多选复选框与购物车抽屉，将列表项行的选择控件整体以 `{multi && ...}` 隐藏；
   - 这导致在单选场景（新建项目、定时任务工作目录等）下，列表项变成了只能单击下钻进入，用户无法直接在当前目录列表中选定子文件夹交付，必须被迫逐级点进目标子文件夹内部后才能点击底部的「选择此文件夹」，交互严重割裂繁琐；
2. **单选 Radio 与多选 Checkbox 分流呈现**：
   - **多选模式（`multi={true}`）**：呈现 **Checkbox 复选框**（未选为空心圆，选中为金色圆底 + 白色对勾 `<Check />`），支持多选暂存与购物车抽屉；
   - **单选模式（`multi={false}`）**：呈现 **Radio 单选框**（未选为空心圆 `border-line/90 bg-bg-panel/40`，选中为金色圆环 + 实心金色圆核 `border-accent bg-bg` 内嵌 `size-2 rounded-full bg-accent`）；
   - 支持**互斥单选**：点击某文件夹左侧 Radio 即可直接选定该项（整行高亮），再次点击 Radio 可取消选中；
3. **选择与下钻热区物理解耦**：
   - **左侧独立选择盲操区（40px / 44px）**：独立点击触发 `toggleRadio`（`e.stopPropagation()`），仅切换选中状态，绝不触发目录跳转；
   - **右侧行主体区域**：文件夹图标 + 目录名 + 时间 + 箭头，点击触发下钻进入（`load(d.path)`），桌面端额外支持双击（`onDoubleClick`）下钻进入；
   - 下钻进入新层级后自动复位 `selectedDir` 为 `null`，当前层级即为新目录本身；
4. **底部操作栏智能对账与 Enter 键快捷确认**：
   - **单选已选子文件夹时**：左侧展示 `已选: <文件夹名>`（金色高亮，支持 Tooltip 悬浮完整路径）；右侧主按钮展示 `选择 "<文件夹名>"`，点击直接交付选中项并关闭弹窗，**彻底免去点进文件夹的繁琐步骤**；
   - **未单选子项时（向下兼容）**：左侧展示 `当前: <当前所在路径>`，右侧主按钮展示 `选择此文件夹`（选择当前所在目录）；
   - 桌面端支持按键盘 `Enter` 键直接确认交付；
5. **大图标与详细信息双视图同构覆盖**：
   - **详细信息视图（details）**：左侧独立 Radio / Checkbox 盲操区；
   - **大图标视图（grid）**：卡片右上角独立 Radio / Checkbox 盲操圆钮，双端 100% 体验一致。

### 3.8 桌面端网格模式文件夹名称 descender 下伸部安全行高与防裁切收口（`FolderBrowserModal.tsx`，功能设计遗漏收口）
1. **问题与根因分析（契约 270 违规）**：
   - 用户附图反馈桌面端文件选择器大图标（网格）模式下，文件夹名称如 `agy-demo` 底部 `g` 与 `y` 下半身被切平，以及 `_musepi-backup-20260925` 等名称字母降部（descender：`g, y, p, q, j`）均遭齐平水平截断；
   - 根因：`FolderBrowserModal.tsx` 网格模式在文件夹名称容器上使用了 `line-clamp-2 break-all text-[12px] font-medium leading-tight text-ink`。在 12px 字体下，`leading-tight`（1.25x）行盒高度仅为 15px，而字体的实际墨迹垂直跨度（ascent + descent）达 17px。`line-clamp-2` 内部的 `-webkit-box` 与 `overflow: hidden` 贴紧 15px 盒底建立了硬性剪切矩形，导致字母尾部被物理裁切 1px~1.5px；
2. **安全行高与底部安全缓冲落地**：
   - 将 `leading-tight` 替换为安全行距 `leading-normal`（1.5x = 18px），并补齐 `pb-0.5`（2px 底部内边距缓冲）；
   - 容器可用高度提升至 20px（单行）/ 38px（双行），距离文字底边留出 3px 安全呼吸余量；
   - `g`、`y` 等下伸部笔画完整圆润舒展，同时与下方的修改时间日期行（`mt-1`）保持清晰自然的垂直留白与层次感。

### 3.9 「起始位置」设置与平台默认起点（`folderPickerStart`，双端同源，功能设计遗漏补齐 + 新增设置项）
1. **问题与根因分析（功能设计遗漏：起点只按 Windows 盘符心智规划）**：
   - Linux 实测（用户提请「linux 里新对话等选择文件夹时默认就是 ~ 路径，合理吧」→「改默认行为并加上对应的设置项」）：内置选择器首开恒走 `fsBrowse()` 无参 → `listRoots()`，posix 分支只返回一条 `/`，从「此电脑 → /」起步到主目录要点三次；原生对话框在 Electron 43+ 未传 `defaultPath` 时恒落「下载」目录（下载不存在才回落 home）。起点语义既无平台口径、也无用户选择面；
   - 既有 `folderPickerMode`（内置 / 原生双模，§3.3）只规划了「形态」，没有规划「起点」。
2. **平台默认与设置项**：
   - 新增 `AppSettings.folderPickerStart: 'home' | 'roots'`（`FolderPickerStart` 类型，`src/shared/types.ts`）；主进程 `migrate` 在缺字段 / 脏值时回填平台默认 —— Windows `'roots'`（沿用「此电脑」盘符列表，Explorer 惯例）/ Linux 与 macOS `'home'`（主目录 ~，GTK / VS Code 惯例）；
   - 设置 → 文件夹选择器新增「起始位置」分段（「主目录（~）」/「此电脑（根目录）」，中英双语齐备并登记设置搜索索引，`SettingsView.tsx`）。
3. **三面同源消费（同一真源）**：
   - 桌面内置选择器：首开缺省（`fsBrowse` 无参）→ 主进程 `listStart(settings.folderPickerStart)`（`fsBrowse.ts`）；`FolderBrowserModal` 首开不自行指定路径；
   - 原生对话框：`nativePickFallback()`（`ipc.ts`）—— 主目录设置显式传 `home`（绕开 Electron 43 起的「下载目录」默认），根层设置不传、交回系统默认；仅在本进程尚无「上次目录」记忆时生效（有记忆仍回填上次目录，dialogDir 行为不变）；
   - 手机端：`fs.browse` 缺省跟随桌面设置（`rpcHandler.ts`，浏览 Linux 主机落 ~、Windows 主机照旧盘符列表），手机端不设独立设置项。
4. **`path: ''` 哨兵（显式回根层）**：
   - 桌面与手机端「此电脑」按钮固定发 `path: ''`，显式回根层、**不随「起始位置」设置漂移**；缺省（`undefined` / `null`）才表示「按设置给起点」；桌面 `FolderBrowserModal` 的「此电脑」按钮补 `aria-label`。

### 3.10 桌面端弹窗尺寸放大与大图标网格列数自适应（`FolderBrowserModal.tsx`，呈现层规格回补）
1. **问题与判据（呈现层规格回补，非纯 bug）**：
   - 用户提「内置文件选择器弹窗再大一点」；
   - 桌面弹窗几何 `h-[600px] max-h-[85vh] w-[540px] max-w-[92vw]` 与写死的 `grid grid-cols-4` 都定型于「单栏列表 + 一屏几个盘符」阶段；此后多选购物车、详细信息 / 大图标双视图、四档排序、底部路径胶囊陆续叠加，同一块 540px 要同时容纳路径栏、排序菜单、4 列卡片与购物车抽屉，长目录名与时间列被压到贴边；网格列数写死后，窗口拉宽卡片不跟着变宽、缩窗也不降列。
2. **落地（只动几何，交互与数据流零改动）**：
   - 外框：`h-[740px] max-h-[88vh] w-[860px] max-w-[92vw]`（宽 +320 / 高 +140；`max-w-[92vw]` 视口上限保留，纵向自 `85vh` 放宽到 `88vh`，小窗口下仍居中不溢出）；
   - 大图标网格：`grid grid-cols-3 gap-2.5 p-1 sm:grid-cols-4 md:grid-cols-5`（窄窗 3 列保底、`sm` 4 列、`md` 起 5 列），单卡更宽、长目录名少折行；
   - 不变项：列表下钻、单选 Radio 交付（§3.7）、多选购物车、四档排序偏好（§3.5）、`path: ''` 回根层哨兵（§3.9）、Enter 快捷确认、`rounded-2xl` 外框与 `OverlaySurface` 遮罩层级全部原样；移动端 `FolderBrowser` 已是 `h-[88vh] w-full max-w-md` 固定高抽屉（契约 91），本次不动。
3. **回归锚点**：`src/renderer/src/components/FolderBrowserModal.test.tsx` 新增「弹窗采用放大后的桌面尺寸（860x740 + max-w-[92vw]/max-h-[88vh]）及响应式多列网格」，同时断言外框四段尺寸类与网格三档列数类。
---

## 4. 验证结果

1. **桌面端单测**：`src/renderer/src/components/FolderBrowserModal.test.tsx` 与 `test/folderBrowserDescender.test.ts`（测试覆盖单选模式、Radio 直接选定子文件夹交付、多选购物车、大图标网格模式 descender 安全行距与 `pb-0.5` 守卫及契约 203 可失败性自检，全部 PASS）；
2. **真实 Electron 引擎渲染探针**：`scripts/_descender-probe.cjs`（针对 `agy-demo`、`_musepi-backup-20260925`、`.codebuddy`、`.qoder`、`ws-a` 等真实词汇量测，`leading-tight` 确定性复现截断 `overflow: 1px`，修复后 `overflow: -3px` 100% 安全舒展，4x 放大截图肉眼像素级验证无裁切）；
3. **移动端单测**：`mobile/src/components/FolderBrowser.test.tsx`（9 项测试覆盖单选严格限制、Radio 直接选定子文件夹交付、2 列大卡片网格渲染、排序切换、状态持久化、高抽屉高度 `h-[88vh]` 断言、绝对定位 Popover 及遮罩收起，**9/9 PASS**）；
4. **全局类型检查**：移动端 `tsc --noEmit`、`npm --prefix mobile run build` 与主工程 `npm run typecheck`（Node + Web 双配置 + hooks-guard + check-reuse + ui-guard）全量零错误通过；
5. **研发契约沉淀**：在 `AGENTS.md` 沉淀第 91 条、第 92 条、第 149 条、第 63 条，并强化第 270 条契约「文本截断与行高下伸部（Descender）安全契约（强制）」，将多行 `line-clamp` 小字号场景明确纳管。
6. **「起始位置」专项验证（2026-10-11）**：`src/main/remote/fsBrowse.test.ts` 新增 `listStart` 落点用例（home 列主目录本身 / roots 与 `listRoots` 同构）、`src/main/config/settings.test.ts` 新增 `folderPickerStart` 平台默认与消毒 5 例、`src/renderer/src/components/FolderBrowserModal.test.tsx`（起始位置锚点用例与既有 7 例同档）与 `mobile/src/components/FolderBrowser.test.tsx` 各新增「首开缺省不指定路径 / 「此电脑」按钮发 `''` 哨兵」用例；契约 203 能红自检（按钮改回 `load()` / `listStart` 恒根层 ⇒ 对应用例准确变红，还原即绿）；`npm run typecheck` 全链（node / web / mobile + 各守卫）与 `scope:check` 通过；研发规范沉淀：`docs/agents/remote.md` 新增契约 410。
7. **弹窗放大专项验证（2026-11-28）**：`src/renderer/src/components/FolderBrowserModal.test.tsx` 新增尺寸与响应式列数断言（先改测试见红、再改组件转绿），与 `test/folderBrowserDescender.test.ts` 合计 **2 文件 6 例全绿**；同轮 `WorkspaceDialog` / `SessionWorkspaceDialog` / `ScheduledView.nested` / `NewSessionView` / `Sidebar.enginePickDshPreset` / `AirspaceMigration` / `layerContract` 等共 **9 文件 63 例全绿**，`npm run typecheck`（node / web / mobile / tests 四段，含全链静态守卫）exit 0，改动文件 `oxlint` 0/0。按契约 417 **未跑全量**；桌面真机观感**待用户实测**。
