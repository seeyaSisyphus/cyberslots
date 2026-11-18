# 4.101 手机端国际化体系与现代纯白界面系统 · 桌面端远程设置联动下发 · 设置页内嵌选项分段 i18n · PWA 状态栏消线与品牌 Logo 极简化收口

## 1. 概述与背景

用户在移动端 PWA（`mobile/`）及桌面端远程控制使用中提请了系统性的视觉与国际化需求：
1. **多语言国际化**：「给手机端做国际化」，需要支持完整的中英文切换，并在不同语种下保持视觉排版优雅；
2. **现代纯白界面**：「做白色界面，要优雅美观现代化，尽最大能力好好设计下」，摆脱早期复古米黄配色，升级为通透、高对比、轻盈清爽的现代纯白主题；
3. **桌面端远程设置配置联动**：「通过设置-远程设置来改这些配置」，用户可在桌面客户端「设置 → 工具 → 远程连接」中统一设定移动端的首选主题与默认语言并实时下发同步；
4. **状态栏消线与视觉细节收口**：用户实操手机端截图指出浅色模式下 PWA 顶部的 1dp 细线、英文状态下 Tab 间距不一致、以及启动页拉霸机图标下方多余横线问题。
5. **设置页内嵌选项 i18n 与二级弹层国际化全面收口**：用户实测发现设置页内嵌的浏览器模式、桌面控制模式、语音输入等分段选择项硬编码英文，中文包残留英文括号后缀，开启子项后子行标题与总开关重名，且推送通知与斜线命令二级弹层缺失 i18n。

---

## 2. 根因分析与架构设计

### ① 手机端多语言国际化设计（i18n System）
- 此前移动端所有页面（`HomePage`、`SessionPage`、`SettingsPage`、`PairPage` 等）与抽屉卡片均采用硬编码中文字符串，缺少统一的国际化抽象层；
- 需构建轻量、零依赖、类型安全、响应式的 i18n 状态机，支持本地偏好优先、桌面下发跟随、浏览器语言探测三级回退，并支持 `{var}` 动态插值。

### ② 现代纯白界面系统（Modern Clean Light Theme）
- 原浅色模式底色为 `#fffcf0`（米黄）与 `#f0ecdf`（羊皮纸黄），偏厚重复古；
- 现代化纯白浅色主题定案：页面与卡片主底色采用 `#ffffff`（纯白），画布采用 `#f6f7f9`（浅灰浮雕层次），文字采用 `#0f172a`（深石墨黑），辅以 Slate 阶梯次级字与香槟金 `#b48324` 品牌点缀；同时保留质感优秀的 Onyx 深色黑金主题。

### ③ 桌面远程设置联动下发（Remote Settings SSOT）
- 桌面端主进程 `RemoteSettings` 与 `PublicSettings` 扩展 `mobileTheme` 与 `mobileLanguage` 字段；
- 桌面设置页 `SettingsRemote.tsx` 提供「手机端界面偏好」分段选择器，改动经 `remoteConfigure` 持久化并广播给已配对手机。

### ④ Android PWA 状态栏 1dp 对比线与启动屏细线收口
- **状态栏对比线**：Android Chromium PWA 在检测到系统状态栏 `theme-color` 与网页根元素背景色不一致时，会自动在分界处合成一条 1dp 对比 Hairline；`manifest.json` 与 `index.html` 原写死深色 `#1b1814` 导致浅色模式下产生色差；
- **图标底部横线**：拉霸机图形原本包含一条 `sdSegment` / `<line>` 出币槽横线，在大尺寸启动屏渲染时视觉突兀，移除后整体线稿更极简纯粹；
- **英文 Tab 间距失衡**：中文字符等长（均为 2 字）在 `flex-1` 下留白均匀，但英文原单词长短悬殊（如 13 字符的 `Notifications` 极度拥挤，5 字符的 `Usage` 极度空旷），优化英文文案为均衡精炼词汇（`Sessions`、`Approvals`、`Alerts`、`Crons`、`Usage`）并调优按钮字号与间距。

### ⑤ 设置页内嵌选项 i18n、去除括号后缀与子行重复标题收口
- **选项硬编码英文**：设置页内嵌的分段选择器（Segmented）中，浏览器控制模式（`Managed` / `Everyday` / `Built-in`）、桌面控制模式（`Foreground` / `Background`）、语音识别引擎（`Vertex AI (Gemini)` / `OpenAI Compatible` / `Native`）、计划模式（`Agent` / `Plan`）选项原先硬编码英文或写死中英混合，未接入 i18n 字典；
- **中文包残留英文括号后缀**：中文包大量条目带英文括号（如 `浏览器控制 (Browser Use)`、`语言 (Language)` 等），破坏中英文纯净分流并侵占移动端横向空间；
- **子行标题重名**：开启「浏览器控制」与「桌面控制」后，下方的模式选择行错误复用了父级开关 label，导致连续两行显示同样的“浏览器控制”/“桌面控制”；
- **二级弹层 i18n 遗漏**：系统通知卡片（`PushSettings.tsx`）、已订阅推送设备管理（`PushDeviceManager.tsx`）、斜线命令补全菜单（`SlashSheet.tsx`）中残留硬编码中文。

---

## 3. 落地细节与改动模块

### ① 手机端国际化模块架构（`mobile/src/i18n/`）
- `types.ts`：定义 `MobileTranslations` 与 `MobileMsgKey` 严格类型；
- `zh.ts` / `en.ts`：全量提供覆盖首页、会话详情、消息气泡、工具瀑布流、审批流、定时任务、工作区、用量统计、设置页、配对引导等全部交互文案；
- `index.ts`：导出 `useT()`、`useLocale()` 与 `translate()`，基于 zustand 与 `localStorage` 持久化，支持实时热切换。

### ② 主题状态机与 PWA 沉浸式状态栏（`mobile/src/theme/index.ts` / `index.html` / `index.css`）
- `mobile/src/theme/index.ts`：管理 `light` / `dark` / `system` 模式，脚本加载第 0 毫秒立即同步染色 `document.documentElement` 与 `body`，动态更新所有 `meta[name="theme-color"]`（浅色 `#ffffff`，深色 `#1b1814`）与 `apple-mobile-web-app-status-bar-style`；
- `mobile/index.html`：声明媒体查询主题颜色，在 `<head>` 首部注入极简 pre-paint 脚本，在首帧绘制前消除闪烁；
- `mobile/public/manifest.json`：更新 `background_color` 与 `theme_color` 为 `#ffffff`，消除 Android DecorView 启动深色底色。

### ③ 桌面端远程设置联动（`SettingsRemote.tsx` / `remote.ts` / `types.ts` / `settings.ts`）
- `src/shared/types.ts` & `src/shared/remote.ts`：`RemoteSettings`、`PublicSettings`、`RemoteStatusView`、`RemoteConfigureRequest` 增加 `mobileTheme`（`'dark' | 'light' | 'system'`）与 `mobileLanguage`（`'zh' | 'en' | 'auto'`）；
- `src/main/config/settings.ts`：`sanitizeRemoteSettings` 完成字段级合法性校验；
- `src/renderer/src/components/SettingsRemote.tsx`：新增「手机端界面偏好」卡片，Segmented 控件支持即时切换并调用 `remoteConfigure` 持久化与广播。

### ④ 品牌 Logo 极简化与全量组件接入
- `mobile/scripts/gen-icons.mjs`、`scripts/gen-icon.mjs`、`BrandMark.tsx`、`BrandHero.tsx`、`brand.tsx`：移除拉霸机出币槽横线，重新生成全尺寸 PWA 图标与启动图；
- `HomePage.tsx`、`SessionPage.tsx`、`SettingsPage.tsx`、`PairPage.tsx`、`ApprovalCard.tsx`、`SessionToolbar.tsx`、`CronBuilder.tsx`、`CronSheet.tsx`、`NotificationCard.tsx`、`UsageStatsTab.tsx`、`ConnIndicator.tsx`、`SessionCard.tsx` 全面完成中英文国际化与现代白底浮雕感样式重构。

### ⑤ 设置页选项国际化、去除英文后缀与二级弹层全量收口
- `mobile/src/i18n/types.ts`、`zh.ts`、`en.ts`：扩展 `permModeAgent` / `permModePlan` / `toolBrowserManaged` / `toolBrowserEveryday` / `toolBrowserBuiltin` / `toolComputerForeground` / `toolComputerBackground` / `sttProviderVertex` / `sttProviderOpenAI` / `sttProviderNative` 等字典键；清洗 10+ 处中文括号英文后缀，实现中英文纯净分流；
- `mobile/src/pages/SettingsPage.tsx`：分段选择器接入 `t(...)` 动态渲染；新增 `toolBrowserMode`（浏览器实例 / Browser Instance）与 `toolComputerMode`（运行模式 / Operation Mode）独立子行标题，修复重复标题缺陷；
- `mobile/src/components/PushSettings.tsx`、`PushDeviceManager.tsx`、`SlashSheet.tsx`：全面接入 `useT()`，国际化推送状态提示、设备解绑确认、命令分组徽标与底部操作指引。

---

## 4. 验证结果

1. **类型检查**：`npm run typecheck`（主进程 + 渲染进程）与 `npx tsc --noEmit -p mobile/tsconfig.json` 全部零错误通过。
2. **生产构建**：`npm run build`（桌面）与 `mobile/` 构建打包（图标生成 + Vite 压缩打包）全部通过。
3. **全量单测**：全项目 123 个测试套件（1223 个测试用例）全部 PASS。

---

## 5. 2026-11-19 追加：双端英文界面零中文（手机端 + 桌面渲染层）与纯净门禁

### ① 背景与判据（功能设计遗漏）

用户贴手机端会话标题菜单截图：同一张菜单里 `Rename` / `Live view` / `Pin chat` 是英文，`工作区与目录` / `文件与变更` / `终端` / `新建定时任务` / `查看定时任务` / `用量统计` 是中文；要求「中文版里可以有英文，中文版不改；英文版里不能有中文，地毯式排查清理」。

判据：**功能设计遗漏** —— 本模块此前只规划了「新增文案走 i18n 词典」，漏了「存量入口、异常提示与系统提示一律不得硬编码中文」这条收口；也没有任何门禁能发现英文界面里的中文。这类漏网在中文界面永远看不出来、不报错、不崩，只有英文用户会撞见，因此必然复发。

### ② 落地细节

- **手机端（258 键，`mobile/src/i18n/{zh,en,types}.ts` 四处齐备）**：会话标题菜单（`menuWorkspaceAndDirs` / `menuFilesAndChanges` / `menuTerminal` / `menuCreateCron` / `menuViewCron`）、目录浏览器（排序/视图/已选/确认/逐项勾选 aria）、定时任务弹层（表单字段/运行位置/附件/语音）、输入框与队列（排队/引导/撤回/离线队列/回填）、终端面板（设计说明/桌面终端/只读）、工作区文件与预览编辑、归档清理、用量统计、工作流行条，以及各页 toast 与 aria-label。
- **桌面渲染层（71 键：`i18n/domains/files.ts` +25、`misc.ts` +46）**：文件夹选择器（排序/视图/已选/确认/命令式 `Tip` 文案）、工作流 Rail、设置页、全局搜索、权限与合流面板；`chatStore` 系统提示（切引擎/切模型/设置子代理模型/权限模式/计划模式失败）、`withIpcTimeout` 超时文案（`ipcTimeout` 带 `{label}` 参数）与「继续」发送文案（`continuePrompt`）。
- **en 词典残留与标点分流**：`raceSeedTipWhy` 中残留的「约束与不做的事」改为英文小节名；`langZh` 在英文界面显示 `Chinese (Simplified)`（中文界面仍「简体中文」）；`composerNewRace` 的全角 `＋` 改 ASCII `+`；新增 `punctColon` / `punctParenOpen` / `punctParenClose` / `punctQuoteOpen` / `punctQuoteClose` / `punctListSep` / `punctSemicolon`，让「」（）；、：在英文界面按 ASCII 渲染、中文界面保持全角原样。
- **机器门禁（`test/i18nEnglishPurity.test.ts`，5 例）**：① 手机端 en 词典零 CJK；② 桌面逐 domain en 词典零 CJK；③ 双端 JSX 文本与可见属性（`title` / `placeholder` / `aria-label` / `alt` / `label` 等）零硬编码中文；④ 命令式 DOM 写入（`chip.title = …`）同口径；⑤ 内置浏览器 popup 自带小词典的 `en` 分支零 CJK。唯一例外是 `lang === 'zh' ? … : …` 这类显式语言分支（中文版专用支）。注释、日志、发给 AI 的提示词、正则、className / data-testid / localStorage key 不在扫描面内。
- **纪律**：中文文案逐字未改（`mobile/src/i18n/zh.ts` 零删除，桌面域文件仅改 en 侧三行）；占位符两端一致（`test/i18nParity.test.ts` 守）；组件文案一律走 `useT()`，非 React 模块（store / services / 命令式 DOM）走模块级 `translate()`。

### ③ 验证结果

1. 手机端全量：`npx vitest run mobile/src` —— **300 文件 / 2274 例全绿**（含目录浏览器、用量统计等原先断言中文文案的用例改为先钉住 `zh` 词典再断言）。
2. 桌面改动面定向：**64 文件 / 377 例全绿**。
3. `test/i18nParity.test.ts` + `test/i18nEnglishPurity.test.ts` —— **11 例全绿**。
4. `npm run typecheck:web`（含 hooks / ui / reuse 等全链守卫）、`typecheck:mobile`、`typecheck:tests` 通过；复扫 `mobile/src` 与 `src/renderer/src` 用户可见位置 0 命中。
5. 按契约 417 **未跑全量**；**待用户实测**：English 下会话标题菜单应全英文（`Workspace & folders` / `Files & changes` / `Terminal` / `New scheduled task` / `View scheduled tasks` / `Usage Statistics`），目录浏览器、定时任务、终端、工作区文件同步确认；中文界面文案逐字不变。

> **行为口诀**：**「中文版一字不动，英文版一个汉字不留；新文案四处齐备，门禁只放行显式语言分支」**。
