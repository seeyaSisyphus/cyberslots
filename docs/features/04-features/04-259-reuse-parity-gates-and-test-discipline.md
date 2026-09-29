# 4.259 工程护栏体系化：公共件收口 · 协议 parity 门禁扩展 · i18n/替身/活计数三新门禁 · 测试「能红」纪律（契约 202~208）

本模块记录 2026-09-20/21 一轮「把模块化约定变成机器检查」的收尾工作：用户诉求是**把本轮重构暴露的约定提取成约束、减少以后出错概率**。改动目标是三件事——**重复实现收口到唯一真源**、**把没人看守的面（协议投影 / i18n / 测试替身 / 文档计数）挂上门禁**、**让门禁自身可自检、可自陈覆盖、只能收紧**。

---

## 一、背景与判据

**判据：功能设计遗漏（护栏自身的设计遗漏）**。本轮暴露的缺陷几乎都不是「某段代码写错」，而是「**没有东西在看守**」：

- **R3 协议 parity 只按「两个文件都自己声明了同名类型」配对**：canonical 侧 `src/shared/remote.ts` 对 21 个类型只是 `import`（真源在 `@shared/types.ts`），于是移端 `mobile/src/rpc/protocol.ts`（**零 import 的自持 wire 文件**）手抄的副本**一条都不在比对面上**——抄本烂掉无人知道。
- **门禁 OK 行不交代覆盖面**：原输出只写「已登记 11 条分叉」，读者会以为它管着全部；实测移端 144 个导出里只有 70 个在比对面。
- **同一批实测出的真实漏迁移**：`UsageView.tsx` 已 `import { two }` 却仍内联 `padStart(2,'0')`；`planDoc.ts` 与手机端 `SettingsPage.tsx` 各持一个**逐字等于** `two` 的本地 `pad`；桌面 `UsageView.fmtTipHour` 与 `SettingsView.fmtHour` 是同一实现的两份拷贝。

> **核心口径**：提取公共件时**只加 `import`、留旧写法 = 把一个真源变成两个**，正是提取要消灭的漂移。收口的判据不是「有没有 import」，而是「**旧写法是否已全部删除**」。

---

## 二、公共件收口：禁止半迁移（契约 202）

### 2.1 `src/shared/dates.ts` —— 时间工具唯一真源

新建 `@shared/dates`，把散落在渲染层/移动端的日期时间小工具归一：

| 导出 | 签名 | 语义 |
| --- | --- | --- |
| `two` | `(n: number) => string` | 两位补零（`9 → '09'`） |
| `hourLabel` | `(h: number) => string` | 半小时粒度小时标签（`8.5 → '08:30'`） |
| `startOfDay` | `(ts: number) => number` | 本地自然日 `00:00` |
| `sameDay` | `(a: number, b: number) => boolean` | 同一自然日 |
| `defaultOnceAt` | `(now = Date.now()) => number` | 当前 +1h、秒/毫秒归零（一次性任务默认时刻） |
| `TimeRange` / `rangeMinTs` | `('all'\|'today'\|'d3'\|'d7'\|'d30') => number` | 范围预设起点 |
| `WEEKDAY_ZH_SHORT` / `WEEKDAY_EN_SHORT` | `string[]` | 窄选择器短星期表（`日..六` / `Su..Sa`） |

消费侧收口：`UsageView.tsx`（删 `pad2` / `fmtTipHour`）、`SettingsView.tsx`（删 `fmtHour`）、`CronBuilder.tsx`（删本地 `WD_ZH` / `WD_EN`）、`mobile/src/pages/SettingsPage.tsx`（删本地 `pad`）。单测 `src/shared/dates.test.ts` 8 例，含「与合并前两份拷贝逐字等价」的回归锚点。

### 2.2 `src/main/util/ipcHandle.ts` —— IPC 统一包装与安全摘要

主进程新增两个导出，把「每个 handler 各写一遍 try/catch + 日志」收敛为一处：

- `handleIpc(channel, fn, scope = 'ipc')`：失败时 `log.error(scope, 'handler failed', {...}, err)` 后**原样重抛**（渲染层错误语义不变，只补足可观测性）。
- `summarizeIpcArgs(args)`：日志摘要口径 —— **id / 路径原样、正文只记长度、数组取 head 2、对象深度 3、密钥字段不落正文、循环引用不栈溢出**。

接入点：`src/main/ipc.ts`、`src/main/remote/remoteIpc.ts`、`src/main/webbrowser/WebBrowserService.ts`。`src/main/webbrowser/externalCapture.ts` 以注释显式声明**刻意不套**（截图/枚举失败可降级为 `[]`/`null`，不抛渲染层）。

### 2.3 其余归并与刻意分叉

- `src/shared/fileBrandLogos.ts` 的本地 `extOf` 删除，改 `import { extOf } from './fileIconTable'`。
- `src/renderer/src/planDoc.ts` 删除 `planStreamsAsText` / `collapsePlanDocsPerTurn`（下沉 `@shared/messageFold`，使**主进程落盘折叠与渲染层同源**），本地 `pad` 改 `two`。
- `SettingsView.tsx` 6 处原生 `title=` 改 `IconButton bare label=`（同时是 §4.259 四、`ui-guard` 的存量下降来源）。
- **刻意分叉必须登记**：手机端 `CronBuilder` 的单字母星期表 `WD_EN` 属有意形态差异，登记在 `scripts/check-reuse.mjs` 的 allowlist 并写明理由——裸留会被后续读成漏迁移。

---

## 三、协议 parity 门禁扩展（`scripts/check-reuse.mjs`，契约 205）

### 3.1 两条链路显式成对

`PARITY_PAIRS` 显式声明「谁是谁的投影」，而不是靠文件名巧合：

```js
const PARITY_PAIRS = [
  { canonical: 'src/shared/remote.ts',   projection: 'mobile/src/rpc/protocol.ts' },
  { canonical: 'src/shared/types.ts',    projection: 'mobile/src/rpc/protocol.ts' },
];
```

第二条链路是**本轮实测出来的必需品**：`protocol.ts` 是刻意的零 import 自持 wire 文件（文件头自述「`src/shared/remote.ts` 的同构精简拷贝」），把共享类型整份手抄；它与 `@shared/types.ts` 的交集 30 条里 **23 条与真源逐字相同**，而第一条链路只认「两文件都自己声明」，这 30 条一条都看不到。成对文件缺失时**显式报「R3 ���议 parity 失效」**，杜绝规则空转。

### 3.2 前缀配对与「裸名闸」

移端对部分类型采用 `RemoteX ⇄ X` 的前缀改名，故 R3 增加前缀配对，**比较时把 `Remote` 当噪音**（声明名与嵌套引用都去前缀）。同时加一道闸：**canonical 若已认得裸名（自己声明 / 本地声明 / import 进来）就不做前缀配对**——那说明 `X` 与 `RemoteX` 是两个不同的东西（实测 `BrowserActionPreview` / `ComputerActionPreview` 正是 canonical 从别处 import 的完整类型 + 线上收窄版），硬配会造**假阳性**。

### 3.3 `pair` 作用域与反垃圾

allowlist 条目新增可选 `pair` 字段，把豁免**限定到它声明的那条链路**：

```js
if (PARITY_ALLOWLIST.some((e) => (e.symbol === name || e.symbol === key)
      && (!e.pair || e.pair === pair.canonical))) continue;
```

必须加：同一符号在不同链路上结论会**相反**（`UsageStatsQuery` 相对 `remote.ts` 一致、相对 `types.ts` 是放宽），不按链路隔离，一条登记会顺手豁免另一条链路上的真分叉。同时接**反垃圾**：两端已一致后必须报「该删了」，否则豁免只能进不能出、终成永久豁免。

### 3.4 `--parity`：覆盖面自陈

新增只报不拦的 `--parity`（永远 exit 0），逐链路列出「已做字段级比对 / 移端独有 / canonical 独有」清单，并单独标出**「canonical 只是 import、移端却自行声明了完整类型」**那一族（21 条）——那是最该有人判断「能不能直接 import」的部分。独有项不硬拦：它们绝大多数是各端合法自有类型，一刀切会一次报近百条假阳性。

### 3.5 实测效果

| 指标 | 之前 | 现在 |
| --- | --- | --- |
| 字段级比对声明数 | 70 | **105**（75 + 30） |
| 两侧独有（不比对） | 不透明 | **330 条逐条可查**（`--parity` 分链路列出移端独有 / canonical 独有清单） |
| 已登记分叉 | 11（2 债） | **18**（**3 债**） |

新登记的 7 条全部带理由：6 条是既有的「移端放宽为 `string`」模式 + 1 条纯书写形式差异（仓库已有同款先例）；**1 条记为真债**——`ModelUsageRow` 移端手抄版缺 `pricing?: PricingEntry`，而 `UsageStatsView` 侧正在消费该型（手机端看不到单价明细）。

---

## 四、`scripts/ui-guard.mjs`：原生控件三重规则（U1 title 棘轮 · U2 原生下拉/日期控件 · U3 原生对话框，契约 205）

新增静态守卫，规则 U1：**桌面渲染层（`src/renderer/src`）禁止原生 `title=` 提示，必须走 `Tip` 组件**；可访问性例外白名单 `A11Y_TITLE_TAGS = { iframe, input, textarea, select }`（已知盲区：不识别 `JsxSpreadAttribute`）。

棘轮改为**由带日期的历史表推导**：

```js
const RATCHET_HISTORY = [ { date, value: 143, … }, { date, value: 62, … } ];
const BASELINE = RATCHET_HISTORY[RATCHET_HISTORY.length - 1].value;
```

「只增行、不改旧数」——调大基线必须**新增一行带日期的记录与理由**，使「只改数字不留记录」在物理上不可能。（U1 口径）仅当 `hits.length > BASELINE` 时失败。另有 `--list`（按文件聚合剩余站点，当前 62 处 / 26 个文件，`SettingsView.tsx` 21 处居首）与 `--selftest`（2 处违例必中 + `iframe`/`input` 正例不误报）。

**后续演进（本对话之后由其他对话叠加，2026-09-28 按最新代码登记）**：同一守卫现另含两条**硬零容忍**规则（> 0 处即 exit 1），三者共用 `--selftest` / `--list` 与 `npm run typecheck` 的 `typecheck:web` 挂载点：

- **U2 原生下拉与日期/时间控件**（`<select>` 及 `type=date|time|datetime-local|month|week|color`）：弹层由 Chromium/OS 自绘、CSS 够不到（`appearance` 只管收起态、`::part()` 伸不进弹层，`appearance: base-select` 需 Chromium 135+，本仓库 Electron 33 = Chromium 130）→ 下拉改 `Select.tsx` / 手机 `MobileSelect`，日期时间改桌面 `OncePicker` / `TimePicker`、手机 `DatePickerSheet` / `TimePickerSheet`；`<input type="file">` 豁免（无主题化替代）。
- **U3 原生 `window.confirm` / `alert` / `prompt`**：系统方角样式与系统蓝按钮在暗色主题下同样白底，且 `confirm`/`prompt` **同步阻塞渲染进程** → 桌面改 `confirmStore.confirmAction` / `chooseAction` + `ConfirmActionDialog`，手机改 `ConfirmDialog` / `DialogProvider`；主进程 `dialog.showMessageBox` 不在扫描面内（U3 只扫两个渲染层根）。
- **当前实测**：`OK（原生 title 62 处 ≤ 棘轮基线 62；分布 span 36 / button 13 / div 13）` + `OK（U2 0 处）` + `OK（U3 0 处）`；U1 的历史表仍为 2026-09-20 的 143 → 62 两行，未动。

---

## 五、i18n 四处齐备与占位符双向一致（契约 206）

**规则**：任何新增/改动文案键必须同时落在**四处**——桌面 `src/renderer/src/i18n/domains/*.ts` 的 zh 与 en、手机端 `mobile/src/i18n/zh.ts` / `en.ts`（外加 `types.ts` 声明）；两端措辞可以不同（紧凑排版），但**占位符集合必须一致，且同一端内 zh↔en 也要一致**。

新增守卫 `test/i18nParity.test.ts`：把桌面 14 个 domain 文件聚合成 zh/en 词典（> 2000 键）、与移动端词典取交集（> 350 条守卫），逐 key 比对**占位符集合**（`{(\w+)}` 排序拼串）；另测端内 zh↔en 占位符一致——端间检查管不到「桌面 zh 有 `{base}`、桌面 en 漏了」（两侧都是 string，类型系统不报，界面只是静默少一截）。存量 4 条占位符差异登记在 `PLACEHOLDER_DIVERGENCE` 并同样接反垃圾。

**本轮修掉的真实缺陷**：`ExportSheet` 复制按钮写 `isZh ? '已复制' : 'Copied'`；`CronCard` / `CronSheet` 整行硬编码中文（英文界面直接显示「上次 … ✓ 成功」）；`CronCard` 改 i18n 时又把「时间 + 状态」写成二选一，**常态下把成功/失败文案整个吃掉**——双端同口径的文案改动必须拿另一端逐字对照。新增键：`cronOk` / `cronFail` / `copiedShort` / `copyAnswer` / `copyConclusion` / `answerInfo`，`cronLastRun` 与 `worktreeMergeApply` 改为带占位符。

---

## 六、共享测试替身与公开面 parity（契约 204）

单测 mock 工厂一律用共享替身 `test/rpcClientMock.ts`（`RpcClientMockClass(opts)` / `mockRpcClientModule(orig, opts)`），**严禁各文件手抄类定义**——本轮清掉移动端 38 份手抄（最后一份因双引号写法漏网：`RaceLaneSheet.test.tsx`）。移动端 `tsconfig.json` 增加 `@test/* → ../test/*` 路径别名以复用仓库根测试件。

**跨文件共享的替身必须配一条与真实类公开面的 parity 测试**（`test/rpcClientMock.parity.test.ts`）：从 `mobile/src/rpc/client.ts` 源码抽 `export class RpcClient` 公开面（跳过 `private` / `protected` / `#`），自检抽到 ≥ 20 个成员且含 `call`/`isConnected`/`latencyMs`、不含 `pingFailures`/`pairWithAuthToken`，再断言真实类每个公开成员在替身上都存在。否则只是把 37 份漂移收敛成 1 份**无人看守**的漂移源（实测：该替身自称「按完整公开面」却缺 `latencyMs` / `pairWithInvite` / `pairWithTransfer`）。迁移替身时还要**逐个核对被删手写工厂的默认返回值**：某用例靠 `isConnected → false` 走离线分支，被统一默认值盖掉后就成了假通过。

---

## 七、文档活计数对账与并发归因（契约 207）

新增 `test/skillDocCounts.test.ts`：对账 5 项**活计数**——`DENY_RULES.length`、`SKILL.md` 红线条数、`04-pitfalls` 元坑编号数、`ENGINE_PARITY_FACES.length`、`SUBAGENT_TRANSCRIPT_MAX`，外加编号连续性与反例自检（把真文档改坏必须判出）。

**并发编辑工作区的纪律**（本仓库常有第二个会话在同一工作区开发）：门禁/全量测试见红时**先做归属判定再动手**——`git status --short` 看该路径是否 `??`（对方新建，无法用 `git show HEAD:` 比对）、比对文件 mtime 与自己动手的时间点；**校验「外部文件内容」的测试必须自带归因提示**（本测试在失败信息末尾附「本检查读 `.agents/skills/engine-onboard/**` 与 `src/main/engine/subagentStream`（另一会话的编辑面），若你本次没动这些文件请定点复跑」）。**对方在途改动引发的红不要去改**。

---

## 八、测试「能红」纪律与真实缺陷修复（契约 203）

**纪律**：新增/修改测试后**必须实际把被测实现改坏一次**确认用例会红（做不到的在注释里写明原因）；**严禁用「`console.error`/`warn` 未被调用」当判据**——React 18.3 已移除「卸载后 setState」告警，这类断言**恒真**；**一个函数有几个出口就要有几条用例**；`catch` 兜底路径同样要有能触发它的用例。

本轮据此修掉的真实缺陷：

- **桌面「复制提问」点了完全无反应**：hook 内局部 `const copyRich` 遮蔽同名 import → 体内自调用**无限递归**。修复方式 `import { copyRich as writeRichClipboard }`；根因之所以能穿过 typecheck 与 32 条绿灯，正是因为该出口**零覆盖**。
- **复制反馈谎报成功 + 定时器不清理**：统一到新 hook `src/renderer/src/hooks/useCopyFeedback.ts`（`copiedKey / isCopied / copy / copyRich / markCopied`）与手机端 `mobile/src/hooks/useCopyFeedback.ts`（成功才进反馈态并触发成功触觉，失败只记错误、**不谎报成功**；**单槽语义**：换键即接棒，不是多路独立计时；卸载清理定时器，判别用 `vi.getTimerCount()` 而非告警）。
- **剪切失败丢图**：`Composer` 改为**只在剪贴板写入成功后**才清空图片附件（此前先清后写，纯图片输入失败 = 「图没了、剪贴板还是空的」）。
- **回前台对账漏通道**：新增 `mobile/src/hooks/useForeground.ts`（`visibilitychange` 仅 visible / `pageshow` / `online` 三通道 + `onHidden` 无条件挂监听），修 `SessionPage` 漏 `online`、`HomePage` / `WorkspaceFilesSheet` 只接 `visibilitychange` 导致的**飞行模式恢复后列表停在旧数据**。

---

## 九、未跟踪产物纪律（契约 208）

`.agents/`、`.dev/` 属**未跟踪**（`git status` 不显示其内部改动），叠加「Write 会静默整份覆盖已存在文件」，误写即永久丢失。①用 Write「新建」文件前**先确认目标路径不存在**，同名近似文件逐字核对（实测：把 `raceGlyphs.test.ts` 写成已存在的 `starGlyphs.test.ts`，抹掉 4 条用例，只能从会话 transcript 重放恢复）；②**禁止对未跟踪文件做 `perl -0pi` / 脚本原地改写**（`check-reuse` 的 R1 名单、`.agents/skills/**` 均在此列），批量改写脚本须先把备份放到仓库外。

---

## 十、验证

1. **全链类型检查**：`npm run typecheck` **exit 0**（`hooks-guard: OK（581 个文件）` → `check-reuse: OK` → `ui-guard: OK` → `typecheck:mobile`）。
2. **复用门禁**：`node scripts/check-reuse.mjs`
   `check-reuse: OK（1048 个文件 / R1 79 个符号 / R2 shared 纯净性 / R3 协议 parity：字段级比对 105 条、两侧独有跳过 330 条（--parity 看清单）/ 已登记 18 条分叉，其中已知债 3 条）`。
3. **门禁自检（反例必须真被拦）**：
   - `node scripts/check-reuse.mjs --selftest` → `OK（R1/R2 8 条违例全部命中 / R3 1 条分叉命中 + 缺文件 1 条 + 过期条目 1 条 + 前缀配对 1 条 / 正例 12 条无误报）`；
   - `node scripts/ui-guard.mjs --selftest` → `OK（2 处违例命中 / 2 条正例无误报）`（当时只有 U1；U2/U3 加入后的自检输出见第 7 条）。
4. **覆盖面对账（只报不拦）**：`--parity` 输出 75 + 30 = 105 条比对、两侧独有合计 330 条；`--dupes` 报「同名函数/类声明出现在 ≥2 个文件共 157 个符号」。
5. **单测**：`npx vitest run test/i18nParity.test.ts test/rpcClientMock.parity.test.ts test/skillDocCounts.test.ts test/engineParity.test.ts` → **4 文件 / 29 用例全绿**；`npx vitest run`（本轮新增的用例文件 11 个：`dates.test.ts` / `raceGlyphs.test.ts` / `ipcHandle.test.ts` / `QuestionPin.test.tsx` / 双端 `useCopyFeedback.test.tsx` / `MessageItem.copyQuestion.test.tsx` / `Composer.cutAttachments.test.tsx` / `mobile CronCard.test.tsx` / `RaceLaneSheet.test.tsx` / `mobile useForeground.test.tsx` / `ExportSheet.test.tsx`）→ 全绿（当时实测 **9 文件 / 52 用例**；`raceGlyphs.test.ts` 与 `QuestionPin.test.tsx` 系评审收尾补入、`ipcHandle.test.ts` 并入主进程套件，三件当时未计入该次 `npx vitest run` 计数）。
6. **承重性证明**：把 `ModelUsageRow` 条目的 `pair` 临时改错 → 门禁精确报 `mobile/src/rpc/protocol.ts:1310 R3 协议投影分叉 ModelUsageRow`，复原即绿（证明第二条链路真在比对、`pair` 作用域真生效、条目不可省）。
7. **复跑（2026-09-28，按最新代码）**：`node scripts/check-reuse.mjs` → `OK（1211 个文件 / R1 81 个符号 / R2 shared 纯净性 / R3 协议 parity：字段级比对 107 条、两侧独有跳过 352 条 / 已登记 18 条分叉，其中已知债 3 条）`；`node scripts/ui-guard.mjs` → 三条规则全 OK（U1 62 ≤ 62 · U2 0 处 · U3 0 处）；两条自检复跑：`check-reuse --selftest: OK（R1/R2 8 条违例全部命中 / R3 1 条分叉 + 缺文件 1 条 + 过期条目 1 条 + 前缀配对 1 条 / 正例 12 条无误报）`、`ui-guard --selftest: OK（U1 2 处违例命中 / U2 3 处违例命中 / U3 3 处违例命中 / 8 条正例无误报）`；三条守卫测试件 `test/i18nParity.test.ts` + `test/rpcClientMock.parity.test.ts` + `test/skillDocCounts.test.ts` → 3 文件 / 14 用例全绿。比对条数 105 → 107、两侧独有 330 → 352 系本对话之后仓库新增声明所致，**规则与 allowlist 口径未变**；`scripts/ui-guard.mjs` 期间由后续对话扩充 U2/U3（见 §四「后续演进」），U1 棘轮机制与基线不变。
8. **待实测**：移动端「复制成功/失败触觉与 toast」「回前台自动对账」「自动任务卡上次运行」属真机体验，**待用户实测**。

---

## 十一、规范沉淀（`AGENTS.md` 契约 202~208）

上述纪律已提炼为 7 条强制契约写入根目录 `AGENTS.md`：**202** 公共件提取的「收口」（禁止半迁移）· **203** 测试必须「能红」（可失败性自检 + 逐出口覆盖）· **204** 共享测试替身 + 真实类公开面 parity · **205** 护栏/门禁自身的四条纪律（反例自检 · 反垃圾 · 覆盖面自陈 · 棘轮只降不升，并要求新增门禁接进 `npm run typecheck`）· **206** i18n 四处齐备 + 占位符双向一致 · **207** 并发编辑工作区「红先归因再认领」· **208** 未跟踪产物��� git 兜底的两条纪律。

---

> [← 返回总览](../index.md)