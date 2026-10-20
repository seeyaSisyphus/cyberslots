# 4.325 塔（Tower）双端能力补齐：行条同构 · 开关/收尾二次确认 · 死亡解释点按 · 只读收件箱查看器

本模块记录 2026-10-07 ~ 10-10 一轮围绕 kimi 塔（Tower）模式**双端体验与能力对等**的收口工作。

用户诉求分五批提出：①「tower 点击汇报就报错了」；②「桌面端红圈圈起来的，在手机端都没有；而且手机端『汇报』在左侧，还是黄色，都和桌面不一致」；③「桌面端同一行元素要水平对齐。M1、0/6 现在看没和其他的水平对齐」；④「开关收尾手机也要，有二次确认防误触即可。死亡解释手机端点击标签后弹出？任务列表别设限制，自己给自己设限制干嘛」；⑤「那个收件箱是啥，桌面端显示收到了多少条消息，但手机端没显示。收到消息我能查看吗？怎么查看？」。

**判据结论**：① 属**纯代码 bug**（实现与既定设计不符，不入功能列表）；②③④⑤ 均属**功能设计遗漏 / 能力不对等**，按功能点补齐。

---

## 一、纯 bug：塔行条「点汇报即崩」（React #311）

**现象**：点行条「汇报」→ 输入框上方整条 rails 变成「界面渲染出错（已隔离，应用仍在运行）· Minified React error #311」。

**根因**：`TowerRail.tsx` 把**两个 store 订阅写进了 `||` 的两侧**：

```ts
const towerBusy = useChatStore(A) || (useChatStore(B) > 0);
```

`||` 短路求值 —— 点「汇报」使会话转 `running`，左操作数由假变真，**右边的 `useChatStore` 根本不会被调用**，前后两次渲染 hook 数量不等 → React #311。日志实证（`renderer-*.jsonl`）的 `componentStack` 为 `TowerRail → TopRails → Composer`，与截图逐字吻合。

**改法**：两个读数各自独立订阅，判据合并挪到两个 hook **之后**（`src/renderer/src/components/TowerRail.tsx`）。

**守卫扩展（研发规范）**：`scripts/hooks-guard.mjs` 此前只覆盖「return 之后」与「条件块内」两种条件 hook，docblock 自陈「三元/短路表达式里的 hook……出现时再补」。本轮补上**规则 3**：`||` / `&&` / `??` 的**右操作数**、三元两个分支、`?.()` 可选调用一律拦；左操作数恒求值故不误报。同时新增 `hooks:selftest` 门禁（14 条正/反例，接进 `ci-static`）。

> 该修复与守卫扩展已先行提交（`fix(tower)` 与 `chore(guards)` 两条）。

---

## 二、手机端塔行条与桌面同构（功能设计遗漏补齐）

**根因（设计遗漏）**：数据侧本来就齐 —— `RemoteTowerSnapshot` 与桌面 `TowerSnapshot` **逐字段同构**（`roster` / `tasksDone` / `tasksTotal` / `reviewGate` / `readAt` 全在下发），**缺的只是手机端的渲染**。`TowerPill` 展开区当时只渲染一列扁平任务。

**改法**（`mobile/src/components/TowerPill.tsx`）：

| 桌面有 | 手机端补齐 |
| --- | --- |
| 「任务 / 成员 / 评审闸门」三分组标题 + 计数胶囊 | 新增 `TowerSection`（与桌面同构排版） |
| 任务行 `已完成/总数` 进度 | 补 `tasksDone/tasksTotal`（仅 `tasksTotal > 0` 时出，不编造 `0/0`） |
| blocker 行 | 补（塔自己解不开才记它，看板要答「我该做什么」） |
| 名册行（存活/死亡标记 + 归属） | 补 |
| 快照**新鲜度**（数据截至 X 前 · 展开即刷新） | 补，且 **1s 走针**（渲染期取一次 `Date.now()` 会永久冻结 —— 那正是「把快照当实时」的假读数） |
| 「汇报」右对齐 + 中性色 | 由**左置 accent 金色带描边**改为右对齐 `var(--ink-soft)` |

判据/计数/文案映射仍全部来自 `@shared/towerRail`（契约 24），两端不各写一份。

---

## 三、行内基线对齐（功能设计遗漏补齐）

**现象**：桌面任务行里 `M1`、`0/6` 比标题与状态**高约 2px**。

**实测口径**：解码用户截图逐像素量（无降部字形的墨迹底边即基线）—— `M1` 基线 y=17、`0/6` ≈17.5、标题 ≈19.2、`active` 基线 y=19。

**根因**：行内混了**等宽**（id / 进度）与**无衬线**（标题 / 状态）两种字体，二者 ascent/descent 比例不同；`items-center` 只把每个格子的 18px **行盒**居中 —— **盒子居中了，基线并没有对齐**。

**改法**：三处数据行（任务 / 成员 / 评审闸门）由 `items-center` 改为 **`items-baseline`**；表情槽保留 `self-center`（表情无基线语义，不参与基线对齐，仍需光学居中）。手机端同构的三行一并改（同一缺陷）。

---

## 四、开关塔与收尾（功能设计遗漏补齐）

**关键约束（决定了开关放哪）**：塔行条的可见性由 `@shared/towerRail` 判定 —— **塔已开启才渲染**（塔关着时没有看板可展示）。故「开塔」按钮**放在行条里永远点不到**。桌面本就按此分工：开关在 Composer 工具条（`TowerToggle`），行条只管汇报/收尾。手机端沿用同一分工：

| 入口 | 位置 | 动作 |
| --- | --- | --- |
| 塔开关 | ＋ 菜单（与 Plan / Goal 同区）新增 `TowerSwitch`（`mobile/src/components/SessionToolbar.tsx`） | 开塔 / 关塔，**二次确认** |
| 收尾 | 行条动作行 | 收尾，**二次确认**；塔忙（有成员在跑）时禁用并给出原因 |

**跨层通道**：主进程新增远程 RPC `session.setTower`（`src/main/remote/rpcHandler.ts` → 复用 `SessionManager.setTower`，能力门禁与 git 前置校验都在那条通路里，**不硬编码引擎判断**）+ 手机端超时档（`mobile/src/rpc/client.ts`）。

**开塔不选基准分支**：`SessionManager.assertTowerBaseSafe` 明确「不给 base = 引擎用当前分支（已存在）→ 安全，无需校验」，与官方 TUI `/tower on`、Web 同口径；桌面那份分支下拉留在桌面，手机端不引入第二个选择面，改由确认框把后果讲清（开塔会 `git checkout -b` 切走主检出）。二次确认走**应用内** `ConfirmDialog`（契约 127 禁原生弹层）。

---

## 五、死亡解释点按弹出 · 任务列表去上限

- **死亡解释**：桌面把「该成员意外死亡（非用户停止）……」挂在 hover Tip 上；**触屏没有 hover**，手机端此前只剩一个看不懂的词。改法：`意外死亡` / `已停止` 标签改为可点（虚线下划线提示），点开应用内信息弹层（复用 `ConfirmDialog` 的「不给确认动作就只剩关闭键」语义，不新造弹层）；文案与桌面**同一份**。
- **任务列表去上限**：删除手机端 12 条截断与「还有 N 个任务…」文案（连带清掉已无用的 `towerMoreMissions` 键）。展开区自身可滚动，长列表交给滚动而不是隐藏。

---

## 六、只读收件箱查看器（新功能）

**背景**：桌面行条显示「收件箱 N 条消息」，但**没有任何读取入口** —— 用户看得到条数、看不到内容，那个数字是死路。

**收件箱是什么**：塔的内部协议通信 —— `TowerSend` 投递给某个 roster 成员 / `tower`（控制塔）/ `all`（广播），由 `TowerInbox` 读取；内容形如「scope 已批」「评审 clean，可合流」「调研小结」。落盘在 `<repo>/.tower/comms/inbox/*.md`（带 frontmatter 的 Markdown），引擎把 `.tower/comms/` 永久保留作 **audit trail**。

> **口径澄清**：「N 条消息」是 `.md` **文件总数** —— 既不是「未读」（塔自身的已读水位线在引擎侧不可得，只有 `TowerInbox` 工具能推进），也不是「发给你的」（inbox 按参与者分）。

**实现**：

| 层 | 文件 | 要点 |
| --- | --- | --- |
| 类型 | `src/shared/types.ts` | `TowerInboxMessage` / `TowerInboxView`（含 `omitted` 如实标注截断） |
| 主进程读取器 | `src/main/tower/towerInbox.ts` | 只 `readdir` + `readFile`；最新在前；失败态**区分** `not-initialized` 与 `unreadable`（谎报空收件箱会让用户以为塔什么都没收到） |
| IPC | `src/shared/ipc.ts` / `src/main/ipc.ts` / `src/preload/index.ts` | `session:tower-inbox`；刻意**不** `ensureRuntime`（纯读盘） |
| 会话入口 | `src/main/engine/SessionManager.ts` | `towerInboxFor(sessionId)` |
| 桌面 UI | `src/renderer/src/components/TowerRail.tsx` | 条数变可点 → `DialogFrame` 列出全部消息（发件人 → 收件人 / 主题 / 时间 / 正文全文） |
| 手机 UI | `mobile/src/components/TowerPill.tsx` | 同样点开，用半屏 `Sheet`（列表要能滚长正文） |
| 远程 RPC | `src/main/remote/rpcHandler.ts` + `mobile/src/rpc/protocol.ts` | `session.towerInbox`（类型与桌面逐项对齐，过 `check-reuse` R3 parity） |

**只读是硬边界**：只 `readFile`，**绝不写盘、绝不标记已读** —— 引擎的已读水位线只由 `TowerInbox` 工具推进；本程序代读若顺手标已读，会让 worker 的「未读未清不得 completed」闸门被绕过（协议正确性，不是 UI 细节）。该红线由源码级单测守着。

---

## 七、桌面端 TowerRail 展开看板滚动容器留白与静默滚动条（契约 357 与防贴合挨上）

用户实拍报障反馈：「tower rail内容右侧和滚动条挨上了」。

### 7.1 根因
展开区外层父容器带 `px-3`（12px 左右内边距），内部看板滚动容器原先为 `<div className="max-h-[440px] space-y-3 overflow-auto">`，没有独立的右内边距；同时内嵌滚动容器未显式选边 `.scroll-quiet`（违反 AGENTS.md 契约 357）。
列表项右端文字（任务状态 `merged`/`active`、名册对应任务、评审闸门以及各组计数徽标 `5`、`7`、`2`）均为右对齐；当任务与名册行数较多超过 `max-h-[440px]` 触发纵向滚动时，4px 滚动条渲染在 `px-3` 内缩边界上，右对齐内容与滚动条左边缘间距为 0px，直接贴紧重叠。

### 7.2 改法
1. **`-mr-3 pr-3` 呼吸留白与像素级对齐**：看板滚动容器改为 `<div className="-mr-3 max-h-[440px] space-y-3 overflow-y-auto overscroll-contain pr-3 scroll-quiet">`：
   - `-mr-3`：抵消父容器的右内缩，将滚动条自然推到卡片最右侧边框。
   - `pr-3`：在滚动容器内为右对齐文本留出 12px（`pr-3`）安全呼吸空间，与 4px 滚动条保持 8px+ 间隙，且右侧文字与下方「展开即刷新」及操作行像素级对齐。
2. **契约 357 静默滚动条与防穿透**：挂载 `.scroll-quiet`（平时隐形、悬停淡显，杜绝粗滑块）与 `overscroll-contain`（防止内部滚轮穿透到对话流）。
3. **收件箱查看器弹窗同步补齐**：`DialogFrame` 内部消息滚动列表同步挂载 `overflow-y-auto overscroll-contain pr-1 scroll-quiet`。

---

## 八、移动端塔收件箱 dock high 贴底抽屉与长正文静默滚动收口（功能设计遗漏收口）

用户附手机端截图报障反馈：「kimi塔收件箱内容超出了」。

### 8.1 根因分析
1. **`Sheet` 遗漏 `dock` 贴底抽屉声明**：`TowerPill.tsx` 中的收件箱 `<Sheet open={inboxOpen} onClose={...} portal high>` 传了 `high` 却遗漏了 `dock`。底层 `Sheet.tsx` 将其判定为 float 悬浮卡片模式，在未声明 `flex-col` 与 `overflow-hidden` 的情况下强设了内联 `height: 88vh` / `maxHeight: 88vh`，卡片自身被限高但内容未被裁剪，导致消息列表从卡片底部物理溢出，冲到手机视口之外。
2. **缺乏内嵌弹性滚动容器与静默滚动条（契约 66 / 契约 357）**：收件箱查看器原先直接使用普通 `div.space-y-2` 承载消息列表，缺少 `min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-quiet`。当收件箱包含长邮件/跨仓库调研摘要等长篇 Markdown 报告时，文字被直接截断且无法滚动查看。
3. **顶栏缺少正圆关闭按钮（契约 42 / 契约 234）**：原顶栏仅渲染塔图标与标题文本，未配备显式 1:1 正圆关闭按钮；当长正文占满全屏遮挡底层背景蒙层时，用户无法点击关闭退出。
4. **底层 `Sheet.tsx` 缺少高抽屉防御性推导**：`high`（契约 91 二级高抽屉）与 `fullHeight`（契约 54 全屏沉浸抽屉）在设计语义上均属于贴底抽屉（dock）模式；此前 `Sheet.tsx` 依赖调用方显式传 `dock`，若调用方仅传 `high`，会导致 `overlayCls` 走了贴底遮罩而 `cardCls` 走回 float 悬浮卡片分支产生半残破态。

### 8.2 改法
1. **`Sheet.tsx` 自动防御性推导抽屉模式**：
   - 提取 `const isDock = dock || high || fullHeight;`；
   - 凡指定 `high` 或 `fullHeight` 时，自动获得贴底抽屉规范（`flex h-[88vh] max-h-[88vh] flex-col overflow-hidden rounded-t-sheet safe-bottom-spacer`），彻底杜绝调用方漏传 `dock` 导致的溢出破损。
2. **`TowerPill.tsx` 收件箱查看器重构（贴底高抽屉）**：
   - `<Sheet>` 显式声明 `dock high portal cardClassName="flex flex-col"`；
   - 顶部 Header 升级为吸顶毛玻璃顶栏（`rounded-t-sheet` 双重同心圆角保护），右置 1:1 正圆关闭按钮（`flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-95 active:bg-bg-hover active:text-ink`，配齐 `aria-label={t('close')}`）；
   - 消息列表外层包裹 `min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-4 scroll-quiet`，确保长消息正文在 88vh 视口内顺畅静默滚动，空态与加载态在列表中部舒适居中呈现。

---

## 九、验证

- `npm run typecheck` 三配置（node / web / mobile）零错误；`typecheck:web` 链上的 `hooks-guard` / `check-reuse`（含 R3 双端类型 parity）/ `ui-guard` / `agents-md` / `notes-guard` / `test-policy-guard` 全绿。
- 定点单测：
  - `TowerPill.test.tsx` 15 例全绿（扩充断言收件箱抽屉尺寸 `h-[88vh]`、`overflow-hidden`、`flex-col`、滚动区选边 `scroll-quiet`、`overflow-y-auto` 及正圆关闭按钮交互）；
  - `Sheet.keyboard.test.tsx` 5 例全绿（新增仅传 `high` 未显式传 `dock` 时的防御性断言）；
  - `TowerRail.test.tsx` 7 组 37 例全绿（桌面端保持同构零回归）；
  - `SessionToolbar.towerSwitch.test.tsx` 5 例、`towerInbox.test.ts` 6 例全绿。
- **契约 203 能红自检（逐条）**：
  - 临时回退 `TowerPill.tsx` 滚动区中的 `scroll-quiet` → 精准失败于 `AssertionError: expected '...' to contain 'scroll-quiet'`；
  - 临时回退 `Sheet.tsx` 中的 `isDock` 抽屉推导 → 精准失败于 `AssertionError: expected null to be truthy`（`.sheet-dock-in` 未生成）；
  - 临时回退 `-mr-3` → 精准失败于 `AssertionError: 看板滚动容器必须挂载 -mr-3 将滚动条推到卡片右边缘`；
  - 把 `items-baseline` 改回 `items-center` → 对齐 2 例转红；
  - 绕过二次确认直接调 `onSetTower` → 3 例转红（含「确认前不得发写请求」）；
  - 把 `omitted` 写死 0 → 截断例转红；
  - 还原旧 `TowerPill` → 同构 6 例转红。
- **真实数据实测**：对本机真实塔收件箱跑读取器 —— `ok=true`、17 条、`omitted=0`，顺序与 frontmatter 解析均正确。

---

## 十、待用户实测

两端均需重新构建部署（桌面重新打包 / 手机端 `npm run build:mobile` 或双端发布）。验收：

1. 塔会话点行条「汇报」→ 行条保持正常（不再出现渲染错误卡）。
2. 桌面与手机端展开行条 → 三分组、计数胶囊、任务进度、新鲜度齐备；行内 `M1` / `0/6` 与标题、状态落在**同一条水平线**；行数超限触发纵向滚动时，右侧状态文字与滚动条之间具备 8px+ 留白间距，不再挨上贴边。
3. 手机端 ＋ 菜单出现「塔」开关行 → 点开应弹确认框（**确认前不发请求**）；行条「收尾」弹危险色确认框；有成员在跑时收尾置灰并提示原因；点「意外死亡」弹解释。
4. 点「收件箱 N 条消息」→ 弹出以 88vh 贴底的高抽屉（`dock high`），顶部吸顶毛玻璃 Header 显示「🗼 塔收件箱」与右上角 ✕ 关闭圆钮；长正文消息完全容纳在抽屉内部且能在视口内上下顺畅静默滚动阅读，不再冲出手机屏幕截断；点击 ✕ 或外部蒙层平滑收起。
