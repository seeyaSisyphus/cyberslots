# 4.219 内置浏览器页面操作录制（录制用户演示流程为结构化步骤序列 · 零干扰旁路采集 · 采集期就地脱敏 · 主进程单命令级人机打标 · 跨导航续接与切 tab 暂停不取消 · 缩略图中转与交付后永久保留）

> 对应源码：`src/main/webbrowser/annotationLayer.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/shared/webBrowser.ts`、`src/shared/types.ts`、`src/shared/selectionChips.ts`、`src/shared/ipc.ts`、`src/preload/index.ts`、`src/renderer/src/store/chatStore.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`src/renderer/src/components/ChatView.tsx`、`src/renderer/src/i18n/domains/panels.ts`

---

## 1. 背景与诉求

内置浏览器此前只有**批注**这一条「用户向 AI 表达」的通道，而批注是**离散步进**的：一条批注 = 一个元素 + 一句「改成什么」。它天然表达不了**时序流程**——「先点 A、填 B、切到 C 页才复现」「这个业务流程从哪进、经过哪些步」。

诉求是让用户「**点给 AI 看**」而不是「讲给 AI 听」：用户在真实页面里照常操作一遍，系统把这次演示沉淀成**结构化步骤序列**交给 AI。

上游对照：playwright-mcp v0.0.80 的 `browser_start_recording` / `browser_stop_recording`（`--caps=devtools`）做同一件事，描述原文为 *"Record actions that the user performs manually in the browser as Playwright code."*。**本功能刻意不产出 Playwright 代码**：CyberSlots 的用户是让 AI 改自家业务代码，不是写 E2E 测试；而产物若在采集时刻就压成代码是有损的（丢掉元素身份、截图、组件路径、box 坐标），且仓内 `webRecapture` / `webAnnotateProbe` 已能把 selector 链路**回放重定位**——「可回放」是既有原生能力，不需要靠生成代码获得。故**默认且唯一产物 = 可回放步骤序列**。

**归因**：本功能为**新功能落地**；其中「输入框胶囊交付（`tochat`）」一条属**功能设计遗漏补齐**（类型与主进程通路早已声明，渲染层从未实现，详见 §7）。

---

## 2. 交互契约

### 2.1 入口与快捷键

- **工具栏录制钮**：右侧功能组紧邻「页面批注」（`PenLine` 之后）——两者同属「用户为 AI 采集信息」模式，语义同类。
- **快捷键 `Ctrl+Shift+E`**：写入主进程 `before-input-event` 白名单（view 获焦时渲染层快捷键全失效，主进程白名单是唯一能生效处，成本一行）。
- **刻意不占用 `Ctrl+Shift+R`**：仓内实测该键零占用，但它是浏览器「硬刷新」的行业肌肉记忆，且应用内 `webHardReload`（清缓存）正是该键的合法归属（尚未绑键）。用户录制时正在浏览器里操作、会真的去按组合键，抢这个键等于制造误操作。

### 2.2 三态生命周期

| 态 | 页内控制条 | 说明 |
|---|---|---|
| 录制中 | 红点脉冲 + 步数 + `mm:ss` + 暂停/完成/丢弃 | 每步在元素旁闪序号气泡（复用 `flashBadge`） |
| 已暂停 | 红点转静态灰 | 暂停 ≠ 停止；中途查资料不想被录 |
| 收尾 | 控制条收起 | 完成 = 保留清单待交付；丢弃 = 清空并回收 |

**不设 Esc 停止**：用户浏览页面时 Esc 是高频键（关弹窗、退搜索），误停代价高；停止必须是一次明确点击。

### 2.3 工具栏与折叠态指示

- **未录**：`Circle` 空心 + 中性墨色——与其它工具钮同族，不抢视觉。
- **录制中**：**红色实心点** + `bg-err/15` 描边。这是**状态**不是 loading，故**不用 `BrandSpinner`**（符合 `AGENTS.md`「纯存在状态」例外：同 `interrupted` 琥珀点、`awaiting` 黄问号）。
- **刻意不做 1Hz 计时**：为显示一个持续态数字付整段工具栏子树重渲染不值，且挤压 Omnibox；计时放页内条（用户录制时视线落点，加 `mm:ss` 零额外成本），面板钮只做**态变**（零尺寸跳动）。
- **面板折叠时 rail「网页」钮挂红色脉冲角标** —— 折叠态下这是唯一可见状态指示。**权威指示必须在 chrome 上**：页内条虽由 `closed` shadow root 保护（页面 JS 摸不到内部），但页面仍可 `remove()` 抹掉或伪造该 host 外观，故页内条不可作为唯一真相。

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

- **双击合并**：单击延迟 240ms 上报；窗口内第二击撤销待发的 `click` 改判 `dblclick`。
- **fill 封口三条件**：`blur` / `Enter` / 600ms 无输入，三者任一触发即合并为一步，取**最终值**。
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

### 5.1 步骤清单（面板底部）

照搬批注清单底条形制（`max-h-44` 滚动 + `sticky bottom-0` 页脚）：序号金色方角、缩略图、动作 + 目标（`.text-[12px]`）+ 组件路径/选择器（`text-[10.5px] text-ink-faint`）、AI 步骤标 `AI` 徽标、脱敏步骤显「已脱敏（敏感字段）」。

- **可删**（行尾 `Trash2`）、**可调序**（上/下移，hover 浮现）。
- **录制态独占底条**：录制期间不渲染批注清单，避免双底条堆叠与操作语义冲突。
- 页脚三操作：**丢弃** / **放入输入框** / **发送**。

### 5.2 消息体（单一真源）

`buildRecordingSelectionText`（`src/shared/selectionChips.ts`）为**唯一真源**（桌面消息体、输入框 tochat 交付、远端投影共用）：header 恒英文（agent 面向），归属标注跟随界面语言，整块包裹为 `<browser-recording>` **不可信数据块**并显式声明。

**安全**：元素文本、页面标题、URL、表单值全是**攻击者可控**内容，恶意页面可借 DOM 文本向模型投毒——故必须包裹为不可信数据并声明（与批注的 `<browser-annotation>` 同策略）；外部站点整体降级为「见，不要改这些站」语义。

发送路径与批注同源：工程环境 / 外部站点先过 `gateWebSend` 脱敏确认闸（录制会采下站点结构信息）。

---

## 6. 状态与数据契约

| 类型 | 位置 | 说明 |
|---|---|---|
| `WebRecordAction` | `src/shared/webBrowser.ts` | `click` / `dblclick` / `fill` / `select` / `press` / `navigate` |
| `WebRecordingStep` | 同上 | 单步：动作 + 定位链（selector / framePath / shadowPath / 组件 / 源码）+ 值 + box + `byAgent` + `redacted` + 缩略图 / 附件 |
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

## 9. 验证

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

---

## 10. 相关模块

- [04-40 内置浏览器面板](04-40-builtin-browser-panel.md) —— 宿主面板与批注闭环（录制与其共享注入层）
- [04-33 快捷键体系](04-33-keyboard-shortcuts.md) —— `Ctrl+Shift+E` 白名单键位

[→ 返回总览](../index.md)
