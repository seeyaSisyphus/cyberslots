# 4.438 赛马介入坞聚焦蓝环回落修复与展开态底栏收起钮（桌面端）

> 本模块是 [`04-20-model-racing.md`](04-20-model-racing.md) 「双端底部一体式介入坞（`RaceInterventionDock`）」小节的**桌面端增量修正**（04-20 为存量棘轮模块，预算 0 余量，故拆为独立子模块；04-20 中「底栏不再挂第二枚 ×」的旧口径已被本模块取代）。移动端未改。代码提交 `be3d45e7b`。

## ① 痛点与判据

用户贴桌面端赛马进行中的截图报两点：

1. **插话输入框的大边框太显眼** —— 聚焦时输入卡外圈出现一道明显的**蓝色粗环**，与主 Composer 的克制细边框不一致。
2. **展开插话后没有按钮可以收起** —— 展开介入坞后，输入坞自身没有收起入口，只能回到泳道头点 💬 或按 Esc。

按黄金判据拆分：

- **蓝环 = 纯代码 bug**（实现用了 Tailwind v3 不编译的类，见 `docs/bug-patterns/index.md` **BP-UI-037**），不写功能流水正文。
- **补回收起钮 = 漏入口 / 可用性收口**（功能设计遗漏）：提交 `83cae42f` 为避免与泳道头 💬 图标重复，把底栏的 `×` 收起钮一并删除；但展开态是用户正在编辑的焦点容器，缺少自解释的就地收起入口（Esc 不可发现、泳道头 💬 不在视野内），属「去重过度」的设计遗漏 → 补齐后算功能点收口，写进本模块。

## ② 聚焦蓝环的根因（BP-UI-037，纯代码 bug）

`focus-within:ring-2 focus-within:ring-accent/12` 中，`ring-accent/12` 的 `/12` **不在 Tailwind v3.4.17 默认透明度档位表**内（表为 0、5、10、20、25、30、40、50、60、70、75、80、90、95、100，自定义颜色也仅生成 25/30/35/40/50/60），编译产物 `out/renderer/assets/index-*.css` 中**根本不存在** `.focus-within\:ring-accent\/12`。展开时 `autoFocus` 触发 `focus-within:ring-2`，`--tw-ring-color` 因缺少该类而**回落到 Tailwind v3 默认值 `rgb(59 130 246 / 0.5)`**，叠在 1px 边框外形成粗蓝框。

同文件还残留另外 4 个 Tailwind v3 不生成的死类：`bg-warn/12`（收起态打断微标底）、`bg-warn/18`（分段胶囊打断滑块底）、`shadow-xs`（非默认阴影 token）、以及桌面端 `tailwind.config.js` 未注册颜色的 `bg-bg-surface/40` / `bg-bg-surface/45`（收起/展开态坞外壳底）。

## ③ 关键落地（桌面 `src/renderer/src/components/race/RaceInterventionDock.tsx`）

- **去环、对齐主 Composer**：输入卡外层改为 `rounded-modal border bg-bg-input shadow-sm transition-colors`，正常档 `border-line/70 focus-within:border-accent/40`，打断档 `border-warn/45 focus-within:border-warn/70` —— 与主 `Composer` 的 `border border-line/70 bg-bg-input shadow-sm` 同口径（细淡边 + 轻阴影，焦点仅换边色、不加外扩环）。
- **补回底栏收起钮**：在工具栏「弹性空白 → 三档分段胶囊」之间补一枚幽灵 `ChevronDown` 按钮（`data-race-steer-collapse`、`aria-label={t('raceSteerDockClose')}`、`onMouseDown` 阻止失焦以保留光标），点击 `onOpenChange(false)` 原地收起回底部触发条，草稿保留；工具栏仍无 `flex-wrap`（收缩压力由弹性空白吸收，不折行）。
- **清理死类**：`bg-warn/12 → bg-warn/10`、`bg-warn/18 → bg-warn/15`、`shadow-xs → shadow-sm`、移除 `bg-bg-surface/40` 与 `/45`（坞外壳回归透明，靠 `border-t` 与输入卡自身底色界定层次）。
- **测试锚点**（`src/renderer/src/components/race/RaceLane.test.tsx`）：展开态断言输入卡 `className` 含 `border-line/70` / `focus-within:border-accent/40`、**不含** `focus-within:ring-2` / `ring-accent/12`，`innerHTML` 不含 `bg-warn/18` / `shadow-xs`；打断档含 `border-warn/45` 与 `bg-warn/15`；断言底栏存在 `button[aria-label="收起输入框"]` 且点击后 `[data-race-steer-dock]` 收起回 `[data-race-steer-dock-trigger]`。

## ④ 验证（按契约 417 未跑全量）

- 定向 `npx vitest run src/renderer/src/components/race/RaceLane.test.tsx src/renderer/src/components/race/RaceView.auditCard.test.tsx test/conformance/rails.conformance.test.ts` → **3 文件 / 70 例全绿**。
- 接缝包 `node scripts/run-seam-tests.mjs --files src/renderer/src/components/race/RaceInterventionDock.tsx,src/renderer/src/components/race/RaceLane.test.tsx` → `race-cross-end` **26 文件 / 413 例 + `check-reuse` + `check-deps` 全绿**。
- `npx oxlint` 扫本次 2 个文件 → 0 warning / 0 error；`typecheck:node` / `typecheck:mobile` / `typecheck:tests` / `ui-guard` 通过。`typecheck:web` 的 `airspace-guard` 被并发会话在途的 `RaceStatusPill.tsx` 阻断，非本会话改动面，未触碰。

## ⑤ 待用户实测

① 赛马执行 / 审计阶段，点执行者（或审计）泳道底部的插话触发条展开输入框，确认聚焦态**不再出现蓝色粗环**，改为与主输入框一致的细淡边框；切到「打断并发送」时为柔和琥珀细边、分段滑块带淡琥珀底。
② 确认展开后底栏（弹性空白与三档胶囊之间）出现向下箭头 `⌄`（悬浮提示「收起输入框」），工具栏仍保持单行不换行；输入一段草稿后点 `⌄` 可原地收起回底部触发条且草稿保留。
