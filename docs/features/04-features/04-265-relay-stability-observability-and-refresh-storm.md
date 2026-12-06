# 4.265 中继链路稳定性收口与观测体系（刷新风暴 · 自激回路 · 慢调用成因 · 探针）

> 2026-09-25 ~ 09-26 · 用户连续三轮报障「局域网延迟还很高，在抖动 / 有时候跟断联了似的」。三轮排查分别命中三类**不同**的根因（代理 DNS、实例互踢、刷新风暴），本条记录的是**应用代码侧**的三处收口与为此补齐的观测能力。

## 1. 业务背景与用户诉求

用户报障原话（三轮，逐次收窄）：

1. 「是我 WiFi 网络不好吗？还是受电脑 fclash 影响，都连局域网了延迟还特别不稳定，有时候就跟断联了似的」；
2. 「检查刚刚局域网连接为何延迟很高，在抖动」；
3. 「你看看现在为何有时候局域网延迟还很高，不稳定？这块有完善的日志系统吗」。

三轮排查的**方法论**（已沉淀为记忆 `relay-stability-diagnosis-method`）是三步分账，每一步各有真源，缺一步就会把结论下到错误的对象上：

| 分账 | 数据源 | 实测 |
| :--- | :--- | :--- |
| **主机是否卡** | 主进程日志 `rpc ok` 行的 `data.ms`（`device.ping` 的 handler 耗时） | p50=**0ms** / max=1ms → 主机无辜 |
| **链路是否被风暴** | 按 `conn` 聚合 `client connected` / `rpc ok` / `client gone` | 一条 **33 秒连接 446 次 RPC** → 刷新风暴 |
| **中继自身是否停顿** | **另一条连接**的协议级 ping/pong，且必须在发帧后**延时再打** | 中继停顿 ≈0ms（**不是**瓶颈） |

## 2. 根因：三个自激回路（均已修）

### 2.1 刷新风暴（主因，桌面 ⇄ 手机双向）

**事故形态**：`onMetasChanged` 在**任何** meta 变动都会触发（活跃会话几乎每几秒一次），而 `RemoteService.scheduleListChanged` 无条件推 `session.listChanged`；手机端把这个事件当作**整轮刷新**信号（`refreshAll` 6 个 RPC，且列表整表替换会连锁拽起各页 effect → 实测 25 种方法各来数轮）。

**自激链**：桌面无差别推事件 → 手机整轮刷新 → 手机 JS 饱和 → 它自测的 RTT 超阈 → 强制重连 → 重连又触发整轮刷新。用户感受到的就是「延迟突高忽低 + 像断联」。

**收口（两处，缺一不可）**：

- **桌面侧**（`src/main/remote/remoteService.ts`）—— 加**列表结构签名**，只在结构真变时才推：签名口径 = ① 只算手机端**看得到**的会话（`!sidechat && !raceId`；它们不进手机列表，而它们的活动会翻转全量数组的相对位置 —— 赛马期间 ≤500ms 一拍的风暴）；② **按 id 排序后拼接，顺序本身不参与签名**（各会话先后由 `session.updated` 单播与手机端本地按 `updatedAt` 排序维持）；③ 字段含 `id / title / archived / archivedAt / pinned / locked`（增删、归档进出、重命名、置顶/锁定分组）。
- **手机侧**（`mobile/src/store/remoteStore.ts`）—— `listChanged` 从「直接整轮 `refreshAll`」改为 **600ms 合并**（多端同时归档/删除会连发）。

**关键配套（防回归）**：签名收敛后，**逐会话字段必须另有通道**。`session.meta` 分支原先只为 `cronRail` / 引擎变化补推 `session.updated`，而 `SessionManager.markRead` 走的是 `forward({type:'session.meta', patch:{unread:false, interrupted:undefined}})` —— 未读角标与「被打断」标记会**静默过期**（跨端不同步）。已核实该分支全部 14 处 patch 点都是用户/代理级变更（无流式点位），故改为**任何** `session.meta` 补丁都补一次会话投影。

### 2.2 连接被桌面自己踢掉（限流连击）

**事故形态**：`rate limit streak exceeded, closing conn` —— 手机端风暴期间一分钟上百次 RPC，把 per-conn 限流（`RATE_BURST=90` / `RATE_REFILL_PER_SEC=3` / `RATE_OVER_LIMIT_CLOSE=50`）打穿，桌面主动关连接，手机再重连又刷新。这是 2.1 的下游后果，随 2.1 一并消失（收口后实测限流关连接归零）。

### 2.3 双实例共用 hostId 互踢（4001）

**事故形态**：两个桌面实例（如开机自启的打包版 + 新起的 dev）共用同一份 `remote-identity.json`（同一 `hostId`），在 relay 上**互相顶替**，关闭码 `4001 replaced` 成对出现（每个实例被顶替时两条腿同时被踢），并伴随局域网中继 `EADDRINUSE` 连发（端口被另一个「健康」实例占着，回收逻辑判定合法故不回收）。

**实证**：某日 16 次 4001 全部落在 11 分钟内、成对出现、寿命 17~34s 交替 —— 正是「抢位 → 退避 → 再抢」的循环。属**运维事实**（同时开两个实例），非代码缺陷；`relayLeg` 的 `REPLACED_BACKOFF_MS=30s` 固定慢档刻意保留（被顶替/密钥错时快重试只会更吵）。

## 3. 落地：退避曲线与解析体检（`src/main/remote/`）

### 3.1 退避上限 30s → 8s（`relayLeg.ts`）

中继是手机端**唯一入口**，网络抖一下得几秒内自愈；旧上限会把几十秒的抽风放大成「手机看着 host 长期不在线」。1→2→4→8 仍是整倍递增，量级与 `DshServerHost` / `KimiKapAdapter` 的 10s 上限一致。

- 曲线提成**导出的纯函数** `reconnectDelayMs(attempt, replaced)`：8s / 30s 量级的真实等待在用例里不可接受，纯函数才能直接断言曲线。
- `REPLACED_BACKOFF_MS = 30s` **刻意不动**（见 §2.3）。

### 3.2 连接失败时的域名解析体检（`relayDnsDiagnostic.ts` 新建）

`ws` 的错误只会说「TLS 连接建立前 socket 就断了」，不会说是 fake-ip 把地址换掉了 —— 线上为这一句话排查了几小时。故补一次廉价体检：连接失败时探一下域名解析结果。

- 判据：命中 mihomo / clash 的 IPv4 fake-ip 段（`198.18.0.0/15`，属 RFC 2544 基准测试段，真实主机不会落在这里）即产出**可行动的**说明（「配一条 hosts 静态映射即可恢复」），由 `RelayLeg` 顶进 `lastError` → 设置页直接显示。
- 覆盖守卫（四重）：`diagnoseSeq` 序号（在途体检作废）、`connected`（已连上就不覆盖）、`alive()`（已拆除的腿不写回）、**`lastError` 快照比对**（体检启动时记下 `lastError`，写回前必须仍是同一条）。
  - 快照比对是评审抓出的真缺陷的修法：`onClose(4003/4000/4001)` 与 `connect` 的凭据失败**不重排序号**，而它们说的才是用户真正要做的事（核对 `RELAY_HOST_SECRET`、修配置）—— 让一条过期的解析结论盖上去等于把人指向相反方向。快照比对对**所有**写入者生效，将来新增的权威文案也不必记得来这里补一次 bump。
- 体检本身加 5s 超时预算（系统解析器黑洞时按 `ok` 收敛，不占 libuv 线程池）。

### 3.3 中继本体（`resources/relay-server/relay.js`）

- **host→client 业务帧原样转发**（不再整帧 `parse` + `stringify`）：帧内容在路由判定后不变，整帧重序列化在 4MiB 量级要再花掉一次解析+序列化的 CPU，而中继是单线程事件循环。`sendRaw` 对 Buffer **必须显式 `binary:false`** —— 否则这张帧会以二进制发出，手机端走 screencast 解码分支，**业务帧当场静默丢失**（冒烟脚本已补断言锁住）。
- **压缩档位 `RELAY_DEFLATE_LEVEL`**（缺省仍 6）：压一个大业务帧的 CPU 直接决定中继事件循环停多久。实测 level 1/3/6 对停顿**无差别**，故**不依据数据改默认值**，只留对照开关；非法值回落 6（NaN 传进 zlib 会在首个压缩帧抛 `ERR_OUT_OF_RANGE`，而那条路径在消息处理栈里没有 try/catch → 中继进程级崩溃）。
- **单帧上限 8MiB → 32MiB**（与 host 侧 `relayLeg` 的 `maxPayload` **必须同口径**，两处一起改）：本意是解压后的内存/防炸保护，不是限流量；线上升幅很小（permessage-deflate 对 JSON 业务帧压缩率 70~90%）。另加 8MiB 软阈值告警（不拒绝，只留痕）与按连接 60s 节流的告警。

## 4. 观测体系（本轮补齐，回答「这块有完善的日志系统吗」）

排查时「每次都要手工拼一遍日志脚本」是主要的时间黑洞，故把口径固化下来。

### 4.1 慢调用成因日志（桌面侧）

`rpc ok.ms` 只说「多慢」，不说「为什么慢」—— 线上 7.8s 的 `worktree.pendingSummary` 到底是几个 worktree、几个 git 进程、卡在哪一阶段，此前全靠人肉反推。

- `RpcCtx` 新增可选 `diag` 出参（不写不收费）；`RemoteService` 在 `rpc ok` 之外**再**打一条 `rpc slow`（warn，≥`SLOW_RPC_WARN_MS = 1s`），带上 `diag`。`rpc ok` 的行结构与既有分析口径**不变**（增量而非改造）。
- 已接四个慢方法：`worktree.pendingSummary`（worktrees / visible / probeMs / filterMs）、`session.changesList`（entries / merged / listMs）、`engine.settingsCatalog`（cache: hit/miss/coalesced / force / buildMs）、`session.warmUp`（warmMs / hydrateMs）。
- 写入约定：只放**低基数**数字/短字符串（便于聚合）。

### 4.2 手机侧观测上报（`device.report`）

手机才知道自己的 RTT 序列与重连原因，而桌面只能看到连接消失 —— 这是排查时唯一缺失的一环。

- **RTT 分位**（min/p50/p90/max）、`over1500` 计数、`pingTimeouts`、`disconnects`、**断开原因**（关闭码 + 存活时长 + `cause`）。
- **`cause` 说「谁先动的手」**：关闭码只说明「怎么断的」，而处置完全不同 —— 客户端自己判死（`ping-fail` / `high-rtt` / `probe-dead`，说明阈值可能过敏）vs 对端/网络断开（`host-gone` / 未标记的 `null`，说明链路真有问题）。标记是**一次性**的（用完即清），不会粘到下一次断开上误标。
- **`probe-dead` = 回前台短超时探活判死（僵尸 socket）**：这条路径**摘掉 handlers 后 close，`onclose` 不会到达** —— 不显式记账就等于整条判死链在观测里消失，而锁屏挂起后正是它最常见的形态。故 `forceReconnect(cause?)` 接受可选归因（探活判死传 `probe-dead`；用户手动强刷**不传** —— 那是主动行为不是链路信号，记进去只会污染判读）。
- **上报时机修正（本轮修的真实缺陷）**：`maybeReportObs()` 原先只在断开/失败路径被调用 → ①「全绿 10 分钟一条心跳」是**死代码**（成功路径永不触发闸门）；② 断开瞬间 socket 已不可用，异常归因只能**缓冲到链路恢复后**才送得出去，而恢复后若不再有人调闸门就会无限期滞留。现在 ping **成功路径也过一遍闸门**（自带节流，不会多流量）。
- **节流**：至少间隔 5 分钟**且**窗口内有异常（高 RTT / 断连 / 超时）才发；全绿则满 10 分钟补一条心跳 —— 观测本身绝不能变成新的流量源。上报失败静默（观测链路不得影响主链路）。

### 4.3 探针（`scripts/probe-relay-health.mjs`）

把手工分析固化成一条命令，**每段直接给判定结论**而不是原始行：

```
node scripts/probe-relay-health.mjs                 # 今天
node scripts/probe-relay-health.mjs 2026-09-25      # 指定日期
node scripts/probe-relay-health.mjs 2026-09-26 60   # 只看最近 60 分钟
```

五段：① 连接寿命分布（按腿）② RPC 密度 ③ 慢调用 top（含 `diag` 成因）④ 手机侧上报 ⑤ 异常计数（限流关连接 / 被顶替 4001 / 局域网中继 EADDRINUSE）。

**一处判据自我纠错（重要）**：第一版用 `次数 / 寿命分钟` 算密度，把「活 2 秒打 20 次」算成 600/min 的**假风暴**，58 条连接全被标红、毫无区分度。改为**滑动 60 秒窗口峰值**并写回归锁住 —— **判据本身错了比没有判据更危险**（同一天还发生过一次：把手机 ICMP 丢包率误当链路质量结论，实测 Android/MIUI 会主动降级 ICMP echo，而收到的包 RTT 仅 8~127ms）。

另附 `scripts/probe-relay-forward-bench.mjs`（中继大帧转发基准）：量「中继自身停顿」必须用**另一条连接**的协议级 ping/pong，且要在发帧后**延时 ~120ms 再打** —— 否则 pong 抢在大帧到达之前返回，量到假的 0ms；`--js=` 可 A/B 不同 relay.js。

## 5. 影子 git 路径限定（`session.changesList` 单次 15s）

**另一条独立的性能缺陷**（同一批排查中发现）：手机端 `session.changesList` 单次最高 **15.079s**。

- **真因**：该会话 `cwd` 是一个引擎 home 目录（影子 index 1.39 万文件、影子库 674MB），而 `ShadowGit.diffStat` 旧实现无条件跑**整树** `git add -A` + 两次全树 diff；调用方 `ChangeTracker.list` 其实只需要「本会话碰过的那几个文件」的统计（实测 touched 规模 p50=**7** 条）。
- **实测（真影子库副本上，工作树只读、写副本）**：

  | 场景 | 整树 `add -A` | 路径限定 |
  | :--- | ---: | ---: |
  | 索引新鲜 | 774ms | 91ms |
  | **索引失效** | **18595ms** | **83ms** |

  与线上那笔 15.079s 同形。
- **修法**：`diffStat` 增加可选 `paths`（posix、相对 root），`list()` 传 touched 的相对路径；**≤200 条**才走限定，超过退回整树口径（命令行长度上限，实测只有 8/231 个会话超线）。语义用测试锁死：**限定口径与整树口径在同样路径上逐条相等**，未跟踪新建与删除照常计入（`add -A` 的语义不能被路径限定破坏 —— AI 新建文件的产出必须在面板里可见）。
- **一处如实说明**：排查中曾两次误判（先说「15 秒是事件循环被占住」，用全天日志间隔分布否掉；又说「整树 add 天然慢」，热索引下实测只要 44ms，是**冷/失效索引**才贵）。
- **残留**：`snapshot()`（回合开始/结束）仍需整树哈希，对该类根每次回合边界约 15s。那是基线口径的设计代价，**本次未改**。
- **对照：`worktree.pendingSummary` 不是代码问题** —— 实测 7 个 worktree 条目、每条约 660ms（4 条只读 git 命令 × ~165ms/进程），并行（现状 `Promise.all`）墙钟 847ms vs 串行 1412ms，**并行已在帮忙**；实现已做短路（dirty 一旦为真后续条目不再跑 status）。频次也全是用户动作驱动，无双端轮询。**故不加缓存**。

## 6. 明确不做与已知边界

1. **不做持续择优 / 周期轮换**（用户裁决「就按用户手动选的端点」）—— 曾实现完整的候选地址健康台账 + 自动轮换/择优，**已按用户决定删除**（含测试）。2026-10-26 起补回的是**失败触发的故障切换**（见 §9）：只有当前腿真的连不上 / 掉线超宽限才会去探测其它候选，且**成功后粘住**；不存在「按 RTT 周期性重排」「后台常驻择优」这类行为，健康连接绝不由自动路径打掉。端点归属仍是用户在服务器选择里手动选定的那一个，自动换腿只在 ready 后才把胜者写回偏好。
2. **`worktree.pendingSummary` 不加缓存**（见 §5，实测是真实 git 工作）。
3. **中继 `JSON.parse`（路由用）对 4MiB 帧仍是停顿来源之一**：真要根治得把 `conn` 路由搬进二进制头（同 screencast 的信封），属三端协议改动，未做。
4. **`snapshot()` 整树哈希未改**（见 §5 残留）。
5. **`RELAY_DEFLATE_LEVEL` 的收益只能在 VPS 级 CPU 上量**：本机（快机器）实测档位无差别，故默认值保持 6。
6. **手机端不做本地缓存兜底**（2026-10-26 用户裁决）—— 曾评估「首次成功连接后缓存 `statusView` / 会话列表，网络故障时先读缓存进主界面」，明确否决：PWA 的核心价值是实时连接，缓存会让用户看到旧列表却发不出消息、把「连不上」误判成「连上了」，制造更贵的二次困惑。恢复卡只提供「重试 / 切换服务器 / 重新配对」三条真实出口。

## 7. 验证

- **单测**：`src/main/remote/` 全量 **45 文件 / 273 例**（含本轮新增：`relayDnsDiagnostic.test.ts`、`relayLeg.reconnect.test.ts`、`remoteService.listChanged.test.ts`、`relayPayloadLimit.test.ts`、`relayStaticFallback.test.ts`）；`scripts/probe-relay-health.test.ts`（滑动窗口判据 5 例）；`mobile/src/rpc/client.pingFailover.test.ts`（6 例，含「重连原因标记一次性、不粘到下一次」）；`src/main/engine/shadowGit.diffStatScope.test.ts`（2 例，限定口径 == 整树口径）。
- **真进程冒烟**：`node scripts/_relay-binary-smoke.cjs` —— 二进制单播字节一致 / 未知 conn 丢弃 / client 发二进制 4002 / **JSON 路径文本帧保真**（新增断言）。
- **基准**：`scripts/probe-relay-forward-bench.mjs` 实测中继自身停顿 p50≈0ms（延时打点法）；影子 git 冷/热索引 A/B 见 §5 表。
- **静态**：`npm run typecheck`（node + web + mobile 三配置，含 hooks-guard / check-reuse / ui-guard）零错误。
- **手机端**：`npm run build:mobile` 真实构建通过。
- **待用户实测**：手机端观测上报与 `rpc slow` 需**部署新版**（推 VPS + 局域网 + 桌面重启）后才有数据；本次为真机链路，桌面侧探针只能证明主机与中继口径。

## 8. 与其它模块的关系

- **§4.262（中继链路与代理软件共存）**：本文 §3.2 的解析体检是那条链路的**应用侧**配套（把「环境问题」与「配置问题」在界面上分开）；§4.262 讲的是 hosts + 直连规则的**环境侧**修法。
- **§4.53（手机 PWA 远程控制）**：`device.report` / `listChanged` 消费 / 重连原因都在该模块的协议面内。
- **§4.51 / §4.223（影子 git）**：本文 §5 的路径限定与 04-51（内容口径）、04-223（容量闸门）**同一方法簇**（`diffStat`）的三次连续收口 —— 04-51 解决「内容没变的别算」、04-223 解决「规模爆炸别拍」、本条解决「只问几个文件就别扫全树」。
- **记忆**：`relay-stability-diagnosis-method`（三步分账法）、`relay-health-probe-and-logs`（探针口径）、`shadow-git-cold-index-cost`（冷索引全量哈希）、`relay-drop-fakeip-dns-root-cause`（DNS 根因）。

## 9. 手机端中继故障自动切换与首屏连接恢复（2026-10-26）

### 9.1 用户诉求与判据

用户问「手机 pwa 如果 vps 的中继挂了，pwa 就卡在 logo 页进不去了？该怎么设计」。确认现象：**完全卡死在 Logo 页**（品牌大标 + loading 文字，无任何其它信息），且**仅 VPS 中继挂掉、局域网中继仍可用**。

**判据结论：功能设计遗漏**（非纯 bug）—— 连接生命周期只规划了「单 socket + 同址退避」，候选地址列表只喂 UI 选择器、从不进连接层，首屏只有成功门没有失败态。三者叠加的结果就是：VPS 挂掉时浏览器在指数退避里无限循环，而 UI 既没有任何失败出口、也没有可切换的目标，于是「永久 BrandHero」。

方案经用户裁决取「**并行探测 + 分层加载**」，并明确**否决本地缓存兜底**（理由见 §6 第 6 条）。

### 9.2 探测层（`mobile/src/rpc/client.ts`）

- **地址校验/规范化 `normalizeRelayUrl`** —— `http→ws` / `https→wss`，其它 scheme 一律非法（浏览器 `new WebSocket` 会同步抛）；https 页面拒绝 `ws:`（混合内容提前判死，绝不把坏地址喂给 `new WebSocket`）；**保留 query**（桌面 `relayLeg` 靠它区分链路，清掉会连错端点）；只清 hash；根路径的尾斜杠归一（其余路径原样，尾斜杠有语义）。
- **候选排序 `orderRelayCandidates`** —— 校验 / 归一化去重 / 活跃地址恒第一；非法与混合内容候选被丢弃，绝不进入 `new WebSocket`；`max` 只用于探测调度、不截断活跃地址。
- **可达性探测 `probeRelayReachability`** —— 走**无凭据 raw WebSocket**（`role=client&id=hostId`），**绝不发 auth / token / 任何 RPC 帧**；open 后稳定 `RELAY_PROBE_STABILITY_MS`（150ms）才判 reachable（避开「relay open 后立刻 4004」）；close code 分类出 `host-offline` / `capacity` / `timeout` / `protocol` / `unreachable` / `invalid`；超时 / `AbortSignal` / 构造抛全部收口，**所有路径都清 timer + 关 socket** —— 探测连接在 relay 侧只是短暂 client，不能留着占名额（relay 单 host 8 client）。
- **时序常数（单一真源）** —— `RELAY_PROBE_TIMEOUT_MS=6500` / `RELAY_PROBE_STABILITY_MS=150` / `RELAY_ATTEMPT_DEADLINE_MS=12000` / `RELAY_RECOVERY_DEADLINE_MS=8000` / `RELAY_RECONNECT_GRACE_MS=3500` / `RELAY_PROBE_ALIVE_MS=6000` / `RELAY_HEAD_START_MS=400` / `RELAY_MANUAL_HEAD_START_MS=1500` / `RELAY_MAX_PROBES=2` / `RELAY_ROUND_BACKOFF_MS=[1s,2s,4s,8s,16s,30s]`。

### 9.3 监督器与状态纪律（`mobile/src/store/remoteStore.ts`）

`RelayFailover` 是 store 层**唯一决策者**：纯内存、无 React、无 socket，所有副作用经 `RelayFailoverDeps` 注入，故状态机可在单测里用 fake deps 精确驱动（不 mock 全局、不需要真 WebSocket）。内部相位 `idle / head-start / probing / connecting / grace / recovering / stopped` 只用于诊断与测试，UI 只读 `connRecovery` 三态。

- **冷启动** —— 先让当前腿真连接 `RELAY_HEAD_START_MS`（400ms；手动选定的腿 1.5s），未 ready 才并行探测**非活跃**候选、**最多 2 条**；胜者才让唯一 `RpcClient` 去认证。
- **已连接后掉线** —— 先给 `RELAY_RECONNECT_GRACE_MS`（3.5s）自愈宽限，覆盖 client 自身 1s / 2s 两次同址重试；宽限到点才探测换腿。**成功后粘住，不因旧腿恢复而横跳**。
- **两个预算彻底解耦** —— `RELAY_RECOVERY_DEADLINE_MS`（8s）**只负责出恢复卡、不杀在途连接**（契约 214 实测合法握手可达 5.3s）；`RELAY_ATTEMPT_DEADLINE_MS`（12s）才是单地址网络预算。
- **多轮轮转补探** —— `tried` 集合跨轮累积，第 3 / 4 条候选不会被永久截断；一轮耗尽按 `RELAY_ROUND_BACKOFF_MS` 退避重开（环境恢复能自动连上）。
- **隐藏页不发起新尝试** —— 后台不探测；`visibilitychange` 回前台由 `start('resume')` 起跑。
- **世代号纪律** —— 每个回调捕获 `attemptGen` / `probeGen`，迟到回调直接 return；ready / stop / retry / manualSwitch 必须清对应 timer；探测走 `AbortController`。
- **端点所有权** —— 持久化 `relayUrl` 只表示「用户偏好 / 上次成功」；**自动尝试绝不写 store**，只有 ready 后的 `commitRelaySuccess` 才提交（把胜者写回偏好并并入候选首位）；手动 `switchRelay` 是**唯一「立即落库」入口**；新增字段全部纯内存，persist 仍是 10 键。
- **`applyRelayAttempt(url, cause, force)`** —— `force` 的判据不是「client 忙不忙」，而是「这次尝试还有没有预算 / 是不是用户主动重试」：首连与探测胜者 `force=false`（同址且 client 在 connecting / authenticating / ready 时早退，避免重复 connect 打掉健康在途连接）；`retryNow` / grace 到点 / 12s 到点 / 退避轮重开 `force=true`（同址也走 `configure + forceReconnect`，否则「重试」只剩 UI 动作）。`ready` 是唯一例外 —— 健康连接绝不由自动路径打掉。

### 9.4 首屏分层与恢复卡（`ConnectionRecoveryCard.tsx` / `HomePage.tsx` / `App.tsx`）

同文件收口三件套（契约 202：不新增 `HomeConnectState.tsx` / `connRecovery.ts`）：

| 组件 | 承载面 | 判定 |
| :--- | :--- | :--- |
| `ConnectionRecoveryCard` | 纯 props 表现层（connect / sync 两变体） | 不读 store、不发 RPC，动作由调用方注入 |
| `HomeConnectState` | 首页 `!sessionsLoaded` 分支 | ① ready + 未加载 + 锚点已过 8s → sync 卡；② 未 ready + 监督器判 failed → connect 卡；③ 其它 → 等待态 |
| `ConnectRecoveryOverlay` | `session` / `archive` / `race` 深链冷启动 | App 级 `createPortal` 到 body；`home` / `pair` 不渲染 |

- **恢复卡三条出口** —— 「重试 / 切换服务器 / 重新配对」；出现时 Header / Tab / 底栏仍可用（卡片不是整页锁死）。
- **`sessionsLoaded` 门（最关键的不变式）** —— 覆盖层与内联卡在 `sessionsLoaded === true` 时**永不整页出卡**。否则已连上并加载完的会话 / 归档页会在断网 >8s 时被整页盖住（`SessionPage` 只在 `!listLoaded` 才显示等待态，已加载内容本可离线阅读，iOS PWA 又无硬件返回键）。
- **sync 变体是 UI 派生** —— 以 `connReadyAt` 为锚点等 `SYNC_STALL_DEADLINE_MS`（8s），只影响渲染、不写 store 相位。
- **回前台刷新加 ready 守卫（`HomePage.tsx`）** —— 未 ready 时整轮 `refreshAll` 只会在黑洞里耗满超时，还可能把正在认证的连接打掉（桌面未认证业务帧累计 4001 后关连接）。
- **视觉纪律** —— 卡片是内嵌滚动容器（`overflowY: auto`），按契约 357 挂 `scroll-quiet`（触屏无 hover，吃全局 12% 墨色滑块会常驻显形）；`maxHeight: min(60vh, 320px)` 不撑破首页 `justify-center` 滚动容器。

### 9.5 公共件收口与文案

- `getRelayCandidates` 唯一真源迁到 `rpc/client`（契约 202），`ServerSelectSheet` 只做纯 re-export，行为与迁移前逐字一致；探测与排序复用同一份实现。
- 新增 12 个恢复文案键（`connWaitingDesktop` / `connSyncingSessions` / `connRecoveryTitle` / `connRecoveryHintUnreachable` / `connRecoveryHintHostOffline` / `connRecoveryHintCapacity` / `connRecoverySwitch` / `connRecoveryNoCandidates` / `connRecoveryRepair` / `connSyncFailedTitle` / `connSyncFailedHint` / `connSyncRetry`），中 / 英 / `types.ts` 三处齐备（契约 206）。

### 9.6 验证

- **单测** —— 新增 4 文件 **93 例全绿**：`mobile/src/rpc/client.relayFailover.test.ts`（URL 校验 / 候选排序 / 无凭据探测 / 稳定判定 / close code 分类）、`mobile/src/store/remoteStore.relayFailover.test.ts`（冷启动 Head Start、grace 换腿、8s 出卡不杀连接、12s 预算、force 重试、轮转补探、隐藏页不起跑、ready 后提交）、`mobile/src/components/ConnectionRecoveryCard.test.tsx`、`mobile/src/pages/HomePage.relayFailover.test.tsx`。
- **回归锚点** —— 既有 14 文件 67 例全绿。
- **静态** —— `npm run typecheck:mobile` exit 0；`verify:artifacts` / `hooks-guard` / `check-reuse` / `arch-budget` 通过（HomePage 503 < baseline 504、remoteStore 390 / 400）。
- **未跑全量**（契约 417）。
- **待用户实测** —— ① 桌面开局域网中继、手机活跃地址为 VPS 时停 VPS，杀 PWA 后台后从图标冷启动应 ≤8s 自动进首页、全程不点连接胶囊；② VPS + 局域网全停时冷启动应 8–10s 出恢复卡，Header / Tab / 底栏仍可用；③ 已连接后杀当前腿应约 3.5s 后自动切到另一条可用链路，旧腿恢复后不自动切回；④ 锁屏 1 分钟回前台、通知深链冷启动、英文 / 小屏 / 横屏卡片裁切各验证一次。

### 9.7 自动换腿的失败确认判据与切换提示（2026-10-26 / 2026-10-27 收口）

用户真机反馈「wifi 内网连接没断，却把我切到 vps」。核对当日移动端日志：回前台 `start(resume)` 后**约 0.3s** 就出现 `probe-win`（局域网腿 → VPS 腿），而桌面侧同窗口只有一次 WebSocket 1006 瞬断 —— **Wi-Fi 未断 ≠ 该 socket 未断**，一次瞬断也不等于「当前线路持续不可用」。

- **判据（功能设计遗漏收口）**：原设计只有「探测到备用可达即换腿」，缺「当前腿确认失败」这一环，单次状态事件即可抢跑。收口为三段：
  1. **挂起**：探测到可达的备用线路只进 `pendingWinner`，绝不打断可能在途成功的当前腿；
  2. **确认失败**：已 `ready` 的腿掉线 → 先给 `RELAY_RECONNECT_GRACE_MS`（3.5s）自愈宽限；连接中的腿 → 保留 `RELAY_ATTEMPT_DEADLINE_MS`（12s）恢复预算；**单次 `reconnecting` / `disconnected` 不构成失败**；
  3. **兑现**：当前腿在窗口内恢复 `ready` → 胜者作废、零换腿零提示；窗口耗尽仍未就绪 → 才换腿。
- **换腿后独立判定**：切到新腿时复位「当前腿已失败」标志，新腿同样要走一遍自己的 3.5s / 12s 窗口，避免一次瞬断连续跳线。
- **切换提示**：自动换腿真正兑现时给 5s 浮动提示（`relayAutoSwitching`，中 / 英 / `types.ts` 三处齐备）；手动切换仍由 `switchRelay` 自己的 toast 负责，两条路径互不重复。
- **不变项**：自动尝试仍不写 store、只在 `ready` 后提交偏好；8s 仍只出恢复卡不杀在途连接；隐藏页仍不探测；成功后仍粘住不横跳。
- **提交与验证**：代码见 `44fbc9bc`（`mobile/src/store/remoteStore.ts` + `mobile/src/store/remoteStore.relayFailover.test.ts`）；i18n 键随共享词典文件并入 `65041298`。定向 6 文件 **118 例全绿**（`remoteStore.relayFailover` 31 / `client.relayFailover` 45 / `client.pingFailover` 18 / `ConnectionRecoveryCard` 11 / `HomePage.relayFailover` 9 / `ServerSelectSheet` 4）；新增判据用例在旧实现上**实际打红**（单次瞬断即换腿等 5 处）；`npm run typecheck:mobile` 通过；按契约 417 **未跑全量**。
- **待用户真机实测**：① 两条链路都在时反复锁屏 / 回前台，应稳定留在当前腿、**不弹切换提示**；② 只停桌面端局域网接入（保持 Wi-Fi），应在恢复窗口耗尽后才切到备用并出现 5s 提示；③ 当前腿恢复后**不自动切回**。

## 10. 出站分级背压与远程指纹去重（2026-12-06，功能设计遗漏收口，契约 780 · 详见 §4.376）

- **判据**：此前只有画面帧有高水位（`SCREENCAST_WS_HIGH_WATER_BYTES = 256 KiB`），普通文本帧 `sendRaw()` 完全没有上界 —— 慢连接叠加合法大正文（子代理转录整体替换帧）可无界排队，把控制面 RPC 与审批一起拖死。
- **两级水位（`src/main/remote/relayLeg.ts`）**：`RAW_EVENT_HIGH_WATER_BYTES = 4 MiB` / `RAW_CRITICAL_HIGH_WATER_BYTES = 32 MiB`。4–32 MiB 之间**只丢弃可被下一帧覆盖的无状态推送**（`EPHEMERAL_SHEDDABLE_METHODS` 白名单当前仅 `device.metrics`；且必须是 relay 直发帧、无 `id` 的非 RPC 帧）；`terminal.data`、`session.taskProgress`、`session.turnEnded`、`session.invalidate`、RPC 应答与 relay 控制帧一律照常发送 —— **追加型流丢一帧就是永久缺字**，而 `device.metrics` 下一拍自然覆盖。≥32 MiB 直接 `terminate()` 触发断线重连，由既有 `session.sync` 全量对账恢复。告警 5s 节流，`sendRaw` 返回布尔供上层判定。
- **远程指纹（`src/main/remote/taskProgressCoalescer.ts`）**：`entrySignature` 的整条 `JSON.stringify` 换成 `entryFingerprint` —— 双 32 位滚动哈希 + 各字段长度，覆盖 `toolCallId` / `ts` / `streaming` / `ok` / `locations` / `diff` / `patch` / `additions` / `deletions` 等全部远端投影字段，**零大串序列化分配、零长正文驻留**（200 张卡不再各存一份全量转录文本）。`pushTaskProgress` / `pushInvalidate` 返回 `false` 时不写 `sentByCard`、保留 pending 待下次重试；`noteActivityInvalidate` 先推进 `activityLastPushAt` 再重试，消除持续失败时的 0ms 定时器自旋。
- **验证**：`src/main/remote/relayLeg.test.ts`（中水位只丢 `device.metrics`、`terminal.data` / `session.taskProgress` / RPC 照发、≥32 MiB terminate、`RpcRequest` / 非 `OPEN` / 发送抛错出口）、`src/main/remote/taskProgressCoalescer.test.ts`（单字段指纹变化、推送失败保留 pending 后重试一次、invalidate 退避）、`remoteService.taskProgress` / `relayPayloadLimit` 等定向 7 文件全绿；按契约 417 未跑全量。

**行为口诀**：**「背压只许丢可被下一帧覆盖的东西 —— 追加型流丢一帧就是永久缺字」**。

> [← 返回总览](../index.md)
