# 4.262 中继链路与代理软件共存：域名解析绕行与直连规则兜底（2026-09-25）

> 面向对象：本机跑代理软件（FlClash / Clash Verge / mihomo 内核等）的使用者，以及后续接手远程控制链路的 agent。
> 本文回答一个问题：**「为什么我开着代理，中继就随机掉线？」**，以及**怎么配才不会**。

## 1. 业务背景与用户诉求

用户报障：「是我 WiFi 网络不好吗？还是受电脑 fclash 影响，都连局域网了延迟还特别不稳定，有时候就跟断联了似的」。

排查后发现两件事混在一起：

1. **桌面↔手机的中继链路确实在整夜断**（2026-09-24 22:00 ~ 次日 00:19，日志里 97 次握手超时，全部卡满 10 秒后断开）；
2. 而**主机侧并不慢**（`device.ping` 处理 p50=0ms / max=1ms），局域网链路也健康（走 LAN 的 RPC p50=1ms / p90=16ms）。

也就是说：**不是网络差，是代理软件把中继的域名解析掐死了。**

## 2. 根因剖析

### 2.1 症状形态

主进程日志（`%APPDATA%/CyberSlots/logs/main-*.jsonl`，scope=`remote`）里的固定形态：

```
warn relay connection error  {"leg":"r0","message":"Client network socket disconnected before secure TLS connection was established"}
info relay closed            {"leg":"r0","code":1006,"livedMs":10005,"replaced":false}
info reconnect scheduled     {"leg":"r0","attempt":57,"delayMs":32169}
```

`livedMs ≈ 10000` 是关键特征 —— 正好卡满 `src/main/remote/relayLeg.ts:116` 的 `handshakeTimeout: 10_000`。

### 2.2 因果链（三步，缺一不可）

```
① 代理软件开 fake-ip DNS（enhanced-mode: fake-ip）
      ↓  中继域名 <RELAY_IP>.sslip.io 在客户端就被换成 198.18.x.x 假地址
② 连接经 TUN 交给代理内核，内核要替这条 DIRECT 出站解析真实 IP
      ↓  中继是 GCP 的**非 CN** IP，命中 fallback-filter.geoip-code: CN 的反面
③ 内核必须等 fallback DoH（dns.google / cloudflare-dns.com）返回才敢用结果
      ↓  实测这两个 fallback 经该链路**单次要 5.3 秒**
      撞死 relayLeg.ts 的 10 秒握手超时 → 「TLS 建立前 socket 就断了」
```

**为什么这个错误难以归因**：应用侧能看到的只有一句 TLS 措辞，看不出半点 DNS 的影子。这次排查花了几小时，就是因为错误信息与真因相隔三层。

### 2.3 两个放大因素

- **`fake-ip-ttl: 1`**：映射 1 秒过期，每次重连都要重新问一遍内核，等于每次都重新掷骰子；
- **`sniffer.enable: false`**（实测本机配置）：没有域名嗅探 —— 这意味着**连接走真实 IP 时 `DOMAIN` 规则不会命中**，只有 `IP-CIDR` 能兜住。这一点决定了修复必须包含 IP 规则，光有域名规则不够。

## 3. 修复方案：两处齐备，缺一不可

判据是**让中继链路全程不需要 DNS**，同时**保证连接落到 DIRECT**。

### 3.1 第一处：域名静态解析（让解析瞬时完成）

在 **Windows hosts 文件**（`C:\Windows\System32\drivers\etc\hosts`）加静态映射：

```
<RELAY_IP>  <RELAY_IP>.sslip.io
<RELAY_IP_ALT>   <RELAY_IP_ALT>.sslip.io
```

**为什么选 hosts 而不是代理软件的配置**（三条实证）：

1. **优先级最高**：实测 `dns.lookup('某内网域名')` 返回 hosts 里的 `127.0.0.1` —— hosts **优先于 DNS**，正是中继客户端（Node `ws`）的解析路径；
2. **不受 TUN 影响**：hosts 在 DNS 之前生效，代理内核根本拿不到这次解析请求；
3. **不受订阅更新影响**：改代理软件的 profile 文件会被订阅更新整份覆盖，hosts 不会。

**写 hosts 的两个格式要求**：保留 **BOM + CRLF**（本机文件原本如此），否则可能引起其它工具解析异常。

### 3.2 第二处：直连规则兜底（让连接落到 DIRECT）

在代理软件里加**全局规则**（对每个订阅/配置都生效）：

```
GEOIP,lan,DIRECT,no-resolve
DOMAIN-SUFFIX,sslip.io,DIRECT
IP-CIDR,<RELAY_IP>/32,DIRECT,no-resolve
IP-CIDR,<RELAY_IP_ALT>/32,DIRECT,no-resolve
```

四条各有分工：

| 规则 | 作用 |
|---|---|
| `GEOIP,lan` | 同 WiFi 走局域网腿（`wss://192.168.x.x:9190`）时不被代理吞掉 |
| `DOMAIN-SUFFIX,sslip.io` | 域名还活着时直接命中（换 IP 换服务器都不用改） |
| `IP-CIDR,<RELAY_IP>/32` | **关键兜底** —— 没有 sniffer 时，连接只有 IP、域名规则不命中，靠这条 |
| 第二条 `IP-CIDR` | 备用中继节点 |

**排序要求**：这些规则必须排在 `MATCH`（兜底代理）**之前**。FlClash 的实现是「本配置规则在前、全局规则在后」，全局规则的 `order` 用字典序小的值（如 `Zr`~`Zu`）即可排到既有规则之前。

## 4. FlClash 特定落地（本机实测）

> 不同代理软件的配置面不同，以下为 FlClash 0.8.98 的实测结论。

### 4.1 机场订阅**不能改文件**

FlClash 里那个机场订阅（label `V`，来源 `<订阅服务商>/clashx/...`）**是订阅不是本地文件** —— `profiles/<id>.yaml` 只是下载物，每次订阅更新都会整份重写。改它必被覆盖。

正确着力点是 FlClash 自己的持久层：

| 层 | 位置 | 特性 |
|---|---|---|
| **全局规则** | `database.sqlite` 的 `rules` 表 + `profile_rule_mapping` 里 `profile_id=NULL` 的映射 | 源码 `lib/database/rules.dart` 的 `queryAddedRules` 的 WHERE 含 `profileId.isNull()` → **对每个配置生效**（V 与自建配置同时受益），订阅更新碰不到 |
| **域名静态解析** | 见 §3.1，走 Windows hosts | 不受订阅更新影响 |

### 4.2 写入规则的两个坑（踩过）

1. **动作字段用枚举名，不是 mihomo 的横线写法**：drift 的 `textEnum<RuleAction>()` 存的是 Dart 枚举名 —— `DOMAIN_SUFFIX` / `IP_CIDR` / `GEOIP`，**不是** `DOMAIN-SUFFIX` / `IP-CIDR`。数据库里两种写法并存（横线那种是订阅自带的 `custom` 场景规则，标准模式下不读），写错会让 FlClash 读库崩溃。
2. **大整数精度**：`rules.id` 是 18 位雪花号。用 Node 的 `node:sqlite` 读写时必须 `CAST(id AS TEXT)` 或 `setReadBigInts(true)`，否则直接抛 `ERR_OUT_OF_RANGE`；同理**不要**用 `JSON.parse → stringify` 处理 `shared_preferences.json`（里面有 18 位的 `currentProfileId`，往返会变成 `...660`，FlClash 下次启动就找不到当前配置）。

### 4.3 生效时机

**不需要重启 FlClash**。源码 `lib/providers/actions/setup.dart:473` 显示 `_setupConfig` 每次都 `await ref.read(setupStateProvider(id).future)` **重新查库**，所以**切配置或重启内核即生效**。

### 4.4 不要走「退出 FlClash → 改文件 → 重启」这条路

两个硬阻塞（本机实测）：

1. **本机 `claude` 进程连着 `127.0.0.1:7890`** 且 `NO_PROXY` 未设置 —— 退出 FlClash 会让正在执行排查的 agent 自己断线；
2. **`minimizeOnExit: true`**（`lib/providers/actions/system.dart:109`）关窗只隐藏不退出，且 `savePreferences` 会写整个 config（含内存里的 `patchClashConfig`）—— 运行中改 `shared_preferences.json` 会被它写回覆盖。

> ⚠️ 若确实需要让 FlClash 退出，**必须走它自己的退出**（托盘右键 → 退出）。TUN 在 Up 时强杀内核会让整机网络黑洞（SYN 超时而非拒绝，表现为「网络全卡死」），本机 2026-09-25 已实测踩过并导致用户硬复位。

## 5. 其它代理软件的等价配置

| 软件 | 域名静态解析 | 直连规则 |
|---|---|---|
| **Windows 任意代理** | Windows hosts 文件（通用，推荐） | — |
| **Clash for Windows** | 配置里加 `hosts:` 段 + `dns.use-hosts: true` | `rules` 段头部加上述四条；注意 CFW 订阅若开自动更新会覆盖，需关自动更新或用 Parsers 预处理 |
| **Clash Verge / mihomo 内核** | profile 加 `hosts:` 段（**顶层键**，不受 `overrideDns` 影响）+ `dns.fake-ip-filter` 加 `+.sslip.io` 作为第二道保险 | 同上 |
| **v2rayN / sing-box** | 走 Windows hosts（通用） | 各自的直连规则（`direct` outbound + domain/ip 规则） |

**通用原则**：域名静态解析走**操作系统 hosts** 是最省事的 —— 不受任何代理软件的配置格式、订阅更新、覆写开关影响。

## 6. 验证方法

### 6.1 解析是否瞬时（第一指标）

```bash
node -e "const d=require('dns');(async()=>{for(let i=0;i<5;i++){const t=Date.now();const r=await d.promises.lookup('<RELAY_IP>.sslip.io');console.log(r,(Date.now()-t)+'ms');}})()"
```

期望：**0~9ms**，且返回**真实 IP**（`<RELAY_IP>`），不是 `198.18.x.x`。

### 6.2 中继是否直连

```powershell
Get-NetTCPConnection -RemotePort 443 -State Established | Where-Object { $_.RemoteAddress -eq '<RELAY_IP>' }
```

期望：CyberSlots 主进程持有该连接（说明走了 DIRECT，没被丢进代理）。

### 6.3 运行时规则是否就位

```bash
node -e "const fs=require('fs');const p=process.env.APPDATA+'/com.follow/clash/config.yaml';const L=fs.readFileSync(p,'utf8').split('\n');const i=L.findIndex(l=>/^rules:/.test(l));for(let j=i+1;j<L.length&&/^\s+- /.test(L[j]);j++)console.log(L[j].trim());" | head -8
```

期望：前几条是中继直连规则，且**排在 `MATCH` 之前**。

### 6.4 链路稳定性（回归指标）

```bash
# 看今日中继事件；正常应无 relay connection error
cd "$APPDATA/CyberSlots/logs" && grep '"scope":"remote' main-$(date +%F).jsonl | grep -E "relay connection error|relay closed" | tail -10
```

## 7. 改动文件清单

**本机运行时配置（不在仓库内）**：

- `C:\Windows\System32\drivers\etc\hosts` —— 加 2 条中继静态映射（备份：`~/.flclash-relay-guard/hosts.bak-*`）
- `%APPDATA%\com.follow\clash\database.sqlite` —— 全局规则加 4 条（备份：`com.follow/clash/_patch-backup-*/`）

**仓库内**：

- `docs/features/04-features/04-262-relay-proxy-coexistence-dns-bypass.md`（本文）
- `docs/features/04-features/04-53-mobile-pwa-remote-control.md`（§38 索引节）
- `AGENTS.md`（契约 214）
- `docs/features/00-changelog.md` / `docs/features/index.md`（同日条目）

**代码侧配套（2026-09-25 同一轮，完整收口见 §4.265）**：

- `src/main/remote/relayLeg.ts` —— `RECONNECT_MAX_MS` 30s → 8s（中继是手机端唯一入口，抖动要几秒内自愈）；`REPLACED_BACKOFF_MS=30s` 刻意保留（被顶替/密钥错走固定慢档，快重试只会更吵）
- `src/main/remote/relayDnsDiagnostic.ts`（新建）—— 连接失败时探一次域名解析，命中 fake-ip 段就产出可行动说明顶进 `lastError`，让设置页能把「环境问题」和「配置问题」分开
- ~~`mobile/src/rpc/relaySelection.ts`（新建）—— 手机端候选地址健康台账 + 自动轮换~~ → **已按用户裁决删除**（「就按用户手动选的端点」，不做自动选路）；端点只认用户在服务器选择里手动选定的那一个

## 8. 明确不做与已知边界

1. **不改代理软件的 DNS 配置**：`fake-ip-filter` 那条路（在 profile 里加 `+.sslip.io`）需要打开「覆写DNS」开关才生效，而打开覆写会用整份 `patchClashConfig.dns` 替换订阅 DNS —— 为修一个域名冒换坏整个 DNS 的风险，不划算。hosts 更靠前也更彻底。
2. **不覆盖 IPv6 的 fake-ip 段**：中继解析实际走 IPv4（运行时配置 `ipv6: false`），不写没验证过的判定。
3. **不改引擎侧那两条 WS 链路**：`DshServerHost` / `KimiKapAdapter` 的退避本来就是 10s 上限，本次未把解析体检接过去。
4. **`worktree.pendingSummary` 单次 2.4~3.8s 未加缓存**：它是放大器不是起因（见 §4.261 三步分账法），风暴堵住后调用频次自然落回个位数。
5. **手机所在网络到节点的实际连通性无法在桌面侧验证**：本机探针只能证明桌面侧解析与路由正确，手机端链路属真机体验，**待用户实测**。

## 9. 与其它模块的关系

- **§4.53 §18（多归中继）**：本文的候选地址列表来自该模块下发的 `relays`；**手机端只做手动切换**（用户在服务器选择里选定），自动轮换曾实现但已按用户裁决删除，见 §4.265 §6。
- **§4.265（中继链路稳定性收口与观测体系）**：本文讲环境侧修法（hosts + 直连规则），§4.265 讲应用侧配套（退避曲线、解析体检的四重覆盖守卫、刷新风暴收敛、慢调用成因日志、`device.report`、健康探针）。
- **§4.205（局域网中继看门狗）**：`GEOIP,lan` 规则保证局域网腿不被代理吞掉，与该模块配合。
- **`relay-stability-diagnosis-method`（记忆）**：本文的排查方法论 —— 主机 ms / 连接内 RPC 次数 / 中继协议级 pong 三步分账，用于区分「主机慢」「刷新风暴」「链路慢」。
- **`clash-hardkill-blackholes-network`（记忆）**：§4.4 那条禁令的完整实证。

> [← 返回总览](../index.md)
