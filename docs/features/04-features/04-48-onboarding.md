# 4.48 新用户首启引导（Onboarding）
- 设计原则：不做固定步骤向导，做「状态驱动的三层漏斗」——本程序首启的真实门槛是「引擎 CLI 未装/未登录」（引擎配置只读自 ~/.codex 等，本程序不存密钥），引导内容随 engineAvailability 探测结果自适应；用户群为开发者，引导要短、可跳、可重放
- **欢迎层 WelcomeOverlay（2026-08-22）**：`components/onboarding/WelcomeOverlay.tsx`，z-[95]（介于启动蒙层 z-[100] 与既有弹窗 z-[90] 之间）全屏 bg-bg-canvas，overlay-fade + modal-scale 进出场（useOverlayTransition）+ Esc 关闭（useEscClose）；单屏三段 = 品牌 BrandHero + 一句话价值主张 → EngineReadyPanel 引擎就绪检查 → 四张能力卡速览 2×2（多引擎会话 / 赛马竞速 / 智能体浏览器——Console·Network 数据自动或手动喂给 agent + 截图批注一键回传 / 电脑操作，纯展示不做教学）；「开始使用/跳过/Esc」统一落 `settings.onboardingCompleted = true`（幂等写），全没装时主 CTA 文案降级为「仍要继续」、不锁死用户
- **自动打开判定（2026-08-22）**：App.tsx 启动蒙层 dismiss 处（此刻 settings/sessions 已随 init 就绪，init 失败时 settings 为 null 由守卫挡住）——`settings && !onboardingCompleted && sessions.length === 0` 才置 `chatStore.onboardingOpen = true`；老用户升级必有历史会话，天然免打扰，无需额外迁移标记；中途直接关 app 未点完成 → 下次启动再弹
- **引擎就绪面板 EngineReadyPanel（2026-08-22）**：`components/onboarding/EngineReadyPanel.tsx`，按 engineOrder 逐行展示各引擎探测状态（engineAvailability，null = 探测中显 BrandSpinner），行内一句话简介复用 engineHintTooltip；「重新探测」走 refreshEngineConfigs(true) 强刷（force 绕过主进程 10s TTL 缓存与 5 分钟失败缓存）；未装场景统一脚注「本程序只读取各 CLI 自己的配置（如 ~/.codex、~/.kimi-code），不会重复保存密钥」
- **落地兜底横幅（2026-08-22）**：NewSessionView 顶部 —— availability 非 null 且全 false 时常驻 warn 横幅「未检测到任何引擎 CLI，暂时无法创建会话」+「查看安装指引」按钮唤起欢迎层（跳过引导的用户在此仍有常驻出口；探测未返回不算，防误报）
- **重放入口（2026-08-22）**：设置页「关于」底部「重看新手引导」次级按钮 —— refreshEngineConfigs(true) 强刷引擎快照 + 关设置页 + 重开欢迎层（不预清 onboardingCompleted，关闭欢迎层时幂等重写 true）
- **能力卡下「还有」小字行（2026-08-22）**：四张卡下方一行静态文字（text-[11px] text-ink-faint 居中，纯文字不做点击跳转）——「还有多目录工作区 · sidechat 分支 · 划选投递与文件编辑 · 定时任务 …」，第二环功能露个脸即可，教学留给各自功能页
- **settings 字段（2026-08-22）**：`AppSettings.onboardingCompleted?: boolean`（默认 false），`src/main/config/settings.ts` DEFAULTS + migrate 回填（非布尔回退 false）；单测 `src/main/config/settings.test.ts` 5 例（新装默认 / 老配置缺字段回填不丢既有字段 / true 保留 / 非法值回退 / set 写入并落盘）
- i18n：`onboarding*` 前缀 21 键（zh/en，`src/renderer/src/i18n.ts`）

> [← 返回总览](../index.md)
