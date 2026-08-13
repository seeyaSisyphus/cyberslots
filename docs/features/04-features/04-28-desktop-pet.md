# 4.28 桌面萌宠（Desktop Pet，2026-08-12）
- **定位与自包含架构**：主窗最小化或失焦（点窗口外空白、被外侧程序顶到后面）时桌面浮现透明无边框萌宠（100×96，播放 `resources/slotbot/` 的 f1~f4 帧动画）；页面/帧/preload 全在 `resources/slotbot/` 自包含（不经过渲染层构建，dev 直读仓库 resources，打包经 extraResources `slotbot → slotbot` 落 process.resourcesPath）；主进程 `src/main/pet/PetWindow.ts` 只做窗口生命周期 + minimize/blur ↔ restore/focus/show/closed 的 show/hide 联动 + pet:click 路由 + 拖动管理（`blur` 覆盖「点窗口外空白」与「被外侧程序顶到后面」两类失焦；主窗关闭时销毁萌宠窗）。
- **显示模式三态（`settings.pet: 'overlay' | 'desktop' | 'off'`，默认 overlay）**：overlay = `alwaysOnTop` 置顶可盖在其他程序上；desktop = 普通层级只出现在桌面、被打开的程序遮挡；off = 完全关闭（窗未建时 `show()` 直接返回不创建；已建的 `applyMode()` 即隐藏）。设置入口 = 设置→**桌面萌宠独立顶级分类**（PawPrint 图标，排在存储之后、关于之前；设置页分类体系见 §4.10）Segmented 三档，`commit` 落盘后主进程 `settingsSet` 钩子 `pet.applyMode()` 即时生效不重启。
- **点击恢复主窗**：pet.html 待机循环 idle→blink→idle→squash 呼吸回环；点击手势（移动未超阈值）→ 跳帧 f4 停旧 timer → 380ms 后 `petAPI.clicked()` → 主进程 `main.restore()`（minimized 时）+ show + focus 并隐藏自身；之后 `clicked=false` 复位待机循环，状态不残留（下次显示回归正常动画）。
- **拖动换位 + 位置持久化**（`pet:drag-start` / `pet:drag-end(moved)` 两通道）：
  - 按下：pet.html `dragStart()` + 指针捕获（拖出窗外不断）；主进程 `beginDrag` 量定抓取偏移（窗口左上角 + 当时光标首帧），`screen.getCursorScreenPoint()` 16ms 轮询 `setPosition` 跟随；
  - 移动：渲染层位移 >4px 才判为拖动（拖动/点击二选一互斥，拖动不触发点击）；
  - 松手 `moved=true`：停轮询 → **吸附回所在显示器可见工作区**（`getDisplayNearestPoint` + 贴边余量 `DRAG_EDGE_MARGIN=8` 防整窗拖丢找不回）→ `settings.set({ petPos })` 落盘 → 日志 `pet dragged {x,y}`；
  - 松手 `moved=false`（纯点击）：只停轮询，**不吸附不落盘**（避免每次点击写一次文件）；
  - 窗口创建时：有 `petPos` 用之（再 clamp 一次防配置手改到屏外），否则默认右下角（主屏工作区 − 尺寸 − 24 留边）。
- **窗口/交互细节**：`frame:false / transparent / resizable:false / minimizable:false / skipTaskbar:true / hasShadow:false`，`showInactive()` 显示不抢焦点；hover 萌宠触发独立 CSS `pet-wiggle` keyframes（translateY+scale+rotate 三拍），transform 独立于 JS 切帧互不干扰；帧图 `width/height:100%` + 内缩 padding（8px 7px 5px 7px）留透明边距——hover 跳起/放大时头脚不被窗口裁切（修复历史「跳起头被截」「整体透明」两 bug）；IPC 通道在 PetWindow 内 `e.sender !== this.win?.webContents` 直接丢弃（防主渲染进程误触发）。
- 实现：`src/main/pet/PetWindow.ts`（窗口生命周期+模式+拖动）/ `resources/slotbot/pet.html`（帧动画+wiggle+手势阈值）/ `resources/slotbot/pet-preload.cjs`（contextBridge `petAPI.clicked/dragStart/dragEnd(moved)`）/ `src/main/index.ts`（app ready `new PetWindow(() => mainWindow, settings)`，createWindow 内 `pet.watch(mainWindow)`）/ `src/main/ipc.ts`（registerIpc 注入 pet + settingsSet → `pet.applyMode()`）/ `src/shared/types.ts`（`PetMode` + `AppSettings.pet`/`petPos?`）/ `src/main/config/settings.ts`（`DEFAULTS.pet='overlay'` + migrate 校验 + `sanitizePetPos` 有限数字对，非法回退 undefined 走默认右下角）/ `src/shared/ipc.ts`（petClick/petDragStart/petDragEnd 三通道）/ `src/renderer/src/components/SettingsView.tsx`（PetSection，独立顶级分类 `tool-pet`——位于存储之后、关于之前，PawPrint）/ i18n（zh+en：子页 `petSection/petModeHint/petOverlay/petDesktop/petOff` + 工具项 `settingsToolPet/settingsToolPetHint`）。

> [← 返回总览](../index.md)
