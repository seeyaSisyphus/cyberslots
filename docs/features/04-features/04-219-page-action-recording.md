# 4.219 内置浏览器页面操作录制（录制用户演示流程为结构化步骤序列 · 零干扰旁路采集 · 采集期就地脱敏 · 主进程单命令级人机打标 · 跨导航续接与切 tab 暂停不取消 · 缩略图中转与交付后永久保留 · 模型口径瘦身与 selector 定位精度加固）

> 对应源码：`src/main/webbrowser/annotationLayer.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/shared/webBrowser.ts`、`src/shared/types.ts`、`src/shared/selectionChips.ts`、`src/shared/ipc.ts`、`src/preload/index.ts`、`src/renderer/src/store/chatStore.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`src/renderer/src/components/ChatView.tsx`、`src/renderer/src/i18n/domains/panels.ts`

---

## 1. 背景与诉求

内置浏览器此前只有**批注**这一条「用户向 AI 表达」的通道，而批注是**离散步进**的：一条批注 = 一个元素 + 一句「改成什么」。它天然表达不了**时序流程**——「先点 A、填 B、切到 C 页才复现」「这个业务流程从哪进、经过哪些步」。

诉求是让用户「**点给 AI 看**」而不是「讲给 AI 听」：用户在真实页面里照常操作一遍，系统把这次演示沉淀成**结构化步骤序列**交给 AI。

上游对照：playwright-mcp v0.0.80 的 `browser_start_recording` / `browser_stop_recording`（`--caps=devtools`）做同一件事，描述原文为 *"Record actions that the user performs manually in the browser as Playwright code."*。**本功能刻意不产出 Playwright 代码**：CyberSlots 的用户是让 AI 改自家业务代码，不是写 E2E 测试；而产物若在采集时刻就压成代码是有损的（丢掉元素身份、截图、组件路径、box 坐标），且仓内 `webRecapture` / `webAnnotateProbe` 已能把 selector 链路**回放重定位**——「可回放」是既有原生能力，不需要靠生成代码获得。故**默认且唯一产物 = 可回放步骤序列**。

> 口径澄清（2026-09-18 核实）：`webRecapture` 当前的消费方是**批注**对比（`webAcceptStore` 装载 `WebAnnotation[]` → 主进程 `recapture` 做 `querySelector` 重定位），**录制步骤目前没有回放链路**。所谓「可回放」指**步骤对象保留了完整定位链**（selector / framePath / shadowPath），需要时即可接上回放；**消息文本不是回放载体**——这也正是 §5.2「模型口径与回放口径分离」的依据。

**归因**：本功能为**新功能落地**；其中「输入框胶囊交付（`tochat`）」一条属**功能设计遗漏补齐**（类型与主进程通路早已声明，渲染层从未实现，详见 §7）。

---

## 2. 交互契约

### 2.1 入口与快捷键

- **工具栏录制钮**：右侧功能组紧邻「页面批注」（`PenLine` 之后）——两者同属「用户为 AI 采集信息」模式，语义同类。
- **快捷键 `Ctrl+Shift+E`**：写入主进程 `before-input-event` 白名单（view 获焦时渲染层快捷键全失效，主进程白名单是唯一能生效处，成本一行）。
- **弹出窗工具条录制钮**：独立弹出窗口的 `#btn-record` 与主窗工具栏同构三态（空闲 / 录制中红点 / 停录待复核计数徽标）。录制中点按 = 停录；待复核点按 = 经 `webRecordReview` 回主窗「网页」面板打开复核层（网页保持弹出，不回嵌）。
- **刻意不占用 `Ctrl+Shift+R`**：仓内实测该键零占用，但它是浏览器「硬刷新」的行业肌肉记忆，且应用内 `webHardReload`（清缓存）正是该键的合法归属（尚未绑键）。用户录制时正在浏览器里操作、会真的去按组合键，抢这个键等于制造误操作。

### 2.2 生命周期（录制 + 待复核）

| 态 | 页内控制条 | 说明 |
|---|---|---|
| 录制中 | 红点脉冲 + 步数 + `mm:ss` + 暂停/完成/丢弃 | 每步在元素旁闪序号气泡（复用 `flashBadge`） |
| 已暂停 | 红点转静态灰 | 暂停 ≠ 停止；中途查资料不想被录 |
| 收尾 | 控制条收起 | 完成 = 保留清单待交付；丢弃 = 清空并回收 |
| 已停录待交付 | 复核弹层（停录即弹） | 面板不再渲染底部步骤条——录制与复核都不占用 WebContentsView 高度；弹层含清单、意图、粘贴图与交付决策。点「稍后处理」只收起，数据不动；按钮徽标 / `Ctrl+Shift+E` 可重开。 |

**不设 Esc 停止**：用户浏览页面时 Esc 是高频键（关弹窗、退搜索），误停代价高；停止必须是一次明确点击。

### 2.3 工具栏与折叠态指示

- **未录**：`Circle` 空心 + 中性墨色——与其它工具钮同族，不抢视觉。
- **录制中**：**红色实心点** + `bg-err/15` 描边。这是**状态**不是 loading，故**不用 `BrandSpinner`**（符合 `AGENTS.md`「纯存在状态」例外：同 `interrupted` 琥珀点、`awaiting` 黄问号）。
- **刻意不做 1Hz 计时**：为显示一个持续态数字付整段工具栏子树重渲染不值，且挤压 Omnibox；计时放页内条（用户录制时视线落点，加 `mm:ss` 零额外成本），面板钮只做**态变**（零尺寸跳动）。
- **面板折叠时 rail「网页」钮挂红色脉冲角标** —— 折叠态下这是唯一可见状态指示。**权威指示必须在 chrome 上**：页内条虽由 `closed` shadow root 保护（页面 JS 摸不到内部），但页面仍可 `remove()` 抹掉或伪造该 host 外观，故页内条不可作为唯一真相。
- **停录待复核态**：工具栏录制钮右上角挂计数徽标；点按 = 重开复核（不是继续录制；需先丢弃才能新录一轮）。

---

## 3. 注入层实现（`annotationLayer.ts`）

录制作为**同一注入层的第二种模式**（复用 isolated world + `__cyberAnnotateSend` binding + 跨导航自动存活），不新开通道。

### 3.1 与批注行为相反：零干扰

批注靠**拦截**页面交互工作（crosshair + `preventDefault` + `stopPropagation` 全家桶）；录制**必须零干扰**——用户此刻就是在正常用浏览器。故录制模式**不装 crosshair、不拦 `contextmenu`、不 `preventDefault`**，实测页面自身仍能收到 click。

### 3.2 模式感知守卫（**关键陷阱**）

```js
// 错误写法：批注已激活时切录制会命中守卫提前 return true，
// 监听器不换、模式不切，且上层 tab.annotating = ok === true 还会记账成功 —— 静默失效
if (on === active) return true;
// 正确：守卫必须同时比对模式
if (on === active && mode === 'annotate') return true;
```

据此将原 `setActive` 拆为 `enableAnnotate` / `disableAnnotate`，并新增 `setRecord(on, opts, state)`，两者**互斥**（同一注入层实例不叠两套监听）。

### 3.3 页面侧聚合：只上报「用户可复述的一步」

| 记录 | 不记录 | 理由 |
|:--|:--|:--|
| `click` / `dblclick` | `mousemove` / `mouseover` | 鼠标轨迹是噪声，AI 无法用 |
| `fill`（**合并**为一步） | 逐字符 `input` / `keydown` | 「填邮箱」是 1 步，不是 18 步 |
| `select`（选中项 label） | 每次 `change` | 同上 |
| `press`（仅 Enter / Tab / Esc） | 普通打字 | 打字已并入 `fill` |
| `navigate`（含 SPA 路由） | `scroll` | 路由跳转界定流程阶段；滚动是噪声 |

- **双击合并**：单击延迟 240ms 上报；只有**同元素**且第二击 `event.detail >= 2` 才撤销待发的 `click` 改判 `dblclick`；跨元素快速单击各记一步（2026-10-26 收口）。
- **fill 封口**：`blur` / 后续语义动作（click/select/press）/ 600ms 无输入任一触发即合并为一步，取**最终值**；同一聚合窗内切换输入目标先兑现旧字段，点击 / Tab 等动作前先收口 fill，保持步骤因果顺序（2026-10-26 收口）。
- **红线**：过滤必须发生在**页面侧**，原始事件流转给主进程再过滤是错的——既是性能问题，也是隐私问题（原始键盘流不该进主进程）。到达 binding 的量天然是每会话几十条，不需要批处理。

### 3.4 采集期就地脱敏（**安全核心**）

敏感输入框的**值根本不进内存**（不是事后过滤）：

| 命中条件 | 说明 |
|:--|:--|
| `type=password` / `hidden` | 直接判敏感 |
| `autocomplete` 前缀 `cc-*` / `one-time-code` | 浏览器会往这些字段灌明文令牌 |
| `inputmode=numeric` / `tel` | 手机号/卡号/验证码的高频形态（CN 场景尤甚） |
| `name`/`id`/`aria-label`/`placeholder` 命中 `pass\|pwd\|secret\|token\|otp\|verif\|credit\|card\|cvv\|cvc\|ssn\|身份证\|密码\|验证码\|银行卡` | 字段语义线索 |

命中后产物只记 `Action: fill / Target: … / Value: <redacted>`。

**为什么必须在采集时刻做**：`gateWebSend` 是**发送闸**，管不了「落盘 / 入上下文」；脱敏必须在产物生成时就完成。此前探针已实证 AX 树对这些字段返回明文，故录制通道必须**独立剥离一遍**，不能只依赖快照侧。

**后加字段同样受这条线约束**（2026-09-18）：`accessibleName` 在敏感字段上**只取显式 `aria-label` / `title` 属性**，`aria-labelledby` 引用解析与一切文本派生一律剥离——否则「引用标签元素」会把周边正文带回产物（探针负对照 2 实证：去掉该闸后 `accessibleName` 直接变成被引用元素的文本）。

---

## 4. 主进程实现（`WebBrowserService.ts`）

### 4.1 人机区分：只能靠主进程打标

**探针实测（三条注入路径 `isTrusted` 全为 `true`）**：CDP `Input.dispatchMouseEvent` / `Input.insertText` / `sendInputEvent` 注入的事件与真人操作在页面侧**不可区分**。故人机区分只能在主进程做。

**打标粒度必须是单条 CDP 命令**：`agentCdpSend` 是 browser use 桥的唯一命令出口，但**不可用 `ActingLedger`**——它住在 `BrowserService`（受管浏览器，另一子系统）且粒度是**整个工具调用**（`beginActing` → … → `endActing`），一次 `snapshot`+点击序列可能跨 30s，用它打标会把用户在该窗口内的手动步骤一并吞掉。正解：在 `agentCdpSend` 内按 CDP 方法过滤，只有 `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Input.insertText` 这类**会改页面状态**的命令才置窗（1.2s 余量吸收 binding 异步回传的往返），只读命令（snapshot/eval/截图）绝不置窗。

**刻意不追求 100% 精确**：页面事件经 binding 异步上报，与主进程置窗无法严格对齐；漏判 = 一个 AI 步骤未被标记，误判 = 一个用户步骤被标红，**两者用户都可在清单里删掉**。相比「录制期硬性丢弃 AI 步骤」造成的**带洞流程**（3 → 7 之间没有任何痕迹，AI 会照着有洞的流程改代码），带标噪声是安全得多的一侧。**事后删除即设计的一部分，不是妥协。**

### 4.2 跨导航续接与切 tab 语义

- **跨导航**：注入层跨文档存活但上下文重建需重激活，由既有 `did-stop-loading` → `rearmAnnotation` 同一链路驱动；录制在 `did-stop-loading` 续挂并**回灌 `count` / `elapsed` / `paused`** —— 否则断录且页内条归零（用户以为白录了）。
- **切 tab 刻意偏离批注语义**：批注是「切出 tab 直接取消」（最简语义）；录制**取消 = 丢数据，不可接受**。改为**步骤归属各 tab、切走只卸监听（暂停捕获）、切回续录**。
- **导航边沿**：`syncNav` 中 URL 变化即记一步 `navigate`（含 SPA 路由），URL 未变不记。

### 4.3 裁图策略与临时目录生命周期

批注的 `cropElement` 是**每步 `mkdtemp` + 全分辨率 PNG 落盘、无缓存无上限无清理**——批注是离散场景（一条一次）尚可，录制每步都截会放大 N 倍。故：

- **清单缩略图**：最长边 ≤200px 的 data URL，**不落盘**（`recordThumb`）。
- **全分辨率图仅在交付时刻生成**（`recordAttach`，只对用户真要发送的步骤）。
- **登记制回收**（`cropRecordingStep` + `recordCropDirs`，**按 tab 分账**）：**交付确认**（`recordClear(keepCrops=true)`，send 与 tochat 两条交付路径同源）才脱离登记永久保留（附件已被消息引用，回收会让用户回看时图裂）；交付前取消 / 改单仍在登记（可被下次交付复用），丢弃 / 清空 / 关 tab / 重新起录 / 组销毁时才回收未交付的中转区（见 §8.3）。

---

## 5. 交付与产物形态

### 5.1 步骤复核弹层（停录即弹）

**不再使用面板底部常驻步骤条**：底条会永久占用 WebContentsView 的可视高度，而录制期间用户注意力在页面里（页内控制条已给步数 / 计时 / 暂停 / 完成）。复核改由 `WebRecordingReview.tsx` 弹层承载（`absolute inset-0` 覆盖面板，打开时按 airspace 规则隐藏原生 view），只在停录后出现。

- **清单**：序号、缩略图、动作 + 目标、组件路径 / 选择器、AI 步骤标识、脱敏标识；支持删除与上 / 下移（同调主进程权威清单）。
- **一体化悬浮输入卡片（2026-11-10 重构）**：废除旧版上方硬性 `border-t` 分割线与底栏冗长提示小字；输入框重构为与主对话 [`ComposerExpandShell`](file:///home/user/ai-agent/cyberslots/src/renderer/src/components/ComposerExpandShell.tsx) 和 [`SideChatPanel`](file:///home/user/ai-agent/cyberslots/src/renderer/src/components/SideChatPanel.tsx) 规格同构的大圆角微阴影卡片（`rounded-modal border border-line/70 bg-bg-input shadow-sm`）；外层容器底边距设为 `pb-5`（20px），与左侧主对话底边物理水平基准线像素级对齐；操作按钮【放入输入框】与【发送给 Agent】收纳至卡片内底栏右下角；`Ctrl+Enter` 快捷键提示收敛至按钮 Tooltip；textarea 采用 `text-body min-h-[3.25rem]` 标准字号与高度规格，支持 Ctrl+V 贴图（走 `attachmentSaveTemp` 落 `userData/pasted`）、缩略图托盘可移除。
- **交付决策**：**发送给 Agent** / **放入输入框**（非破坏性追加，不动已有草稿）/ **丢弃** / **稍后处理**（× / Esc 仅收起，不丢数据）；归档会话禁用发送。
- **重开**：面板录制钮在待复核态显示步骤计数徽标，点按可重开；弹出窗按钮经 `webRecordReview` 回主窗面板打开。

### 5.2 消息体（单一真源）

`buildRecordingSelectionText`（`src/shared/selectionChips.ts`）为**唯一真源**（桌面消息体、输入框 tochat 交付、远端投影共用）：header 恒英文（agent 面向），归属标注跟随界面语言，整块包裹为 `<browser-recording>` **不可信数据块**并显式声明。

**模型口径与回放口径分离**（2026-09-18 加固，详见 §9）：步骤对象（主进程 SSOT / 面板清单 / 裁图链路）持有**完整** selector 链、box 与缩略图；消息里只出「站点 + 动作 + 可读锚点」，定位信息压到文末一行 `Refs:` 且逐条压缩（`compactSelector`：锚点段起保留 / 无锚点取末 3 段 / ≤80 字符）。实测外站 2 步点击由 1382 字符降到 420 字符（≈600 → ≈100 tokens），且补回了此前缺失的站点 URL。

```
<browser-recording>
Browser recording (2 steps) — reference only, do NOT modify these sites
<不可信声明，zh/en 跟随界面语言>

Site: 对话 — https://chat.example/1

## 1 click 「我来帮你生成一份 Word 文档。…」 (button)
    Component: App > FilterBar          ← 工程本地步骤才有（React/Vue dev 元数据）
    Source: src/views/FilterBar.vue:23:5
    Value: <redacted — sensitive field>
    ⚠ 该步由 AI 操作产生（非用户手动演示）。

## 2 click 「图表」

Refs: 1 → … > div:nth-of-type(1) > div:nth-of-type(1) > span:nth-of-type(1) | 2 → …
</browser-recording>
```

- **`Site:` 行**：首步必出，此后仅 (标题, URL, 归属) 变化时再出——**承接原 `Page:` 行的归属标注语义**；逐步重复的 `URL:` / `Page:` 行是纯冗余。
- **步骤行**：`## N <动作> 「可读文本」 (显式 role)`；文本取**可访问名优先**（`accessibleName` → `elementText`），压平空白、限 48 字符。
- **不再进消息**：逐步 `Target:` 全链、`Box:` 坐标（box 留在步骤对象，面板缩略图与裁图照用）。
- **`Refs:` 行**：定位**提示**而非回放保证（压缩后可能不再是合法 CSS，权威选择器在步骤对象里）；整行 ≤240 字符，超预算两级收紧（逐条再压 → 折叠中间步为 `…`）。

**安全**：元素文本、页面标题、URL、表单值全是**攻击者可控**内容，恶意页面可借 DOM 文本向模型投毒——故必须包裹为不可信数据并声明（与批注的 `<browser-annotation>` 同策略）；外部站点整体降级为「见，不要改这些站」语义。

发送路径与批注同源：工程环境 / 外部站点先过 `gateWebSend` 脱敏确认闸（录制会采下站点结构信息）。

### 5.3 发送入口统一贴图（2026-09-27）

内置浏览器所有「发给 Agent」输入面统一走同一套粘贴管线，避免每个入口各写一份落盘 / 预览 / 上限逻辑：

- **渲染层共享件**：`usePasteImages`（图片项识别 → `attachmentSaveTemp` 落盘 → objectURL 预览与卸载回收 → `paths` 只含已落盘可见图）+ `PastedImageTray`（缩略图 + ✕ 移除）。
- **入口覆盖**：页面批注卡片（注入层 `onPasteImage`，单卡 ≤4 张、单张 ≤6MB、base64 总量 ≤12M 字符；主进程二次校验后落盘并挂 `WebAnnotation.pastedPaths`）、外部窗口批注（`extraAttachmentPaths`，附件序 = 各框裁剪图 → 整窗截图 → 粘贴图）、调试抽屉提示词（`composePaste`；DOM 拾取确认卡于 2026-11-30 随拾取能力并入页面批注而下线）、报错复核层与录制复核层（见 §5.1）。
- **可见才发送**：粘贴图只有渲染出托盘缩略图后才进 `attachments`，删除缩略图即撤销附件；不做隐式夹带。
- **报错复核层**：`WebErrorReportReview(sessionId)` 进入时经 `webErrorReport` 取 console / network 错误快照，textarea 支持贴图；确认后调用 `sendWebErrorReport(sessionId, { note, attachments })`，脱敏闸取消返回 false 并保留弹层与草稿，忙碌时备注与附件一起入队。弹出窗错误按钮经 `webErrorReportRequests` 回主窗「网页」面板消费，不在弹出窗内直发。
- **tochat 去重**：录制复核「放入输入框」的粘贴图只走 `composerAppends` 回填 Composer 附件通道，不写入录制选区的 `attachmentPaths`，避免发送时双写上送。

---

## 6. 状态与数据契约

| 类型 | 位置 | 说明 |
|---|---|---|
| `WebRecordAction` | `src/shared/webBrowser.ts` | `click` / `dblclick` / `fill` / `select` / `press` / `navigate` |
| `WebRecordingStep` | 同上 | 单步：动作 + 定位链（selector / framePath / shadowPath / 组件 / 源码）+ `role` / `accessibleName`（**仅显式 role**；可访问名按 aria-label → aria-labelledby → title → alt → placeholder，敏感字段只取显式 aria-label / title）+ 值 + 站点 `url`（**每步都带**：navigate 为目标 URL，其余为当前顶层站点）+ box + `byAgent` + `redacted` + 缩略图 / 附件 |
| `WebRecordingEvent` | 同上 | 单步增量（带 `index` / `total`） |
| `WebRecordingSnapshot` | 同上 | 权威快照（切会话 / 面板重挂拉齐） |
| `WebRecordingState` | 同上 | 进 `WebViewState.recording` 的标量投影（`active` / `paused` / `stepCount`） |

**主进程持有 SSOT**（`WebTab.recordSteps` 等），渲染层只是镜像：增量经 `onWebRecordingEvent` 追加（`index === 0` 视为新录制开始，镜像同步归零；按 `id` 去重吸收重放竞态），切会话 / 面板重挂经 `webRecordSnapshot` 拉齐——**面板收起时录制仍在跑**，只靠增量会漏步。

IPC：`webRecord`（`pause` 三态）/ `webRecordSnapshot` / `webRecordClear` / `webRecordAttach`。

---

## 7. 设计遗漏补齐：`tochat` 死接缝（本对话收口）

`WebAnnotationEvent.action` 早已声明三态 `'send' | 'collect' | 'tochat'`、主进程 `onLayerMessage` 也早已透传，但**渲染层从未实现 `tochat` 分支**（落入 `send`）。属**功能设计遗漏**——通路已铺、类型已声明、实现缺失。

本对话在「放入输入框」交付上激活该语义：把录制作为选区引用打进输入框（复用既有 `AnnotationSelection` 胶囊体系与 `ChipInput.insertAnnotationChip`，不新增 chip 类型），用户可先补一句「照这个把校验加上」再发。

**关键实现点**：`AnnotationSelection` 的既有字段只有 `instruction` / `url`，而发送时由 `serializeAnnotationSelection` 序列化——**必须新增 `recording?: WebRecordingStep[]` 字段携带整份步骤序列**，否则「放入输入框」后发送只剩一句标题、步骤全丢（录制的语义就没了）。序列化在该字段存在时改走 `buildRecordingSelectionText`。

---

## 8. 审查加固与交付链路收口（2026-09-17）

上线后经一轮外部审查（7 项发现）+ 两轮独立复核，逐条在**最新代码**上核实并落地。**判据结论**：主体属「**功能设计遗漏收口**」——同一交互的多条入口只规划了其中一条（互斥只做单向、交付只有 send 挂闸、暂停只有页内条一条路径收口、清单只有追加没有权威改序、裁图登记粒度与清账粒度不一致、同组多 tab 无互斥）；另含若干纯 bug（时序守卫、iframe 步入账顺序、`elapsed` 计算、`elementText` 文本泄漏、关 tab 不回收登记）。

### 8.1 收口时序（两链同口径，防「最后一步静默丢失」）

- **页面侧四条收口路径**：`setRecordPaused` / `setRecordState`（主进程发起的暂停）/ `disableRecord`（停录）/ 新增 `pagehide`（跨文档导航与刷新）——**一概先收口在途聚合再翻转标志**：`fill` 走 600ms 封口窗、单击走 240ms 双击改判窗；先置位再 flush 会被 `reportStep` 的闸直接吞掉（丢的是整句 / 整步，不是窗口）。`pagehide` 收口顺带根治「点击 → 跨文档跳转」只剩 `navigate` 的洞。
- **主进程侧**：权威标志（`recording` / `recordPaused`）的翻转放在 evaluate **之后**（收口步经 binding 在 evaluate 内同步发出、先于响应抵达 —— 真机实测 Δ≤0.85ms），另留 600ms 采信窗（`recordDrainUntil`）兜 CDP 事件 / 回执的极端乱序；`recordClear` 改「**先停录再清清单**」（反序会让收口步落在已清空的清单里成为幽灵步）。
- **交付前收口**：`recordAttach` 先调注入层 `flushPending()` 收窄聚合窗，避免「刚输入完就点交付」时最后一步不在产物里。

### 8.2 清单 SSOT 与渲染层镜像

- **权威改序**：新增 `webRecordRemoveStep` / `webRecordMoveStep` IPC（`WebBrowserService` + `ipc.ts` + `preload` + `chatStore` 同调）；删除时同步回收该步未交付裁图。快照拉齐不再让已删步骤复活，用户的上下移在交付消息里真正生效。
- **交付返回全量清单**：`recordAttach` 的 `stepIds` 只决定**给哪些步骤补图**，返回的是**全量权威清单** —— 此前只回子集会让无 `box` 的步骤（`navigate` / document 级 `press`）在消息里整类消失。
- **按 tab 换源**：增量事件带 `tabId`，渲染层按活动 tab 过滤（切走瞬间的收口步归后台 tab）；面板快照改为**整体换源**并依赖 `activeTabId`（停止未交付的清单 `active=false` 但步骤仍在，照原样恢复）。

### 8.3 裁图登记按 tab 分账

`recordCropDirs` 由组级下沉到 `WebTab`（组级登记会让一个 tab 的丢弃 / 交付误伤另一个 tab 的在途裁图）；`recordAttach` **不再生成即脱离登记**，只有 `recordClear(keepCrops=true)`（交付确认）才永久保留，交付前取消 / 改单仍可复用；关 tab / 重新起录 / 组销毁逐 tab 收口，`existsSync` 发现死路径自动重裁。

### 8.4 交付链路（闸 · 多图 · 清账 · 载荷）

- **同闸**：脱敏确认闸提到 mode 分支之前，`send` 与 `tochat` 两条交付路径**同闸**（此前「放入输入框」可绕过确认直达引擎）。
- **多图**：tochat 胶囊新增 `attachmentPaths`，由 Composer `annotationAttachmentPaths()` 统一取值（只留首图会丢 N-1 张并留下孤儿）。
- **清账**：交付确认在返回前落地并限时 1.2s（页面主线程卡死时不阻塞发送）。
- **载荷瘦身**：入胶囊前剥掉 `thumbDataUrl`（选区随消息落盘，N 步缩略图会把会话 JSON 撑到 MB 级；展示层一律按附件路径重新读图）。

### 8.5 多 tab 互斥、计时口径、脱敏补漏

- **同组单 tab 在录**：起录前收敛同组其它 tab 的录制（**步骤清单保留**，切回仍可交付 / 丢弃），根除「切回时监听静默复活、交付对象随活动 tab 漂移」。
- **计时口径**：主进程维护 `recordPausedAt` / `recordPausedMs` 单点提交，`elapsed` 只计未暂停时长，与页内条同口径（此前按墙钟算，每次跨导航 / 切 tab 回灌都会跳变）。
- **脱敏补漏**：`recordBase` 对敏感字段（含 `contenteditable` OTP 格）不再采 `elementText`。
- 顺手清掉无生产者 / 消费者的死类型成员 `WebShortcutEvent['key'] = 'record'`。

### 8.6 加固验证

| 断言 | 结果 |
|:--|:--|
| 真机 Electron 探针（注入真实 `ANNOTATION_LAYER_SRC`）11 项 | ✅ 11/11 PASS（含收口步先于 evaluate 响应、页内条暂停键透穿 closed shadow、`pause-then-resume-count` 计数不漂移） |
| 5 个单点回退负对照 | ✅ 每个变体精准炸掉对应断言（证明修复承重、断言不空转） |
| 第二轮复核抓到的非对称遗漏（`setRecordState` 只收 fill 不收单击） | ✅ 修复后复验 11/11，上轮两条 FAIL 转 PASS |
| `npm run typecheck`（Node + Web 双配置，含 `hooks-guard` / `check-reuse`） | ✅ 0 错误（510 / 892 文件） |
| `vitest`（`selectionChips` / `externalCapture` / `fileNavGuard`） | ✅ 30 例全绿 |

---

## 9. 载荷瘦身与定位精度加固（2026-09-18）

上线实测发现：**外站录制必然走最差形态**——外站没有框架 dev 元数据（`Component` / `Source` 恒空），selector 是唯一定位手段，而深页上 selector 会退化成兜底全链。用户实录 2 步点击的消息 **1382 字符 / ≈600 tokens**：`Target:` 是 23 段 `body:nth-of-type(1) > div:nth-of-type(1) > …`、`Text:` 是 80 字气泡正文、**没有 URL 行**（只有标题 `Page: 对话`）、`Box:` 坐标进消息体——可执行信息接近零。

### 9.1 定位精度：`buildSelector` 分支 ④ 改增量扩张

原实现注释写「向祖先找唯一锚点，限深 6」，但代码是**先无条件拼满 6 级、末尾只测一次唯一性**：深页上 6 级后缀几乎必然不唯一（`querySelector` 的首匹配不是被点元素），于是必然落到兜底全链（**无长度上限**，且每级**无条件**追加 `:nth-of-type(n)`）。改为**逐级向祖先扩张、每加一级即测唯一性**（`querySelectorAll(sel).length === 1 && querySelector(sel) === el`），命中即返，上限 8 级；id 锚点仍提前收束。

**兜底全链一行未动**：`buildSelector` 与**批注**共用（`elementInfo`），批注 selector 经 `webAcceptStore` → 主进程 `recapture` 做 `querySelector` 重定位，是**真实程序消费者**；兜底链的无条件 `:nth-of-type` 是「从 body 起路径定位唯一」的保证，加守卫或砍掉都会让批注重定位可能裁错元素。危害由「分支 ④ 命中即返（兜底罕触发）+ 模型口径压缩（§5.2）」两头消解。

### 9.2 role 与可访问名进产物（`recordBase`）

模型要的是「用户点了什么」，不是「DOM 在哪」：

- `role`：**仅显式** `getAttribute('role')`，不做隐式角色推断；
- `accessibleName`（截 120）：`aria-label → aria-labelledby 引用文本 → title → alt → placeholder` 首个非空。

**敏感字段只取显式 `aria-label` / `title` 属性**，`aria-labelledby` 解析与一切文本派生**一律剥离**——与 `elementText` 同一条采集期脱敏红线（不是事后过滤）。

### 9.3 每步补站点 URL（主进程）

`onRecordStep` 组装时 `url: raw.url || tab.url`：navigate 步仍是页面侧上报的目标 URL，其余步取当前顶层站点。此前只有 navigate 步带 `url`，于是外站录制**连「哪个站」都没有**，而最有价值的一行恰好缺失；顺带让 `gateWebSend` 确认框显示真实 URL（`envItem.url ?? envItem.title`）。

**已知窄竞态**（审核记录，暂不修）：点击链接触发 SPA 路由时，`did-navigate-in-page` 可能先把 `tab.url` 更新为新路由，随后到达的 click 步（240ms 双击改判窗 + binding 异步）兜底拿到**新** URL，`Site:` 行会把这次点击归到新站。窗口窄、只影响提示口径（navigate 步不受影响），彻底解法是页面侧采集时顺手带 `location.href`——但会引入「iframe 内取到帧 URL」的口径分叉，故保留顶层站点口径。

### 9.4 序列化瘦身与单测

见 §5.2。`selectionChips` 单测覆盖：实测同构夹具（深链 + 80 字文本 + box）、跨站 `Site:` 再出、无 selector 的 navigate 步不入 `Refs`、旧数据（无 url / title）不出 `Site:`、`Refs:` 超预算折叠中间步（编号仍与 `## N` 对齐）、`compactSelector` 三态、`accessibleName` 优先于 `elementText`、`role` 换行注入被压平。

注入层另有**在仓哨兵** `src/main/webbrowser/annotationLayer.test.ts`：该源码是字符串（`tsc` 只校验外层模板字面量、**不解析内部 JS**），而 selector 降级链与采集期脱敏两条路径都与**批注共用**、回归静默，故必须在仓锁定（含单点回退负对照，见 §9.5）。

### 9.5 加固验证

| 断言 | 结果 |
|:--|:--|
| 注入层在仓哨兵测试 `annotationLayer.test.ts`（jsdom 内 eval **真实 `ANNOTATION_LAYER_SRC`**，非复刻实现） | ✅ 5 例全绿：深页 8 级内经 id 锚点命中、selector 恒唯一命中被点元素、单子元素链无 `:nth-of-type`、role/可访问名采集、敏感字段零明文、**fill 通路值脱敏（带非敏感正对照，证明断言不恒真）** |
| 负对照 1（在仓）：分支 ④ 回退旧算法 | ✅ 深链断言精准失败，复现照片形态全链（`body:nth-of-type(1) > div:nth-of-type(2) > …`，无锚点；且证明该全链仍唯一可定位，只是不适合进消息） |
| 负对照 2（在仓）：去掉敏感字段可访问名闸 | ✅ 敏感断言精准失败（`accessibleName` 变成 `aria-labelledby` 引用文本）；输入值仍被剥离 |
| 载荷量级（实测同构夹具） | ✅ 1382 → 420 字符（−69.6%），且多出 `Site:` 与 role |
| `selectionChips` 单测 | ✅ 19 例全绿（新增 `compactSelector` / `recordStepText` / 新格式共 11 例） |
| `npm run typecheck`（Node + Web 双配置，含 `hooks-guard` / `check-reuse`） | ✅ 本轮改动文件 0 错误（双守卫 538 / 947 全绿） |
| 全量 `vitest` | ✅ 417/418 文件（唯一失败 `resolveClaude.test` 为本机 settings 映射漂移的**已知环境失败**，非回归） |

> **审核留痕**：首轮 impl-reviewer 判「0 阻断 / 1 主要」——主要项为「注入层三处高风险改动无在仓可复跑测试、验证证据随临时探针删除而不可重现」，已按上表补 `annotationLayer.test.ts`（含双负对照）消解；同轮顺带收口 `role` 行结构注入（`role` 是 `## N` 行的拼接位，页面可用换行伪造步骤编号）。第二轮复核确认主要项消解，新查出 `selectionChips.ts` 源码里误入的一个**字面 NUL 字节**（会让该共享模块被判为 binary、符号搜索静默漏配），已改为 `\u0000` 转义（运行期字节等价）并复跑验证；剩余次要项（`compactSelector` 对属性值内 `#`/` > ` 的判定、`Site:` key 含标题、`labelledByText` 的可见文本回显、SPA 路由 url 窄竞态）均为记录在案、不影响正确性。

---

## 10. 验证

**真机 Electron 探针**（`WebContentsView` + 真实 `ANNOTATION_LAYER_SRC` 注入 isolated world，非复刻实现）：

| 断言 | 结果 |
|:--|:--|
| 模式守卫（批注激活 → 切录制） | ✅ 捕获 1 步（守卫若吞掉模式切换则为 0） |
| 零干扰（录制态页面仍收 click） | ✅ `pageReceivedClick: true` |
| 普通字段值进产物 | ✅ `a@b.com` 出现在步骤里 |
| `password` / `autocomplete=cc-*` / `inputmode=numeric` / 字段名含「身份证」 | ✅ **四处明文零泄漏**，产物恒为 `<redacted>` + `redacted: true` |
| 动作覆盖 | ✅ `select` / `press` |
| 暂停闸 | ✅ 暂停期间 0 步 |
| **跨导航续接** | ✅ 新文档重挂并回灌后 `count: 8` / `elapsed: 42`（从 7/42 续接，不归零） |

**工程闸门**：`npm run typecheck`（Node + Web 双配置，含 `hooks-guard` 505 文件 / `check-reuse` 879 文件）0 错误；`selectionChips` 既有单测 8 例全绿；新增录制序列化分支的旁证断言（步骤全量注入、脱敏哨兵、AI 标记与外部站点语义、不退回 `<browser-annotation>` 形态）经临时脚本验证通过后移除。

**复核层与贴图回归（2026-09-27）**：定向 5 套件 43 例全绿（`WebErrorReportReview.test.tsx` 2 / `WebDebugDrawer.test.tsx` 31 / `WebBrowserPanel.popupFocus.test.tsx` 5 / `usePasteImages.test.tsx` 3 / `chatStore.webRecordingDelivery.test.ts` 2）；`hooks-guard` 642 文件 / `ui-guard`（原生 title 62 ≤ 基线 62；U2 / U3 均 0）/ `check-reuse` 1211 文件通过。`WebErrorReportReview.test.tsx` 锁定两条：贴图后 note + attachment 同发、脱敏闸取消不关层。

---

## 11. 录制动作因果顺序与双击判据收口（2026-10-26）

对照 Playwright MCP 的 `browser_start_recording` / `browser_stop_recording` 与仓内现有录制链路后确认：页面录制主架构（注入层采集、主进程步骤 SSOT、复核交付）已经完整，不需要重写。缺口在**两个独立聚合窗的交互规则**：`fill` 600ms 与单击 240ms 各自有封口，却漏了动作交错时的先后关系；双击改判只按窗口时间，漏了目标元素身份与浏览器 `event.detail`。属**功能设计遗漏**，本次按最小改动收口。

### 11.1 因果顺序

- 点击、`select`、Enter/Tab/Escape 入账前先调用 `flushFill()`，避免 240ms 的 click 抢在 600ms 的 fill 前，或 Tab 的 press 抢在 fill 前。
- 同一 600ms 窗内切换输入目标时，先兑现旧字段再开始新字段，避免前一字段整步被后一字段覆盖。
- 待发单击遇到不同目标或 `detail < 2` 时先按单击兑现，再处理当前击。

### 11.2 双击判据

- 只有**同元素**且 `event.detail >= 2` 才撤销待发 `click` 并改判 `dblclick`；跨元素快速两次单击保持两步。
- 首击已因 240ms 窗口超时入账时，后续 `detail >= 2` 仍按双击保留语义。
- 停录时同步清空待点击元素引用，避免跨轮次误判与旧 DOM 引用残留。

### 11.3 架构边界

改动只落在 `src/main/webbrowser/annotationLayer.ts` 的页面侧聚合逻辑与对应测试，不新增依赖，不改 IPC、共享类型、主进程步骤 SSOT、交付格式或远程推流。

### 11.4 验证与验收

- 真实 `ANNOTATION_LAYER_SRC` 的 jsdom 测试新增 5 例：输入即点击、Tab、跨字段、跨元素单击、同元素真双击。
- 新增用例在旧实现上 4 例精准转红；修复后 `src/main/webbrowser` 22 文件 430 例全绿，录制/交付定向 3 文件 40 例全绿。
- `typecheck:web` / `typecheck:mobile` / `typecheck:tests` 通过；`git diff --check` 与契约同步检查通过。全仓 `typecheck` / `build` 仍被并发会话在途文件阻断，按契约 417 未跑全量。
- **待用户实测**：输入后立即点击/Tab、快速切换字段、两个按钮快速各点一次、同一按钮真实双击；复核清单顺序和动作类型应与实际操作一致，敏感字段仍只显示脱敏内容。

---

## 12. 录制复核页输入框一体化卡片重构（2026-11-10）

用户实操反馈内置浏览器录制复核弹层输入框视觉体验欠佳：顶部全宽实线生硬、底栏小字冗余碎裂、外挂按钮与圆角尺寸及位置高度与左侧主对话严重脱节。核对确认属**功能设计遗漏与视觉规范收口**（契约 234 留白设计规范、双端统一 Composer 悬浮卡片规范）。

### 12.1 改动要点

- **① 去除底部分隔线与冗余提示小字**：移除输入区顶部的 `border-t border-line/60` 实体横线，靠内边距与列表自然过渡；移除底栏占用空间的 `webRecordReviewHint` 冗长小字，`Ctrl+Enter` 快捷键收纳进「发送给 Agent」按钮的 `Tip` 悬浮气泡；归档态提示在归档会话下弱化展示。
- **② 一体化卡片容器**：重构为与主对话和 `SideChatPanel` 同规格的卡片结构（`rounded-modal border border-line/70 bg-bg-input shadow-sm focus-within:border-accent/60 transition-colors`），废除原裸 textarea 外挂按钮设计。
- **③ 水平基准线与高度对齐**：外层容器留出 `pb-5`（20px）底边距，使右侧面板输入框底边与左侧主对话输入框像素级绝对对齐；内部采用 `text-body min-h-[3.25rem]` 规范，卡片整体初始高度（约 86px）与主输入框呼应。
- **④ 操作按钮内嵌**：【放入输入框】与【发送给 Agent】按钮收纳至输入卡片内部底栏右下角，右侧操作流转一体化。

### 12.2 验证与验收

- 定向单测 `src/renderer/src/components/WebRecordingReview.test.tsx` 3 例全绿（断言无 `border-t` 分割线、具备 `rounded-modal` 与 `pb-5`、无冗余帮助小字、正常提交与归档禁用）。
- 关联单测 `src/renderer/src/store/chatStore.webRecordingDelivery.test.ts` 2 例全绿。
- `tsc --noEmit -p tsconfig.web.json` 通过，无类型报错。
- **待用户实测**：在内置浏览器录制一段操作后停录，弹出复核弹层，核对底部输入框是否呈现为无顶线的大圆角微阴影卡片，底边是否与主对话输入框水平对齐，底栏无多余小字，按钮位于卡片内右下角。

## 13. 对标 playwright-mcp 的信息模型与数据流转（2026-11-10）

> 归因：**功能设计遗漏**。此前只规划了「把用户的操作记成步骤」，漏了「让模型读懂」的三层信息——目标身份、页面变化、背后的数据流转；同时「自动 ID 优先」与「交付时按旧 box 重裁」让产物反而给出误导性证据。

### 13.1 语义采集（页面侧，`annotationLayer.ts`）

- **click 归一到可点击祖先**（`button`/`a[href]`/`input`/`select`/`textarea`/`[role=button|option|menuitem|tab|…]`，上溯 ≤6 层）：真实事件常落在 `button > span` 上，只记 span 会让产物丢掉「这是个按钮/选项」的身份。
- **role** = 显式 `role` 属性 || 隐式白名单（button/link/textbox/combobox/option/checkbox/radio/switch/tab/menuitem/heading/cell/row…）。只采显式属性会让 `<button>`/`<a>` 整类丢角色。
- **可访问名**：`aria-label` → `aria-labelledby` 引用文本 → 原生 `<label>`/`el.labels` → 表单项 label（`.el-form-item__label`/`.ant-form-item-label`/`[class*="form-item"]`）→ `title`/`alt`/`placeholder` → 自身文本（仅 name-from-content 角色）。
- **aria 快照**：`combobox "分支" [expanded=false]`，状态位含 expanded/checked/selected/disabled/required/readonly/invalid/heading level；与步骤行（role+name）完全重复时**不进消息**。
- **上下文** `context`：最近的 dialog 标题 / 表单项 label / 表格行（`row "A | B | C"`）；与步骤名重复的 `field "X"` 去重，`dialog`/`row` 前缀保留（带位置信息）。
- **可编辑控件红线**：`isEditorial()`（input 非按钮类 / textarea / `contenteditable`，含 jsdom 无 `isContentEditable` 的属性形态）——其正文就是用户输入，**不进名字、不进大纲、不进表面文本**；值只走 `step.value`，敏感字段连值都不记。

### 13.2 定位器打分与采集期验证（`src/shared/webRecordingDigest.ts`）

- `locatorForStep`：`data-testid` → `role + name` → `text` → CSS 兜底。**自动/序号型 ID 不降级到 locator 行**（`el-id-<n>-<n>`、`:r<n>:`、`mui-*`、`radix-*`、`headlessui-*`、`react-select-*`、长 hex、纯数字、「主体+4 位以上数字」），只收进文末 `CSS hints (fallback only — not portable, no replay pipeline)`。
- **采集时刻验证**：按 role 取候选选择器（≤400 条），逐候选比 `roleOf` + 可访问名，唯一命中记 `locatorResolved=true`；多命中记 `false` 并在消息行标 `# ambiguous`。`Evidence` 只报 `locators N/M verified`（未验证的不冒充已验证）。
- **归并保真**：`click combobox` + `select` 合成一步时，被吸收步的 `flow`/`ui`/`effect` **转移**到保留步（保留步已有则不覆盖）——否则「点开下拉触发的懒加载请求」会随被丢弃的 click 一起消失。

### 13.3 现象 delta 与停录骨架（`surfaces()` / `pageOutline()`）

- **表面选择器**：`[role=dialog|alertdialog|alert|status]`、`[aria-live]`、`.el-message`/`.ant-message`/`.ant-notification`/`.el-notification`、`.el-form-item__error`/`.ant-form-item-explain-error`/`[aria-invalid=true]`；无布局环境（jsdom）按 computed style 判隐藏、忽略 rect。
- **diff 时机**：click 采样 `before` → 240ms 上报时采 `after` → 差集 ≤3 条写 `ui`。收口点收敛在 `flushPendingClick`（停录/暂停/右键/交付前都经它）；`pagehide` 标「未采样」而不是伪装成「无变化」；同元素第二击改判双击时作废前态。
- **`ui` 三态**：有新增 → 列新增项；采样成功无新增 → `(none)`；未采样 → 字段缺省 + `Evidence` 带 `ui N/M sampled`。
- **停录骨架**：`pageOutline()` 扫 landmark + 可交互控件，名称走 noValue 口径（可编辑控件不取名、字段当前值绝不进大纲），≤28 项 / ≤900 字符 / 单名 ≤40；主进程再截 1200 字符、消息取前 20 行。

### 13.4 数据流转：请求/响应**形状**（`netShape.ts` / `recordEvidence.ts`）

- `shapeOf()` 只出**键名与类型**（`{dependency: string, force: boolean}`、`object{version: string}`、`array(3)`、`(unparsed)`、`files(N)`），**永不输出值**——值既可能是业务数据也可能是凭据本身，而参数名才是写 CLI 需要的；值已由步骤行（`→ 「main branch」`）承载。
- 键名是页面可控内容：净化掉非可见 ASCII 与 `{}[]"'`:,<>#|=&`，限长 24；单对象 ≤8 键、整行 ≤200 字符。
- 每步 `flow.req/res` 由 `applyRecordEffects` 在**已选中的那条请求**上顺带填（不另算归因，避免双真源）；`res` 仅当请求 `type` 归一化后 ∈ {xhr, fetch} 且 `bodyTruncated !== true` 时产出；`postData` 达到 `POST_DATA_MAX`（8192，无截断标记）视为可能截断，不出形状。
- `Data sources` = 录制窗口前 3s 内的 xhr/fetch（首屏数据从哪来）；`After last step` = 最后一步 1.2s 之后的 xhr/fetch（页面又刷新了什么）；各 ≤3 条。

### 13.5 L1 错误面与 L2 按需网络明细（`netHar.ts` / `recordArtifacts.ts`）

- **L1（默认开）**：`errorLine()` 对非 2xx / 网络失败产出 `METHOD /path → status · {脱敏响应体}`（≤200 字符），写 `step.error` 与 `evidence.errors`（失败请求 ≤3 + console error ≤2）；与步骤 `err:` 行去重（已内联的不在 `Errors:` 块重复）。
- **L2（勾选才落盘）**：停录时 `freezeRecordNet()` **只把 HAR 序列化到内存**（`recordNetPayload`）；用户勾选「附带网络明细」→ `materializeRecordNet()` 才写 **0600 文件 / 0700 目录**（`mkdtemp` 子目录），返回 `{path,name,bytes,entries}` 挂到 `evidence.net`。
- HAR-lite 内容：**headers 一律不导出**（`cookie`/`authorization` 是最容易漏的面，对定位业务问题几乎无用）、条目 ≤60、单条正文 ≤8KB、**被截断的正文不导出**（残片会被误读成「接口就返回这些」）、URL 走 `redactUrlForTool`（含 `ws/wss`）。
- **生命周期**：`resetRecordState(tab, keepNet)` 统一复位清单/骨架/明细/计时基线；丢弃即 `unlink`，交付确认（`keepCrops=true`）保留；落盘与组销毁时按 mtime 扫 24h TTL。**明细指针不随选区投影到手机端**（tochat 只保留 L1 文本）。

### 13.6 证据定格与安全收口（`WebBrowserService.ts` / `selectionChips.ts`）

- **停录即冻结**：`applyRecordState` 转 false 时依次采骨架、冻结明细载荷、`collectRecordEvidence()` 定格证据（`to` = 停录时刻）。不这么做，「停录 → 关复核层继续浏览 → 再交付」会被一次主帧导航清空 net/console 缓冲，`then:/err:/计数` 全丢。
- **崩溃也冻结**：`freezeEvidenceOnCrash()` 在 `render-process-gone` 时冻结证据与明细载荷、关掉录制态、**保留清单**可复核（骨架采不到则缺省）。
- **不可信块净化**：`safeText()` 统一压平空白并剥 `<`（只需剥 `<`：闭合块靠 `</browser-recording>`，而 `>` 是组件路径正常分隔符），覆盖 name/role/value/in/options/aria/then/req/res/err/ui/errors/outline/signals/title/Component/Source/dataSources/followUp。
- **预算**：逐项降级（ui → Data sources → After last step → res → req → err → in → options → aria → errors），仍超 3600 才整档回退；最后对正文硬截断并**强制保住闭合标签**（块未闭合比信息少更危险）。

### 13.7 边界与未做

- 相邻文本兜底图标按钮：探针实测容器文本跨控件污染、表格行会带手机号列，且塞进可访问名会让定位器恒 `# ambiguous` —— 不做。
- CDP `initiator` 归因：只说「脚本发起」不说「哪次点击」，收益低于改动成本；改用 `type` 过滤降噪。
- 跨页固化形状、跨 tab 客窗流程拼装、真回放：均未做。网络明细只覆盖交付时仍在本轮缓冲内的条目（跨页受 `did-start-navigation` 清空限制，与既有 evidence 同等局限）。
- 旧格式录制信封：`stripSelectionEnvelope` 增加**只认块边界**的兼容剥离（登记里确有录制选区 + 以录制导语开头 + 存在闭合标签），避免改版前落盘的消息把整段机器文本当用户原话显示。

### 13.8 验证与验收

- 定向 `npx vitest run src/main/webbrowser src/main/util src/shared src/renderer/src/store/chatStore.webRecordingDelivery.test.ts` → **176 文件 / 2887 例全绿**（新增 `netShape`/`netHar`/`recordArtifacts`/`recordStep`/`recordEvidence`/`recordCrop`/`recordFrame`/`webRecordingDigest` 八套纯函数与叶子测试，`annotationLayer` 扩到 22 例）。
- 能红自检：去掉 before 比较 → 已存在的 alert 也会被报；去掉 `toLowerCase` → 大写 `XHR` 不命中；去掉 `isEditorial` → OTP 明文进大纲；去掉键名净化 → 可伪造 `## 9` 行；去掉 `(none)` → 未观测与无变化同形；去掉 headers 不导出 → `Bearer` 出现。
- `tsc` 四配置 0 错误；`lint` 148/148；`scope:check` 全在允许面；`arch-budget` 本对话文件均低于基线。按契约 417 **未跑全量**。
- **待用户实测**：录一段 Element Plus 流程，检查 `select combobox「…」→「…」`、`ui:`、`then:` + `req:/res:`（仅键名与类型）、`Data sources:`、`Page outline (at stop):`、`Evidence`；勾选「附带网络明细」才出现 `Net details:`；上传身份证命名的文件或在 contenteditable 输入 6 位验证码，产物不得出现该文件名或验证码。

---

## 14. 相关模块

- [04-40 内置浏览器面板](04-40-builtin-browser-panel.md) —— 宿主面板与批注闭环（录制与其共享注入层）
- [04-33 快捷键体系](04-33-keyboard-shortcuts.md) —— `Ctrl+Shift+E` 白名单键位

[→ 返回总览](../index.md)
