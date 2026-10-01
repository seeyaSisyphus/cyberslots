本章 285 个功能模块（编号至 4.302）已按模块拆分为独立文件：

| 模块 | 文件 |
|---|---|
| 4.1 会话与侧栏（含外部台账变更主进程→渲染层实时同步通道） | [04-01-session-sidebar.md](04-01-session-sidebar.md) |
| 4.2 新会话页 | [04-02-new-session.md](04-02-new-session.md) |
| 4.3 对话流（本地文件链接三键分流 · HTML 文件沙箱预览） | [04-03-conversation.md](04-03-conversation.md) |
| 4.4 Composer（输入区） | [04-04-composer.md](04-04-composer.md) |
| 4.5 发送队列与 steer | [04-05-send-queue-steer.md](04-05-send-queue-steer.md) |
| 4.6 执行心跳（网络中断可观察 · 本轮实时计时 · store 跳变盖章 · 重启续聊计时器残影修复） | [04-06-exec-heartbeat.md](04-06-exec-heartbeat.md) |
| 4.7 右侧图标 rail + RightDock 统一 tab 面板 | [04-07-dock-panels.md](04-07-dock-panels.md) |
| 4.8 sidechat / 分支 | [04-08-sidechat.md](04-08-sidechat.md) |
| 4.9 定时任务（Cron） | [04-09-cron.md](04-09-cron.md) |
| 4.10 设置（全页，按类别分栏） | [04-10-settings.md](04-10-settings.md) |
| 4.11 主题与窗口 | [04-11-theme-window.md](04-11-theme-window.md) |
| 4.12 引擎层 | [04-12-engine-layer.md](04-12-engine-layer.md) |
| 4.13 打包与分发（NSIS 安装包 + 免安装 zip，PE 品牌版本资源注入） | [04-13-packaging.md](04-13-packaging.md) |
| 4.14 opencode 引擎（第三引擎，HTTP + SSE） | [04-14-opencode.md](04-14-opencode.md) |
| 4.15 回合导航刻度条（TurnRail） | [04-15-turn-rail.md](04-15-turn-rail.md) |
| 4.16 用量统计与供应商套餐余量 | [04-16-usage-stats.md](04-16-usage-stats.md) |
| 4.17 omp 引擎（第四引擎，Oh My Pi，ACP） | [04-17-omp.md](04-17-omp.md) |
| 4.18 总控制台（Mission Control；最近完成列按 completedAt 排序 + 后台挂起延迟盖章） | [04-18-mission-control.md](04-18-mission-control.md) |
| 4.19 提问级回退（Undo to prompt） | [04-19-undo-to-prompt.md](04-19-undo-to-prompt.md) |
| 4.20 大模型赛马（竞争式规划工作流，DAG 编排） | [04-20-model-racing.md](04-20-model-racing.md) |
| 4.21 引擎兼容性审计（优雅降级 + 全量记账） | [04-21-compat-audit.md](04-21-compat-audit.md) |
| 4.22 品牌 loading 动效体系 | [04-22-brand-loading.md](04-22-brand-loading.md) |
| 4.23 Antigravity 账号导入池与设置区块 | [04-23-antigravity-accounts.md](04-23-antigravity-accounts.md) |
| 4.24 顶部钉住当前提问（QuestionPin） | [04-24-question-pin.md](04-24-question-pin.md) |
| 4.25 Antigravity 额度不足自动切号 | [04-25-antigravity-failover.md](04-25-antigravity-failover.md) |
| 4.26 kimi KAP 双通道 | [04-26-kimi-kap.md](04-26-kimi-kap.md) |
| 4.27 应用内通知中心 | [04-27-notification-center.md](04-27-notification-center.md) |
| 4.28 桌面萌宠（Desktop Pet） | [04-28-desktop-pet.md](04-28-desktop-pet.md) |
| 4.29 browser use 日常浏览器模式（复用登录态与现有标签页） | [04-29-browser-everyday.md](04-29-browser-everyday.md) |
| 4.30 Antigravity 引擎 goal 模式（借 agy `/goal`，引擎原生自主目标） | [04-30-antigravity-goal.md](04-30-antigravity-goal.md) |
| 4.31 AI 回答代码块一键复制（语言标签 + 复制按钮） | [04-31-code-block-copy.md](04-31-code-block-copy.md) |
| 4.32 computer use 桌面控制（受管桌面自动化，Windows-only） | [04-32-computer-use.md](04-32-computer-use.md) |
| 4.33 快捷键体系（应用内全局 / Composer / ChatView + 设置页说明） | [04-33-keyboard-shortcuts.md](04-33-keyboard-shortcuts.md) |
| 4.34 统一扩展管理子系统（skill / MCP 注册表 + 会话投影） | [04-34-extension-management.md](04-34-extension-management.md) |
| 4.35 全局会话搜索（跨会话检索标题 + 消息内容，Ctrl+F 跳转高亮） | [04-35-session-search.md](04-35-session-search.md) |
| 4.36 视觉 MCP 精确属性处理（感知/测量分离：sample_color / measure / compare + query-conditioned + claude 别名解析） | [04-36-vision-mcp.md](04-36-vision-mcp.md) |
| 4.37 页面过渡动画体系（useOverlayTransition / useMenuAnimation + 统一 CSS 动画类，GPU 合成层提升 + useLayoutEffect 机制） | [04-37-page-transitions.md](04-37-page-transitions.md) |
| 4.38 文档附件能力判定与本地文本提取（PDF / Word / Excel，引擎能力 ∩ 模型能力 + 用户覆盖 + 失败负缓存） | [04-38-document-attachments.md](04-38-document-attachments.md) |
| 4.39 自动化输入安全门（用户/自动来源分流，`running/awaiting` 拦截自动发送，防审批弹窗被代答） | [04-39-automated-delivery-guard.md](04-39-automated-delivery-guard.md) |
| 4.40 内置浏览器面板（WebContentsView dock + 页面批注 / 调试抽屉 / DOM 拾取 Design Mode / 侧栏折叠态三态指示） | [04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md) |
| 4.41 桌面壳层与聊天 UX（窗口记位/缩放/开机自启品牌注册表值名与自愈迁移/托盘增强/会话导出/MCP 测试 + 工具清单/@ 文件补全/代码块折叠 + diff 着色/本地文件链接三键分流与打开偏好） | [04-41-desktop-shell-chat-ux.md](04-41-desktop-shell-chat-ux.md) |
| 4.42 AI 回答代码块自动折叠行数阈值可配置（设置 → 通用，默认 20，0 = 不折叠） | [04-42-code-collapse-threshold.md](04-42-code-collapse-threshold.md) |
| 4.43 主题化自定义 Tooltip（替代原生 `title=`，Tip 组件 + 主题色板 + portal/避边 + 触发范围收口） | [04-43-custom-tooltip.md](04-43-custom-tooltip.md) |
| 4.44 AI 回答「只复制最终结论」按钮（回合统计行新增 ClipboardCheck，只复制 Worked for 折叠区之外的最终结论） | [04-44-copy-final-conclusion.md](04-44-copy-final-conclusion.md) |
| 4.45 引擎后台任务挂起交互（启动嗅探 → 主回合挂起 → 完成通知 → 接续回合；跨引擎一致；BrandSpinner 徽章 + SessionManager deferral + RaceManager 挂起门） | [04-45-background-task-hang.md](04-45-background-task-hang.md) |
| 4.46 shadow-git 存储自动维护 + 用户数据占用卡（启动延迟 20s 单飞：孤儿清扫 + 陈旧 tmp_pack 清扫 + 安全 gc；设置→存储 11 类归并桶卡 + 影子快照清理/压缩按钮） | [04-46-shadow-git-storage-maintenance.md](04-46-shadow-git-storage-maintenance.md) |
| 4.47 DSH 引擎（DeepSeek Harness，统一 web profile：共享单例 server + HTTP RPC/mux WS 协议 + 固定 minimal preset 会话 + 模型目录事件驱动重拉 + Plan 轴全链路禁切） | [04-47-dsh-engine.md](04-47-dsh-engine.md) |
| 4.48 新用户首启引导（Onboarding：欢迎层 + 引擎就绪检查 EngineReadyPanel + 全引擎未装落地兜底横幅 + 关于页重放，状态驱动三层漏斗） | [04-48-onboarding.md](04-48-onboarding.md) |
| 4.49 浮层 airspace 避让（ColumnOverlay 会话列底座 + 右下角角标 dock 避让：dock「网页」tab 原生 WebContentsView 恒在 HTML 之上，全屏浮层收敛进会话列、fixed 角标左移避让；后续补充：rail 终端/外部打开与 dock「+」/全部标签页四下拉经 useAirspaceMenu 计数开关接入隐藏链） | [04-49-overlay-airspace-escape.md](04-49-overlay-airspace-escape.md) |
| 4.50 手机端会话标题操作菜单 + 重命名（mobile SessionPage 头部 ⋯ 菜单首项；与桌面 ChatView 同款 `SessionManager.rename` 路径，乐观更新 + listChanged 推送对账；不拦 busy 同桌面口径；80 字硬上限仅 RPC 端，与手机 input `maxLength` 双向夹紧） | [04-50-mobile-session-rename.md](04-50-mobile-session-rename.md) |
| 4.51 ShadowGit diffStat 行尾内容口径（`--ignore-cr-at-eol` 过滤纯行尾翻转；M+0/0 非二进制不入统计；A/D+0/0 空文件增删保留；numstat 失败时 name-status 兜底保可见性） | [04-51-shadow-git-diffstat-eol-content.md](04-51-shadow-git-diffstat-eol-content.md) |
| 4.52 文件品牌 logo（常见框架/语言文件显示官方品牌图形 · Simple Icons 内联 CC0 · 跨工作区文件树 / 对话流文件魔法贴 / 输入框文件&选区胶囊三处一致；仲裁顺序 = 品牌精确名 > 语义精确名 > 品牌扩展名 > lucide；CSS 几何复用文件夹胶囊实测口径 11px + relative top 1px 保 LCD 抗锯齿） | [04-52-file-brand-logos.md](04-52-file-brand-logos.md) |
| 4.54 手机端会话级工作区调整 + 远程信任闭环（`session.workspaceUpdate` + `trust.confirm` RPC + `WorkspaceSheet` 工作区弹层 + `HomePage` 信任并创建确认卡 + `RpcError.data` 透传 —— fs.browse 选任意文件夹 / 会话中途增删切 cwd 都可独立闭环） | [04-54-mobile-workspace-adjust-remote-trust.md](04-54-mobile-workspace-adjust-remote-trust.md) |
| 4.60 手机端远程控制 UX 收口（连接态四点四色 + 会话胶囊 启动中/执行中 二分） | [04-60-mobile-remote-ux-polish.md](04-60-mobile-remote-ux-polish.md) |
| 4.61 手机端新建对话弹窗（桌面 NewSessionView 同构：引擎 + Chat/Project/Workspace + fs.browse + trust.confirm · 工作区新建就地闭环流转 · 常驻吸底在途状态栏 · 契约 182） | [04-61-mobile-new-session-sheet.md](04-61-mobile-new-session-sheet.md) |
| 4.62 手机端 Composer 四态按钮（桌面状态机同构：队列 / 停止 / 处理 / 发送，仅图标） | [04-62-mobile-composer-state-button.md](04-62-mobile-composer-state-button.md) |
| 4.63 手机端 ContextRing（上下文占用圆环 + 信息卡，桌面 Composer 同款视觉） | [04-63-mobile-context-ring.md](04-63-mobile-context-ring.md) |
| 4.64 手机端队列拖拽排序（触屏手柄 + 桌面 moveQueued 同语义） | [04-64-mobile-queue-drag-sort.md](04-64-mobile-queue-drag-sort.md) |
| 4.65 手机端「加载更早消息」（按完整回合取 + 点击/上滑双通道） | [04-65-mobile-load-older.md](04-65-mobile-load-older.md) |
| 4.66 手机端引擎品牌图标（桌面 EngineIcon 同源拷贝：codex/kimi/opencode/omp/claude/dsh/antigravity） | [04-66-mobile-engine-icons.md](04-66-mobile-engine-icons.md) |
| 4.67 手机端图片附件 MIME 兼容（HEIC + Android 空 MIME 走 canvas 解码探测） | [04-67-mobile-image-mime-compat.md](04-67-mobile-image-mime-compat.md) |
| 4.68 手机端 ＋ 菜单图片附件入口（系统相册唤起 + 多图发送） | [04-68-mobile-image-attachments.md](04-68-mobile-image-attachments.md) |
| 4.69 手机端初始加载量提升（100 → 400）+ 渲染管线 memo 失效修复 | [04-69-mobile-perf-initial-load.md](04-69-mobile-perf-initial-load.md) |
| 4.53 手机 PWA 远程控制主模块（架构 + 桌面九件套 + GCP 中继 + 协议 SSOT + 设备迁移票 + 附件上传 + 远程目录浏览 + 连接稳定性；与 04-54 / 04-60-04-69 各手机端 UX 模块配套） | [04-53-mobile-pwa-remote-control.md](04-53-mobile-pwa-remote-control.md) |
| 4.70 手机端 Composer 同构（控件行瘦身 ＋菜单收纳权限/Plan + 一体化卡片结构 + 模型显示去 provider 前缀 + closed 非终态语义对齐桌面） | [04-70-mobile-composer-parity.md](04-70-mobile-composer-parity.md) |
| 4.71 手机端会话列表左滑归档手势（方向锁 / 橡皮筋 / 过半归档 / busy 弹性墙 / flick 补判 + 桌面 `session.setArchived` RPC 含赛马 busy 拦截；store 乐观移除 + 失败两路 toast 回滚 · 归档在途回声 5s 墓碑与请求代次乱序让位根治 · 契约 287） | [04-71-mobile-swipe-to-archive.md](04-71-mobile-swipe-to-archive.md) |
| 4.72 手机 PWA 冷启动落配对页路由收口（「有 token + #pair」反向守卫 + manifest `start_url` `./#home` + 迁移码设备名优先用填写名） | [04-72-mobile-pwa-coldstart-route.md](04-72-mobile-pwa-coldstart-route.md) |
| 4.75 手机端会话流时序交错与执行态渲染收口（流式文本前缀对齐 mergeStreamEcho + getMessages 忙碌免收敛 + 标题点击菜单 + Working 局限执行流 + 停止按钮像素级对齐 + 键盘避让方向感知动效） | [04-75-mobile-chat-stream-interleave-and-ux.md](04-75-mobile-chat-stream-interleave-and-ux.md) |
| 4.76 手机端会话页菜单锚定弹出（＋ 菜单 · 标题 ⋯ 菜单） | [04-76-mobile-anchor-menu-popover.md](04-76-mobile-anchor-menu-popover.md) |
| 4.77 手机端 Composer 触屏换行入口（Enter 原生换行 + 专用发送钮） | [04-77-mobile-composer-newline.md](04-77-mobile-composer-newline.md) |
| 4.78 手机端 UI 品牌化升级 · 过程瀑布流 · 审批弹窗卡 · 工作区卡片与已读账收口 | [04-78-mobile-ui-parity-and-workspace.md](04-78-mobile-ui-parity-and-workspace.md) |
| 4.79 手机端全场景优雅过渡动画体系 · TopRails 等待队列桌面化 · 边距规范收敛 · 统计行单行自适应收口 | [04-79-mobile-transitions-and-queue-parity.md](04-79-mobile-transitions-and-queue-parity.md) |
| 4.80 手机端 Composer 控件行动线优化 · 模型弹层向上锚定不遮挡 · 满宽弹卡口径 · ContextRing 紧邻发送钮 | [04-80-mobile-composer-toolbar-popover-polish.md](04-80-mobile-composer-toolbar-popover-polish.md) |
| 4.81 手机端首页品牌化与拉霸动效 · 首屏占位态 · 会话转场平滑化 · 状态徽章对齐 | [04-81-mobile-home-branding-and-state-parity.md](04-81-mobile-home-branding-and-state-parity.md) |
| 4.82 手机端图片灯箱 · 首页驾驶舱同构 · 审批所属任务 · 已连接延迟 | [04-82-mobile-lightbox-dashboard-approval-latency.md](04-82-mobile-lightbox-dashboard-approval-latency.md) |
| 4.83 手机端弹层系统输入法避让（resizes-content 视口声明 + useKeyboardInset 双层互补补偿） | [04-83-mobile-modal-keyboard-avoidance.md](04-83-mobile-modal-keyboard-avoidance.md) |
| 4.84 手机端 PWA 状态栏与启动屏配色一体化 · 路由级状态栏动态色彩同步 · 会话标题栏边框与 Chromium Hairline 消线收口 | [04-84-mobile-pwa-statusbar-theme-and-header-polish.md](04-84-mobile-pwa-statusbar-theme-and-header-polish.md) |
| 4.85 跨端排队队列双向权威快照推送与实时对账 · 桌面队列 SSOT · steering 引导瞬态同构 | [04-85-mobile-queue-snapshot-sync.md](04-85-mobile-queue-snapshot-sync.md) |
| 4.86 手机端斜线命令补全 · 跨引擎推送命令主进程缓存与生命周期同步 · 桌面 SlashMenu 同构 | [04-86-mobile-slash-commands.md](04-86-mobile-slash-commands.md) |
| 4.87 手机端 Plan 模式交互降噪与防误触 · 控件行纯图标化 · 顶栏减负 · 气泡释义与退出按钮 | [04-87-mobile-plan-mode-ux.md](04-87-mobile-plan-mode-ux.md) |
| 4.88 手机端 sidechat（分支对话）支持 · 独立只读分支 · 跨端协议通道 · 全屏覆层与参数独立配置 | [04-88-mobile-sidechat.md](04-88-mobile-sidechat.md) |
| 4.89 手机端渐进式加载滚动跳拽消除 · 首屏完整回合保障与 Paint 前滚动恢复 · 异步图片等高骨架网格 | [04-89-mobile-progressive-load-smoothness-and-img-skeleton.md](04-89-mobile-progressive-load-smoothness-and-img-skeleton.md) |
| 4.90 手机端用量统计模型聚合多列排序 · 右上角排序按钮 · 本地持久化与恢复 | [04-90-mobile-usage-model-sort.md](04-90-mobile-usage-model-sort.md) |
| 4.91 手机端会话操作弹窗精简与排版对齐（去重复标题 · 图标左右对称间距 · 顺序与文案精炼重排） | [04-91-mobile-session-title-menu-polish.md](04-91-mobile-session-title-menu-polish.md) |
| 4.92 手机端消息流与输入框 12px 呼吸间距收口（消息滚动区 pb-3 + 输入框 pt-1 · 消除输出中与回合统计栏紧贴局促感） | [04-92-mobile-session-composer-breathing-space.md](04-92-mobile-session-composer-breathing-space.md) |
| 4.93 实时语音识别（STT）服务 · 双 provider（腾讯云 ASR 预签名直连 / Vertex Gemini Live 短令牌直连）· 协议时序契约修正 · 移动端 16kHz PCM 实时流式转写与浮层声浪交互重构 | [04-93-voice-stt-tencent-vertex.md](04-93-voice-stt-tencent-vertex.md) |
| 4.94 Web Push 手机系统通知与双端推送订阅设备管理 | [04-94-web-push-mobile-notifications-and-device-manager.md](04-94-web-push-mobile-notifications-and-device-manager.md) |
| 4.95 手机端定时任务全生命周期管理 · 会话绑定与分流 · CronBuilder 可视化构建 · 附件上传落地 · 对话页双入口 | [04-95-mobile-cron.md](04-95-mobile-cron.md) |
| 4.96 手机端设置页分类导航体系与引擎默认配置（模型与思考深度 · 跨端同构与全链路持久化） | [04-96-mobile-settings-categories-and-engine-defaults.md](04-96-mobile-settings-categories-and-engine-defaults.md) |
| 4.97 手机端会话多阶段状态指示与流尾 Working 分层收口（发送/排队在途精确分流 + tailLoaded 门控互斥 + 引擎启动态流尾免重复展示 + 切会话状态重置） | [04-97-mobile-session-multistage-state-indicator.md](04-97-mobile-session-multistage-state-indicator.md) |
| 4.98 跨端极简轻量滚动条体系（纤细尺寸 · 半透明低对比度 · 双轨 CSS 规范 · 静默模式适配） | [04-98-subtle-scrollbars-parity.md](04-98-subtle-scrollbars-parity.md) |
| 4.99 手机端会话累计用量与费用详情抽屉（标题菜单入口 · Hero 概览看板 · 2×2 指标宫格 · 多模型细分 · 桌面 SSOT 计费 RPC 通道） | [04-99-mobile-session-usage-sheet.md](04-99-mobile-session-usage-sheet.md) |
| 4.100 手机端 Composer 控件行单行自适应收口与已连接延迟指示器三色分级 | [04-100-mobile-composer-singleline-and-latency-grading.md](04-100-mobile-composer-singleline-and-latency-grading.md) |
| 4.101 手机端国际化体系与现代纯白界面系统（双端语言与主题联动 · 设置页内嵌选项分段 i18n · PWA 状态栏消线 · 品牌 Logo 极简化收口） | [04-101-mobile-i18n-and-light-theme.md](04-101-mobile-i18n-and-light-theme.md) |
| 4.102 手机端历史用户消息图片缩略图懒加载与全屏 Lightbox 放大预览（桌面 RPC session.getUserImages · 会话级内存缓存 · 消除仅显示“📷 N张图片”无缩略图缺陷） | [04-102-mobile-historical-user-image-preview.md](04-102-mobile-historical-user-image-preview.md) |
| 4.103 手机端 PWA 桌面图标去渐变锐化 · 启动屏上下消线 · 纯净无色块苹果风品牌视觉重塑（Manifest Maskable 规范绑定 · 启动图 Any Icon 纯透明 SDF AA 渲染 · PairPage 原生苹果风排版） | [04-103-mobile-pwa-apple-style-icons-and-splash.md](04-103-mobile-pwa-apple-style-icons-and-splash.md) |
| 4.104 跨端通知中心与系统通知栏全链路已读同步与对账（源头已读 SSOT · question 精确绑定 requestId · 双端实时回显 · OS Web Push 自动销毁与离线对账） | [04-104-cross-platform-notification-read-sync-and-push-dismiss.md](04-104-cross-platform-notification-read-sync-and-push-dismiss.md) |
| 4.105 手机端会话页输入框下方极微型延迟指示器 · 精简模式与空间压缩（双模态 ConnIndicator · 零行高 text-[9.5px] · CSS 徽标小圆点 · 上下垂直留白压缩至 14px） | [04-105-mobile-session-compact-latency-indicator.md](04-105-mobile-session-compact-latency-indicator.md) |
| 4.106 移动端 Header/Footer 去线悬浮 · 滑动高亮胶囊动效 · Composer 幽灵标签与入队触感 | [04-106-mobile-header-footer-borderless-and-sliding-pill.md](04-106-mobile-header-footer-borderless-and-sliding-pill.md) |
| 4.107 手机端新建会话即时渲染与排队直发性能优化（session.create 快照回传 · starting 启动态直发投递 · 排队乐观上屏与同源 ID 对账 · 附件并行写入） | [04-107-mobile-instant-session-creation-and-queue-dispatch-optimizations.md](04-107-mobile-instant-session-creation-and-queue-dispatch-optimizations.md) |
| 4.108 手机端锁屏/后台回前台自动对账与连接恢复 · 可见同步胶囊与重试状态机 · 渐进式历史首屏与回前台协同 · 静默合流防滚动跳拽 | [04-108-mobile-foreground-sync-reconciliation.md](04-108-mobile-foreground-sync-reconciliation.md) |
| 4.109 手机端不可见会话溯源与通知定位文案精确化（桌面 session.locate 轻量 RPC · 已归档/已删除/赛马/分支多状态精准区分 · 消除「不可在手机查看」与直达页误报「会话已删除」） | [04-109-mobile-session-locate-and-invisible-reasons.md](04-109-mobile-session-locate-and-invisible-reasons.md) |
| 4.110 手机端首页品牌大标题常驻 · Logo 墨迹文字齐高 · Tab 切换拉霸动效联动（BrandMark 36px 放大 · 消除切 Tab 标题换字 · pullingNonce 驱动 3.2s 单次拉霸开奖与静止态平滑回归） | [04-110-mobile-home-header-logo-scale-and-tab-slot-pull.md](04-110-mobile-home-header-logo-scale-and-tab-slot-pull.md) |
| 4.111 手机端多图发送全链路高可用 · 选图 Canvas 重采样压缩 · 动态超时扩容 · 本机队列 5s 自动重派防卡死 | [04-111-mobile-image-compression-and-queue-retry.md](04-111-mobile-image-compression-and-queue-retry.md) |
| 4.112 手机端远程流式输出平滑度升级 · 正文 Drip 打字机与收尾无缝交接 · Thinking 默认折叠 · 跨端队列 Ack 真实回环确认 | [04-112-mobile-stream-drip-handover-and-queue-ack-loop.md](04-112-mobile-stream-drip-handover-and-queue-ack-loop.md) |
| 4.113 手机端审批与计划评审全链路体验升级 · 流内等待行交互待办卡片化 · Plan 评审抽屉卡专属排版 · 消息流计划卡文末一键实施 · planImplemented 防重置灰与全端状态机同构 | [04-113-mobile-approval-plan-review-and-implementation-state.md](04-113-mobile-approval-plan-review-and-implementation-state.md) |
| 4.114 移动端全量抽屉去硬线与去嵌套框重构 · 等待发送队列与输入框间距紧凑化 · doc/doc-and-commit 共性规范收敛 | [04-114-mobile-borderless-sheets-and-queue-layout-compact.md](04-114-mobile-borderless-sheets-and-queue-layout-compact.md) |
| 4.115 会话锁定保护与置顶对话跨端对齐（锁定防误归档 · 主进程兜底与 4011 错误码 · 移动端 PinnedGroup 置顶区块 · 跨端 setPinned/setLocked 协议对齐 · 置顶文案统一） | [04-115-session-lock-and-pinned-parity.md](04-115-session-lock-and-pinned-parity.md) |
| 4.116 子代理任务卡星环公转 Loading 与极简紧凑状态重塑（去 Delegating/Done · 双端星环轨道动效同构 · 彻底移除免审批标 · 宽标题防截断） | [04-116-subagent-card-orbit-loading-and-compact-states.md](04-116-subagent-card-orbit-loading-and-compact-states.md) |
| 4.117 手机端多服务器选择器抽屉 · 首页延迟卡片交互升级 · 已连接状态文案极净化（候选链路即时切换 · ConnIndicator 多服务器下拉箭头 · 去“已连接”纯净展示 · 无硬线去注释排版） | [04-117-mobile-server-selector-and-latency-indicator-polish.md](04-117-mobile-server-selector-and-latency-indicator-polish.md) |
| 4.118 手机端输入框行数自适应增高与长文放大按钮阈值优化（初始保底 2 行 · 3.5 行最大高度截断透出 · $\ge 4$ 行出现放大按钮 · 桌面端高度同构） | [04-118-mobile-composer-autogrow-and-expand-threshold.md](04-118-mobile-composer-autogrow-and-expand-threshold.md) |
| 4.119 手机端文件编辑卡片 EditCard 桌面同构 · 官方品牌 Logo 识别体系 · Diff/Patch 折叠展开 · 长路径截断与折叠箭头防漂移收口 | [04-119-mobile-edit-card-parity-and-path-truncation.md](04-119-mobile-edit-card-parity-and-path-truncation.md) |
| 4.120 手机端会话选项加号菜单纵向网格节奏与等高对齐收口（单项高度 36px 绝对等高 · px-2.5 py-2 对称内边距 · 单容器 space-y-0.5 统一 2px 间隙 · 消除 mt-1.5 pt-1 组间断层与上疏下密视觉失衡） | [04-120-mobile-session-options-grid-rhythm-polish.md](04-120-mobile-session-options-grid-rhythm-polish.md) |
| 4.121 手机端向用户提问卡片单行贯穿排布与桌面端同构收口 · 序号徽标与长文本自适应换行 · 兜底跳过抽离与多选确认链路 · 自定义输入平滑切换 | [04-121-mobile-question-card-singleline-parity.md](04-121-mobile-question-card-singleline-parity.md) |
| 4.122 会话级 Git Worktree 独立工作区隔离开发与安全合流全链路（v2）· 零污染独立检出 · 冲突零副作用预演与隔离区解决 · 纯 FF/CAS 原子合流 · 跨端支持 | [04-122-git-worktree-isolation-and-safe-merge.md](04-122-git-worktree-isolation-and-safe-merge.md) |
| 4.123 手机端远程电脑与浏览器实时画面观测体系（Live Screencast）· 二进制推流直通 · 免权限 CSS 横屏与钟差自适应 | [04-123-mobile-remote-live-screen-and-binary-screencast.md](04-123-mobile-remote-live-screen-and-binary-screencast.md) |
| 4.125 手机端与远程设置跨端能力对齐与双向防覆盖机制（Settings Parity & Dual-way Sync）· 6大核心设置补齐 · 每引擎默认配置跨端同构 · IPC settingsChanged 实时广播防覆盖 | [04-125-mobile-settings-parity-and-dual-way-sync.md](04-125-mobile-settings-parity-and-dual-way-sync.md) |
| 4.126 移动端普通对话与工作区会话元信息分流 · 阻断 scratch 临时目录 UUID 泄漏 · MessageSquare 对话气泡与 chat 语义重塑 · 项目分组与搜索/归档全链路收口 | [04-126-mobile-chat-mode-session-card-and-scratch-dir-isolation.md](04-126-mobile-chat-mode-session-card-and-scratch-dir-isolation.md) |
| 4.127 移动端与桌面端 Markdown 技术阅读排版体系（双端正文呼吸感 · 异构元素降噪 · 嵌套列表收紧 · 表格去竖线与桌面 Hover 行追踪） | [04-127-markdown-typography-and-reading-experience.md](04-127-markdown-typography-and-reading-experience.md) |
| 4.128 移动端输入框上方 Rail 行条全链路交互与几何重构（消除常驻生硬 X 按钮 · 优雅向左轻滑隐藏 SwipeRail · 关闭后有更新自动重新出现机制 · 待办展开项图标对齐与双端 TodoCard 像素级同构 · 右基准线垂直贯穿对齐） | [04-128-mobile-rails-swipe-dismiss-and-alignment-parity.md](04-128-mobile-rails-swipe-dismiss-and-alignment-parity.md) |
| 4.129 移动端会话首屏加载期发送与排队禁用守卫（杜绝并发乱序与数据冲突 · 覆盖主会话/副会话/全屏放大/键盘Enter · loadTailWindow 韧性解包） | [04-129-mobile-tail-loading-send-guard.md](04-129-mobile-tail-loading-send-guard.md) |
| 4.130 文件编辑卡片 EditCard 进行态去边缘重叠 · 轻柔微金呼吸描边 · 12px BrandSpinner 品牌脉冲同构 | [04-130-edit-card-generating-microglow-and-brand-spinner.md](04-130-edit-card-generating-microglow-and-brand-spinner.md) |
| 4.131 移动端重度交互顶格全屏沉浸化（用量/赛马/长文输入 fullHeight）与设置页纯净一体化现代流重构 | [04-131-mobile-fullheight-immersive-sheets-and-settings-pure-flow.md](04-131-mobile-fullheight-immersive-sheets-and-settings-pure-flow.md) |
| 4.132 移动端图片灯箱全屏 Portal 穿透与手势缩放平移体系（双指 Pinch 缩放 · 双击放大至 2.5x / 还原 · 单指平移 · createPortal 彻底消除输入框遮挡 · 自动收起软键盘） | [04-132-mobile-lightbox-portal-zoom-and-pan.md](04-132-mobile-lightbox-portal-zoom-and-pan.md) |
| 4.133 移动端 PWA 非侵入式版本更新与视口防沉底防溢出体系（非侵入式悬浮更新胶囊 · 禁用暴力静默强刷 · 失焦平滑安全重载 · 根视口 overflow:hidden 锁定 · 底部安全区自适应） | [04-133-mobile-pwa-update-capsule-and-viewport-overflow-guard.md](04-133-mobile-pwa-update-capsule-and-viewport-overflow-guard.md) |
| 4.134 手机端对话导出与多层嵌套弹层系统返回拦截收口（ExportSheet · 手机本地/电脑主机多目标存储 · 多格式过滤 · 自包含返回键栈式拦截） | [04-134-mobile-session-export-and-nested-back-intercept.md](04-134-mobile-session-export-and-nested-back-intercept.md) |
| 4.135 跨端文件编辑卡与变更条严格水平对齐 · DiffStat 网格化重构 · 32px 动作槽位同构 · 消除幽灵空格与 Y 轴 1.4px 基线台阶 | [04-135-edit-card-and-changes-bar-strict-alignment.md](04-135-edit-card-and-changes-bar-strict-alignment.md) |
| 4.136 手机端会话选项标题与首列图标严格对齐 · 3px 居中插槽内缩视错位消除 · 冗余注脚小字清理 | [04-136-mobile-session-options-title-alignment-and-footer-cleanup.md](04-136-mobile-session-options-title-alignment-and-footer-cleanup.md) |
| 4.137 移动端与桌面端归档会话管理全链路体验与性能升级（归档时间排序双端对齐 · 文件夹/平铺分段选择器 · 双向手势左滑删除/右滑还原 · 批量清理抽屉与预览模式 · 危险管理卡片化重构 · 消除会话内按钮重复 · 450+ 节点流式分页与折叠卸载） | [04-137-mobile-and-desktop-archived-sessions-management-and-performance-parity.md](04-137-mobile-and-desktop-archived-sessions-management-and-performance-parity.md) |
| 4.138 跨端文件夹选择器升级 · 应用内置多选与购物车体系 · 桌面端拖拽导入 · 通用设置双模切换 · 移动端列表化与无缝下钻防闪烁 | [04-138-folder-picker-multi-select-and-builtin-browser.md](04-138-folder-picker-multi-select-and-builtin-browser.md) |
| 4.139 移动端计划评审贴底大抽屉形态升级与主次操作收口 · 告别 240px 狭小浮窗 · 去除嵌套框一体化通铺 · 顶栏清洗底层工具名 · 主次按钮横向栅格重构 | [04-139-mobile-plan-review-dock-sheet-and-actions-parity.md](04-139-mobile-plan-review-dock-sheet-and-actions-parity.md) |
| 4.140 手机端工作区文件预览与在线编辑 · CodeEditor 叠层高亮 · 防丢防冲突三层防护 · git gutter 行级色条 | [04-140-mobile-workspace-file-preview-edit.md](04-140-mobile-workspace-file-preview-edit.md) |
| 4.141 跨端 Mermaid 语法自动修复容错管线与特殊符号自愈体系（原始源码优先 · 多规则逐级自愈 · 沙盒二次校验 · 嵌套方括号与特殊形状保护 · 回归语料固化） | [04-141-mermaid-repair-pipeline-and-llm-syntax-healing.md](04-141-mermaid-repair-pipeline-and-llm-syntax-healing.md) |
| 4.142 手机端切换引擎与 Fork 分支系统返回键直达首页与草稿无损继承（replaceState 历史栈覆盖 · 根除回溯原主会话 · 抽屉虚拟历史前置出栈 · 切引擎正文与图片草稿迁移 · 契约 69） | [04-142-mobile-fork-and-engine-switch-back-to-home.md](04-142-mobile-fork-and-engine-switch-back-to-home.md) |
| 4.143 移动端 BrandSpinner 品牌星芒加载图标配色全链路收敛 · 消除浅色模式下继承 currentColor 导致的墨色发黑 · 全应用页面大占位与活动窗统一绑定品牌主体色 var(--accent) / var(--brand-star) | [04-143-mobile-brand-spinner-accent-color-unification.md](04-143-mobile-brand-spinner-accent-color-unification.md) |
| 4.144 移动端赛马全链路 UI 视觉重构 · 天体引力公转星轨 Loading 动效 · 赛马详情页阶段状态机与进度面板 · 手机端首发赛马宿主会话自动命名 | [04-144-mobile-race-ui-and-host-auto-title.md](04-144-mobile-race-ui-and-host-auto-title.md) |
| 4.145 移动端首屏加载窗口触控打断机制与构建自包含化（加载期触摸手势全量捕获 · 消除内容落地视口强拽回底部 · vitest/jsdom 独立依赖补齐） | [04-145-mobile-loading-window-touch-interrupt-and-standalone-build.md](04-145-mobile-loading-window-touch-interrupt-and-standalone-build.md) |
| 4.146 移动端赛马 AI 初审流式输出实时预览 · 锁屏与断连赛马列表保留及回前台补拉自愈 · 完赛冲线角色直播加载分流与失败重试 | [04-146-mobile-race-prejudge-stream-preview-and-recovery.md](04-146-mobile-race-prejudge-stream-preview-and-recovery.md) |
| 4.147 赛马角色消耗展示层归并宿主用量 · Codex 后台子代理账本终结减记 · 角色回合后台挂起绝对超时与初审重启恢复 | [04-147-race-usage-merge-and-background-drain-deadlock-cure.md](04-147-race-usage-merge-and-background-drain-deadlock-cure.md) |
| 4.148 移动端定时任务与赛马发令输入框语音输入（STT）· 提交自动收录防丢 · 弹层生命周期安全销毁与系统返回键分层拦截 | [04-148-mobile-cron-and-race-fire-voice-input.md](04-148-mobile-cron-and-race-fire-voice-input.md) |
| 4.149 权限弹窗危险脚本与命令 AI 意图与安全风险解读 · 升级通用轻量辅助模型配置 · 异步后台分析与就地展开 | [04-149-permission-script-explain-and-auxiliary-model.md](04-149-permission-script-explain-and-auxiliary-model.md) |
| 4.150 新建会话常驻隔离 Worktree 开关与一步直达 · 移动端目标级创建状态分流与就地 Loading 反馈 · 消除点项目误转 Chat 卡困惑 | [04-150-new-session-persistent-worktree-and-target-loading-parity.md](04-150-new-session-persistent-worktree-and-target-loading-parity.md) |
| 4.151 移动端赛马决策审计与产物审阅全闭环 · 人工放行二段确认 · 选手剔除重试与初审采纳 · 泳道直播按需快轮询与 tail 截断 · 型号名自适应收缩与多余省略号根除（契约 257） | [04-151-mobile-race-decision-audit-and-tail-stream.md](04-151-mobile-race-decision-audit-and-tail-stream.md) |
| 4.152 跨端 RPC null 语义保真契约与移动端回退快照缺损容错防御降级 | [04-152-cross-platform-rpc-null-parity-and-mobile-undo-fallback.md](04-152-cross-platform-rpc-null-parity-and-mobile-undo-fallback.md) |
| 4.153 移动端赛马结果卡跨端投影与同构渲染 · 泳道进行态角色圆片星轨环绕 · 宿主会话完赛最终方案常驻入口 · 产物芯片引擎模型标识 | [04-153-mobile-race-result-card-and-lane-polish.md](04-153-mobile-race-result-card-and-lane-polish.md) |
| 4.154 会话展示时间与家族排序键解耦 · computeFamilyTimestamps 排序期家族推导 · 彻底消除旧版物理 bumpChain 覆写父级真实更新时间 | [04-154-session-display-time-and-family-sort-decoupling.md](04-154-session-display-time-and-family-sort-decoupling.md) |
| 4.155 跨端项目路径键规范化与会话分组收敛 · normalizeWorkspacePath 主机源头落盘守卫 · projectGroups 跨端同源比较键 · 根除正反斜杠大小写同目录拆分两个同名分组 | [04-155-project-grouping-path-key-normalization-and-cwd-guard.md](04-155-project-grouping-path-key-normalization-and-cwd-guard.md) |
| 4.156 跨引擎子代理/后台派发回执正名与后台活跃生命周期契约 · Kimi 等待卡任务具名化 · 双端展开态「任务/结果」状态机 | [04-156-subagent-receipt-and-background-lifecycle-parity.md](04-156-subagent-receipt-and-background-lifecycle-parity.md) |
| 4.157 双端工具与任务卡片失败态去红色边框 · 中性纤细边框收敛 · 显式红色 Failed 状态文字契约 | [04-157-failed-card-neutral-border-and-text-only-error-state.md](04-157-failed-card-neutral-border-and-text-only-error-state.md) |
| 4.158 移动端会话列表树形血统导轨架构重构 · 彻底解决间隙断裂与变色 · 16px 大圆角与主卡左缘共线贯通 · 折叠态金色品牌高亮与去悬空孤立线 | [04-158-mobile-session-tree-and-branch-rail-polish.md](04-158-mobile-session-tree-and-branch-rail-polish.md) |
| 4.159 跨端图片灯箱受控画廊与多图连续切换 · 桌面键盘与悬浮箭头寻址 · 移动端水平滑动手势换图 · 损坏槽位自动跳过与占位分流 | [04-159-cross-platform-lightbox-gallery-and-image-switching.md](04-159-cross-platform-lightbox-gallery-and-image-switching.md) |
| 4.160 移动端赛马调整选手与环节重跑 · 错误横幅恢复通道 · 赛马统计卡显示币种双端对齐 | [04-160-mobile-race-tune-rerun-and-stats-currency-parity.md](04-160-mobile-race-tune-rerun-and-stats-currency-parity.md) |
| 4.161 移动端赛马执行过程抽屉与主对话统一流渲染管线 · StreamItems 公共出口抽象 · 思考折叠与活动窗同构 · 抽屉内审批直通横幅 | [04-161-mobile-race-lane-sheet-stream-items-pipeline.md](04-161-mobile-race-lane-sheet-stream-items-pipeline.md) |
| 4.162 移动端变更对比在途状态保持 · 首个变更块单次定位 · 上下文折叠保留 · 右上角关闭按钮视觉对齐 | [04-162-mobile-workspace-diff-scroll-preserve-and-close-align.md](04-162-mobile-workspace-diff-scroll-preserve-and-close-align.md) |
| 4.163 浏览器与桌面控制稳定性加固（内置浏览器可见性等待事件驱动与 12s 熔断 · 截屏锁屏守卫与空帧重试 · 侧车连续超时看门狗 · 截图超限两档降编与推流日志节流） | [04-163-browser-and-computer-stability-and-watchdog.md](04-163-browser-and-computer-stability-and-watchdog.md) |
| 4.164 上下文压缩结果前后对称百分比与释放量全引擎统一展示 · 根除单百分比歧义 · Codex / Claude / Kimi KAP / omp 跨引擎对齐与优雅降级 | [04-164-context-compaction-symmetric-percentage-parity.md](04-164-context-compaction-symmetric-percentage-parity.md) |
| 4.165 桌面端代码变更 diff 视图三档布局切换 · 单栏统一 / 左右两栏 / 上下两栏 · 纵向滚动实时同步横向各自独立 · 斜纹占位行与批注等高占位 | [04-165-desktop-workspace-diff-layout-switch.md](04-165-desktop-workspace-diff-layout-switch.md) |
| 4.166 衍生会话定时任务去向一次性把关行条 CronRail · 会话专属定时任务视图精简与去全部跳转 · 抽屉信息与操作层级分流 | [04-166-cron-rail-and-scoped-session-cron-view.md](04-166-cron-rail-and-scoped-session-cron-view.md) |
| 4.167 桌面端 opencode 模型选择与思考深度收归统一 ModelPicker · 复合算力仪表盘与 Provider 分组归并 · 移动端 Sidechat 输入框圆角与底栏规范收口 | [04-167-opencode-model-picker-unified-and-sidechat-layout-parity.md](04-167-opencode-model-picker-unified-and-sidechat-layout-parity.md) |
| 4.168 移动端赛马全链路回路与克制苹果风重构 · 首页专属赛马看板条与已归档已删除排除 · 赛马大厅极简克制苹果风重构与执行过程正名 · 桌面侧栏会话行赛马徽标 | [04-168-mobile-race-navigation-loop-and-restrained-ui.md](04-168-mobile-race-navigation-loop-and-restrained-ui.md) |
| 4.169 移动端会话流与侧聊对话顶部动态羽化渐变遮罩 · 消除滚出 Header 文本硬切 · 与首页同构 36px 平滑淡出 · 最顶端实色保真 | [04-169-mobile-conversation-top-mask-feathering.md](04-169-mobile-conversation-top-mask-feathering.md) |
| 4.170 移动端弹层下拉手势移除与去横条 · Header下方去线 · 独立关闭按钮与回退拦截闭环 | [04-170-mobile-sheet-pull-to-dismiss-removal-and-header-delimiters.md](04-170-mobile-sheet-pull-to-dismiss-removal-and-header-delimiters.md) |
| 4.171 移动端首页 Tab 栏下方动态羽化渐变遮罩 · 消除卡片上滑硬切 · 上下 36px 对称羽化 · 顶端实色保真与 Tab 切换自愈 | [04-171-mobile-home-top-mask-feathering.md](04-171-mobile-home-top-mask-feathering.md) |
| 4.172 移动端通知 Tab 栏目移除与 4-Tab 黄金等分布局 · 告别低频只读已读日志堆 · 彻底释放 25% 顶栏排版宽度 · CronCard 组件解耦与底层推送对账保真 | [04-172-mobile-notification-tab-removal-and-four-tab-layout.md](04-172-mobile-notification-tab-removal-and-four-tab-layout.md) |
| 4.173 移动端模型与思考深度选择器纯净微排版 · 去除生硬斜线与箭头 · 零底色无大胶囊 · 忠实色彩语义与字阶微差 · 根除末字羽化发虚缺陷 | [04-173-mobile-model-effort-picker-pure-layout-and-truncation.md](04-173-mobile-model-effort-picker-pure-layout-and-truncation.md) |
| 4.174 向用户提问自定义回答全链路持久化与状态机闭环 · SessionManager answeredNote 记账与 '__note__' 哨兵 · Kimi KAP permission.resolved note 透传 · 根除无预设选项自定义作答误判已跳过 | [04-174-ask-user-custom-reply-persistence-and-state-parity.md](04-174-ask-user-custom-reply-persistence-and-state-parity.md) |
| 4.175 手机端提问级回退原图附件 Base64 提取与输入框草稿恢复闭环 · 桌面物理路径转 Data URL · 移动端 handleConfirmUndo 图片草稿与聚焦对齐 | [04-175-mobile-undo-prompt-image-draft-restoration.md](04-175-mobile-undo-prompt-image-draft-restoration.md) |
| 4.176 双端代码编辑卡片真实数据呈现 · 去伪 M 状态字母与三槽列位保位 · 主进程 LCS 行数同源补算 · 展开 Diff 行级折叠与未改动行收拢 | [04-176-edit-card-diff-hunk-folding-and-count-parity.md](04-176-edit-card-diff-hunk-folding-and-count-parity.md) |
| 4.178 双端赛马横条 TopRails 架构重塑与原地手风琴展开 · 告别悬浮浮层与底部抽屉 · 统一贴合输入框上卡 · 点击原地平滑展开态势 | [04-178-race-bar-toprails-in-place-accordion-parity.md](04-178-race-bar-toprails-in-place-accordion-parity.md) |
| 4.179 桌面端工作区文件预览 Ctrl+A 选区收敛与大文件全文复制 · 根除页面外壳越界全选 · 源码/Markdown/HTML 沙箱模式分流 · 快捷键清单收录 | [04-179-desktop-workspace-file-preview-select-all-parity.md](04-179-desktop-workspace-file-preview-select-all-parity.md) |
| 4.180 各类魔法贴原内容查看大窗 · 提问回退选区快照保真 · 页面批注打通与截断知情权 | [04-180-magic-chips-viewer-and-undo-selections-parity.md](04-180-magic-chips-viewer-and-undo-selections-parity.md) |
| 4.181 browser/computer 工具层错误扫描 skill（browser-computer-errors · 读时归一 · 错误签名去重聚合 · 项目级 agents skill） | [04-181-browser-computer-errors-scan-skill.md](04-181-browser-computer-errors-scan-skill.md) |
| 4.182 移动端长对话首屏加载与流式上滑两级打断与回滚复挂状态机（upwardGesture 与 userInterrupt 信号解耦 · 捕获阶段监听 · 向下回滚手势复挂门禁 · 首屏校准避让） | [04-182-mobile-scroll-two-stage-interrupt-and-rearm-guard.md](04-182-mobile-scroll-two-stage-interrupt-and-rearm-guard.md) |
| 4.183 移动端文件与变更弹窗仅点击 X 按钮关闭（禁用向下滑动与遮罩误触 · 统一关闭入口与单测保障） | [04-183-mobile-workspace-files-sheet-close-only-by-x.md](04-183-mobile-workspace-files-sheet-close-only-by-x.md) |
| 4.184 双端会话操作菜单四大逻辑区块分组与通透微线重构 · DotMenu divider 分隔线支持 · 自动化与数据流出有序分流 · 移动端会话内归档入口补齐与体验收口 | [04-184-session-menu-grouping-and-dividers-parity.md](04-184-session-menu-grouping-and-dividers-parity.md) |
| 4.185 桌面端侧栏状态指示与归档按钮 17px 定宽插槽中线贯通及二段确认状态机收口 | [04-185-sidebar-indicator-slot-alignment-and-archive-confirm.md](04-185-sidebar-indicator-slot-alignment-and-archive-confirm.md) |
| 4.186 桌面工作区文件树内联新建文件/文件夹与智能目标推导 · VS Code 同款交互 · 主进程 fsGuard 闸口防覆 · 刷新 BrandSpinner Loading 闭环 | [04-186-workspace-filetree-inline-create-and-smart-target.md](04-186-workspace-filetree-inline-create-and-smart-target.md) |
| 4.187 OMP 引擎后台任务账本同回合轮询终态收账与 ACP 空闲期缺口闭环 | [04-187-omp-background-ledger-same-turn-settle.md](04-187-omp-background-ledger-same-turn-settle.md) |
| 4.188 浏览器网络请求数据访问审批会话级授权与独立归键（get_network includeBody 本会话允许 · 域级别精准授权与摘要档互不连带 · 保持 localStorage 存储 values 强制逐次审批安全红线） | [04-188-browser-network-body-session-grant-and-gate.md](04-188-browser-network-body-session-grant-and-gate.md) |
| 4.189 回合错误自动重试机制与生命周期控制（瞬时错误指数退避续跑 · 重试中未读静默防打扰 · 错误卡倒计时与执行中就地取消 · 队列阻塞与模型隔离安全红线 · 默认 5 次） | [04-189-turn-error-auto-retry-and-cancel.md](04-189-turn-error-auto-retry-and-cancel.md) |
| 4.190 多引擎子代理角色配置与内置角色模型覆盖体系（Claude 动态下发 · OMP/Codex/OpenCode 内置角色只选模型 · Kimi 统一次级模型 · 会话级独立覆盖与任务卡指标回填） | [04-190-multi-engine-subagent-roles-and-builtin-models.md](04-190-multi-engine-subagent-roles-and-builtin-models.md) |
| 4.191 计划批注驳回与审批卡生命周期闭环（批注重审按 body 精确配对结束挂起卡 · reject 类选项应答 · Claude 回合内 deny message 附批注直接修订 · 多引擎计划驳回闭环） | [04-191-plan-annotation-rejection-and-approval-closure.md](04-191-plan-annotation-rejection-and-approval-closure.md) |
| 4.192 移动端 Sidechat 语音输入接入与应用内删除确认模态窗（STT 实时转写微抽屉 · 录音雷达动效 · 自动收敛发信 · 废除 window.confirm 替换应用内弹窗 · 独立返回键栈帧） | [04-192-mobile-sidechat-voice-input-and-in-app-delete-confirm.md](04-192-mobile-sidechat-voice-input-and-in-app-delete-confirm.md) |
| 4.193 移动端纯图片消息发送与服务端 RPC 校验全链路放行（Image-Only Prompt · 多处输入区放宽门禁 · session.send/enqueue/steerQueued 放行 hasAttachments） | [04-193-mobile-image-only-prompt-dispatch-and-rpc-gate-relaxation.md](04-193-mobile-image-only-prompt-dispatch-and-rpc-gate-relaxation.md) |
| 4.194 定时任务列表标题全局运行中 BrandSpinner 动效指示（双端对齐 · 桌面 ScheduledView 与手机端 CronSheet · 非编辑态感知后台任务执行 · 编辑态互斥防歧义） | [04-194-cron-list-header-running-brand-spinner.md](04-194-cron-list-header-running-brand-spinner.md) |
| 4.195 Tip 悬浮组件内容尺寸变化自适应重定位（二段确认文案动态切换 · useLayoutEffect 绘制前重算锚定 · 坐标防抖阻断重渲染循环） | [04-195-tip-content-resize-adaptive-reposition.md](04-195-tip-content-resize-adaptive-reposition.md) |
| 4.196 移动端 WebAPK 独立窗口状态栏底色降级与图标高对比度收口（Chromium 锁色缺陷收敛 · manifest theme_color 与 background_color 同步为 #1b1814 · 解决深底深字不可读） | [04-196-mobile-webapk-statusbar-theme-fallback-and-contrast.md](04-196-mobile-webapk-statusbar-theme-fallback-and-contrast.md) |
| 4.197 移动端全面消除系统原生单选与确认弹层（SelectSheet / MobileSelect / ConfirmDialog · 覆盖设置/定时任务/推送/配对全场景 · 毛玻璃遮罩 · 触觉反馈与系统返回键拦截） | [04-197-mobile-in-app-select-sheet-and-confirm-dialog.md](04-197-mobile-in-app-select-sheet-and-confirm-dialog.md) |
| 4.198 移动端上下文占用圆环（ContextRing）主动压缩与远程 session.compact 全链路闭环（消除「请在桌面端操作」单向死胡同 · 180s 宽裕超时 · 4009 busy 互斥与引擎能力提示） | [04-198-mobile-context-ring-compact.md](04-198-mobile-context-ring-compact.md) |
| 4.199 浏览器与桌面控制 Token 效率与可靠性重构（Computer Use tree-first 感知 + screen 物理坐标默认 + 像素验证降级 · Browser Use 60k 大载荷落盘 + ≤600ms DOM 静默 settle + 快照降级链 + find 祖先路径 · 本地代理层历史图片迟滞剥离） | [04-199-browser-computer-token-efficiency-and-reliability.md](04-199-browser-computer-token-efficiency-and-reliability.md) |
| 4.200 移动端网络层性能优化 · WebSocket 帧压缩 · Caddy 细粒度缓存与预压缩 · 路由与组件级懒加载拆包 | [04-200-mobile-network-caching-and-bundle-optimization.md](04-200-mobile-network-caching-and-bundle-optimization.md) |
| 4.201 移动端远程终端触控原生滚动穿透与包含块遮罩 Portal 提升（xterm 屏幕层 pointer-events 穿透 · 1:1 原生手势与平台惯性 fling · 宿主点按补偿聚焦唤起键盘 · Header 毛玻璃包含块逃逸 · 彻底解决滑动卡顿与无法回滚） | [04-201-mobile-terminal-touch-scroll-and-portal-modals.md](04-201-mobile-terminal-touch-scroll-and-portal-modals.md) |
| 4.202 内置浏览器弹出页（popup / window.open / target=_blank）完整支持与纯决策分流（about:blank/blob:/data:/POST 原生客窗放行 · SSO 与对话框尺寸保真 · 外链转应用内新标签 · did-create-window 全生命周期纳管与防孤儿） | [04-202-builtin-browser-popup-window-open-policy.md](04-202-builtin-browser-popup-window-open-policy.md) |
| 4.203 OMP 引擎子代理实际解析模型（resolvedModel）提取与任务卡徽标回填（单发直显 · 批量 fanout 槽位逐卡匹配 · 进度与终态常驻 · 真实上报模型对齐） | [04-203-omp-subagent-resolved-model-badge.md](04-203-omp-subagent-resolved-model-badge.md) |
| 4.204 桌面端远程连接设置凭据交互容错与状态透明化（Host Secret 读取/轮换显式错误反馈 · 未配置空态显式化 · 未展开前置重新生成 · 中继输入框无歧义纯净化） | [04-204-remote-settings-secret-error-state-and-placeholder-cleanup.md](04-204-remote-settings-secret-error-state-and-placeholder-cleanup.md) |
| 4.205 内置局域网中继端口占用自愈与父进程看门狗（EADDRINUSE 自动回收 · 孤儿与僵尸两级处置 · 父死自杀看门狗 · 回归单测保障） | [04-205-lan-relay-port-reclaim-and-watchdog.md](04-205-lan-relay-port-reclaim-and-watchdog.md) |
| 4.206 侧栏会话成员谓词与展示集同源收口（isSidebarMember 权威收归 · 隐藏会话不占位 · 工作区/项目移除守卫解卡 · 快捷键精准导航） | [04-206-sidebar-member-predicate-and-parity.md](04-206-sidebar-member-predicate-and-parity.md) |
| 4.207 总控台会话卡片右上角操作悬浮置换与键盘流一键追加（s 键直达 steer 弹层 · 操作胶囊右上角置换不占高 · 状态指示器与侧栏同构） | [04-207-mission-control-steer-shortcut-and-card-hover-action.md](04-207-mission-control-steer-shortcut-and-card-hover-action.md) |
| 4.208 会话用量悬浮小窗锁定常驻与外部点击关闭（pinnedRef 锁定状态机 · 展开态点击升级为常驻 · 避免误移出即关 · pointerdown 捕获判定） | [04-208-session-usage-chip-pin-and-click-outside.md](04-208-session-usage-chip-pin-and-click-outside.md) |
| 4.209 移动端软键盘动态避让内核盲区保底与布局底盒差值测算（真实 body bottom 差值计算 · 无信号内核 40% 保守垫高兜底 · 失焦归零与精确让位 · 底部面板全量抬升） | [04-209-mobile-keyboard-inset-blind-fallback-and-layout-bottom.md](04-209-mobile-keyboard-inset-blind-fallback-and-layout-bottom.md) |
| 4.210 双端 Codex 现代几何层级重塑 · 同心圆环律与垂直贯穿对齐 · 文本输入呼吸安全区 · 贴底抽屉 20px 黄金圆角 · 移动端未安装引擎过滤 | [04-210-codex-style-geometry-hierarchy-and-alignment-parity.md](04-210-codex-style-geometry-hierarchy-and-alignment-parity.md) |
| 4.211 输入框文件与目录魔法贴同路径多胶囊支持 · 消除人为去重限制 · 粘贴结构化还原与发送标记对齐 | [04-211-composer-multi-chip-same-path.md](04-211-composer-multi-chip-same-path.md) |
| 4.212 右侧面板 DockReveal 轨道右对齐锁死与全端动效平滑缓动曲线统一（根除收合向左倒吸抽搐与双向收拢假象 · 侧栏分组折叠 240ms cubic-bezier 升级 · 移动端 Tab 药丸与页面切换缓动对齐 · 契约 139） | [04-212-dock-reveal-grid-alignment-and-cross-platform-motion-easing.md](04-212-dock-reveal-grid-alignment-and-cross-platform-motion-easing.md) |
| 4.213 屏幕边缘发光指示（ControlGlow）范围配置化（分控制源控制 · browser/computer use 执行可见性提示分级 · 4 档偏好切换 · 设置持久化与首帧未回流安全兜底） | [04-213-control-glow-scope-configuration.md](04-213-control-glow-scope-configuration.md) |
| 4.214 移动端与桌面端已归档会话批量多选与按项目一键全选管理体系（Radio-Checkbox 视觉心智 · 项目三态联动全选 · 移动端多选吸底操作栏与返回键拦截 · 左右滑动手势互斥 · 批量还原与删除二次确认） | [04-214-archived-sessions-batch-selection-and-project-select-all.md](04-214-archived-sessions-batch-selection-and-project-select-all.md) |
| 4.215 系统窗口控制三键区（WCO）全透明与拖拽标题条安全区让位（titleBarOverlay 背景透明 · 控制光晕边缘连续穿透 · 标题条 titlebar-right-inset 让位 · 通知中心铃铛遮挡根治修复 · 契约 144） | [04-215-wco-transparent-overlay-and-titlebar-safe-inset.md](04-215-wco-transparent-overlay-and-titlebar-safe-inset.md) |
| 4.216 Codex 原生协作 Plan 模式接入与正文启发式门禁收口（collaborationMode 协议下发 · 原生 Plan item 权威全文提取 · 彻底根除普通长回复误判 PlanDoc · 契约 146） | [04-216-codex-native-collaboration-plan-mode.md](04-216-codex-native-collaboration-plan-mode.md) |
| 4.217 聊天 HTML 代码块沙箱实时预览与全屏放大查看（cs-preview 响应头 CSP / srcdoc + 注入 meta CSP 双载体 · 文档/片段/非 HTML 三态分类 · 流式期作者脚本禁执行 · 手势画布与交互双模 · 长文档顶边对齐与原生滚动收口 · 契约 147/148） | [04-217-html-sandbox-preview-and-zoom.md](04-217-html-sandbox-preview-and-zoom.md) |
| 4.218 子代理执行过程转录流采集与双端对话视图渲染（TaskCard 全保真转录 · buildStream/foldFinishedTurns 统一管线复用 · 桌面就地展开加全屏模态 · 移动端贴底大抽屉 · 契约 150） | [04-218-subagent-execution-process-transcript-and-zoom.md](04-218-subagent-execution-process-transcript-and-zoom.md) |
| 4.219 内置浏览器页面操作录制（录制用户演示流程为结构化步骤序列 · 零干扰旁路采集 · 采集期就地脱敏 · 主进程单命令级人机打标 · 跨导航续接与切 tab 暂停不取消 · 缩略图中转与交付后永久保留 · tochat 死接缝激活） | [04-219-page-action-recording.md](04-219-page-action-recording.md) |
| 4.220 Codex 原生 Goal 运行时中途替换与双端分流闭环（supportsLiveGoalEdit 能力真源 · inFlight 非阻塞直发 · busy 编辑入口守卫 · 移动端同构与 RPC 穿透 · 契约 158） | [04-220-codex-native-goal-live-edit-and-dispatch-parity.md](04-220-codex-native-goal-live-edit-and-dispatch-parity.md) |
| 4.221 导航期覆盖层清理与新建会话落地页单一真源（openNewSession 统一出口 · closeNavigationOverlays 覆盖层自动退火 · 托盘/Ctrl+N/右键打开/切会话全链路防遮挡 · openSettings 反向盖层清理 · 契约 159） | [04-221-navigation-overlay-cleanup-and-new-session-ssot.md](04-221-navigation-overlay-cleanup-and-new-session-ssot.md) |
| 4.222 全应用状态落盘原子化与远程身份独立存储（atomicFile.ts · 根除 ENOSPC 磁盘写满 0 字节截断 · settings 与 remote-identity.json 分离 · 损坏留证与启动告警 · 心跳降频 · 多链路分腿状态可视化 · 契约 160） | [04-222-atomic-file-persistence-and-remote-identity-isolation.md](04-222-atomic-file-persistence-and-remote-identity-isolation.md) |
| 4.223 影子 git 四道容量闸门与磁盘防护（盘根瞬时拒用 · 工作树规模扫描 · 磁盘空闲地板 · 仓库上限 · 判拒销毁遗留库 · 判拒改**工作区级行条**双端呈现 + 关闭签名记忆 · settings.shadowGit 配置化） | [04-223-shadow-git-capacity-guard-and-disk-protection.md](04-223-shadow-git-capacity-guard-and-disk-protection.md) |
| 4.224 内置浏览器全量权限自绘确认闸与本对话记忆体系（openExternal / 地理位置 / 通知 / 媒体设备 / 指针锁定 / 全屏 / 未知权限兜底 · 双窗同构覆盖 · SSO 客窗路由 · 本对话×权限记忆 · 彻底淘汰原生 MessageBox · 契约 161） | [04-224-builtin-browser-unified-permission-dialog.md](04-224-builtin-browser-unified-permission-dialog.md) |
| 4.225 输入框占位符（placeholder）对比度与全端 ink-faint 规范收口（彻底根除暗色下 placeholder:text-ink-soft 伪正文混淆 · Tailwind 构建覆盖防御 · index.css 强制锁定 · 移动端同步基准 · 契约 162） | [04-225-placeholder-contrast-and-ink-faint-standard.md](04-225-placeholder-contrast-and-ink-faint-standard.md) |
| 4.226 移动端文件引用与选区批注魔法贴全链路流转与快照查看（@shared 纯逻辑唯一真源 · 输入框胶囊行 · 气泡文件点击预览 · 选区按需拉取 SelectionViewSheet · 回退与队列编辑原位重建 · 契约 164） | [04-226-mobile-magic-chips-flow-and-snapshot-viewer.md](04-226-mobile-magic-chips-flow-and-snapshot-viewer.md) |
| 4.227 移动端提问气泡实体灰阶重塑与吸顶胶囊右对齐同构（提问气泡中性底阶梯 · 极淡微边框与环境阴影 · 对称大超椭圆 · pt-3 pb-1 呼吸留白节奏 · QuestionPin 右对齐同轴与去箭头 · 契约 165） | [04-227-mobile-user-bubble-contrast-and-question-pin-parity.md](04-227-mobile-user-bubble-contrast-and-question-pin-parity.md) |
| 4.228 移动端用户提问 sent as goal 底部对齐与桌面同构（Target 图标 · 气泡外层右下对齐 · 国际化词条补齐 · 契约 169） | [04-228-mobile-user-bubble-sent-as-goal-parity.md](04-228-mobile-user-bubble-sent-as-goal-parity.md) |
| 4.229 桌面端输入框草稿胶囊与正文穿插顺序保真与批量选区事务化对账（ChipDraftSnapshot · draftSegments · setSegments preserveWhitespace · 批量补插事务化防逐颗误剪枝 · 契约 170） | [04-229-composer-ordered-draft-segments-and-batch-sel-reconcile.md](04-229-composer-ordered-draft-segments-and-batch-sel-reconcile.md) |
| 4.230 Claude Code 模型友好显示名与网关别名映射单一真源（@shared/claudeModelLabels · SessionRuntimeView models.labels 投影 · 移动端同构展示与搜索 · Default 双语 · 契约 171） | [04-230-claude-model-labels-shared-source-and-mobile-parity.md](04-230-claude-model-labels-shared-source-and-mobile-parity.md) |
| 4.231 双端长文输入框光标落点继承与末尾兜底状态机（caretTextOffset · 用户主动落点解耦 · 挂载阶段 setSelectionRange · 消除 autoFocus 恒落开头 · 契约 172） | [04-231-expand-input-caret-inheritance-and-boundary.md](04-231-expand-input-caret-inheritance-and-boundary.md) |
| 4.232 外部目标项目事件幂等去重与新建会话路由防回退（sendExternalFolderToRenderer 统一出口 · 10s 幂等时间窗口 · Windows 大小写不敏感规范化 · 根除单实例自愈重试多次派发 second-instance 导致新建会话被二次拉回新建页 · 契约 174） | [04-232-external-folder-dedupe-and-new-session-route.md](04-232-external-folder-dedupe-and-new-session-route.md) |
| 4.233 移动端会话页＋菜单 CSS 上下文锚定重构与弹层静止态几何防抖（根除 ＋ 菜单弹出左右位移 · 触发钮 active:scale 中间态补偿 anchorPoint · 锚定角 transformOrigin 进场消扫 · 契约 175） | [04-233-mobile-plus-menu-css-anchor-and-popup-jitter.md](04-233-mobile-plus-menu-css-anchor-and-popup-jitter.md) |
| 4.234 移动端触觉反馈（Haptics）地毯式对齐收口与全交互链路覆盖（三大类冲击与通知规范分级 · TopRails 各行条/等待队列补齐 · 消息流正文思考/摘要/工具/代码折叠全量贯穿 · 首页与会话树折叠对齐 · 工作区抽屉 Tab/目录树对齐 · 底栏与标题菜单全交互链路闭环 · 契约 176） | [04-234-mobile-haptics-carpet-parity-and-coverage.md](04-234-mobile-haptics-carpet-parity-and-coverage.md) |
| 4.235 移动端归档中间层会话树层级塌陷根治 · 会话全量宇宙装配与归档投影乐观对齐（mergeSessionUniverse 纯函数 · treeUniverse 祖先上溯穿透 · 归档瞬间乐观投影 · HomePage 与 SessionPickerSheet 双端一致性收口 · 契约 183） | [04-235-mobile-session-tree-archive-universe-and-hierarchy-parity.md](04-235-mobile-session-tree-archive-universe-and-hierarchy-parity.md) |
| 4.236 自动化任务体系正名「定时任务」→「自动任务 / Automations」（模块能力演进超出初始边界 · 双端全量用户可见文案重构 · 主进程通知同源升级 · 代码标识保持零 churn 稳定 · 契约 184） | [04-236-automations-module-renaming-and-visibility-parity.md](04-236-automations-module-renaming-and-visibility-parity.md) |
| 4.237 跨端工作区与项目路径展示基名单一真源与盘根防空收口（@shared/remote pathBaseName 纯函数 · 根除 Windows 磁盘根 C:\ 与尾部分隔符路径致侧栏等处标题空白 · 桌面侧栏/新建/归档/总控台/全局搜索/文件树/工作区弹窗与移动端搜索/终端/项目分组全链路收拢 · opencode 目录入参卡片标题防空 · 契约 185） | [04-237-cross-platform-path-basename-and-root-title-parity.md](04-237-cross-platform-path-basename-and-root-title-parity.md) |
| 4.238 移动端底部栏常驻用量图标与桌面端同构对齐（CircleGauge 图标统一 · 设置左侧常驻布局 · 点击直达用量统计抽屉 · 互斥关闭状态机 · 更多菜单冗余用量入口移除 · 契约 186） | [04-238-mobile-bottom-bar-usage-icon-and-desktop-parity.md](04-238-mobile-bottom-bar-usage-icon-and-desktop-parity.md) |
| 4.239 思考深度全档位中性排版与流光/特异高亮彻底收敛（静态配置去动效 · 消除伪进行态隐喻 · 彻底去除加粗与特异染色 · 最大档与普通档完全同色同字阶 text-ink-soft · 双端输入框底栏视觉纯净克制 · 契约 107 与动效红线收口） | [04-239-thinking-effort-pure-neutral-styling-and-shimmer-removal.md](04-239-thinking-effort-pure-neutral-styling-and-shimmer-removal.md) |
| 4.240 数据目录迁移增强目标预检与无损复制机制（inspectDataDir 写权限探测与磁盘空间测算 · 空间与权限前置拦截 · 预检 checking 动效与请求序号防抖 · process.noAsar 旁路 · node_modules 任意层级排除 · 符号链接不穿透 · dirSize 迁移专用预扫 · 契约 187） | [04-240-data-dir-migration-preflight-and-lossless-copy.md](04-240-data-dir-migration-preflight-and-lossless-copy.md) |
| 4.241 双端归档会话批量删除全局互斥闸与实时进度及随时中止体系（单一中枢 runDeleteFlow · 实时对账防误杀 · 全局排他锁 · 随时停止中断与结算汇报 · 清空全部独立模态确认面 · 契约 188） | [04-241-archived-sessions-batch-delete-mutex-progress-and-abort.md](04-241-archived-sessions-batch-delete-mutex-progress-and-abort.md) |
| 4.242 全引擎子代理真实派发任务书（taskPrompt）捕获与双端任务卡及转录流首条保真体系（抽取 StreamPane 只读消息流阅读容器 · Claude 自定义子代理出厂模板恢复 · 契约 189） | [04-242-subagent-task-prompt-capture-and-stream-pane-parity.md](04-242-subagent-task-prompt-capture-and-stream-pane-parity.md) |
| 4.243 引擎原生 Goal 模式入口显隐能力门禁与不支持整体隐藏体系（支持保留与不支持隐藏 · 消除底栏置灰与菜单禁用不一致割裂 · 废弃不支持提示与死词条清理 · 活跃目标防御性例外保留 · 契约 190） | [04-243-goal-mode-capability-gating-and-unsupported-entry-hiding.md](04-243-goal-mode-capability-gating-and-unsupported-entry-hiding.md) |
| 4.244 移动端边到边沉浸式软键盘接管与动效同频体系（VirtualKeyboard API 主动接管 · 边到边安全区自适应介入 · 单例引用计数退订 · 热路径防重排与 env 兜底 · data-kb-takeover 动效同频消除追赶 · 契约 191） | [04-244-mobile-keyboard-virtualkeyboard-api-takeover-and-easing-sync.md](04-244-mobile-keyboard-virtualkeyboard-api-takeover-and-easing-sync.md) |
| 4.245 总控台卡片「已完成」徽章配色收口与状态映射解耦（消除同文案异色 · idle/closed 统归绿色 bg-ok · 隔离底层引擎生命周期干扰 · 未读黄点与 TODO 进度条正交独立 · 契约 192） | [04-245-mission-control-completed-status-badge-unification.md](04-245-mission-control-completed-status-badge-unification.md) |
| 4.246 移动端系统公告左对齐与桌面端同构收口（后台任务完成提示去破折号与去居中 · 引擎切换 ⇄ 分割线分流 · MessageBubble system 分支与桌面 MessageItem 统一 · 契约 193） | [04-246-mobile-system-notice-left-align-and-desktop-parity.md](04-246-mobile-system-notice-left-align-and-desktop-parity.md) |
| 4.247 总控台任务终止图标与自动任务暂停图标收归 OctagonX 统一体系（以 OctagonX 为权威规范 · 彻底淘汰孤立 Power 电源键 · 消除任务停止与自动任务暂停图标不一致 · 样式对齐 text-ink-faint 与 hover 警示红 · 契约 135 & 9） | [04-247-mission-control-task-stop-and-cron-icon-unification.md](04-247-mission-control-task-stop-and-cron-icon-unification.md) |
| 4.248 移动端会话选项权限模式命名与桌面端同构收口（消除「普通 / 自动」与桌面「手动审批 / 全自动」命名分歧 · 接入 i18n permAsk / permAuto · 设置页与会话页文案统一 · 契约 194） | [04-248-mobile-permission-mode-naming-and-desktop-parity.md](04-248-mobile-permission-mode-naming-and-desktop-parity.md) |
| 4.249 桌面萌宠任务态势与总控台同源对齐及伴随气泡动态度量（@shared/boardSessions 共享展示集 · 过滤赛马角色/分支/接管祖先 · 气泡展开真实高度度量与 11px 呼吸留白同构 · 契约 195） | [04-249-desktop-pet-board-sessions-parity-and-bubble-adaptive-sizing.md](04-249-desktop-pet-board-sessions-parity-and-bubble-adaptive-sizing.md) |
| 4.250 移动端归档搜索结果卡片滑动还原与删除体系（复用 ArchivedCard 滑动内核 · 废除反向镜像 · 统一为右滑还原/左滑删除与主列表 100% 同构 · 搜索结果与分类计数实时对账 · 删除二次确认守卫 · 契约 196） | [04-250-mobile-archive-search-swipe-actions.md](04-250-mobile-archive-search-swipe-actions.md) |
| 4.251 桌面端 Sidechat 发送按钮与输入框边缘同心圆角贴合度收口（底栏内边距 px-2 pb-2 同构校准 · 消除 12px/10px 不对称偏心脱节 · 8px 全向恒定同心圆环带 · 按钮 shrink-0 弹性保护与 Tip 统一组件收归 · 契约 103） | [04-251-desktop-sidechat-send-button-concentric-corner-alignment.md](04-251-desktop-sidechat-send-button-concentric-corner-alignment.md) |
| 4.252 桌面端内置浏览器侧栏折叠态图标高亮与感知气泡（动态任务态 PlanetOrbit 星芒公转动效 · 折叠态「有已载页签」即图标高亮（无背景色，2026-09-27 改版替代原 Mac Dock 居中底点） · 加载星轨与录制红点同图标高亮并存叠加 · 结构化悬浮感知气泡 webRailTip · 契约 179） | [04-252-builtin-browser-rail-state-orbit-and-dock-dot.md](04-252-builtin-browser-rail-state-orbit-and-dock-dot.md) |
| 4.253 定时任务绑定对话选择器双向管理与整体替换语义体系（已绑定会话解禁与可取消勾选 · 组头与分支全选全量覆盖 · 底部按钮差量感知文案 · 表单整体替换契约 · 入口按钮正名「选择对话」· 契约 31） | [04-253-cron-session-picker-bidirectional-management-and-replace-semantics.md](04-253-cron-session-picker-bidirectional-management-and-replace-semantics.md) |
| 4.254 移动端自动任务选择对话二级高抽屉压制与 Segmented 严格同心圆角收口（契约 91 规范高抽屉 h-[88vh] 与 z-50 顶层遮罩 · 彻底消除背景弹窗露出顶线与平直角 · 卡片与 Header 双重 rounded-t-[20px] 保护 · Segmented 内外圆角严格几何同心） | [04-254-mobile-cron-session-picker-high-sheet-and-segmented-concentricity.md](04-254-mobile-cron-session-picker-high-sheet-and-segmented-concentricity.md) |
| 4.255 内置浏览器下载面板（工具条进度徽标 + 底部下载抽屉 + 主进程 `WebDownloadStore` 真源 · 落盘绝对路径不出主进程 · 进度 200ms 节流明细 + 计数变化才 `pushState` · 抽屉为布局行而非浮层 · 弹出窗只做入口与状态指示 · 契约 197） | [04-255-builtin-browser-download-panel.md](04-255-builtin-browser-download-panel.md) |
| 4.256 引擎后台任务表达统一 —— 标题取值 · 派发态识别 · 卡面执行态三态与微标词面去冗余（「后台」）· 移动端元数据行单行锁定 · 双端对齐（契约 199、212） | [04-256-engine-background-task-ux-parity.md](04-256-engine-background-task-ux-parity.md) |
| 4.257 引擎接入对齐体系：公共能力提取 · 逐面门禁 · `engine-onboard` skill（`toolCard.ts` 工具卡构造唯一实现 + 7 适配器迁移 · `@shared/virtualPath` 真源下沉收敛 4 份内联拷贝 · 30 面 × 7 引擎矩阵门禁「静默漏配 → 必须显式豁免」· 重复实现 denylist · 用户中止闩锁修复「中止后排队消息仍被自动派发」· kimi ACP 通道移除） | [04-257-engine-onboarding-parity-gate-and-capability-extraction.md](04-257-engine-onboarding-parity-gate-and-capability-extraction.md) |
| 4.258 移动端「提交后迟滞布局」视口锚定与超长提问限高首帧定态（真实会话数据 + 触屏仿真逐帧差分定位「提交后高度回缩把视口钳到会话末尾」· 限高三态初值即终态 + 量测移入 layoutEffect · 限高态总高恒定 220=194+26 · `SessionPage` 视口坐标锚点 + RO 离底钉回兜底 · 桌面 `MessageItem` 同构 · 契约 201） | [04-258-mobile-late-layout-anchor-and-question-clamp.md](04-258-mobile-late-layout-anchor-and-question-clamp.md) |
| 4.259 工程护栏体系化：公共件收口 · 协议 parity 门禁扩展 · i18n/替身/活计数三新门禁 · 测试「能红」纪律（契约 202~208）（`@shared/dates` / `@shared/messageFold` 唯一真源与 `fileBrandLogos`→`fileIconTable` 归并 · `handleIpc` + `summarizeIpcArgs` IPC 统一包装与安全摘要（路径原样/正文只记长度/密钥不落正文/循环引用不栈溢出）· R3 `Remote` 前缀配对 + 第二条链路 `@shared/types.ts ⇄ mobile/src/rpc/protocol.ts` + allowlist `pair` 作用域 + `--parity` 覆盖面自陈，字段级比对 70 → 105 · 新增 `scripts/ui-guard.mjs` 原生 `title=` 棘轮（基线由带日期的历史表推导，只降不升）· 新增 `test/i18nParity.test.ts` 双端 + 端内占位符双向一致 · 共享替身 `test/rpcClientMock.ts` 清掉 38 份手抄 mock 并配公开面 parity · `test/skillDocCounts.test.ts` 活计数对账与并发归因提示 · 复制反馈 hook / Composer 剪切不丢图 / 移动端回前台三通道） | [04-259-reuse-parity-gates-and-test-discipline.md](04-259-reuse-parity-gates-and-test-discipline.md) |
| 4.260 内置浏览器网络采集对齐 F12（首次导航预热闸门 · `*ExtraInfo` 补 Cookie/Sec-Fetch-* · OOPIF/Worker 子 target 归并 · 缓冲 1000 条 + 正文 8MB 预算 · 预检 type 列）（采集侧四个独立缺陷根因修复：Network 域只能随 renderer 就绪而 enable，fire-and-forget 会让首个页面请求进不可回收窗口 —— 探针实测整页 6/6 全丢 · `warmUpCapture` 先 about:blank 起 renderer 再 await enable · 子 target `Target.setAutoAttach` + 每 session enable + finally 放行 · agent CDP 桥扇出同步收窄 · `netBuffer` 纯模块双约束与两条记账唯一出口 · 契约 209） | [04-260-builtin-browser-network-capture-parity.md](04-260-builtin-browser-network-capture-parity.md) |
| 4.263 桌面端全面消除系统原生下拉与确认弹层（主题化 `Select` 替代原生 `<select>` · `ConfirmActionDialog` / `confirmStore` 应用内确认框替代 `window.confirm` / `alert` · `TimePanel` 复用与 `panelClassName` · `ui-guard` U2/U3 硬门禁 · 像素探针与可失败性自检） | [04-263-desktop-themed-select-and-in-app-confirm-dialog.md](04-263-desktop-themed-select-and-in-app-confirm-dialog.md) |
| 4.264 双端流式贴底跟随竞争收口 · `useStickToBottom` 桌面唯一实现（输入层立即打断 + 位置归属校验 + 复挂门禁三道闸 · 五份副本收口为单一实现 · 手机端 `StreamPane` 同修 · 跳转路径先打断 · 契约 221） | [04-264-desktop-scroll-follow-race-and-shared-hook.md](04-264-desktop-scroll-follow-race-and-shared-hook.md) |
| 4.265 中继链路稳定性收口与观测体系（刷新风暴双向收敛：桌面列表结构签名 + 手机 600ms 合并 · 任何 `session.meta` 补丁补推会话投影 · 退避上限 30s→8s 与纯函数曲线 · 解析体检四重覆盖守卫 · 中继原样转发与 `REPLACED_BACKOFF_MS` 保留 · 慢调用成因日志 `rpc slow` + 手机 `device.report`（含重连原因）+ `probe-relay-health.mjs` 五段探针 · 影子 git `diffStat` 路径限定 18.6s→83ms） | [04-265-relay-stability-observability-and-refresh-storm.md](04-265-relay-stability-observability-and-refresh-storm.md) |
| 4.266 移动端回答结尾统计行（TurnStats）自适应换行与 Token 统计下沉体系（基础元信息与 Token 消耗统计语义分层 · 放不下换行时 Token 统计整体下沉第二行 · 行首行尾去悬挂分割点 · pl-1 图标墨迹对齐 · 契约 229） | [04-266-mobile-turn-stats-adaptive-wrap-and-token-line-break.md](04-266-mobile-turn-stats-adaptive-wrap-and-token-line-break.md) |
| 4.267 全工程弹窗与浮层关闭按钮正圆化（rounded-full）重构与自动任务弹窗顶栏去硬线（统一消除方块悬浮背景 · 1:1 正圆图标圆钮 SSOT · 顶栏分隔线消灭与呼吸间距收口 · 契约 234） | [04-267-modal-close-button-circular-and-header-delimiters.md](04-267-modal-close-button-circular-and-header-delimiters.md) |
| 4.268 上下文压缩卡片（CompactionCard）全链路状态机与极简无嵌套排版重塑（全引擎统一 toolKind: compact · 根除正文流出与正在压缩历史残留 · 释放处增加百分比 · 彻底去除四重嵌套盒 Box-in-Box · 手机端双层绝对贯通排版 · 契约 21 升级） | [04-268-context-compaction-card-and-streamlined-ui.md](04-268-context-compaction-card-and-streamlined-ui.md) |
| 4.269 移动端子代理任务卡双行自适应重塑与长文本折叠羽化黑角根治（标题独立整行 + 角色模型元数据自适应副标 · 展开箭头去重 · 满宽流动金线修复 · 用户长气泡折叠遮罩移除 rounded-b-[22px] 消除文字截断泄露） | [04-269-mobile-subagent-card-adaptive-layout-and-bubble-mask-fix.md](04-269-mobile-subagent-card-adaptive-layout-and-bubble-mask-fix.md) |
| 4.270 移动端 DiffStat 基线垂直偏差根治与桌面端代码变更卡/TopRails 外框同轴贯通对齐（Android 字体 Fallback 1px 物理补偿 · 徽标行高 leading-none 同构 · 桌面端 TopRails mx-6 720px 同宽同轴对齐 · 各类别 Rail 右侧文字边缘 32px 与 absolute right-1 关闭按钮守卫） | [04-270-diffstat-mobile-baseline-and-desktop-rail-alignment.md](04-270-diffstat-mobile-baseline-and-desktop-rail-alignment.md) |
| 4.271 提问气泡内实体卡片边距对称与纯卡片等宽环带收口（控制台/网络/存储调试卡与批注卡消除残余 mb-2 · 纯卡片气泡 p-2.5 四向绝对等距 · UserAttachments 首项去 mt-1.5 · 契约 239） | [04-271-user-bubble-nested-card-uniform-padding.md](04-271-user-bubble-nested-card-uniform-padding.md) |
| 4.272 右侧快捷 rail 展开按钮四向 8px 恒定对称间距与居中短分割线底边像素级对齐（消除 py-2.5 导致的 2px 错位下沉 · 顶部独立 h-12 槽位 · bottom-0 inset-x-0 mx-auto h-px w-5 · 与 RightDock Tab 栏 border-b 48px 像素级绝对齐平 · w-12 定宽 48px · 契约 240） | [04-272-right-rail-expand-button-spacing-and-divider-alignment.md](04-272-right-rail-expand-button-spacing-and-divider-alignment.md) |
| 4.273 子代理内嵌卡片视图去悬浮回底 FAB 与任务卡耗时超 60 秒分秒格式化（内嵌速览与全屏大抽屉分层解耦 · 卡内展开去除 BackToBottom 消除双胞胎混淆与正文遮挡 · 抽屉保持回底能力 · 双端 TaskCard 指标行耗时接入 fmtDurationShort 消除四位数大裸秒 · 契约 241） | [04-273-subagent-card-fab-removal-and-duration-minutes-parity.md](04-273-subagent-card-fab-removal-and-duration-minutes-parity.md) |
| 4.274 手机端首页命名工作区一级位置组与工作区设置框（workspaceId 跨端投影 · PublicSettings.workspaces 下发与 Patch 排除 · 组头 Layers 图标/N 目录胶囊/左滑两段式设置 · 目录清单三源兜底 · 包含对话含置顶 · 删除能力仅桌面保留） | [04-274-mobile-workspace-position-group-and-settings-sheet.md](04-274-mobile-workspace-position-group-and-settings-sheet.md) |
| 4.275 桌面端侧栏多根工作区操作菜单「用外部程序打开」平铺移除（消除多项目侵入与 500px+ 弹窗失衡 · 职责分离收归会话右侧栏与文件树 · 单项目保留） | [04-275-desktop-workspace-menu-external-opener-removal.md](04-275-desktop-workspace-menu-external-opener-removal.md) |
| 4.276 桌面端侧栏分支导轨流线大圆角与图标紧密咬合重构（彻底消除 31px 悬空虚空与 5px 生硬直角 · 9px 四分之一纯正圆弧 · 契约 157 升级） | [04-276-desktop-sidebar-branch-rail-subway-curve-and-icon-docking.md](04-276-desktop-sidebar-branch-rail-subway-curve-and-icon-docking.md) |
| 4.277 自动任务启停开关语义收敛为自动调度与纯手动任务无触发计划隐藏（双端同源判据 cronTaskHasNoSchedule · 纯手动任务隐藏无意义启停开关改 CalendarOff 静态标记与常驻小字 · 开关文案正名为「自动调度」· 对话内去向行条与卡片去已停用误灰化） | [04-277-automation-schedule-toggle-semantics-and-manual-task-hide.md](04-277-automation-schedule-toggle-semantics-and-manual-task-hide.md) |
| 4.278 桌面端工作区悬浮目录列表可交互滚动与 Tip 浮层 hover 桥接体系（Tip 接入 opt-in interactive 模式 · 突破 pointer-events: none · 180ms 间隙穿越宽限期 · 浮层内滚轮不误收 · calcPosition 主轴二次视口夹紧与 --tip-avail-h 自适应可用高下发 · 工作区目录列表溢出自适应滚动） | [04-278-interactive-tooltip-bridge-and-workspace-folder-scroll.md](04-278-interactive-tooltip-bridge-and-workspace-folder-scroll.md) |
| 4.279 桌面萌宠报错态高频抽搐消除与有界报警震颤及持续动效地板（0.35s infinite 持续高频抖动根除 · pet-error-alarm 0.9s 一次性有界报警 · pet-error-sway 2.4s 缓慢不安摇摆接力 · 持续动效地板 ≥0.8s 静态守卫与 Electron 真机时间轴探针 · 契约 258） | [04-279-desktop-pet-error-shake-bounded-and-sustained-sway.md](04-279-desktop-pet-error-shake-bounded-and-sustained-sway.md) |
| 4.280 外部程序打开多目录卡片化重构与下拉菜单同心几何内边距优化（项目主语强化 · 消除 20 行冗余堆叠 · 官方彩色品牌图标替换 · 彻底移除 Antigravity 冻结项与 Active 标 · DotMenu 容器留白与同心圆角匹配 · 契约 259） | [04-280-external-opener-card-layout-and-menu-concentricity.md](04-280-external-opener-card-layout-and-menu-concentricity.md) |
| 4.281 目录型引擎模型展示名跨端投影与移动端同构（omp / opencode / dsh / codex 目录 displayName 跨端下发 · 解决改 name 手机端仍显示裸 slug 缺陷 · SessionRuntimeView models.labels 泛化 · 契约 260） | [04-281-catalog-model-display-name-cross-end-projection.md](04-281-catalog-model-display-name-cross-end-projection.md) |
| 4.282 子代理卡 TaskCard 展开内容底部留白与双端内边距规范对齐（移动端过程区容器动态 pb-2.5 · 消除转录流滚动盒直切底边框 · 单行说明提示行补齐 pb-2.5 · 桌面端单行说明与任务简要补齐 py-2 · 契约 266） | [04-282-subagent-card-bottom-padding-parity.md](04-282-subagent-card-bottom-padding-parity.md) |
| 4.283 内置浏览器弹出窗落位自适应与界面缩放让位同源（记忆矩形放不下工作区按 0.85 比例缩回 · 首启同样收一圈 · 同屏多开级联错开 · OS 层标题对话标题恒在首位并拦 page-title-updated · cssPxToDip 换算单点化 · dockCssRect 留原始 CSS 矩形 · 缩放落地 hook 覆盖三条写入路径 · 分辨率矩阵 + 负对照 · 契约 267） | [04-283-builtin-browser-popup-adaptive-placement-and-zoom-dip.md](04-283-builtin-browser-popup-adaptive-placement-and-zoom-dip.md) |
| 4.284 外部程序打开第四项「终端」与两处菜单图标统一为官方彩色品牌图标（Git Bash 更正为 Git for Windows 官方四色菱形 · 图标与目标清单单一真源 openTargetIcons · 契约 259 品牌图标口径修订） | [04-284-external-opener-terminal-and-unified-brand-icons.md](04-284-external-opener-terminal-and-unified-brand-icons.md) |
| 4.285 电脑硬件性能监控与双端高负载告警 + 全机进程归属诊断（`node:os` 零依赖采样 CPU/内存 · 自定义阈值 1%~99% 与持续时长双端同构热更新 · 动态回差 max(1, t-5) · 桌面标题栏胶囊 hover 详情 / 手机端延迟左侧胶囊点击抽屉 · 萌宠联动 · 全机进程树归属诊断系统 system.diag · 契约 274） | [04-285-device-performance-monitor-and-overload-alert.md](04-285-device-performance-monitor-and-overload-alert.md) |
| 4.286 模型正文 Markdown 渲染唯一壳与围栏内容检验归一（正文误渲染代码块根治 · 判定层从语法配平翻转为结果校验 · check-reuse R4 AST 门禁 · MdCodeBlock prose 降级 · 全语料不变量回归 · 契约 277） | [04-286-markdown-fence-prose-block-normalization-and-render-shell.md](04-286-markdown-fence-prose-block-normalization-and-render-shell.md) |
| 4.287 顶部渐隐遮罩双端单一真源与「回到底部」胶囊唯一实现（8+4 处内联 gradient 收敛至 @shared/fadeMasks · 桌面三处回底胶囊收敛至 BackToBottom · check-reuse 新增 R5 门禁防回抄 · 契约 202/205） | [04-287-fade-mask-single-source-and-back-to-bottom-unification.md](04-287-fade-mask-single-source-and-back-to-bottom-unification.md) |
| 4.288 文本截断与行高下伸部（Descender）安全守卫 + 总控台赛马行状态槽位定宽对齐（truncate 与 leading-none 混用削平 g/j/p/q/y 根治 · scripts/ui-guard 新增 U4 静态门禁 · RaceStrip 右侧状态操作槽位定宽 w-[88px] 消除进度条阶梯错位 · 契约 270） | [04-288-descender-clipping-guard-and-race-strip-alignment.md](04-288-descender-clipping-guard-and-race-strip-alignment.md) |
| 4.289 移动端吸顶提问胶囊定位事务与后台历史续载并发拉扯根治 + 胶囊去闪烁（首屏即点冻结自动续载 · 在途前插提交期弃置 · 不可避免前插同帧零位移补偿 · 真实漂移门控 · jumping 状态防抖 · 契约 279） | [04-289-mobile-scroll-question-pin-jump-concurrency.md](04-289-mobile-scroll-question-pin-jump-concurrency.md) |
| 4.290 上下文超窗提示「状态化」重构（双端输入框上方行条取代对话流系统公告 · 派生状态 used>size 实时显隐 · 历史残留加载期收敛剥离 · 换大模型与立即压缩两条出路 · 签名分桶关闭记忆与状态解除即清 · 契约 272） | [04-290-context-overflow-stateful-rail-and-legacy-note-strip.md](04-290-context-overflow-stateful-rail-and-legacy-note-strip.md) |
| 4.291 dsh 引擎子代理任务卡接入（父流三条事实缝合 callId↔childId · 任务书/结果/后台标/跟踪标四项如实映射 · 过程/模型/用量经子会话实时流 + 结算兜底补齐 · 派发回执不得留作结论 · 契约 282） | [04-291-dsh-subagent-task-cards.md](04-291-dsh-subagent-task-cards.md) |
| 4.292 主进程权威消息库与增量日志落盘重构（根除渲染层卡顿致落盘停摆与消息截断 · 纯函数折叠与 ops 视图驱动 · 内存直出加速手机端读取 · 契约 276/278） | [04-292-main-process-authoritative-messagestore-and-incremental-journal.md](04-292-main-process-authoritative-messagestore-and-incremental-journal.md) |
| 4.293 移动端会话家族排序全量宇宙同源与归档穿透（排序键推导全量宇宙同源 · 根除二级归档后三级活动顶不起根会话 · 契约 22 补齐与收口） | [04-293-mobile-family-sort-archive-universe-parity.md](04-293-mobile-family-sort-archive-universe-parity.md) |
| 4.294 移动端归档会话绑定自动任务可见性与暂停态同构（归档绑定任务正常投影下发 · 根除全归档后手机端列表空态 · 任务卡片归档暂停态呈现 · 保存时继承 pausedByArchive · 契约 29 补齐与收口） | [04-294-mobile-cron-archived-bound-visibility-and-paused-parity.md](04-294-mobile-cron-archived-bound-visibility-and-paused-parity.md) |
| 4.295 切模型即时同步上下文窗口与自动降切宽限（主模型优先择取 · Claude 习得窗口表 · 降切公告跨端落盘 · 契约 285） | [04-295-model-switch-context-window-sync-and-fallback-grace.md](04-295-model-switch-context-window-sync-and-fallback-grace.md) |
| 4.296 多目标批量自动任务编排与运行台账（双端同构 · 串行 Lazy Fork 与并发窗口信号量 · 目标集实时对账 · 退出中断常驻恢复卡 · 契约 30/32/98/184/286） | [04-296-multi-target-batch-automations-and-run-ledger.md](04-296-multi-target-batch-automations-and-run-ledger.md) |
| 4.297 跨端非交互层复用体系与 check-reuse 守门机制（纯逻辑/纯数据唯一真源 · 纯函数下沉 @shared · 契约性分叉白名单 · R1 重复定义与 R2 共享纯净性 AST 守卫 · 契约 24/202） | [04-297-cross-end-shared-modules-and-check-reuse-guard.md](04-297-cross-end-shared-modules-and-check-reuse-guard.md) |
| 4.298 新建工作区多目录主 CWD 切换与极简交互（双端去常驻按钮列 · 移动端整行点选直接切换主目录置顶 + 触感反馈 · 桌面端整行点选及悬停快捷设为默认 · 自动命名联动与删除事件隔离 · 契约 288） | [04-298-workspace-create-primary-cwd-switching.md](04-298-workspace-create-primary-cwd-switching.md) |
| 4.299 浅色模式侧栏选中会话高亮对比度与全应用模态毛玻璃遮罩规范（--bg-active 色阶重塑 · SessionRow 字重微投影聚焦 · .modal-backdrop 消除水泥灰泥浆色 · 契约 289） | [04-299-light-mode-active-session-contrast-and-modal-backdrop.md](04-299-light-mode-active-session-contrast-and-modal-backdrop.md) |
| 4.300 工具调用命令卡三段式视觉隔离与独立标头及复制收口（Header / Command / Output 明确因果解耦 · 彻底根治有命令时分割线反向抹除病灶 · 双端对齐 COMMAND 与 OUTPUT 大写微标头 · 非零退出码红标 Exit 状态点睛 · 源码内嵌底衬框与开放式日志流材质对比 · 双端快捷复制闭环与 useCopyFeedback 状态机 · 契约 290） | [04-300-tool-shell-card-three-stage-visual-isolation.md](04-300-tool-shell-card-three-stage-visual-isolation.md) |
| 4.301 桌面侧栏首列图标定宽居中插槽与垂直贯通对齐体系（SidebarLeadSlot 单一真源 · 彻底根治 2.0px 中心轴线断裂与 1.5px 边缘外凸 · 15px 定宽与会话树导轨干线 0 残差同轴 · PlanetOrbit 星芒公转与 hoverFade 动效自包含 · 契约 291） | [04-301-desktop-sidebar-lead-icon-slot-unification.md](04-301-desktop-sidebar-lead-icon-slot-unification.md) |
| 4.302 移动端子代理后台状态徽标文字垂直居中与留白对称性优化（font-sans 消除 monospace baseline 下沉 · pt-px pb-[3px] 精确补偿字形视心差额 · 保持 4px 总 padding 与兄弟 chip 像素级等高对齐 · 契约 295） | [04-302-mobile-subagent-badge-vertical-centering-and-padding-symmetry.md](04-302-mobile-subagent-badge-vertical-centering-and-padding-symmetry.md) |
