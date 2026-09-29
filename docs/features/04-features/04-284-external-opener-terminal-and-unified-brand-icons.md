# 4.284 外部程序打开第四项「终端」与两处菜单图标统一为官方彩色品牌图标（Git Bash 更正为 Git for Windows 四色菱形 · 单一真源 openTargetIcons · 契约 259 品牌图标口径修订）

## 1. 用户诉求与设计根因

用户在使用「用外部程序打开」时提出三问（附两处菜单实拍截图）：

1. **「所有用外部打开的地方，增加第四项用 terminal 打开」** —— 文件预览菜单里已有 Terminal，但右侧 rail / 侧栏 ⋯ 菜单只有三项，同一功能两处工具面不一致；
2. **「图标应该都做成彩色的？统一图标」** —— 同一功能的两处菜单图标一彩一素，且单色线稿辨识度低；
3. **「gitbash 是这个红色图标吗」** —— 对当时使用的红色 Git 标提出质疑（实拍对比）。

### 根因剖析：功能设计遗漏（入口不一致 + 图标双真源 + 图标失真）

1. **两处外部打开菜单工具面漂移（入口漏规划）**：主进程 `fsService.openIn` 早已支持 `wt`（Windows Terminal，`wt -d <dir>`，命令缺失回退经典 PowerShell；文件路径先经 `asDirectory` 转父目录），但渲染层只有文件预览菜单（`FilePreview.OpenInMenu`）挂了 Terminal，会话右侧 rail / 侧栏 ⋯ 菜单（`OpenInRail`）漏配 —— 同一「用外部程序打开」在两条入口给出不同的工具集合。
2. **图标两套真源各写一遍**：`OpenInRail` 内联了一份彩色品牌图标（VS Code 蓝领结 / 资源管理器黄蓝文件夹 / 通用 Git 红标），而 `FilePreview.OpenInMenu` 用的是 lucide 单色线稿（`Code2` / `FolderOpen` / `FolderGit2` / `Monitor`）—— 同一功能两副面孔，改一处必漏另一处。
3. **Git Bash 图标失真（用错了官方图形）**：此前用的是通用 Git 项目的红色标（Simple Icons `git` 路径，`#F03C2E` / `#F05032`），而 Git Bash 随 Git for Windows 分发的官方图标实为**四色菱形**（红顶 / 蓝左 / 绿右 / 黄底四象限 + 白色分支字形镂空）。经从本机 `C:\\Program Files\\Git\\mingw64\\share\\git\\git-for-windows.ico` 逐帧解码（256px 帧逐像素测量）确认：菱形顶点 (12,0)/(24,12)/(12,24)/(0,12)，象限间沿两条对角线留**真实透明缝**（垂直宽约 0.86 视口单位，非抗锯齿假象），分支字形由主干（宽 1.5）+ 上/下/右三节点圆（r≈1.8）+ 左上斜线（宽≈1.46，左上端被菱形边自然裁断）构成。

**判据：功能设计遗漏收口** —— 入口集合漏规划一处、图标真源未收敛、图标选型错误，三项均属「设计时没规划到」。

---

## 2. 核心决策与落地方案

### ① 新增第四项 Terminal（`wt`）到 rail / 侧栏菜单

- `src/renderer/src/components/OpenInRail.tsx` 的目标清单补 `{ id: 'wt', labelKey: 'openInTerminal', icon: TerminalIcon }`；
- i18n（`src/renderer/src/i18n/domains/panels.ts`）新增 `openInTerminal`：中文「终端」/ 英文 "Terminal"；
- 主进程侧无需改动 —— `src/main/fs/fsService.ts` 的 `openIn('wt')` 分支早已就绪：先探测 `wt` 命令（`spawnDetached` 带 `shell:true`，命令缺失不会抛错，必须先探测），存在则 `wt -d "<dir>"`，缺失则退回 `start powershell -NoExit`；传入文件路径时先转父目录（`asDirectory`）。
- 可用性过滤口径：`explorer` 与 `wt` 属系统自带**不做安装探测**（恒显），`vscode` / `cursor` / `gitbash` 按 `openerAvailability` 过滤。

### ② 图标与目标清单收敛为单一真源（`src/renderer/src/components/openTargetIcons.tsx`，新建）

- 四个官方彩色品牌图标 + `OPEN_TARGETS` 清单 + `needsDetect` 判据全部下沉到该模块，`OpenInRail`（rail / 侧栏 ⋯ 菜单）与 `FilePreview.OpenInMenu`（文件预览菜单）共用同一份，杜绝再次漂移；
- `FilePreview.tsx` 随之删除本地 `OPEN_TARGETS` 与 lucide 图标 import，并去掉图标上的 `text-ink-softer`（品牌彩色图形不应被主题墨色覆盖）；
- 配色口径与 `fileBrandLogos` 同源：品牌图形一律用官方固定色，不随主题墨色变化。

### ③ Git Bash 图标更正为 Git for Windows 官方四色菱形（`GitBashIcon`）

- 几何按官方 256px 图标逐像素量得（换算到 24 视口）：四象限为以 (12,6)/(6,12)/(18,12)/(12,18) 为中心的 45° 旋转正方形，外顶点即菱形四顶点；色值取官方原图实测 `#FF8080` / `#80B3FF` / `#8DD35F` / `#FFE680`；
- 象限之间的透明缝与分支字形一律用 **`<mask>` 挖空**实现，**严禁叠白线**——白线在暗色皮肤上会变成突兀亮条、浅色皮肤下又与白底糊在一起；
- `useId()` 生成逐实例唯一 `mask` id（同一菜单内该图标会出现多次：多文件夹 × 多工具），避免后续实例引用到第一个 `<mask>` 的脏 DOM。

### ④ Windows Terminal 图标（`TerminalIcon`）

- 采用微软官方 `Terminal.svg`（48 视口，含渐变与投影滤镜）收敛到 24 视口**纯色版**：机身 `#3F3F3F`（官方 #333→#4D4D4D 渐变取中值）、三段式标题栏 `#CCCCCC` / `#999999` / `#666666`、浅色 `>_` 提示符；15–16px 渲染尺寸下滤镜不可见，纯色反而更锐利。

---

## 3. 研发规范沉淀

修订根目录 `AGENTS.md` 契约 259 的品牌图标口径：将「Git Bash 橙红菱形」更正为「**Git for Windows 四色菱形**（红顶/蓝左/绿右/黄底 + 白色分支镂空）」，并补充「外部打开图标与目标清单必须收敛到单一真源模块（`openTargetIcons`），两处菜单共用，严禁各写一份」。

---

## 4. 验证与测试

1. **单元测试（`src/renderer/src/components/OpenInRail.test.tsx`，5 例全绿）**：
   - 单目录模式：平铺四项（VS Code / 文件管理器 / Git Bash / 终端），断言不含 Antigravity，点击触发 `openIn('vscode', …)`；
   - **新增第四项 Terminal 点击用例**：`openIn('wt', …)` 精准调起并触发 `onPick`；
   - 多目录卡片模式：3 个项目 × 4 个工具共 12 个图标按钮，点击 Git Bash 按钮精准调起；
   - 可用性过滤：vscode/gitbash 均未探测到安装时，系统自带的 explorer 与 wt 保留（2 项目 × 2 = 4 个按钮）；
   - **彩色品牌图标回归断言（DOM 级）**：菜单内必须出现 `#007ACC`（VS Code 蓝领结）、`#FF8080` / `#80B3FF` / `#8DD35F` / `#FFE680`（Git for Windows 四象限）、`#3F3F3F`（Windows Terminal 机身），锁死「两处菜单图标各长一副样子」的回归。
2. **相邻回归**：`FilePreview.deleted.test.tsx`（7 例）与 `FileTree.contextMenu.test.tsx`（4 例）同跑无回归。
3. **离屏渲染实测（Electron offscreen，真实菜单组件）**：浅色 / 暗色两套皮肤下渲染单目录菜单与多目录卡片菜单，四图标均正确呈现（Git Bash 为四色菱形、暗色皮肤下镂空正确透出底色）。
4. **静态检查**：本任务改动文件隔离 typecheck 干净（`openTargetIcons.tsx` / `OpenInRail.tsx` / `OpenInRail.test.tsx`，含 preload 类型声明）。
