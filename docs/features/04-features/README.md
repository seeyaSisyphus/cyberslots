# 四、已实现功能清单（逐点，全部实测通过）

本章 49 个功能模块已按模块拆分为独立文件：

| 模块 | 文件 |
|---|---|
| 4.1 会话与侧栏 | [04-01-session-sidebar.md](04-01-session-sidebar.md) |
| 4.2 新会话页 | [04-02-new-session.md](04-02-new-session.md) |
| 4.3 对话流 | [04-03-conversation.md](04-03-conversation.md) |
| 4.4 Composer（输入区） | [04-04-composer.md](04-04-composer.md) |
| 4.5 发送队列与 steer | [04-05-send-queue-steer.md](04-05-send-queue-steer.md) |
| 4.6 执行心跳（网络中断可观察） | [04-06-exec-heartbeat.md](04-06-exec-heartbeat.md) |
| 4.7 右侧图标 rail + RightDock 统一 tab 面板 | [04-07-dock-panels.md](04-07-dock-panels.md) |
| 4.8 sidechat / 分支 | [04-08-sidechat.md](04-08-sidechat.md) |
| 4.9 定时任务（Cron） | [04-09-cron.md](04-09-cron.md) |
| 4.10 设置（全页，按类别分栏） | [04-10-settings.md](04-10-settings.md) |
| 4.11 主题与窗口 | [04-11-theme-window.md](04-11-theme-window.md) |
| 4.12 引擎层 | [04-12-engine-layer.md](04-12-engine-layer.md) |
| 4.13 打包 | [04-13-packaging.md](04-13-packaging.md) |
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
| 4.40 内置浏览器面板（WebContentsView dock + 页面批注 / 调试抽屉 / DOM 拾取 Design Mode） | [04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md) |
| 4.41 桌面壳层与聊天 UX（窗口记位/缩放/开机自启/托盘增强/会话导出/MCP 测试 + 工具清单/@ 文件补全/代码块折叠 + diff 着色/本地文件链接解析） | [04-41-desktop-shell-chat-ux.md](04-41-desktop-shell-chat-ux.md) |
| 4.42 AI 回答代码块自动折叠行数阈值可配置（设置 → 通用，默认 20，0 = 不折叠） | [04-42-code-collapse-threshold.md](04-42-code-collapse-threshold.md) |
| 4.43 主题化自定义 Tooltip（替代原生 `title=`，Tip 组件 + 主题色板 + portal/避边 + 触发范围收口） | [04-43-custom-tooltip.md](04-43-custom-tooltip.md) |
| 4.44 AI 回答「只复制最终结论」按钮（回合统计行新增 ClipboardCheck，只复制 Worked for 折叠区之外的最终结论） | [04-44-copy-final-conclusion.md](04-44-copy-final-conclusion.md) |
| 4.45 引擎后台任务挂起交互（启动嗅探 → 主回合挂起 → 完成通知 → 接续回合；跨引擎一致；BrandSpinner 徽章 + SessionManager deferral + RaceManager 挂起门） | [04-45-background-task-hang.md](04-45-background-task-hang.md) |
| 4.46 shadow-git 存储自动维护 + 用户数据占用卡（启动延迟 20s 单飞：孤儿清扫 + 陈旧 tmp_pack 清扫 + 安全 gc；设置→存储 11 类归并桶卡 + 影子快照清理/压缩按钮） | [04-46-shadow-git-storage-maintenance.md](04-46-shadow-git-storage-maintenance.md) |
| 4.47 DSH 引擎（DeepSeek Harness，统一 web profile：共享单例 server + HTTP RPC/mux WS 协议 + 固定 minimal preset 会话 + 模型目录事件驱动重拉 + Plan 轴全链路禁切） | [04-47-dsh-engine.md](04-47-dsh-engine.md) |
| 4.48 新用户首启引导（Onboarding：欢迎层 + 引擎就绪检查 EngineReadyPanel + 全引擎未装落地兜底横幅 + 关于页重放，状态驱动三层漏斗） | [04-48-onboarding.md](04-48-onboarding.md) |
| 4.49 浮层 airspace 避让（ColumnOverlay 会话列底座 + 右下角角标 dock 避让：dock「网页」tab 原生 WebContentsView 恒在 HTML 之上，全屏浮层收敛进会话列、fixed 角标左移避让） | [04-49-overlay-airspace-escape.md](04-49-overlay-airspace-escape.md) |


> [← 返回总览](../index.md)

