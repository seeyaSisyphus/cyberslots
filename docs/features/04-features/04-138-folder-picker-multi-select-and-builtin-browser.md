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
   - 选中态呈现香槟金实心圆底（`border-accent bg-accent text-bg`）与加粗白色对勾（`<Check size={11} strokeWidth={3} />`），整行泛出 `bg-accent/10` 底衬；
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

---

## 4. 验证结果

1. **桌面端单测**：新增 `src/renderer/src/components/FolderBrowserModal.test.tsx`（4 项测试覆盖单选、多选购物车、抽屉管理与加载平滑不卸载，**4/4 PASS**）；
2. **移动端单测**：新增 `mobile/src/components/FolderBrowser.test.tsx`（5 项测试覆盖列表渲染、圆点勾选、跨层级保留、无滚动条与防闪烁平滑过渡，**5/5 PASS**）；
3. **跨端联合测试**：双端目录选择器 9 项单测 **100% PASS**；
4. **全局类型检查**：`npm run typecheck`（Node + Web 双配置 + hooks-guard 206 个文件）零错误通过；
5. **生产打包构建**：桌面端 `npm run build` 与移动端 `npm run build:mobile` 双端生产构建顺利通过。
