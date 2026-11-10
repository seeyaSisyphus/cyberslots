# 4.325 塔（Tower）双端能力补齐：行条同构 · 开关/收尾二次确认 · 死亡解释点按 · 只读收件箱查看器 · 按对话隔离与保活

本模块记录 2026-10-07 ~ 10-10 一轮围绕 kimi 塔（Tower）模式**双端体验与能力对等**的收口工作；2026-11-10 追加对话级隔离与 undo 保活，见第十六节。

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

---

## 十一、底栏单行化与看板限高（2026-10-20，功能设计遗漏补齐 / 收口）

### 11.1 用户诉求与判据

用户附手机端塔行条展开截图连提三问：

1. 「数据截止 xx 秒前，展开即刷新 / 塔在跑暂不可收尾，这两行很占空间怎么设计」；
2. 「A 的 4s 前也有理解歧义，怎么设计」；
3. 「最后同步，可以。并且加上刷新按钮」；
4. 随后报「tower rail 怎么限制展开后的高度？现在都快到屏幕顶端了」。

判据结论：**三条均属功能设计遗漏 / 收口，非纯代码 bug** ——

| 现象 | 判据 |
| --- | --- |
| 底栏三行（新鲜度 / 动作 / 忙碌提示）各占一整行 | 信息层级未规划：面板属性与「按钮禁用原因」被当成正文常驻 |
| 「数据截至 {age} 前」 | 文案只有时间没有主语，用户会读成「任务跑了 4s」 |
| 「展开即刷新」 | 用户已经在展开区里，提示自相矛盾，且真正的刷新出口不存在 |
| 展开区无高度上限 | 代码注释写着「展开区本身可滚动」，实现里没有任何滚动容器 —— 设计有、落地缺 |

### 11.2 底栏三行并一行（双端同构）

- **移动端 `mobile/src/components/TowerPill.tsx`** —— 原结构为三个兄弟块：「新鲜度行」「动作行」「`towerBusy && 塔在跑提示`行」，各带独立行高与间距。合并为**单行**：左「最后同步 HH:MM + ↻」，右「汇报 / 收尾」，只保留一条顶部分割线。
- **桌面 `src/renderer/src/components/TowerRail.tsx`** —— 原为「新鲜度行（`border-t`）+ 动作行（`border-t`）」两行、两条分割线，纵向多吃 ~34px；合并为一行，「塔在跑」提示改为同行内联（`BrandSpinner` + 文案），动作仍靠 `flex-1` 撑开器右对齐。
- 双端判据 / 计数 / 文案映射仍全部来自 `@shared/towerRail`（契约 24），不各写一份。

### 11.3 文案改「最后同步 {time}」+ 值改精确时间点 + 删除死提示

| 键 | 旧 | 新 |
| --- | --- | --- |
| `towerSnapshotAge` → `towerSnapshotAt` | `数据截至 {age} 前` / `Data as of {age} ago` | `最后同步 {time}` / `Last synced {time}` |
| `towerSnapshotHint` | `展开即刷新` / `Expand to refresh` | **删除**（键与调用点一并移除） |
| `towerSnapshotRefresh` | — | 新增：`刷新塔看板` / `Refresh tower board`（按钮 `aria-label` + 桌面 `Tip`） |

两处歧义依次收口：

1. **主语缺失** ——「数据截至」换「最后同步」，明确是**这一版面板数据的读取时刻**，而不是「任务运行了多久」。
2. **相对时间仍无主语** —— 用户追问「A 的 4s 前也有理解歧义」，裁定「最后同步，可以」。最终值是**精确时间点**而非相对年龄：`10m 30s 前` 依然答不出「是任务跑了 10 分钟，还是数据 10 分钟没更新」。

时间点表款由 `@shared/dates.ts` 的 `stampLabel(ts, now?)` 提供（双端单一真源）：**当日 `HH:MM`、跨日 `MM-DD HH:MM`**，秒不进表。收件箱消息时刻（`fmtInboxTime`）本就这套形态，一并改为复用 `stampLabel`，杜绝两份拷贝。

**顺带删掉每秒重渲染**：相对年龄必须挂 1s 走针（否则渲染期取一次 `Date.now()` 就永久冻结），而走针会把整块看板（任务 + 名册 + 评审闸门）拖着每秒重渲染（契约 315 的每拍成本）。改时间点后 `nowTick` / `setInterval` / `towerSnapshotAgeMs` 全部删除，面板只在真实状态变化时重渲染；跨零点后下一次重渲染自动补上 `MM-DD`。

### 11.4 手动刷新出口与「无变化也要推帧」

刷新链路有三处必须同时成立，缺一个就是「点了没反应」：

1. **远程 RPC `session.towerSnapshot`**（`src/main/remote/rpcHandler.ts`）—— 只读，与 `session.towerInbox` 同一条边界（不写盘、不动引擎状态），复用 `SessionManager.refreshTowerSnapshot`；会话在读盘期间被删则如实报 `4004`，绝不回编造的空快照。手机端 `mobile/src/rpc/client.ts` 补 30s 超时档（与收件箱同档）。
2. **`refreshTowerSnapshot(sessionId, { force })`**（`src/main/engine/SessionManager.ts`）—— 主进程的推送去重刻意**不含 `readAt`**（否则每次重读都弹一帧）。远端没有「IPC 返回值就地回写」那种本地通道，不 force 就等于「主进程读过了，但谁也没收到新 readAt」，时间点不动、看板不响。手动刷新是用户主动动作，推一帧不构成噪声。
3. **在途合并仍要兑现推帧** —— 「手动刷新」登记（`towerSnapshotForce` 台账）发生在**单飞判断之前**：用户点刷新那一刻若恰好有自动重读在飞，单飞会把它合并成一次读盘，若登记晚于判断，这次意图就被吞掉、推送又被去重吃掉。台账在 `.then` 里取走并清除，`dropTowerSnapshot` 一并清理。

消费侧：桌面走既有 `chatStore.refreshTower`（IPC 返回值就地回写 store），手机端用 RPC 返回值就地回写 `runtime.towerSnapshot`（`SessionPage` 的 `onRefresh` 注入，`TowerPill` 不直接依赖 RPC 客户端）。按钮在途转圈，失败 toast 出声。

### 11.5 展开区限高滚动（移动端）

看板内容包进限高滚动容器，**底栏留在滚动区之外**：

```
max-h-[min(46dvh,400px)] overflow-y-auto overscroll-contain scroll-quiet scrollbar-stable
```

- **为什么必须限高** —— 塔的看板是不设上限的列表（任务 / 成员 / 评审闸门都不截断，契约 346）。行条贴在输入框上方，跟着内容长高就是**一路顶到屏幕顶端**，消息流被挤成 0。
- **为什么是 `min(46dvh,400px)`** —— 矮屏按比例收（844px 高的手机 ≈ 388px），大屏封顶 400px（与桌面 `max-h-[440px]` 同档）；用 `dvh` 而非 `vh` —— 浏览器工具栏展开/收起时可视高度会变，`dvh` 跟随，`vh` 恒取「工具栏收起」的大视口，矮态下算出的上限会顶出屏幕。
- **为什么底栏不滚** —— 刷新 / 汇报 / 收尾不能被滚走，否则要滑到底才能点「收尾」。
- **契约 357 / 96** —— `.scroll-quiet` 是触屏口径的「静默」选边（内嵌滚动容器必须显式选边，严禁依赖全局默认）；`.scrollbar-stable` 让槽位恒定，内容跨过限高线时宽度不跳。

### 11.6 忙碌提示交互化（移动端）

「塔在跑，暂不可收尾」不再常驻：顶栏摘要已经显示「N 在跑」，重复说明纯属噪声。收尾按钮改 **`aria-disabled` + `opacity-40`**（不再用 `disabled`），点按 toast 出原因并**不弹确认框** —— 触屏没有 hover，真 `disabled` 会让「为什么点不动」彻底失去出口（契约 346）；桌面保留 `Tip`（有 hover）与同行内联提示。

### 11.7 关键文件

| 层 | 文件 | 改动 |
| --- | --- | --- |
| 共享 | `src/shared/dates.ts` | 新增 `stampLabel(ts, now?)`：精确时间点表款（当日 `HH:MM` / 跨日 `MM-DD HH:MM`），双端唯一真源 |
| 共享 | `src/shared/towerRail.ts` | 删除 `towerSnapshotAgeMs`（相对年龄已无消费方） |
| 桌面 | `src/renderer/src/components/TowerRail.tsx` | 底栏合并单行 + `RefreshCw` 按钮 + `refreshing` 在途态 + `manualRefresh`；删 1s 走针改 `stampLabel`；收件箱时刻复用 `stampLabel` |
| 桌面 | `src/renderer/src/i18n/domains/misc.ts` | 中英各改 1 键（`towerSnapshotAge`→`towerSnapshotAt`）、删 `towerSnapshotHint`、加 `towerSnapshotRefresh` |
| 手机 | `mobile/src/components/TowerPill.tsx` | 底栏三行并一行 + 刷新按钮 + `onRefresh` 注入 + 看板限高滚动 + 收尾 `aria-disabled` 点按 toast；删 1s 走针改 `stampLabel`；收件箱时刻复用 `stampLabel` |
| 手机 | `mobile/src/pages/SessionPage.tsx` | `onRefresh` 接线（RPC + 就地回写 `runtime.towerSnapshot`） |
| 手机 | `mobile/src/i18n/{zh,en,types}.ts` | 同桌面三处键调整 |
| 手机 | `mobile/src/rpc/client.ts` | `session.towerSnapshot` 30s 超时档 |
| 主进程 | `src/main/remote/rpcHandler.ts` | 新增 `session.towerSnapshot`（只读 + `force: true`） |
| 主进程 | `src/main/engine/SessionManager.ts` | `refreshTowerSnapshot` 增 `{ force }` + `towerSnapshotForce` 在途台账 |

### 11.8 验证

- `npm run typecheck`（node / web / mobile + `hooks-guard` / `check-reuse` / `ui-guard` / `agents-md` / `notes-guard` / `test-policy-guard`）exit 0。
- 定向 **4 文件 / 57 例全绿**（改时间点后复跑）：`shared/dates.test.ts`（新增 `stampLabel` 2 例：当日不补日期、跨日补 `MM-DD`、秒不进表）、`shared/towerRail.test.ts`、`TowerPill.test.tsx`（18）、`TowerRail.test.tsx`（10）。前一轮 7 文件 / 86 例（含 `SessionManager.towerSnapshot.test.ts` 4 例、`remoteService.tower`、`towerSnapshot`、`SessionToolbar.towerSwitch`）同样全绿。
- 底栏断言已升级为 `toMatch(/最后同步 \d{2}:\d{2}/)` + `not.toMatch(/最后同步 \S+ 前/)` —— 改回相对年龄即转红。
- **契约 203 能红自检**：删掉 `.then` 里的 `force ||` → 新增用例 ②（force 推帧）与 ④（在途合并）精准变红（2 failed / 2 passed），恢复即转绿。
- **Tailwind 实编译**：用 mobile 配置编译探针，确认 `max-h-[min(46dvh,400px)]` 产出 `.max-h-\[min\(46dvh\2c 400px\)\] { max-height: min(46dvh,400px) }` —— 排除「写了个无效 arbitrary value、限高根本没生效」。
- **真实 DOM 探针**（jsdom，跑完即删）：底栏为单个容器（`最后同步 HH:MM` + ↻ + 汇报 + 收尾…）；忙碌时收尾 `aria-disabled=true / disabled=false / opacity-40`，点按 toast = `塔在跑，暂不可收尾`。
- 注：定向跑测时需 `--exclude '.tower/**'` —— 塔自己的工作树（`.tower/worktrees/wt-1`）里有一份源码快照，文件名相同会被 vitest 的过滤串匹配到。
- `scope:check`：改动文件全部在允许面内。
- 未跑全量测试（契约 417）。

### 11.9 待用户实测

两端需重新构建。验收：展开塔行条 → 底栏只有一行（左「最后同步 HH:MM + ↻」，右「汇报 / 收尾」）；点 ↻ 图标转动后时间点前移、看板重读；看板最高约 388px（大屏 400px）即停住并**内部滚动**，底栏恒定可见，滚到底不带动消息流；有成员在跑时点「收尾」→ 置灰但可点，弹 toast 说明原因、不弹确认框。

---

## 十二、塔底栏「收尾」文案去省略号收口（2026-10-26，功能设计收口）

**用户诉求**：用户针对手机端塔行条提出文案与排版疑问：「汇报，收尾和上面通过，可合并对齐？收尾也不要后面省略号」。

### 12.1 根因与设计决策
1. **文案去省略号**：原词条 `towerTeardown` 无论在行条触发按钮还是二次确认弹窗（`ConfirmDialog`）中均带末尾省略号（`收尾…` / `Tear down…`），导致弹窗内最终确认键也显示为「收尾…」，文案冗余且影响底栏紧凑排版。统一去除尾部省略号，收敛为纯净文本「收尾」/「Tear down」。
2. **对齐机制判据**：
   - **业务列对齐解耦**：上方「通过 · 可合并」属于任务看板内动态「评审闸门」列表项，无待审分支时整行消失，多分支时长短不一；底栏「汇报」「收尾」属于常驻控制工具栏，两者生命周期与结构不同，严禁强行做业务表格列绑定。
   - **视觉基线分析**：实测原图宽 922px，上方列表文字右边缘均锁定在统一垂直基线 $x=810$；下方「收尾」因按钮自带 `px-2.5`（10px padding）与滚动槽位差，文字向内缩进约 16.5px CSS（$x=771$），形成凹陷错觉。保持独立流式右对齐，兼顾触屏安全点击热区。

### 12.2 涉及文件
- `mobile/src/i18n/zh.ts` / `mobile/src/i18n/en.ts`：更新 `towerTeardown` 词条。
- `src/renderer/src/i18n/domains/misc.ts`：桌面中英双语 `towerTeardown` 词条对齐。
- `mobile/src/components/TowerPill.test.tsx`：更新断言对齐无省略号规范。

### 12.3 验证
- `npx vitest run mobile/src/components/TowerPill.test.tsx src/renderer/src/components/TowerRail.test.tsx --exclude '.tower/**'`：2 套件 28 例全绿通过。
- `npm run typecheck:mobile`：类型检查 0 错误。

---

## 十三、手机端开塔失败原因透传（2026-10-26，功能设计遗漏补齐）

### 13.1 现象与判据

用户附手机端「新会话 → ＋ 菜单 → 塔 → 开塔」截图，顶部只出现「操作失败」，追问「检查为何开塔失败」「要能显示具体原因」，并确认「同时只能一个 tower 吗」。

主进程日志显示 `session.setTower` 实际被 Kimi 以 `another live session owns the workspace tower` 拒绝：同一 git 仓库已有另一个活跃会话持塔，且该会话处于忙碌或待交互状态。**判据为功能设计遗漏**：桌面端已经规划了按错误类型展示占用 / 实验开关 / 需重启 / 非主 Agent / git 前置校验原因，但手机端入口只规划了成功后的 runtime 回声，漏了同一条失败面 —— `RemoteService` 将非 `RemoteError` 统一掩码为 `internal_error`，`SessionPage.setTowerMode` 的 `catch` 又忽略错误对象，最终只剩通用「操作失败」。

### 13.2 改法

1. **主进程保留业务错误（`src/main/remote/rpcHandler.ts`）** —— `session.setTower` 仅包裹 `sessions.setTower`：非 `RemoteError` 转 `RemoteError(4000, 原始 message ≤500 字)`，已有 `RemoteError` 原样上抛；成功仍返回 `null` 并推送 runtime。未改 `RemoteService` 的全局异常掩码策略，避免把其他方法的内部错误一并外泄。
2. **手机端分类文案（`mobile/src/components/SessionToolbar.tsx`）** —— 新增 `describeTowerFailure(err)`，同时识别引擎失败 token 与当前实际英文消息（尤其 `another live session owns ...`），映射到实验开关未开、特性未装配需重启、另一活跃会话占用、非主 Agent；git/base 前置校验保留主进程具体处置说明，未知错误经 `towerErrGeneric` 携带 detail。
3. **失败反馈接线（`mobile/src/pages/SessionPage.tsx`）** —— `setTowerMode` 的 `catch` 改为 `showToast(describeTowerFailure(err), { duration: 6000 })`；失败不补拉 runtime，开关仍以引擎 `tower.update` 回声为权威，不做本地乐观改态。
4. **词条（`mobile/src/i18n/{types,zh,en}.ts`）** —— 补齐 `towerErrExperimentOff` / `towerErrNotAssembled` / `towerErrOwned` / `towerErrNotMain` / `towerErrGeneric`；桌面已有同名键，`{detail}` 占位符双端一致。

### 13.3 Tower 数量语义（2026-11-10 修订：对话级隔离）

- **每个引擎会话拥有独立塔**，目录为 `.tower/instances/<sha256(engineSessionId)>/{comms,worktrees}`；同一仓库可并行存在多个互不可见的塔。
- 新对话、普通 fork 与切引擎都创建/使用自己的实例，塔模式默认关闭；原对话的塔完整保留。
- 同对话 resume 继续自己的实例；undo 造成的引擎会话替换属于同一应用对话，通过 `retain.json` 由引擎在 state 锁内保活接管。
- 升级前的旧共享 `.tower/comms` 仅 `state.json` 记录的原 owner 可读；ownerless 旧塔只提示、不自动认领。
- 本节原「每个 git 仓库同时一个活动塔 / 会话接管」语义已被第十六节取代；旧塔占用错误文案仅保留为 legacy 兼容路径。

### 13.4 验证

- 新增 `src/main/remote/rpcHandler.tower.test.ts` **4 例**：成功回包、参数拒绝、KAP 业务错误保留为 `RemoteError(4000)`、已有 `RemoteError` 不改写。
- 新增 `mobile/src/pages/SessionPage.tower.test.tsx` **11 例**：各错误出口分类、git/base 原文保留、未知错误 detail，以及真实挂载后走「＋ → 塔 → 确认开塔」失败链并断言具体占用原因、失败后不补拉 runtime。
- 定向命令 **103 例全绿**；契约 203 能红自检：撤掉 RPC 错误包装 → RPC 用例精准转红；恢复手机端通用 `failed` → 点击链精准转红；复原后全绿。
- 四套 TypeScript 配置分别通过；`build:mobile` 与 `electron-vite build` 通过，移动产物包含新的占用原因文案。
- 受控全量 **51,030 通过 / 289 失败**；失败文件与本改动允许面交集为 **0**，其余来自并行改动、存量 `.dev` 探针与 Tower worktree 副本。完整 `typecheck` / 标准 `npm run build` 仍被并行会话 `OmpAdapter.ts` 架构棘轮阻断；按契约 417 如实记录，不把外部阻断冒充为本改动通过。

### 13.5 待用户实测

使用包含本改动的桌面主进程并更新手机 PWA 后，在同一仓库已有另一忙碌会话持塔时执行「＋ → 塔 → 开塔 → 确认」，应显示「此工作区的塔正被另一个会话持有（该会话正在忙）……请先到那个会话里关闭塔」，开关保持关闭；不同仓库可独立开塔。真机链路尚未实测，未部署线上 PWA，也未主动关闭或接管用户当前塔。

---

## 十四、TowerSpawn 后台回执未触发看板重读（2026-10-26，功能设计遗漏补齐）

### 14.1 现象与判据

用户附手机端塔行条截图报障：「M2 M3子代理都开始执行了，为何tower rail里M2M3状态还是已规划」。截图里两路子代理卡已在运行，但 rail 的任务行仍显示 `🟡 已规划 0/4`，底栏「最后同步」停在 spawn 前的 17:30。

直接读取 `.tower/comms/state.json` 与 `TowerStatus`，M2/M3 均为 `active` 且 roster 已登记两个 worker，证明**不是状态映射或文案错误，而是快照没有在写盘后重读**。属**功能设计遗漏补齐**：塔看板的失效信号只规划了普通工具结果，漏了 `TowerSpawn` 的「后台子代理派发回执」这一结果形态。

### 14.2 根因

`TowerSpawn` 的 `tool.result` 输出含 `task_id` 与 `status: running`，在 `KimiKapAdapter` 中会命中后台派发 receipt 分支。该分支改发 receipt 短文案卡后**提前返回**；而 `toolName` 的复挂逻辑原本放在返回之后的普通结果分支，导致 receipt 帧丢失 `toolName: 'TowerSpawn'`。

主进程 `SessionManager.isTowerToolEvent` 以 `toolName` 识别塔动作。结果帧不带工具名，适配器本应在 started 时记名、result 时复挂；receipt 分支提前返回后，只剩 started 帧能触发重读，而 started 发生在写盘之前，读到的仍是 `planned` 快照。

### 14.3 改法

1. **提前取出并清理工具名（`src/main/engine/kimi/KimiKapAdapter.ts`）** —— 在 `isReceipt` 分支判断之后、提前返回之前取出 `towerToolNames` 并删除台账项；receipt 卡与普通结果卡共用同一个 `towerToolName`，两类结果帧都能触发看板重读。
2. **保持既有行为** —— receipt 短文案、后台徽标、子代理卡归并、普通后台 Agent 回执状态机均不变；仅补回结果帧的工具名。
3. **回归锚点** —— `KimiKapAdapter.test.ts` 走真实帧序 `tool.call.started(TowerSpawn) → subagent.spawned(tower-worker, background) → tool.result(task_id/status: running)`，断言 receipt 帧 `toolName === 'TowerSpawn'` 且台账已清理；`SessionManager.towerSnapshot.test.ts` 走真实 `forward` 入口，断言回执帧到达后快照由 `planned` 重读为 `active` 并推送一帧。

### 14.4 验证

- 旧实现先红：适配器新用例失败于 `expected undefined to be 'TowerSpawn'`，确认缺口真实存在。
- 修复后定向两文件 **132/132** 通过；同一命令匹配到两个 tower worktree，合计 **392/392** 通过。
- `npm run typecheck:mobile`、`npm run typecheck:tests`、node/web TypeScript 编译分别通过；`npm run lint` 基线外无新增。
- 完整 `npm run typecheck` 仍被任务开始前已有的 `contract-verify` 问题阻断（契约 471 / 472 / 474 / 475 / 476 未绑定验证），本次未改相关文件。
- `scope:check` 通过，改动严格在允许面内；按契约 417 **未跑全量测试**。

### 14.5 待用户实测

运行包含本改动的客户端后，在塔里派发新的 worker/reviewer：`TowerSpawn` 返回后台回执后，rail 的对应任务应从「已规划」自动变为「进行中」，无需手动刷新；已有陈旧快照可点一次刷新按钮立即对账。`0/4` 仍表示四项子任务尚未勾选，与本次状态刷新无关。

---

## 十五、塔行条收起态去 7 态彩球 Emoji 密码串 · 右对齐有效合并进度（2026-10-27，功能设计与视觉交互收口）

### 15.1 用户诉求与判据

用户附手机端截图反馈：「kimi引擎tower rail里那排颜色图标和数字我觉得很不清晰直观，怎么设计」。

截图内塔行条在主行显示 `11 任务 · ✅7 🔵1 🟡1 🟢1 🚫1`：
1. **符号无形状自解释性且颜色冲突**：`🔵 🟡 🟢 🔴` 四个纯色圆球毫无形状语义，必须背诵映射表；`✅`（已合并）与 `🟢`（已交卷待合流，非终态）双绿并列不可辨识；`🟡` 在通用心智中为警告，实际却是尚未派发的 `planned`；
2. **收起态越界承载明细**：收起态首要回答的是「当前总进度到哪 + 此刻谁在跑 / 有无阻塞卡住」，7 个细分流转桶属于展开面板后的看板层；
3. **排版格式与同组行条割裂**：正下方的 `ChangesStatusPill`（`+175 −32`）、`PlanWidget`（`3/5`）、`WorkflowRailPill`（`✓ 4/7`）均为「左主语 + 中间弹性留白 + 右侧态势指标」，而旧版 `TowerPill` / `TowerRail` 把计数串塞在左侧，分支名稍长或叠加末尾 `· N 在跑` 时反而先把最重要的实时在跑数截断。

用户裁决采纳 **方案 A**（右对齐「阻塞预警 · 实时在跑 · 有效合并进度」）。属**功能设计与视觉交互收口**。

### 15.2 改法

1. **单一真源归约（`src/shared/towerRail.ts`）** —— 移除收起态旧 `towerStatusSegments` 分段，新增 `towerRailSummary({ counts, runningMembers, hasBoard })` 与 `formatTowerSummaryItem`，随 `buildTowerRailView` 同源产出 `view.summary: TowerRailSummaryItem[]`：
   - **阻塞置首**（`counts.blocked > 0`）：唯一需人工介入的异常信号，红色预警 `阻塞 N`（`err`）；
   - **实时在跑**（`runningMembers > 0`）：实时层活跃子代理成员数，金色高亮 `N 在跑`（`accent`）；
   - **有效合并进度**：
     - 有未合并有效任务：`已合并 {merged}/{total}`（分母自动剔除 `abandoned`，防止全部完赛后因已放弃分支永久卡在 `10/11`；未知新状态 `other` 计入分母防假满，`soft`）；
     - 全部有效任务已合并：`✓ 已合并 {n}`（`ok` 绿）；
     - 全部任务已放弃兜底：`已放弃 {n}`（`faint` 兜底，不编造 `0/0`）；
     - 尚无看板且无在跑：`已开启 · 尚无任务`（`faint`）。
2. **双端行条排版同构（`src/renderer/src/components/TowerRail.tsx` / `mobile/src/components/TowerPill.tsx`）** ——
   - 主行改为主语 `🗼 塔 [base]` + `flex-1` 弹性留白 + 右侧 `[data-tower-rail-summary="1"]`；
   - base 分支胶囊支持 `min-w-0 truncate`，超长分支名自适应截断，右侧态势优先保全；
   - 态势各段按 `summary.tone` 语义着色，右边缘对齐下方变更条与折叠箭头（手机端契约 49，桌面端契约 441 `pr-8`）；
   - 展开面板内部的逐任务行保留原对应引擎的标识，本次保持现状不变。
3. **双端 i18n 词条四处对齐（契约 206）** —— 下架 `towerRailMissions`，补齐 `towerRailBlocked` / `towerRailMergedProgress` / `towerRailAllMerged` / `towerRailAllAbandoned`，中英文占位符集合双向对齐。

### 15.3 涉及文件

- `src/shared/towerRail.ts`：新增 `towerRailSummary`、`formatTowerSummaryItem`、`TowerRailSummaryItem`、`TowerRailSummaryKey` 及 `view.summary` 注入。
- `src/shared/towerRail.test.ts`：新增有效分母剔除、阻塞/在跑/合并完结全流转及格式化单测。
- `src/renderer/src/components/TowerRail.tsx`：收起态切换为右对齐态势，接入 `view.summary`。
- `src/renderer/src/components/TowerRail.test.tsx`：增加收起态去 Emoji 密码串及右对齐进度断言。
- `mobile/src/components/TowerPill.tsx`：收起态切换为右对齐态势，接入 `view.summary`。
- `mobile/src/components/TowerPill.test.tsx`：增加真实截图数据（7/1/1/1/1）右对齐 `已合并 7/10` 零彩球断言。
- `src/renderer/src/i18n/domains/misc.ts` / `mobile/src/i18n/types.ts` / `mobile/src/i18n/zh.ts` / `mobile/src/i18n/en.ts`：双端中英词条增补对齐。

### 15.4 验证

1. **定向单测全绿**：`npx vitest run src/shared/towerRail.test.ts src/renderer/src/components/TowerRail.test.tsx mobile/src/components/TowerPill.test.tsx test/i18nParity.test.ts mobile/src/components/SessionToolbar.towerSwitch.test.tsx --exclude '**/.tower/**'` → **5 文件 61 例全绿**。
2. **契约 203 能红自检**：临时回退 `effectiveTotal` 中的 `counts.abandoned` 剔除逻辑，3 个测试套件中 5 处断言精准转红（`7/11` vs `7/10`、`1/2` vs `✓ 已合并 1`），复原后全绿。
3. **静态门禁与代码质量**：`npx oxlint` 在 10 个修改文件上 0 错误；`check-reuse`、`hooks-guard`、`airspace-guard`、`ui-guard`、`verify:artifacts` 全部通过；`scope-guard` 确认本任务 10 个文件 100% 在声明面内；按契约 417 未跑全量。

### 15.5 待用户实测

重新构建桌面端或部署移动端后，在开塔会话中观察输入框上方塔行条：
1. 包含多种任务状态时，收起态主行不再展示彩球 Emoji 密码串，右侧清晰显示 `已合并 M/N`（放弃项不计入分母）；
2. 有在跑成员或阻塞任务时，右侧前置出现金色 `N 在跑`、红色 `阻塞 N`；
3. 全部有效任务合并完成时，右侧显示绿色 `✓ 已合并 N`。
展开面板后任务行状态与操作功能保持正常。

---

## 十六、按对话隔离 Tower 实例与 undo 保活（2026-11-10，功能设计遗漏补齐）

### 16.1 用户诉求与判据

用户新开 Kimi 对话后发现塔看板仍显示历史塔的数据，追问：

- 「我这个 kimi 对话，新开的塔怎么还把历史塔数据显示进来了」；
- 「塔应该按对话隔离的吧？新开塔应该就是新的？切换引擎 fork 的情况呢？」；
- 最终裁决：「按对话分隔塔，fork 和切换引擎不迁移塔」。

**判据结论：功能设计遗漏**。塔最初按整个 git 仓库设计为单一 `.tower/comms` 与 `.tower/worktrees`，只校验一个最近 owner；这能表达“谁接管共享塔”，但无法表达“同一仓库多个对话各自拥有塔”。因此新对话、普通 fork、切引擎天然读到同一份历史，不是单点状态映射 bug。修补方向不是继续加 owner 抢占，而是把实例身份下沉到引擎会话。

### 16.2 目标语义

| 场景 | 行为 |
| --- | --- |
| 同一对话 resume | 继续使用同一引擎会话实例，missions / roster / inbox / worktrees 原样保留 |
| 新建对话 | 新引擎会话对应新实例，首次开塔为空，塔模式默认关闭 |
| 普通 fork | 不迁移、不复制、不继承开启状态；原对话塔保留 |
| 切引擎 | 新对话身份独立，首开为空；原对话塔保留 |
| undo 更换引擎会话 | 属于同一应用对话，允许保活：旧实例链接到新实例，由引擎在 state 锁内接管 owner 与 roster |
| 升级前共享塔 | 仅 `state.json` 记录的原 owner 可读；ownerless 只提示、不自动认领 |

实例身份 = 仓库根 + 引擎 `engineSessionId`。应用会话 id 不作为塔的第二身份。

### 16.3 实例目录与 Git 命名

```text
.tower/instances/<sha256(engineSessionId)>/comms/*
.tower/instances/<sha256(engineSessionId)>/worktrees/*
```

- 完整 sha256 作为目录名，避免路径碰撞与路径注入；旧共享塔仍为 `.tower/comms` / `.tower/worktrees`。
- 新实例 mission 分支为 `feat/tower-<full-sha256>/<slug>`，两个对话规划同名任务也不会撞分支；legacy 保持 `feat/<slug>`。
- 实例只隔离任务与 worktree 台账；仓库级 Git 基准仍然共享，跨实例 `merge` / `rebase` 统一串行在 `.tower/integration.lock`，锁序固定为 integration → state。
- `TowerStore.abs()` 把逻辑 `.tower/...` 映射到实例物理目录，返回给工具和看板的 mission.worktree 仍保持 `wt-N`，协议形状不变。

### 16.4 引擎侧接管与兼容

1. **布局单一真源（`packages/agent-core-v2/src/features/tower/protocol/instance.ts`）** —— `resolveTowerLayout(repoRoot, sessionId)` 统一决定 instance / legacy 模式、物理路径、state 路径、mission 分支前缀与 integration lock；store、支持层与状态读取器不再各拼一份路径。
2. **保活消费（`protocol/store.ts`）** —— `adoptRetained(sessionId)` 只接受目标为当前会话的 `retain.json: {from,to}`；进入 state lock 后重读 marker 与 state，要求 `state.sessionId === from`，随后 `adoptForeignRoster` 修改 owner、退休旧 session 的 roster 并删除 marker。无 marker、目标不符、owner 不符均为 no-op。
3. **旧 roster 退休** —— owner 已是当前会话但 roster 仍残留其他字符串 session id 时也清理；`sessionId === undefined` 的恢复 placeholder 保留，避免 state-loss 恢复后的 worker 暂时失去参与者身份。
4. **派生不迁移** —— fork 得到新引擎 id，不复制 `towerRetainFromEngineSessionId`；native fork 的 resume id 与 openSession 返回一致，不触发保留；lazy / seed fork 没有 resume id，同样不建链。
5. **恢复入口** —— restore 与主动 `enter()` 都先做 best-effort 保活消费，再检查 owner。state 丢失但 comms/worktrees 尚存时，`enter(base)` 不执行 `init` / rebase，保留现场供 `TowerStatus` / `TowerSend` / `TowerComplete` 恢复。

### 16.5 应用侧保活与读取

1. **路径与迁移（`src/main/tower/towerPath.ts`、`towerMigration.ts`）** —— 应用与引擎使用同一 sha256 布局算法；undo 时应用只原子写 `retain.json`，不直接改 `state.json`。旧实例存在时通过目录链接让新实例看到同一 comms / worktrees；legacy 用临时目录 + rename 建链，链接完成后才写 marker。
2. **ownerless 与 state-lost** —— owner 为空的实例或 state 文件缺失但协议目录仍有内容时，只建立目录保活、不伪造 owner marker；无主 legacy 始终不认领。
3. **连续替换** —— 若上一跳 marker 尚未被引擎消费，只有 `existing.to = previousId` 且 `state.owner = existing.from` 时才沿链合并为 `{earliestFrom,newId}`；不能借脏 marker 串到第三方实例。
4. **失败显式化** —— 保活最多尝试两次，第二次失败记录 warning 并抛错，启动不成功、hint 保留供下次重试，避免“启动成功但旧塔静默失联”。
5. **读取与投影（`towerSnapshot.ts`、`towerInbox.ts`）** —— 快照与收件箱按当前引擎会话 id 选择实例；旧 owner 只有在 `marker.to = 当前` 且 `marker.from = state.owner` 时才视为本对话别名。第三方 owner 一律不展示数据。
6. **一次性 hint（`src/main/engine/SessionManager.ts`）** —— undo 前记录旧引擎 id；成功 `adapter.start()`、空会话原地切引擎、账号交接后清除。失败启动保留，避免 kimi → 其他引擎 → kimi 时错误迁回祖先塔。
7. **resume 错误白名单（`KimiKapAdapter.ts`）** —— 只对 KAP `40401 SESSION_NOT_FOUND` 允许回落并保塔；`40931` 占用、未知错误和已销毁适配器直接抛出，防止接管 live 会话。
8. **旧塔守卫** —— Bash 守卫同时保护 legacy 与全部实例的 comms / worktrees，包括 ownerless 和 state-lost 内容；`git clean -fdx` / `rm -rf .tower` 等破坏性命令继续被拦截。

### 16.6 关键文件

- 应用：`src/main/tower/towerPath.ts`、`towerMigration.ts`、`towerSnapshot.ts`、`towerInbox.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/kimi/KimiKapAdapter.ts`。
- 引擎：`packages/agent-core-v2/src/features/tower/protocol/instance.ts`、`protocol/store.ts`、`towerService.ts`。
- 回归锚点：`towerMigration.test.ts`、`towerSnapshot.test.ts`、`towerInbox.test.ts`、`SessionManager.towerSnapshot.test.ts`、`SessionManager.undo.test.ts`；`packages/agent-core-v2/test/features/tower/store.test.ts`、`towerService.test.ts`。

### 16.7 验证

- 原始 app 工作树塔/会话定向 **10 文件 / 298 例全绿**；独立 worktree 的 `towerMigration` 15 例、`SessionManager.undo` 13 例、Kimi 适配器 193 例通过。
- 引擎塔与生命周期定向 **972/973**；唯一失败是既有 `addWorktree` 针对英文 `/already exists/` 的断言在本机中文 Git 输出下不匹配，与本次改动无关。
- 跨仓库真实探针 1/1：应用建链 → 引擎 `adoptRetained` 退休旧 roster / 更新 owner / 删除 marker → 未迁移的新会话仍为 `not-initialized`。
- 应用 node/web/mobile 类型检查、引擎四包类型检查、`electron-vite build` 通过；协议 state / wire manifest up to date。
- 标准 `npm run build` 仍被既有架构基线与并行会话的 `FilePreview.tsx` 错误阻断；原始树全量 lint 另有并行会话测试文件的未使用变量错误，本改动文件不在新增违规项，未修改基线。
- 独立 worktree `scope:check` 通过；原始工作树仍有其他会话的越界路径，未回退或代改。
- 按契约 417 **未跑全量**。

### 16.8 待用户实测

1. 对话 A 开塔并规划 M1；对话 B 在同仓库首次开塔，看板应为空，A/B 的 mission、评审与收件箱互不影响。
2. A 普通 fork 或切换引擎，新对话首次开塔为空且默认关塔；A 原塔仍保留。
3. A undo 一条历史后重开塔，原 missions 可见，owner / roster 已接管且无重复成员。
4. ownerless 旧共享塔不自动认领，Tower Init / Tower Status 给出提示。
5. 在另一对话中执行 `git clean -fdx` / `rm -rf .tower` 仍被阻止。
