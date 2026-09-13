# 4.168 移动端赛马全链路回路与克制苹果风重构

## 1. 业务痛点与用户诉求

在大模型多智能体竞争式规划（赛马）场景中，用户在移动端 PWA（`mobile/`）实际操作中提出并曝光了数项系统性断链与视觉体验缺陷：
1. **未完成与意外终结赛马导航死胡同**：用户在手机端打开会话时反馈：「未完成的赛马（意外终结），比如对话“赛马错误”没有回到赛马的入口呢？」。赛马一旦因中止、超时、或审计超限未交付而收官进入终态（`stage === 'done'`），输入框上方赛马条（`MobileRaceStatusPill`）瞬间蒸发，输入框 `+` 菜单点击只报阻断 Toast（`当前已有进行中的赛马`），用户在会话内彻底丧失回到该场赛马大厅（`#race/:id`）的任何途径；
2. **所属对话信息盲区与迷航**：用户在赛马页面查看完毕后反馈：「从首页进入赛马点返回。是不是可以返回对应的对话？不然我都不知道对话在哪儿」。赛马大厅顶栏仅展示任务文本，完全没有标注关联对话信息；左上角返回按钮虽然硬编码跳转 `parentSessionId`，但当该宿主对话已被物理删除时（如昨晚被删除的 `b5bac024` 会话），直接跳转至不存在的会话引发报错或死胡同，用户在手机端严重迷失；
3. **已归档/已删除会话赛马在首页异常浮现**：用户明确决策：「已归档已删除对话的赛马无需展示到首页」。此前首页列表未校验宿主会话存活态，已物理删除或已归档收纳的会话名下的赛马依然强行霸占首页顶部看板条，破坏任务收纳心智；
4. **阶段轨道横线结构性错位**：用户截图反馈，赛程 6 节点时间轴横线明显偏高，穿在环节圆圈的上半截，没有与圆圈几何中心水平贯通对齐；
5. **卡片贴边粘连**：纵向角色列表末尾（审计卡片）与紧随其后的赛马统计卡垂直间距为 0px，圆角方盒直接吸附贴在一起；
6. **视觉风格过度堆砌（去杀马特、回归苹果风）**：用户明确裁决：「别太杀马特了，要优雅苹果风，克制」与「直播这个词不好，改一个」。原本充斥的浮夸渐变、发光大阴影、★ 胜出勋章与 Emoji 堆叠严重违背本程序沉静内敛的工程质感，且「直播内容」术语严重脱离 AI 过程生成的工程本质。

---

## 2. 根因分析与架构缺陷

1. **状态条过滤一刀切**：`activeMobileRace`（`RaceStatusPill.tsx:27`）强行执行 `.filter((r) => r.stage !== 'done')`。在编排器设计中，无论正常交付还是意外叫停/失败收官，终态均统一置为 `'done'`（以 `delivered: false` 区分未交付）。该过滤导致所有异常终结的赛马条立刻被销毁；
2. **单会话刷新污染全局 Store**：`remoteStore.ts` 的 `refreshRaces(sessionId)` 直接执行 `set({ races: result })`，导致单会话拉取回来的局部列表抹除了 Store 内存中其他全部会话的赛马，切会话时引发赛马条偶发性失踪；
3. **阶段链崩溃缺乏持久化标记**：`RaceOrchestrator.ts:1230` 在捕获 `stage chain failed` 时仅向桌面渲染层 emit 内存事件，未将 `g.interrupted = true` 与错误摘要写入 `RaceGroup` 并落盘，手机端重连拉取时既无 error 也无中断标记，无法呈现可恢复态；
4. **横线居中计算遗漏父级内边距**：`RacePage.tsx:403` 横线硬编码 `top-[11px] -translate-y-1/2`，仅按圆圈自身半径 11px 静态定位，完全忽略了父级容器挂载的 `pt-1`（4px padding-top），导致横线中心定格于 $y=11\text{px}$，比圆圈真实中心（$y = 4 + 11 = 15\text{px}$）足足偏高 4px；
5. **角色容器缺失底边距**：`roles.map` 容器 `<div className="space-y-2">` 仅声明了内部子项间隙，外层缺失 `mb-3`，而后续的 `<RaceStatsCard />` 仅有 `mb-3` 缺 `mt-*`，导致最后一个角色（审计）与统计卡顶边间隙归零；
6. **视觉语言偏离规范**：过度堆叠彩色背景渐变、外发光阴影与页游式勋章，未严格恪守 Apple HIG 克制、通透、微高光的无硬线设计原则。

---

## 3. 全链路落地与设计细节

### ① 输入框上方赛马条（MobileRaceStatusPill）判定放宽与自适应回路
- **放宽终结态匹配**：`activeMobileRace` 优先取未完成赛马；若无，对 `stage === 'done' && delivered === false`（明确未交付/意外终结）或带有 `error` 的赛马予以保留展示，状态标记为 `racePillUndelivered`（「赛马 · 意外终结（未交付）」），色调置为 `error`，右侧常驻 `[查看 ↗]` 直达赛马大厅排查；
- **角色会话回路适配**：通过 `findSessionRole(race, sessionId)` 感知当前会话是否为赛马角色会话；若是，赛马条自适应展示角色身份（如 `🏇 赛马角色 · 🔨执行`），右侧提供 `[返回宿主 ↩]`（导航至 `#session/:parentSessionId`）与 `[查看 ↗]`（导航至 `#race/:raceId`）双回路，不侵占顶部空间。

### ② 输入框加号菜单（+）赛马入口智能分流
- 彻底废除点击仅报 `已有进行中的赛马` 阻断 Toast；
- **存在未完成/异常赛马**：菜单项直接显示 `进入赛场 ↗`，点击直接路由至 `#race/:id`；
- **仅有名下已完赛赛马**：平铺分流展示 `发起新赛马` 与 `查看上一场赛马`（若有）；
- **无赛马记录**：展示纯净的 `发起新赛马` 打开发令抽屉。

### ③ 赛马大厅（RacePage）顶栏关联对话直达与安全回退
- 顶栏副标题清晰呈现 `💬 所属对话 · {title} ↗`（`text-ink-soft` 沉稳配色），支持一键直达对应对话；
- 左上角返回按钮在宿主会话存活时明确标示为 `← 返回对话`，点击精准跳回该会话继续操作；
- 若宿主会话已被物理删除或不存在，顶栏标示 `（所属对话已删除）`，左上角返回按钮安全降级为 `← 返回首页`（导航至 `#home`），杜绝因跳转空 ID 造成 404/白屏。

### ④ 首页专属赛马看板条与已归档已删除强隔离
- `mobile/src/pages/HomePage.tsx` 仅在存在活跃或异常未交付赛马时浮现于会话列表顶部，带 `[进入赛场 ↗]` 强入口；
- **严格贯彻收纳隔离**：过滤逻辑增加宿主会话有效性判定（`if (r.parentSessionId) { const parent = sessions.find(...); if (!parent || parent.archivedAt) return false; }`），已归档或已删除对话名下的赛马 100% 排除出首页；桌面端 `MissionControl.tsx` 同步对齐 `!isHostHidden(g)` 规则；
- 宿主会话卡片（`SessionCard.tsx`）标题右侧挂载低饱和度 `🏇` 标识（活跃金色 `text-accent`，完赛浅灰 `text-ink-faint`）。

### ⑤ 赛马页面极简克制苹果风重构与执行过程正名
- **正名方案 A**：全应用彻底废除「直播」术语，卡片底端操作收敛为 `查看执行过程 →`（进行态为 `<BrandSpinner size={10} /> 实时输出中 →`），单角色抽屉标题正名为 `[角色] · 执行过程`；
- **阶段轨道横线中心对齐**：贯穿底线与高亮进度线绝对定位校准为 `top: 15px` + `-translate-y-1/2`，与圆圈垂直几何中心（4px padding-top + 11px 半径 = 15px）绝对重合，垂直残差精确为 $0.0\text{px}$；两端锚点收口为 `calc(100% / 12)`；
- **消灭卡片贴边粘连**：角色列表外层 `<div className="space-y-2">` 补齐 `mb-3`，保证角色组末尾与统计卡之间恒定维持 12px 呼吸间距；
- **去油降噪（苹果风）**：
  - 彻底剔除 `linear-gradient` 渐变、`boxShadow: 0 0 12px` 发光阴影与彩色大方盒；
  - 终态卡片采用纯净中性底衬（`bg-bg-panel` + 极细 `border-line`）与克制文本；
  - 胜出采纳选手取消浮夸勋章，卡片维持统一底色，名字旁仅挂载一枚静默微胶囊 `已采纳`（`text-[9.5px]`）；
  - 产物 Chips 剔除 `✦`、`⚔`、`📄` 等 Emoji 堆砌，回归纯粹 iOS 胶囊药丸；
  - 底栏操作使用低调浅墨色 `text-ink-faint`，不喧宾夺主。

### ⑥ 桌面端侧栏会话行（SessionRow）赛马徽标
- 在会话标题 `meta.title` 紧右侧挂载 `RaceHorse` 徽标（进行中/待决策金色 `text-accent`，完赛浅灰 `text-ink-faint`）；
- 悬停通过 `<Tip>` 提示「名下赛马：{prompt}」，文字起始列 100% 垂直对齐，排版整洁。

### ⑦ 数据流与持久化加固
- `mobile/src/store/remoteStore.ts` 的 `refreshRaces(sessionId)` 采用增量 upsert 合并，防冲刷全局 Store；
- 进入会话时（`SessionPage.tsx`）主动触发对账；
- `src/main/race/RaceOrchestrator.ts:1230` `safe()` 在捕获链崩溃时写入 `g.interrupted = true` 与 `g.error = message` 并 `touch()` 写入 `races.json`，`RemoteRaceGroup` 补充 `error?: string` 字段并下发手机端。

---

## 4. 影响范围与关键文件

- `mobile/src/components/RaceStatusPill.tsx`：放宽判定条件、自适应角色回路、状态键扩展；
- `mobile/src/components/RaceStatusPill.test.ts`：更新单元测试用例，覆盖未交付终结态；
- `mobile/src/pages/SessionPage.tsx`：加号菜单直达跳转与分流、进入会话主动对账；
- `mobile/src/pages/HomePage.tsx`：首页专属赛马条、已归档已删除宿主过滤；
- `mobile/src/pages/RacePage.tsx`：顶栏所属对话链接与安全回退、苹果风去油降噪、阶段线 15px 对齐、执行过程正名；
- `mobile/src/components/SessionCard.tsx`：标题右侧小马徽标；
- `mobile/src/store/remoteStore.ts`：`refreshRaces` 增量合并；
- `mobile/src/i18n/`（`types.ts`、`zh.ts`、`en.ts`）：词条国际化支持；
- `src/main/race/RaceOrchestrator.ts`：异常中断持久化；
- `src/main/remote/raceProjection.ts`：投影扩展 `error`；
- `src/shared/race.ts` / `src/shared/remote.ts`：类型定义扩展；
- `src/renderer/src/components/Sidebar.tsx`：桌面侧栏标题右侧赛马徽标；
- `src/renderer/src/components/mission/MissionControl.tsx`：桌面总控台对齐过滤已归档/已删除宿主赛马；
- `AGENTS.md`：沉淀第 105 条设计契约。

---

## 5. 验证记录

1. **类型检查**：`npm run typecheck`（Node + Web 双配置 + 213 个 Hooks 静态守卫）全量通过，0 错误；
2. **移动端编译**：`npm run build:mobile` PWA 编译打包 100% 成功；
3. **单元测试**：
   - 移动端 `RaceStatusPill.test.ts` 9/9 PASS；
   - 桌面端 `Sidebar.grouping.test.tsx` 17/17 PASS；
   - 移动端全量 69 个测试文件 293 项测试全部 PASS；
   - 桌面端 Vitest 全量 232 个测试套件 1838 项测试全部 PASS。
