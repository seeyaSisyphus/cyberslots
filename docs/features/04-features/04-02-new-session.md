# 4.2 新会话页
- 引擎切换：Codex / opencode / Kimi Code / Oh My Pi（顺序跟随设置「引擎列表顺序」，见 §4.10；未安装项置灰不可选，默认选中排序首位引擎、不可用时自动切排序首个可用）
- **引擎切换滑动胶囊（2026-07-30）**：选中高亮背景不再逐按钮瞬移切换，改为容器内单个绝对定位胶囊层（useLayoutEffect 测量选中按钮 offsetLeft/offsetWidth，transition-all 300ms ease-out 平移 + 宽度渐变，pointer-events-none 不挡点击，availability 变化时重测对齐）；标签用隐形加粗占位（invisible font-medium 文本与正常文本同格叠放）预留粗体宽度，选中变粗时相邻按钮不再被挤动
- 引擎品牌图标（EngineIcon，全局复用）：codex=OpenAI 结、kimi=K 字标，单色跟随 currentColor 适配明暗主题；opencode=官方块状光标（粗边框空心竖长方形，边框约占宽 1/4，铺满视窗高对齐 codex/kimi 视觉体量），固定金属银纵向渐变（上亮→中暗→下回光，#cfd2d6→#9aa0a8→#8f959d→#b7bbc1）不随主题变色，渐变 ID 用 useId 按实例隔离避免多处渲染冲突
- 三张卡：Chat（无目录）/ Project（选单目录）/ Workspace（弹多目录工作区创建，建完直接开会话）
- **最近项目快速开会话（PROJECTS 九宫格，2026-08-12）**：模式卡下方新增 PROJECTS 区 —— 从**全量会话列表**推导所有已知项目目录（`useProjects()`，与侧栏 `groupSessions` 同源规则：`chatMode === 'work'`、排除 workspace 成员 / 赛马 `raceId` / sidechat，按 `updatedAt` 降序取最近项目），以**紧凑等宽四列网格胶囊**（`grid grid-cols-4`，每颗只显项目名 `truncate`、hover 金边提亮）展示；点击即在当前选中引擎下 `createSession({ cwd })` 快速开该项目新会话，完整路径作 title 悬停提示。整页 `justify-center` 居中展示；下方 WORKSPACES 区同块向下合并展示。
- **Projects 与 Workspaces 独立限高防顶出视口（2026-09-03，功能设计遗漏收口，方案 B）**：历史项目（Projects 九宫格）与工作区（Workspaces）条目增多时，原无界平铺会导致主内容高度溢出并将顶部引擎选择器与入口卡顶出视口（主容器 `overflow-clip` 无法滚动归位）。现采用方案 B 独立高度封顶与内部静默滚动：`PROJECTS_MAX_HEIGHT = 148px`（约 4 行 16 个项目，超出在 grid 内滚动）、`WORKSPACES_MAX_HEIGHT = 252px`（约 6 个工作区，超出在列表内滚动），两区独立保留标题，挂载 `scroll-quiet`（静默细滚动条）与 `overscroll-contain`（防止滚动穿透带动外层视口），确保无论历史条目多少，顶部引擎选择器与三张核心卡片始终锁定在视口可见区域。

> [← 返回总览](../index.md)
