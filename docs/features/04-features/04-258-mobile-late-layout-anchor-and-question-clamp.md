# 4.258 移动端「提交后迟滞布局」视口锚定与超长提问限高首帧定态

> 缘起：用户实拍报障「**手机端加载有问题：刚进对话点提问气泡（吸顶胶囊）回跳到图一，等了 3 秒变成图二**」——
> 回跳本身落点正确（提问气泡带闪烁高亮停在视口顶部），但随后视口自己滑到了本轮回答的**末尾**（页脚用量行贴在屏底）。
> 用户设备为 VPN/5G 远链路（延迟指示 529~1926ms），会话是 2292 条消息 / 14 回合 / 1200 次工具调用的长对话。

## 一、复现与定位（真实会话数据 + 触屏仿真探针）

复现基建（本仓库既有，扩了三个开关）：

- `probes/_mobile-scroll/server.cjs` 新增 `REAL_SESSION=<messages/*.json>`（**直接喂线上真实会话数据**，含 tool_call/thinking/turn_end，折叠与高度与真机同构）、
  `PING_DELAY_MS`（抬高客户端测得 RTT → 走渐进式首屏）、`RPC_DELAY_MS`、`INVALIDATE_AT_MS`（按点推 `session.invalidate`）、`NO_STREAM`；
- `probes/_mobile-scroll/drive-pin.cjs`：真机场景驱动（进会话 → 到点用 **CDP 真实触摸事件**点吸顶胶囊 → 采样 `scrollTop`/`scrollHeight`/回底钮/胶囊文本/视口首行）；
- `probes/_mobile-scroll/drive-frame.cjs`：**逐帧取证**——页面内 rAF 采样器记录 `scrollTop/scrollHeight/clientHeight/全量渲染项高度`，对「scrollHeight 掉帧」做前后差分。

一次实测（真实会话数据 + `PING_DELAY_MS=300` + `RPC_DELAY_MS=250` + `NO_STREAM=1`）：

```
t= 3320ms  commit   {start:0, total:2292, len:2292}      ← 后台整段补历史一次性前插（首屏只有尾部 80 条）
t= 4106ms  win-anchor {delta: 100661}  → 显式前插锚点补偿正确（视口停在原处）
t= 4120ms  ro       {contentH: 108531}
t= 4130ms  高度回缩 108553 → 106496（-2057px）  scrollTop 106693 → 105831（被浏览器钳到新 maxScroll）
           └ 差分：唯一变矮项 = -2056px  id=59e6c2cd…  2341 → 285
t= 4276ms  mark-bottom                                  ← 复挂贴底跟随，视口停在会话末尾 = 用户看到的图二
```

**根因**：变矮的那一项是**会话第 0 条用户消息**（长任务书文档）。用户气泡的「超长提问限高」由
`useEffect` 量测 `scrollHeight > 220 + 2` 决定，首帧必然先按**全文高度**排版（2341px），
effect 跑完才收口到限高态（285px）。这一缩发生在「提交之后」：

- 显式前插锚点补偿（`capturePrependAnchor` + `messages` layoutEffect）在**提交期**就量完并补偿过了，看不到它；
- 浏览器滚动锚定被 `overflow-anchor: none` 主动关掉（4.182 的设计），也没有兜底；
- 内容高度回缩 → `scrollTop` 顶过新的 `maxScroll` → 被浏览器**钳到内容末尾** → 视口被甩到会话底部。

在远链路上首屏只取尾部 80 条、整段历史靠后台 `loadAllOlder` 一次性前插，所以这一缩恰好发生在
「用户点完胶囊、正看回跳结果」的 1~3 秒窗口内 —— 与实拍时序完全吻合。

## 二、修复（三处，双端同构）

### 1. 超长提问限高：首帧即终态（手机端 `MessageBubble` / 桌面端 `MessageItem`）

`overflowing` 三态化，初值按「会溢出」渲染（限高 + 不显展开钮），实测改在 **`useLayoutEffect`**
（paint 前）完成：

- 长提问：首帧就是限高态，**不再有千 px 级收口**；
- 短提问：切到 `fit` 只是解除一个本来就未生效的 `maxHeight`，**零高度变化**（也不闪展开钮）。

### 2. 限高态总高恒定（同上两文件）

展开钮那一行被算进限高预算：实测溢出时正文让出 `USER_TEXT_CLAMP_BTN_PX = 26`
（手机 220−26=194、桌面 255−26=229；按钮行显式 `h-[22px]` + `mt-1` 4px 对齐该常量）。
于是「未实测 → 实测溢出」的状态切换**只改气泡内部排版、不改列表高度** ——
否则每挂载一条长提问都会在提交之后长高一行，前插整段历史时逐条累积（实测约 27px × 12 条 = 328px 可见位移）。

### 3. 离底视口锚定兜底（`mobile/src/pages/SessionPage.tsx`）

新增「视口锚点」：视口顶部附近若干渲染项 + 各自的**视口坐标**（`VIEW_ANCHOR_MAX = 4` 个备选），
滚动时 rAF 节流采样；`ResizeObserver` 在离底、非触摸/非手势时把视口钉回锚点项（`holdViewAnchor`）。

- **幂等**：视口坐标锚点不叠加——显式前插补偿已归位时 `delta≈0`，不写 `scrollTop`。
  **严禁**改用 `scrollHeight` 差兜底：那是位移量口径，会与显式补偿叠成双补偿。
- **锚点项消失退备选**：折叠/合并会把首选锚点项并进 `worked-*` 组（key 变了），此时用备选锚点
  仍是视口坐标测量、仍然幂等；全部消失才放弃。
- **不打架**：贴底跟随态不进这条分支（那是 RO 钉底分支的活）；触摸/手势期由 RO 分支守卫直接不写；
  另加**运动中只修大位移**（`VIEW_ANCHOR_QUIET_MS = 160` 内有 scroll 事件视为视口在运动，
  `|delta| < VIEW_ANCHOR_MOVING_MIN_PX = 24` 不修）—— compositor 滚动可能先于 scroll 事件到达
  主线程，小 delta 里混着用户尚未上报的位移，写回去会抵消用户滚动并打断惯性。
- **采样成本**：渲染项在正常流里顺序堆叠、`bottom` 单调，二分定位「最上方仍露出视口顶边」那一项
  （O(log n) 次 rect 读取，长对话全量加载后也不吃帧；二分结果不成立则退回线性扫描，绝不锚到
  与视口不相交的项）。
- 覆盖的是一整类**提交后迟滞布局**：气泡限高收口、展开钮浮现、图片回包、折叠行/过程块动画与异步渲染，
  以及**尾部刷新把窗口向上撑大**（`refetch` 只钉底、不记锚点）。

## 三、验证

| 项 | 手段 | 结果 |
|---|---|---|
| 用户报障场景 | `drive-frame.cjs` + 真实会话数据 | 前插帧 `scrollHeight` **一次到位**（无回缩帧、无钳制），视口停在回跳位（距底恒 ≈1220px） |
| 同上，终态判定 | `drive-pin.cjs` | 点胶囊后 7s 距底 1223px → **✅ 保持在回跳位置**（修复前：❌ 被拽回底部） |
| 视口内容稳定性 | 逐帧采样视口首行渲染项的 key/偏移 | 两次前插后同一项偏移 `-11 → -18 → -17`（≤7px 漂移），胶囊文本全程不变 |
| 4.182 打断契约回归 | `drive.cjs` 的 `still/fast/slow/immediate` | 距底 3s 不变（0=贴底跟随 / 1231 / 1848 / 1133px），无复挂贴底 |
| 加载窗口场景 | `drive.cjs` 的 `entry/mid`（`LIST_DELAY_MS=300`+`TAIL_DELAY_MS=200`） | 距底 3s 不变（1884 / 2621px），未发生首屏强制钉底。早期一轮 `entry` 曾出现「内容提交早于首个 `touchmove` → 首屏钉底生效」：属**既有**竞态（首屏钉底决策链本次零改动，RO 锚定兜底只做「钉回锚点」、从不主动滚向底部），参数放宽后未再复现 |
| 单测 | 手机端 `MessageBubble.overflow.test.tsx`（首帧限高 + 总高恒定 + 短文不显钮） | 7/7 通过 |
| 全量 | 手机端 123 文件 / 644 用例、桌面渲染层 107 文件 / 684 用例；`npm run typecheck`（node+web+hooks-guard+check-reuse） | 全绿 |

## 四、契约沉淀

根目录 `AGENTS.md` 第 201 条：**移动端/桌面端「提交后迟滞布局」视口锚定与超长提问限高首帧定态契约（强制）**。

## 五、探针与复现口径（留档）

**回归验证入口 = 下面这两条驱动 + 参数**（本机制没有 jsdom 单测：jsdom 无布局，锚点/高度都恒为 0；
回归只能靠探针跑真实布局，改动 `sampleViewAnchor` / `holdViewAnchor` / RO 分支后必须手动跑一遍）：

```bash
# 1) 起 mock（真实会话数据 + 远链路体验）
cd probes/_mobile-scroll
REAL_SESSION="$APPDATA/CyberSlots/messages/<sessionId>.json" \
  PING_DELAY_MS=300 RPC_DELAY_MS=250 NO_STREAM=1 node server.cjs
# 2) 另开一个终端：点胶囊回跳复现 / 逐帧差分（判定必须为 ✅ 且无「高度回缩」段）
node drive-pin.cjs 1200      # 等胶囊出现后点它，采样时间线 + 判定
node drive-frame.cjs 1200    # 逐帧 scrollHeight 掉帧差分（定位「谁变矮了」）
# 3) 4.182 打断契约回归：四条交互场景必须「距底 3s 不变」（still 组恒为 0 = 贴底跟随）
TOTAL_MSGS=300 node server.cjs &
for s in still fast slow immediate; do node drive.cjs $s; done
```

> 探针读 `window.__sd`（应用侧取证点）与 `window.__sw`（`scrollTop` 写入嗅探，由驱动注入）。
> 应用侧的 `sd/sdBox` 临时取证桩按 4.182 同款口径**已全量拆除**，需要时按 `drive-*.cjs` 打印的 tag 名重新挂点即可。
>
> **真机待复测两项**（本机探针无法覆盖）：① 长对话全量加载后长列表甩动的帧率（二分采样已把 rect 读取
> 降到 O(log n)，需真机确认）；② 惯性滚动期间发生内容迟滞变化时，`VIEW_ANCHOR_QUIET_MS` 静默窗口
> 是否够（不够则表现为惯性被截停）。

> [← 返回总览](../index.md)
