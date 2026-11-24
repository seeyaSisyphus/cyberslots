# 4.28 桌面萌宠（Desktop Pet，2026-08-12）
- **萌宠接入宿主赛马活跃态（2026-11-25，功能设计遗漏收口，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · 契约 684）**：
  - **判据**：萌宠此前只按会话本体 + 后台任务分桶（`boardSessionLane` + `isBackgroundRunning`），单跑一场赛马时宿主 `status` 仍是 `idle`，萌宠误显空闲、悬浮气泡也列不出该任务，与首页 / 侧栏 / 总控台的赛马可见性不一致。
  - **① 注入只读赛马投影（`src/main/pet/PetWindow.ts` / `src/main/index.ts`）** —— 新增 `bindRaces(race, domainBus)`：只读 `RaceManager.viewModels({ includeBodies: false })`（不另读 `RaceGroup` 阶段）、`race.updated` 事件触发 `syncStatus()`；`destroy` 成对解绑 `offRaceUpdated`，重复绑定先退旧 listener。`index.ts` 在 `new PetWindow(...)` 后装配。
  - **② 统一裁决取任务种类** —— `boardActivityRows()` 把每个看板会话裁决成 `{ session, lane, activity, hostRace }`，`boardTaskKind()` 优先级 `awaiting > error > working`：赛马待决策 → `awaiting`（气泡「等待你的审批」）、赛马在跑（含 AI 初审）→ `working`、被打断 → `error`（文案「任务已被手动打断」）；心境仲裁复用既有 `tempMoodTimer` / `lastMood` 去重，临时庆祝 / 报错心境不被打断。
  - **③ 控制面边界** —— 后台任务与赛马只影响展示分桶，不把宿主当成「可取消回合」；总控台普通泳道仍显式不叠加赛马（见 §4.18）。
  - **验证** —— 新建 `src/main/pet/PetWindow.race.test.ts`（7 例：只读赛马投影构造、仅赛马宿主的任务采集 / 文案 / 心境、`race.updated` 退订）全绿；定向与 `rpcHandler.sessionLifecycle.test.ts` 合计 **2 文件 20 例全绿**（收尾复核）。真机气泡观感**待用户实测**。
- **定位与自包含架构**：主窗最小化或失焦（点窗口外空白、被外侧程序顶到后面）时桌面浮现透明无边框萌宠（100×96，静态素体 `f1.png` + 七态矢量面屏，见 §4.28.7）；页面/帧/preload 全在 `resources/slotbot/` 自包含（不经过渲染层构建，dev 直读仓库 resources，打包经 extraResources `slotbot → slotbot` 落 process.resourcesPath）；主进程 `src/main/pet/PetWindow.ts` 只做窗口生命周期 + minimize/blur ↔ restore/focus/show/closed 的 show/hide 联动 + pet:click 路由 + 拖动管理（`blur` 覆盖「点窗口外空白」与「被外侧程序顶到后面」两类失焦；主窗关闭时销毁萌宠窗）。
- **显示模式三态（`settings.pet: 'overlay' | 'desktop' | 'off'`，默认 overlay）**：overlay = `alwaysOnTop` 置顶可盖在其他程序上；desktop = 普通层级只出现在桌面、被打开的程序遮挡；off = 完全关闭（窗未建时 `show()` 直接返回不创建；已建的 `applyMode()` 即隐藏）。设置入口 = 设置→**桌面萌宠独立顶级分类**（PawPrint 图标，排在存储之后、关于之前；设置页分类体系见 §4.10）Segmented 三档，`commit` 落盘后主进程 `settingsSet` 钩子 `pet.applyMode()` 即时生效不重启。
- **点击恢复主窗**：点击手势（移动未超阈值）→ 拉杆下拉 + 面屏保持当前心境 → 立即 `petAPI.clicked()` → 主进程 `main.restore()`（minimized 时）+ show + focus 并隐藏自身；状态不残留（下次显示回归正常动效）。
- **拖动换位 + 位置持久化**（`pet:drag-start` / `pet:drag-end(moved)` 两通道）：
  - 按下：pet.html `dragStart()` + 指针捕获（拖出窗外不断）；主进程 `beginDrag` 量定抓取偏移（窗口左上角 + 当时光标首帧），`screen.getCursorScreenPoint()` 16ms 轮询 `setPosition` 跟随；
  - 移动：渲染层位移 >3px 才判为拖动（拖动/点击二选一互斥，拖动不触发点击）；
  - 松手 `moved=true`：停轮询 → **吸附回所在显示器可见工作区**（`getDisplayNearestPoint` + 贴边余量 `DRAG_EDGE_MARGIN=8` 防整窗拖丢找不回）→ `settings.set({ petPos })` 落盘 → 日志 `pet dragged {x,y}`；
  - 松手 `moved=false`（纯点击）：只停轮询，**不吸附不落盘**（避免每次点击写一次文件）；
  - 窗口创建时：有 `petPos` 用之（再 clamp 一次防配置手改到屏外），否则默认右下角（主屏工作区 − 尺寸 − 24 留边）。
- **窗口/交互细节**：`frame:false / transparent / resizable:false / minimizable:false / skipTaskbar:true / hasShadow:false`，`showInactive()` 显示不抢焦点；hover 萌宠改为一次性拉霸仪式（拉杆压下回弹 + 机身蓄力轻跳 + 面屏提亮 + 投币口弹金星，见 §4.28.8；旧 `pet-wiggle` 已随 §4.28.7 素体重构移除）；素体图 `width/height:100%` 与独立拉杆图层同坐标系等比铺满，窗口内留透明边距——hover / 跳跃时头脚不被窗口裁切（修复历史「跳起头被截」「整体透明」两 bug）；IPC 通道在 PetWindow 内 `e.sender !== this.win?.webContents` 直接丢弃（防主渲染进程误触发）。
- 实现：`src/main/pet/PetWindow.ts`（窗口生命周期+模式+拖动）/ `resources/slotbot/pet.html`（七态矢量面屏 + 素体动效 + 手势阈值）/ `resources/slotbot/pet-preload.cjs`（contextBridge `petAPI.clicked/dragStart/dragEnd(moved)`）/ `src/main/index.ts`（app ready `new PetWindow(() => mainWindow, settings)`，createWindow 内 `pet.watch(mainWindow)`）/ `src/main/ipc.ts`（registerIpc 注入 pet + settingsSet → `pet.applyMode()`）/ `src/shared/types.ts`（`PetMode` + `AppSettings.pet`/`petPos?`）/ `src/main/config/settings.ts`（`DEFAULTS.pet='overlay'` + migrate 校验 + `sanitizePetPos` 有限数字对，非法回退 undefined 走默认右下角）/ `src/shared/ipc.ts`（petClick/petDragStart/petDragEnd 三通道）/ `src/renderer/src/components/SettingsView.tsx`（PetSection，独立顶级分类 `tool-pet`——位于存储之后、关于之前，PawPrint）/ i18n（zh+en：子页 `petSection/petModeHint/petOverlay/petDesktop/petOff` + 工具项 `settingsToolPet/settingsToolPetHint`）。

### 4.28.1 运行态实时输出流式看板、多任务抽屉与硬切全链路动效重构（2026-09-12 追加）
- **运行态最新输出流式呈现（替代写死文案）**：
  - 此前执行中气泡固定硬编码「AI 思考与工具调度中，点击查看…」，无法反映任务真实动态；
  - 在主进程 `SessionManager` 中新增 `liveSnippets` 实时输出台账与 `onLiveActivity` 订阅广播总线；
  - **文本流**（`text.delta`）：自动过滤 markdown 代码围栏与格式标记，提取当前最新生成的一行有效文本摘要（最多 60 字符）；
  - **工具调度**（`tool.upsert`）：动态捕获当前正在执行的工具名称与参数，呈现直观中文动态（如 `执行命令: npm test`、`读取文件: index.ts`、`正在操作浏览器…` 等）；
  - **思考过程**（`thinking.delta`）：未产出正文时显示精炼思考片段（`思考中: …`）；
  - **启动与回退**：若会话刚启动或尚未收到 delta，自动回退提取最近一条已落盘的 assistant 文本，彻底消除生硬空白与写死文案；
  - **无闪烁打字机式实时跟随**：当鼠标悬停在萌宠或气泡上时，通过 `pet:bubble-update-body` 通道进行行内原位更新，文本伴随 AI 推流像打字机一样实时跳动。
- **气泡样式收口与指示微箭头边缘对准几何算法**：
  - **去除悬浮金边与发光**：修改 `bubble.html` 中 `#card:hover` 样式，移除原有的 `border-color: rgba(245, 208, 111, 0.55)` 与外发光，悬停时维持内敛自然的黑曜石深色微阴影；
  - **移除右侧 ✕ 关闭按钮**：清理 `#close-btn` DOM 与事件，气泡右侧内边距扩展至 14px，整卡点击直达会话，为标题和最新输出释放更多横向排版空间；
  - **无死角小箭头对准算法**：此前箭头固定在 `50%`，当机器人靠屏幕边缘时气泡受工作区安全余量限制无法外移导致错位；现由 `PetBubbleWindow.calculatePosition` 计算萌宠中心相对气泡左侧的真实像素偏移，结合 `[33, BUBBLE_W - 33]` 安全圆角约束计算 `arrowOffset` 下发，无论机器人在任何贴边位置，小箭头始终精准指向机器人头顶正中。
- **多任务并发治理（方案 C：多任务微抽屉展开交互）**：
  - **紧迫度仲裁矩阵**：`awaiting (待审批确认, 0)` > `error (报错中断, 1)` > `working (流式运行中, 2)`，默认折叠卡片直接呈现最紧急任务；
  - **多任务微胶囊（Drawer Trigger）**：活跃任务数量 $\ge 2$ 时，卡片右侧自动浮现柔和呼吸的微型金色胶囊按钮（如 `3 任务 ▾`），单任务时静默隐藏；
  - **自适应向上锚定展开**：点击胶囊时气泡向上自适应拉高（底部小箭头坐标固定紧扣机器人头顶），列表项每行错峰 35ms 瀑布式级联滑入，支持独立点击任意任务唤醒并直达该会话。
- **机械拉杆物理图层分离与真 3D 透视拉霸动效**：
  - **无损分离**：原画中拉杆与机身焊死在一张图中，通过精细双区域几何包络（$y \le 150$ 设为 $x \ge 805$ 保留 $100\times 99$ 完整金球，$150 < y \le 465$ 设为 $x \ge 835$ 保留连杆）分离为 `resources/slotbot/lever.png`，底图对等擦除，彻底根除切平截面与重影；
  - **真 3D 老虎机透视下压动效**：机械顺时针微倾（$+9^\circ \sim +10^\circ$）+ 纵向透视缩短（`scaleY(0.85)`）+ 下沉（`translateY(4px)`），金球最大 X 坐标严格控制在 95px（留有 5px 安全留白，绝不触碰 100px 边界）；回弹超调限制在 $-3.5^\circ \sim -4^\circ$（在视口腹地安全微晃），彻底消除了拉杆被视口边界裁切的视觉硬伤；
  - **面屏三星芒错峰闪烁（BrandSpinner）**：运行态面屏呈现三颗四角 AI 星芒（✦✦✦），1.2s 周期错峰脉冲旋转发光（0s, 0.4s, 0.8s），生动呼应老虎机开奖律动。
- **全链路硬切消除与进离场动画**：
  - **机器人入场（Spawn Pop-in）**：`pet-spawn`（280ms 果冻冒泡弹入，`translateY(18px) scale(0.65, 1.35) -> scale(1)`）+ 地面物理阴影同步放大；
  - **机器人离场（Dive-out）**：`pet-dive-out`（200ms 潜入收拢钻回桌面）+ 200ms 延迟 hide 状态机，消除失焦/点击时的瞬间蒸发；
  - **气泡双向弹性入场与全场景收束**：`bubble-in-down` / `bubble-in-up` 定向弹出 + 全量收起场景（超时、鼠标离开、窗口失焦、点击切会话）统一接入 160ms `bubble-out` 柔和渐隐收束状态机。

### 4.28.2 悬浮伴随气泡无焦展现修复、静默预载与活跃任务生命周期收口（2026-09-17 追加）
- **伴随气泡无焦展现（showInactive）恢复与根因排查**：
  - **根因分析**：伴随气泡小窗（`PetBubbleWindow`）在创建时配置了 `show: false` 初始隐藏属性。此前在重构气泡位置算法（`calculatePosition`）与箭头边缘吸附偏移期间，`showBubble()` 方法中遗漏了对原生窗口显式可见状态的判断与展现调用；
  - **问题现象**：主进程虽能正确接收到萌宠的 `pet:hover` 事件，也能从 `SessionManager` 中收集到待审批/报错/执行中的任务数据并通过 `IPC.petBubbleShow` 发送给气泡渲染层，但气泡窗口自身在操作系统桌面始终未被拉起展示（处于 hidden 状态），用户鼠标悬停在萌宠上完全看不到任何气泡和多任务抽屉；
  - **显式无焦展现（showInactive）**：在 `showBubble()` 完成 bounds 设置与 IPC 载荷派发后，恢复显式调用 `if (!this.win.isVisible()) { this.win.showInactive(); }`，确保窗口即时无焦浮现且绝不抢占当前前台应用程序的光标焦点。
- **静默预载（warmup）与 did-finish-load 补发机制**：
  - **首次悬浮冷启动消除**：由于气泡窗口为按需加载独立的 `resources/slotbot/bubble.html` 本地页面，初次 hover 时同步执行 `new BrowserWindow` 与 `loadFile` 会存在短暂的页面解析白屏或 IPC 消息滞后；
  - **启动静默预热**：在 `PetBubbleWindow` 增加 `warmup()` 接口，在萌宠露出头顶（`PetWindow.show()`）时立即触发后台静默预载，提前完成 DOM 解析与静态资源加载；
  - **加载完成补推守护**：在 `create()` 内部加挂 `webContents.on('did-finish-load')` 监听，若页面异步加载完成时主进程已处于 `currentPayload` 展示窗口期，立即将最新任务数据补发至页面，彻底消除异步加载过程中的 IPC 消息丢失。
- **多任务抽屉活跃任务采集完备化（getActiveTasks）**：
  - **排除已归档会话**：遍历 `this.sessions.list()` 时，优先对 `s.archivedAt` 进行守卫过滤，已归档的历史异常或会话绝不作为活跃任务进入萌宠任务抽屉；
  - **纳并在途派发任务（isDispatching）**：将会话状态不仅匹配 `running` 与 `starting`，同步纳入 `this.sessions.isDispatching(s.id)` 判定（涵盖定时任务、赛马重放与远程派发在途窗口），提取 `getLiveSnippet` 输出摘要作为执行中任务，使萌宠多任务抽屉与全局运行态势完全同源。
- **自动化测试覆盖与验证**：
  - 针对 `PetLiveAndBubble.test.ts` 补充专项测试套件，覆盖：
    1. `showBubble` 触发时气泡窗口必须调用 `showInactive()` 无焦展现；
    2. 多任务场景下 `tasks` 数组正确派发至 `IPC.petBubbleShow`；
    3. `warmup()` 静默预载正常创建并加载 `bubble.html`；
  - 11 项萌宠动效与气泡测试全部通过，全量 342 个测试套件 2788 项用例 100% 绿灯。


### 4.28.3 桌面萌宠独立拉杆图层 CSS 作用域闭合与微章样式收口（2026-09-17 追加）
- **问题现象与排查**：
  - 桌面萌宠在待机（idle）状态下，角色左侧常驻悬浮一个未受任何样式修饰的纯黑文字问号 `?`；
  - 切换到运行中（running）或等待操作（awaiting）状态时，面屏 LED 动态表情（如运行态星芒脉冲、扫描线）、头顶光环（`#halo`）等状态动效无法正常呈现。
- **根因分析**：
  - `resources/slotbot/pet.html` 在此前引入机械拉杆图层（`#lever`）时，第 148 行样式块结尾遗漏了闭合花括号 `}`；
  - 由于 Chromium 现代内核原生支持 CSS Nesting（CSS 嵌套语法），样式表中紧随其后的近 400 行样式规则全被解析为 `#lever` 的内部后代选择器；
  - 位于其后的 `<div id="awaiting-badge">?</div>`（等待操作呼吸微章）完全丢失了 `opacity: 0`、`position: absolute` 及琥珀色底色样式，退化为常规文档流元素，直接以纯黑系统默认字号渲染在 `#stage` 弹性容器内；面屏表情与光环样式亦因选择器无法命中而失效。
- **闭合作用域与状态对齐**：
  - 补全 `#lever` 样式规则闭合 `}`，使 CSS 树深度正确复位；
  - 待机状态下 `#awaiting-badge` 恢复 `opacity: 0` 隐身，仅在会话真正进入 `awaiting`（待审批/待操作）状态时以琥珀色微章正常浮现脉冲；
  - 面屏表情、雷达脑电波与黑金光环样式全链路恢复正常。
- **自动化测试与验证**：
  - 通过无头 Chromium 测量计算样式：待机状态下 `#awaiting-badge` 保持 `opacity: 0`、`display: flex`；`setMood('awaiting')` 后徽标以 `opacity: 1` 正常展现并伴随缩放脉冲，面屏表情切换为大眼期待；`setMood('running')` 后头顶光环 `#halo` 与扫描线正常点亮；
  - `npm run typecheck`（Node + Web 双配置）与 `hooks-guard` 零错误通过。


### 4.28.4 桌面萌宠任务态势与总控台同源对齐及伴随气泡动态度量（2026-09-18 追加）
- **问题现象与排查**：
  - 用户反馈伴随气泡多任务抽屉展开时，任务卡下边与弹框下边缘紧贴甚至贴死边框，视觉局促不协调；
  - 任务列表首位残留了早已在宿主界面清理/结束的历史赛马角色会话报错中断信息，与总控台看板呈现的活跃态势严重脱节。
- **根因分析**：
  - **数据源不一致**：`PetWindow.ts` 的 `getActiveTasks()` 仅过滤了 `s.archivedAt`，未接入全应用通用的内部会话过滤与去重规范，遗漏了赛马内部角色（`raceId`）、临时分支（`sidechat`）以及切引擎接管的祖先会话（`chained`），且未排除无投递在途的纯冷启动（`starting`）；
  - **高度猜测失真**：`PetBubbleWindow.ts` 使用硬编码公式 `30 + visibleCount * 44 + 24` 预估窗口展开高度，无法自适应不同字号与多行换行渲染，且 `#card.card-expanded` 底部内边距仅 8px，导致在 2~3 项时卡片被生硬裁切紧贴。
- **实现细节与闭环**：
  - 抽取 `@shared/boardSessions` 纯逻辑模块，统合 `selectBoardSessions`（过滤归档/赛马角色/临时分支并折叠祖先）与 `boardSessionLane`（泳道状态分类），总控台与萌宠 100% 同源对齐；
  - `#card.card-expanded` 统一设置 `padding: 10px;`（上下左右对称 10px），`.task-row` 设置 `flex-shrink: 0;`；
  - 前端展开时通过真实测量卡片渲染高度 `card.offsetHeight + 16` 上报主进程动态调整原生窗口 bounds，并在 80px 基础高度与 320px 封顶之间平滑夹紧；收起时原子恢复 80px；
  - 实测卡片相对列表的左、右、底三侧留白绝对恒定为 11px（残差 0px），卡片底距窗口外边缘恒定 8px，彻底消除贴底和挤压变形。详见 [04-249-desktop-pet-board-sessions-parity-and-bubble-adaptive-sizing.md](04-249-desktop-pet-board-sessions-parity-and-bubble-adaptive-sizing.md)。

### 4.28.5 桌面萌宠报错态高频抽搐消除、有界报警震颤与缓慢不安微晃（2026-09-28 追加）
- **问题现象与排查**：
  - 用户实机反馈会话报错或被手动打断时，伴随萌宠机器人（SlotBot）「一直快速抖动不停，像抽风了」；
  - 根因为 `resources/slotbot/pet.html` 中 `#stage.mood-error #body` 配置了 `pet-error-shiver 0.35s infinite`（$\approx 2.86\text{ Hz}$，$\pm 2\text{px} / \pm 3^\circ$ 无休止剧烈抖动）；而报错/中断在底层是**持续态**（只要该会话还挂在看板上，主进程 `PetWindow.syncStatus()` 就会持续判定为 `mood = 'error'`），导致整窗以近 3Hz 永远无限高频抽搐。
- **实现细节与闭环**：
  - **动效通道解耦**：将持续态与即时报警分流，持续态改为 `pet-error-sway 2.4s ease-in-out infinite`（$\pm 1.3\text{px} / \pm 1.3^\circ$ 慢速不安摇摆，达到 $\ge 0.8\text{s}$ 持续动效地板）；进入报错瞬态由 `.error-alarm` 触发 `pet-error-alarm 0.9s 1` 有界报警震颤，阻尼衰减播完即停；
  - **JS 状态机守卫**：`setMood()` 在进入 error 时通过 `void stage.offsetWidth` 强制重排起播并在 900ms 后精准摘除；同值短路拦截防止持续信号反复重播；
  - **真机探针与静态守卫**：`scripts/pet-error-anim-probe.cjs` 实测 2.4s 窗内横向穿越从修复前的 27 次骤降至 1 次，`src/main/pet/petPageAnimation.test.ts` 7 项断言与 6 条反例自检全绿。详见 [04-279-desktop-pet-error-shake-bounded-and-sustained-sway.md](04-279-desktop-pet-error-shake-bounded-and-sustained-sway.md)。
### 4.28.6 桌面萌宠/伴随气泡「不占任务栏/Dock」三平台补齐与失焦通知浮窗同源（2026-10-16 追加）
- **问题现象**：用户报「程序的弹出机器人可以不占用系统的一个状态栏 tab 或者 docker 里的一项吗，就主程序一个就好了」（Linux/XFCE 下萌宠窗与主窗在任务栏/Dock 并列各占一项）；随后追加「windows/mac 里机器人也不要占用状态栏」。
- **根因（功能设计遗漏：浮窗「不占任务栏」只按「一个 `skipTaskbar` 开关通吃三平台」规划，未按各平台真实机制分档）**：三处浮窗（萌宠 / 伴随气泡 / 失焦通知浮窗）此前只写 `skipTaskbar: true` 一个开关，而它在三平台都不成立 ——
  - **Linux 是 no-op**（官方标注 `@platform darwin,win32`）：真机实测萌宠窗 `_NET_WM_STATE` 既无 `SKIP_TASKBAR` 也无 `SKIP_PAGER`、libwnck `is_skip_tasklist()=False`；
  - **Windows 走 `ITaskbarList::DeleteTab`**（Electron 44.5.1 `native_window_views.cc` 源码核实）：对「创建即隐藏、之后反复 `showInactive()`/`hide()`」的浮窗不持久 —— 任务栏按钮会随窗口再次显示回来（萌宠正是该模式）；
  - **macOS 是空实现**（`native_window_mac.mm` 的 `SetSkipTaskbar` 无实现体），`type` 也只认 desktop/textured/panel。
- **改法（`src/main/windowHints.ts` 单一真源 + 三处创建点接线）**：
  - 新增 `nonTaskbarWindowOptions(platform?)`：**Linux/Windows** 返回 `{ skipTaskbar: true, type: 'toolbar' }`（Linux：GTK 下发 `_NET_WM_WINDOW_TYPE_TOOLBAR`，WM 据此补 `SKIP_TASKBAR + SKIP_PAGER`；Windows：置 `WS_EX_TOOLWINDOW` 窗口样式，壳层每次显示重新判定，任务栏与 Alt+Tab 均不再出现）；**macOS** 返回 `{ skipTaskbar: true, hiddenInMissionControl: true }`（`NSWindowCollectionBehaviorTransient`；Dock 本就按 App 单图标、逐窗不产生 Dock 项，逐窗可排除的只剩 Mission Control）；
  - `PetWindow.create()`、`PetBubbleWindow.create()`、`NotifyPopupWindow.create()` 三处 `skipTaskbar: true` 全部改走 `...nonTaskbarWindowOptions()`；内置浏览器「弹出到独立窗口」是用户显式弹出的正式窗口，任务栏条目属其应有行为，未动。
- **验证与待实测**：
  - **Linux 真机 A/B（同机同会话）**：改前萌宠窗 `skip_tasklist=False`（复现问题）→ 改后 `type=TOOLBAR`、`state=SKIP_PAGER,SKIP_TASKBAR,ABOVE`、libwnck `skip_tasklist=True`，两个主窗仍 `False`；点击唤回主窗 / 悬停出气泡 / 点击气泡唤回 / 点击通知浮窗关闭并聚焦 / 透明渲染 / `setPosition` 拖动 / `showInactive()` 无焦展现全链路实测正常；气泡与通知浮窗同判据通过（通知浮窗以损坏 `settings.json` 触发启动期 error 通知实测）；
  - **单测与守卫**：`src/main/windowHints.test.ts` 覆盖三平台口径 + 三处创建点静态接线守卫（必须出现 `...nonTaskbarWindowOptions()` 且不得残留裸 `skipTaskbar:`），**契约 203 能红自检**（win32 去 `type` / darwin 去 `hiddenInMissionControl` / 任一处删 spread ⇒ 对应用例精准转红，恢复转绿）；`npm run typecheck` 与 `npm run build` 通过；
  - **待用户实测（Windows/macOS 本机跑不了，不谎报）**：Windows 重打包 → 最小化主窗弹出萌宠 → 任务栏只剩「赛博老虎机」，且**反复最小化/恢复 3~5 次**（旧 `DeleteTab` 失效路径）按钮不回来；macOS → Dock 仍只一个 App 图标、Mission Control 中不再出现萌宠/气泡/通知卡片。口径沉淀为契约 414。

- **后台任务在跑的会话按「运行中」进伴随气泡任务列表（2026-10-29 追加，功能设计遗漏收口，详见 [04-339-dual-end-background-running-lane-and-orbit-parity.md](04-339-dual-end-background-running-lane-and-orbit-parity.md) 与 [00-changelog.md](../00-changelog.md) / [index.md](../index.md) 同日条目）**：萌宠此前虽已复用 `boardSessionLane` 与总控台同源，但泳道判据仍未读后台计数 —— 回合已收尾、引擎侧后台任务仍在跑的会话既不进「运行中」任务、也不进「已完成」（`boardSessionLane` 返回 `null`），伴随气泡对这类会话完全失明。现 `getActiveTasks()` 与 `syncStatus()` 均把 `sessions.remoteBackgroundCounts(sessionId)` 经同源判据 `isBackgroundRunning` 传入 `boardSessionLane`，后台在跑的会话按「运行中」进任务列表、心境不再误判为完成。

### 4.28.7 Refined Chibi 2.0 素体与七态矢量面屏、悬停多任务直展与气泡主题同步（2026-11-15 追加）
- **背景**：用户拍板形象方向 A（Refined Chibi 2.0），并在多任务气泡交互的两个候选中选择「1 可以，2 都展开」（悬停且 ≥2 个活跃任务时直接展开列表）；随后附实机截图反馈三处问题 ——「活跃任务 3 · 3 运行」重复表述、收起按钮右侧箭头未垂直居中、显示「收起 ⌃ / 共 N 项 ▾」的合并态多余。
- **判定**：旧版萌宠依靠 `f1~f4` 四帧位图轮播 + 烘焙在面屏位图里的固定表情，面屏无法随会话心境变化，属**视觉重构**；气泡悬停路径只规划了单卡摘要，≥2 个活跃任务必须再点胶囊才能展开，摘要函数也未定义「全体同一状态」的展示口径，属**功能设计遗漏补齐 / 收口**；「收起 / 共 N 项」切换态与右上角 `×` 职责重叠，属**视觉设计收口**。
- **① 素体重制与素材精简（`resources/slotbot/f1.png` / `lever.png`）** —— 按方向 A 概念图重出无字素屏底图并规范化到 300×288（100×96 窗口的 3x）：面屏保持纯哑光深黑玻璃，移除烘焙死星/笑脸、右下角多余圆钮/螺孔、脚底灰色地面残影与左肩裁切平边，四周保留呼吸留白防旋转/跳跃裁切；右拉杆独立为 `lever.png`，`transform-origin` 精准对齐香槟金球铰 `83.27% 56.42%`；删除 `f2.png / f3.png / f4.png`，五张位图约 3.2MB 精简为 `f1.png` + `lever.png` 约 67KB。
- **② 七态矢量面屏与心境联动（`resources/slotbot/pet.html`）** —— 面屏严格贴合素体 `26.27% / 25.51%`、`39.79% × 25.67%`，内置七组 SVG 表情：`idle`（香槟金双菱眼 + 4.8s 眨眼/微笑）、`running`（三星错峰脉冲 + 扫描线）、`analyzing`（翡翠青三点律动）、`awaiting`（琥珀问号徽章 + 外环雷达呼吸）、`completed`（`^ ▽ ^` 欢呼笑眼 + 拉杆回拉 0.68s + 投币口金星粒子爆发）、`error`（红叉警示眼 + 0.9s 一次性报警震颤后转 2.4s 慢摆）、`dragging`（`O O` 惊讶大眼 + `requestAnimationFrame` 阻尼惯性倾角回正）；顶部 `#beacon-led` 皇冠指示灯光晕替代旧 `#smoke-puff`，按心境换色/呼吸。`setMood()` 做同值短路，报错报警仍由 `petPageAnimation.test.ts` 的 R1–R5 守卫（持续动效地板 ≥0.8s、2.4s 窗口横向穿越 ≤4、CSS 与 JS 报警时长成对）。
- **③ 悬停多任务直展（`src/main/pet/PetWindow.ts` / `PetBubbleWindow.ts` / `bubble.html`）** —— 悬停触发态且活跃任务 >1 时置 `autoExpand: true`；主进程 `showBubble` 先按任务条数预估展开高度并重算坐标与箭头（消除首帧 80px → 展开高度的闪跳），页面渲染后再以 `card.offsetHeight + 16` 上报真实高度，在 `[80, 320]` 内夹紧；非悬停主动通知保持 `80px` 单卡高度。多任务正文更新改为按 `sessionId` 定位：`updateBodyText` 同时更新首卡与对应任务行，`pet:bubble-update-body` 载荷带 `sessionId`，`bubble.html` 据此原位刷新该行。
- **④ 摘要去重与右上角关闭（`bubble.html` / `PetWindow.ts`）** —— `renderTaskSummary` 先按 `kind` 分桶：只有单一状态时标题直接显示「运行中 / 待审批 / 异常任务」+ 数量徽标（如「运行中 3」），混合状态才显示「活跃任务」+「1 待审 · 2 运行」分类明细；移除「收起 ⌃ / 共 N 项 ▾」切换态，右上角 `×` 为 18×18 圆形无框按钮、`inline-flex` 居中、悬停浮现；任务行标题去掉「待审批：/中断报错：/运行中：」前缀（主进程 `getActiveTasks` 不再拼接），改由行内语义标签与同源 SVG 图标（三星 / 问号 / 感叹号）区分。
- **⑤ 气泡视觉去噪与主题同步（`bubble.html` / `bubble-preload.cjs` / `src/main/ipc.ts` / `src/shared/types.ts`）** —— 气泡宽度 `BUBBLE_W` 268 → 312（`calculatePosition` 的 `[33, BUBBLE_W-33]` 箭头约束保留）；移除底部流光条、表头 `border-bottom` 分割线与行内 Box-in-Box 嵌套边框，任务行只留纯平 hover 背景；`PetBubblePayload` 增补 `autoExpand` / `theme`，主窗 `themeSync` 调 `pet.setTheme(resolveMode(...))` → `PetBubbleWindow.setTheme()` 缓存并经 `pet:bubble-theme` 实时下发，页面 `applyTheme` 切 `data-mode="dark|light|white"`，指示三角与卡片共用 `drop-shadow` 保持无缝；星芒取主窗同款 `--accent`（本日初版曾用 `#b0780c` 加深方案，已由 §4.28.8 ③ 回退为 `#96721f` 并改为与主窗 `brand-sparkle-pulse` 同源同相）。
- **关键文件**：`resources/slotbot/{pet.html,bubble.html,bubble-preload.cjs,f1.png,lever.png}`、`src/main/pet/{PetWindow,PetBubbleWindow}.ts`、`src/main/ipc.ts`、`src/shared/types.ts`。
- **验证与待实测** —— 定向 `npx vitest run src/main/pet/PetLiveAndBubble.test.ts src/main/pet/petPageAnimation.test.ts src/main/windowHints.test.ts` **3 文件 / 32 例全绿**（含悬停 `autoExpand` 初始高度预定位、非悬停单卡回落 80px、`setTheme` 下发 `pet:bubble-theme` 的新增用例）；两页内联 JS 经 `vm.Script` 解析通过；`npm run typecheck:node` 通过；按契约 417 **未跑全量**。**待用户实测**：3 个任务同时运行 → 悬停萌宠应直接显示「运行中 3」、右上角只见一个居中 `×`、浅色卡片三星清晰；切换主窗深 / 浅 / 白外观后气泡配色跟随；点击萌宠应立即唤回并聚焦主窗。

### 4.28.8 悬停拉霸互动与三星 loading 主窗同源同相（2026-11-16 追加）
- **背景**：用户提「**鼠标悬浮到机器人时能做个拉霸动效吗**」并补「**有点互动**」；随后附实机截图反馈「**运行中对话菜单里的 loading 效果怎么和主程序里的 loading 不一致，不是复用组件吗？机器人的 loading 三个星星没在交替亮起**」。
- **判定**：① 萌宠 hover 此前只有静态 7° 拉杆姿态 + 微光，**未规划任何拉霸仪式互动**，属**新增功能**；② 气泡与面屏的 `running` 态各自手写简化三星呼吸（气泡 `bs-pulse` 2.4s 直边菱形、面屏 `star-pulse` 1.8s 谷值 0.55），从未与主窗 `brand.tsx` + `index.css` 的 `brand-sparkle-pulse` 对齐 —— 「品牌 loading」这一视觉语义只规划了主窗一份真源，自包含浮窗页漏了同源要求，属**功能设计遗漏收口**（浮窗页不走渲染层构建，无法 `import` React 组件，故以 1:1 复刻 path / 时序 / 错峰替代共享组件）。
- **① 悬停拉霸互动（`resources/slotbot/pet.html`）** —— `mouseenter` 调 `triggerHoverSlot()` 置 `#stage.hover-pull`，播一次 0.76s 完整仪式：拉杆 `lever-pull`（`0° → 30° → -7° → 4° → 0°`，`cubic-bezier(0.32,0.72,0,1)`）+ 机身 `pet-hover-slot`（28% 下压蓄力 `1.8px`/歪 `1.6°` → 52% 反弹上抬 `4px` → 回落悬停抬升 `-2px`/`scale(1.03)`；该「悬停放大 + 停留」口径已由 §4.28.9 ② 取消，改为一次性位移旋转并归零）+ 面屏 `face-jackpot-gleam` 提亮 + 顶部 `#beacon-led` 常亮；回弹到位（240ms）从投币口弹轻量金星（`spawnSparkleBurst(true)`：4 角度、`11px` 起、仅非报错态且仍在 hover 时发）。
- **② 互不打架的避让与防抖（同上）** —— `isDown` / `dragging` 直接返回；机身动效排除 `.mood-error` / `.error-alarm` / `.dragging`（不抢占契约 258 的报警与慢摆）；离开 hover、转入拖拽即时摘 `hover-pull` 并清 spark 定时器；`950ms` 冷却防擦边抽搐；`leverTimer` `720 → 780ms` 与 0.76s 动画对账。
- **③ 气泡三星 loading 1:1 复刻主窗（`resources/slotbot/bubble.html`）** —— 删除自写 `bs-pulse` / `bs-star`，改用 `starPath(3.84)` 凹弧四瓣 path、三点坐标 `(12,5.28) / (17.8197,15.36) / (6.1803,15.36)`、`brand-sparkle-pulse` `1.2s`（`0/70/100%` 为 `opacity .25 scale .68`、`35%` 为 `opacity 1 scale 1 rotate(45deg)`）、`0 / -0.8s / -0.4s` 顺时针错峰；并挂 `animationstart` 把 `brand-sparkle-pulse` 的 `startTime` 钉零（与主窗 `brand.tsx` 的多实例同相口径一致），多行任务卡同拍；`--accent` 回到主窗同款 `#96721f`。
- **④ 面屏三星交替点亮（`resources/slotbot/pet.html`）** —— `star-pulse` 周期 `1.8s → 1.2s`、delay `-0.6/-1.2s → -0.8/-0.4s`，谷值压到 `opacity .16 / scale(.58)`、峰值 `1 / scale(1.12) rotate(45deg)`（黑玻璃上比主窗更需要明暗落差，故谷值比主窗 `0.25` 更深；该「1.2s 硬节奏 + 大落差」口径已由 §4.28.9 ① 放缓为 `2.4s` / 谷值 `.28` / 峰值 `.98`）；三颗星改为 `starPath` 同字形（`r = 17.5 / 18.5 / 17.5`）并以 `<g transform="translate()">` 包 path —— **CSS 动画的 transform 会覆盖 path 自身的 SVG transform 属性，平移必须放外层 `g`**，否则三颗星会叠回原点；周期仍满足契约 258 的 `≥0.8s` 持续动效地板。
- **关键文件**：`resources/slotbot/pet.html`、`resources/slotbot/bubble.html`（本轮只改这两个自包含页面，主进程与共享类型零改动）。
- **验证与待实测** —— 两页内联 JS 经 `vm.Script` 解析通过；定向 `npx vitest run src/main/pet/PetLiveAndBubble.test.ts src/main/pet/petPageAnimation.test.ts src/main/windowHints.test.ts` **3 文件 / 32 例全绿**（含 R1–R5 持续动效守卫）；按契约 417 **未跑全量**。**待用户实测**：鼠标移入萌宠应见拉杆压下回弹 + 机身微蹲轻跳 + 面屏一闪 + 投币口弹金星；同时运行 ≥2 个任务时气泡每行左侧三星大小/旋转/错峰节奏与主窗侧栏一致且多行同相。

### 4.28.9 面屏星芒节奏舒缓与取消悬停放大本体（2026-11-17 追加）
- **背景**：用户实测后连提两条反馈 ——「**现在机器人运行态屏幕里星芒闪烁太快了，频率和主程序一样**」、「**鼠标悬浮后欢迎效果就不需要放大机器人了吧，因为最终放大还原时会卡**」（上一轮 §4.28.8 把面屏 `star-pulse` 对齐成主窗 `1.2s`、并给悬停态挂了 `scale(1.03)` 放大停留）。
- **判定**：① 面屏星芒取主窗 `BrandSpinner` 的 `1.2s` 硬节奏，但主窗那是 12~16px 小图标、萌宠是 `100×96` 小窗里的黑玻璃大面积 35px 星芒，同一频率与落差在载体放大后变成刺眼跳闪 —— 属**视觉体验收口**（「品牌三星」语义保留，节奏按载体尺寸分档）；② 悬停静态 `#stage.hover … transform: translateY(-2px) scale(1.03)` 与心境帧动画（`pet-run-bob` / `pet-await-bob` / `pet-analyze-sway` 等）**抢同一个 `transform` 属性**，一次性 `pet-hover-slot` 播完与移出 hover 时属性来源切换，必然出现「放大→还原」跳变卡顿 —— 属**纯实现缺陷**（CSS transform 所有权竞争），非设计遗漏。
- **① 星芒放缓到 2.4s 并收敛振幅（`resources/slotbot/pet.html`）** —— `.run-star` 周期 `1.2s → 2.4s`，错峰 delay 等比放大 `-0.8s / -0.4s → -1.6s / -0.8s`（仍是左 → 中 → 右依次点亮）；`@keyframes star-pulse` 谷值 `opacity .16 / scale(.58) → .28 / scale(.76)`、峰值 `opacity 1 / scale(1.12) → .98 / scale(1)`（保留 `rotate(45deg)` 的「眨一下」偏转）；周期仍满足契约 258 的 `≥0.8s` 持续动效地板。气泡任务行里的 `BrandSpinner` 维持主窗 `1.2s` 同源不变 —— 只有机器人面屏这一处按载体尺寸放宽。
- **② 取消悬停放大、本体动作归零（同上）** —— 删除 `#stage.hover:not(.dragging):not(.mood-error) #body { transform: translateY(-2px) scale(1.03); }` 静态规则；`@keyframes pet-hover-slot` 去掉全部 `scale()` 与末尾停留位移，改为 `translateY(0)/rotate(0)` → `1.8px`/歪 `1.6°` → `-3px`/歪 `-1°` → `0.5px`/歪 `0.3°` → **回到中性值** 的纯一次性俯仰微震，播完即与当前心境帧动画无缝衔接；拉杆 `lever-pull`、面屏 `face-jackpot-gleam` 提亮、`#beacon-led` 常亮与投币口轻量金星全部保留（互动强度不减，只去掉本体缩放这一路）。
- **行为口诀**：**「小窗三星慢半拍，悬停只动不放大」** —— 品牌三星在主窗按 1.2s、在萌宠面屏按 2.4s 分档；本体悬停反馈只允许一次性位移 / 旋转并归零，缩放尺寸变化一律不做。
- **关键文件**：`resources/slotbot/pet.html`（只改这一个自包含页面，主进程 / 共享类型 / 气泡页零改动）。
- **验证与待实测** —— `resources/slotbot/pet.html` 内联 JS 经 `vm.Script` 解析通过；定向 `npx vitest run src/main/pet/PetLiveAndBubble.test.ts src/main/pet/petPageAnimation.test.ts src/main/windowHints.test.ts` **3 文件 / 32 例全绿**（含 R1–R5 持续动效守卫）；本轮只动自包含页面，未重跑 `npm run typecheck`；按契约 417 **未跑全量**。**待用户实测**：运行中观察面屏三星应缓慢左→右依次点亮、不再高频跳闪；鼠标移入再移出萌宠，拉杆与机身微动结束后本体不应再有放大或还原跳帧。

> [← 返回总览](../index.md)
