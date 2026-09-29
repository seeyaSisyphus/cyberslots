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
（手机 220−26=194、桌面 255−26=229；按钮行显式 `h-[22px]` + `mt-1` 4px 对齐该常量；**前提 root 字号 16px** —— 仓库未覆写 Tailwind 默认，`mt-1` 恒为 4px）。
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

## 六、第三形：钳位/落位「伪到底」被复挂判据收养（2026-09-27 补充）

> 用户复报「刚进入对话点吸顶提问胶囊 → 跳到该提问 → 又被顶回底部」。定位事务（jump lock）已把
> 「飞行/抗漂移 hold 期间的写入权」收口，本条是**事务交还之后**的判据层漏洞。

**几何前提（可推导，非假设）**：胶囊只在提问底缘越过视口顶边时才出现，故落点 `target = contentTop − 12`
恒 ≤ `maxScroll` —— 落点**不会**被钳到底；但落点距底 `dist = h + rest − clientH + 12`（h=提问高、
rest=其下内容）可以落在近底区间（`rest > clientH − 4` 才能把提问顶出视口，故 `dist > h + 8`）。
用户现场正是此形态：胶囊钉住的是一条**短提问**，其后只有一屏出头的回答。

**触发链**：落点近底后，视口上方内容回缩（图片重排 / 折叠收口 / 历史加载行消失）⇒ `scrollTop` 被顶过新的
`maxScroll` ⇒ 浏览器把它**钳到内容末尾**（`dist=0`, `atEdge`）并派发一次 scroll 事件。旧判据只看
「`near=true` + 120ms 后仍在底缘」就 `markAtBottom`，把这次**钳制造成的伪到底**当成「用户回到底部」，
重新武装贴底跟随 ⇒ 下一次内容增长被 RO 钉回底部。

**修法（判据层，两端同修）**：

| 点位 | 改法 |
|---|---|
| `onListScroll` 顶部 | 只读读数（`step`/`contentShrunk`/`near`）提到 `sampleViewAnchor()` **之前**；新增签名 `clampedByShrink = contentShrunk && step < -1 && near`；钳位事件**跳过视口锚点采样**（否则锚点被重采样成底部锚点，`holdViewAnchor` 再也拉不回落点） |
| nearSettle 调度（移动端） | 收紧为 `!upwardGesture && !clampedByShrink && touchActive` —— 该窗口只服务「用户手指把视口送到近底」（该臂入口要求 `!downwardIntent`，故用户证据只有「手指在屏」一种） |
| nearSettle 开火（两端） | 调度时记 `scrollHeight`，开火要求 `scrollHeight >= 记录值 − 1`（调度与开火之间收缩过 ⇒ 到底缘是收缩造成的） |
| 信任分支（两端） | `clampedByShrink` **且非跟随态**时拒收：不复挂、不清粘性打断、不落盘贴底；桌面端额外**不把钳位位置写进 `lastWritten`**（否则第 2 道闸的位置归属校验随后放行钉底）。**跟随态必须放行**（落到原 `stickToBottom = near`）：入场默认贴底与流式跟随期间，一次「提交后迟滞收缩」同样产生本签名，若无条件解除跟随就会一直掉线（契约 201 明令贴底跟随态不进迟滞兜底分支） |
| 移动端钳位分支 | 同时 `cancelAnimationFrame` 掉**已排队**的视口锚点采样：只跳过本次采样挡不住在途 rAF —— 它仍会在钳位态采样、把锚点污染成底部锚点，使 `holdViewAnchor` 算出 `delta≈0` 而放弃把落点拉回 |

**桌面修复范围（口径，别误读为全线收口）**：桌面只改「收缩钳位 + 高度判据」，**保留**「打断后停在底缘靠 120ms 静止窗口复挂」这一既有通道（`useStickToBottom.test.tsx` 的 `interrupt() 不置 upwardGesture` 一例明文守护它）。故「定位落点本身被钳在 `maxScroll`（如居中定位到最后一条）」的桌面形态仍会被该窗口重新武装 —— 移动端因新增用户证据门已不同构；若日后桌面收到同款投诉，需先与那一例的语义对齐再改。

**验证（可失败性自检，先红后绿）**：`mobile/src/pages/SessionPage.questionJump.test.tsx` 新增
**H1**（近底落点 + 上方回缩触发钳位 + 内容增长；调用 `shrinkAbove(900)`，受首项高度上限、实际收缩 260px）—— 改动前 `expected 0 to be greater than 300`（被钳底后复挂钉住），改动后绿；`src/renderer/src/hooks/useStickToBottom.test.tsx` 新增三例
（收缩钳位不得经静止窗口复挂 / 静止窗口高度判据 / 跟随态不受钳位影响）—— 三例在对应缺陷版上均先红后绿；
两端既有用例全绿（含桌面「静止窗口通道不得被废掉」守护例）。移动端 **J**（贴底跟随时上方回缩钳位 →
仍须继续跟随、按钮不得冒出）守「跟随态不得被解除」，**I**（慢拖回底仍复挂）守「不得过度修复」。

**已知残留（如实记录，本次未改）**：用户**已经下滚过**（`downwardIntent=true`）之后发生钳位，仍会经信任
分支收养跟随 —— 这是契约 118「明确向下意图是法定复挂信号」的字面语义，非本次引入的回归；且该形态下
视口距底仅数十 px，收养后的观感与「用户想跟到底」一致。若日后收到该形态投诉，再把移动端的用户证据门
移植到信任分支（需同时给桌面端补同一判据）。

**未取证的项**：本机制未用探针复核 —— `probes/_mobile-scroll/` 伺服的是 `mobile/dist`（需重建才会含本修复，
而该产物正是手机实际加载的文件），且既有两次探针落点距底 1300+px、未触及本后门。

**已文档化接受的覆盖缺口与同族问题（对抗评审登记，本次未改）**：

- 移动端 120ms 静止窗口的**正面路径**（手指在屏、`step=0` 且已在底缘、唯一复挂通道只能是该窗口）**仍无用例**：
  现有 `I` 例实际走的是 `atEdge && movedTowardBottom` 快捷臂（把窗口整段禁用后 `I` 仍绿可证）。桌面端有对应守护例。
- 移动端「near 带不清粘性打断」死区（`SessionPage.tsx` 信任分支只清 `atEdge`，桌面 hook 已修同类）：触发路径为
  先上滑打断、再下滑停在距底 12–80px。与本次钳位修复无关，属同族判据分裂，待排期。
- `mobile/src/components/SideChatOverlay.tsx`（移动端第二个滚动实现）的状态机更旧更宽（`near` 即清粘性打断、
  RO 只看 `stickToBottomRef`），无钳位签名；该浮层无跳转定位功能，本次报障形态不适用，但契约 118 要求两端同构，已登记。

> [← 返回总览](../index.md)
