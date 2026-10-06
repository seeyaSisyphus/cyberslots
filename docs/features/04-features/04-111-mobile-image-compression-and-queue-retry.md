# 4.111 手机端多图发送全链路高可用 · 选图 Canvas 重采样压缩 · 动态超时扩容 · 本机队列 5s 自动重派防卡死

## 1. 概述与背景

用户在手机端（PWA `mobile/`）发送带多张图片的消息时反馈「手机端发送消息里如果有三张图片，发送失败概率非常高，基本很少成功」。经全链路排查，确认为**移动端多图网络传输与队列调度设计的结构性遗漏**（网络带宽为放大器）：

1. **白名单格式图片完全不压缩（体积膨胀 3~10 倍）**：此前设计中，系统仅对 HEIC 等非常规格式走 canvas 转码，而白名单内的 JPEG/PNG 图片直接通过 FileReader 读取原图并打包成 Base64。现代手机原图单张体积通常在 2MB~6MB，3 张图片内联 Base64 后 payload 轻易飙升至 6MB~15MB，在弱网或普通 VPS 中继带宽（如 1~3Mbps 上行）下传输极易受阻。
2. **发送 RPC 超时固定为 15s（大载荷确定性超时）**：`session.send` 客户端此前硬编码固定 15s 超时。然而 5MB 载荷在 3Mbps 有效带宽下仅单向传输就需要 ~14s，加上中继转发与桌面落盘，3 张图片必然触发 15s 超时报错。
3. **超时兜底队列派发缺少空闲轮询驱动（硬性卡死漏洞）**：消息因网络超时进入本机兜底队列后（携带 `retryNonce`），代码中唯一的派发触发点依赖会话 `busy` 状态由 `true -> false` 的跳变。然而当桌面中继丢帧或会话处于 idle 空闲态时，`busy` 状态永不翻转，前台对账也仅拉取历史而不派发队列，导致**兜底消息永久卡死在本机队列中不再重发**。
4. **选图体积闸口按压缩前估算导致误拒或漏拒**：选图阶段以 `file.size * 1.4` 粗暴估算，对大图进行误杀拦截；而在异步 FileReader 阶段未就绪时又存在估算为 0 的漏检风险。

本模块通过「选图前端 Canvas 降采样压缩 + 动态载荷超时扩容 + 本机队列 5s 周期指数退避自动重派」三位一体改造，彻底解决移动端多图发送失败与队列卡死问题。

---

## 2. 详细设计与实现

### ① 选图前端 Canvas 重采样压缩与真实体积复核（`services/images.ts`）

- **全格式静态图重采样**：
  - 针对 JPEG / PNG / HEIC 等所有静态图片，统一通过 `<canvas>` 进行重采样缩放，限制最大边长 `IMAGE_MAX_SIDE = 2048px`，导出为 `image/jpeg`（质量 `IMAGE_JPEG_QUALITY = 0.9`）；
  - 单张照片体积从 2MB~6MB 压缩至通常 $\le 1\text{MB}$，Base64 payload 缩减 3~10 倍；
  - PNG 透明图层在转 JPEG 前预填充纯白底色（`ctx.fillStyle = '#fff'`），彻底消除透明背景转码变黑的视觉瑕疵；
  - GIF / WebP 等可能包含多帧动画的格式通过 `PASSTHROUGH_MIME` 保持原样读取，避免破坏动图；
- **两道体积精确闸口**：
  - 第一道（选图）：仅对保留原样的 GIF/WebP 按原始体积估算拦截；压缩类图片不按压缩前体积误拒；
  - 第二道（产出）：Base64 真实生成后按整批预算复核，超限时**先静默降档**（2048/q90 → 2048/q75 → 1568/q80），仍超则**保留草稿**并由发送前判据阻止发送（2026-10-05 收口：原实现「撤下该图」会让用户选完的图凭空消失，额度真源改到 `@shared/mobileImagePolicy`，详见 [04-68](04-68-mobile-image-attachments.md)）。

### ② 发送 RPC 动态超时扩容阶梯（`services/images.ts` / `rpc/client.ts`）

- **载荷感知超时计算（`sendTimeoutMs`）**：
  - 弃用固定 15s 超时，基于实际 Base64 载荷体积动态缩放：
    $$\text{timeout} = \min(120\text{s},\, \text{baseMs} + \lceil \text{bytes} / 10^6 \rceil \times 8\text{s})$$
  - 保守按 1Mbps 有效上行带宽估算，为每 1MB 附件增加 8s 传输余量；3 张压缩后的图片（~2MB）超时扩容至 31s~39s；
  - 上限严格锁定在 120s，与桌面端 `deviceId|sessionId|nonce` 去重台账的 120s TTL 精确对齐；
  - `session.send`（直发）与 `session.enqueue`（入队）全量接入该动态超时阶梯。

### ③ 本机队列 5s 扫描与指数退避自动重派（`SessionPage.tsx`）

- **5s 定时扫描器（`LOCAL_QUEUE_TICK_MS = 5000`）**：
  - `useEffect` 挂载 5s 周期定时器，检测本机队列队首项（`head.synced === false`）；
  - 当连接就绪（`connState === 'ready'`）且会话非 busy（`!busyNowRef.current`）时，自动触发队首补发，彻底消除因会话 idle 导致兜底消息永久停滞的缺陷；
- **指数退避重试与防刷屏机制**：
  - 记录各队首项重试状态 `localRetryRef`，失败按 $5\text{s} \to 10\text{s} \to 20\text{s} \to \dots \to 120\text{s}$ 指数退避；
  - 失败提示（Toast）仅在第 1 轮重试时展示一次，后续轮次静默重试，防止网络波动时频繁弹窗打扰；
- **幂等补发与防闭包过期**：
  - 补发时严格复用原 `retryNonce`，桌面端 120s 内幂等识别去重，杜绝重复入库投递；
  - 发送前仍并发 3 轮 `refetch()` 对账，若历史已落盘则静默销单出队；
  - 针对确定性永久失败（`code: 4003` 会话已关闭 / `code: -32602` 附件非法），自动终止重试并将正文与图片回填至输入框止损；
  - 定时器闭包内通过 `dispatchRef.current` 动态获取最新的 `dispatchLocalQueued` 与组件状态，杜绝闭包陈旧导致的派发失效。

---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/services/images.ts` | 新增/抽离 | 选图 Canvas 2048px 重采样压缩、PNG 白底填充、动态超时 `sendTimeoutMs` 计算、实际 Base64 产出体积复核 |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 发送与入队接入 `sendTimeoutMs`；新增 5s 本机队列自动重派扫描器、指数退避、幂等补发与确定性失败回填输入框 |
| `mobile/src/rpc/client.ts` | 修改 | 支持 RPC 调用自定义动态超时参数 |
| `mobile/src/pages/SessionPage.retry.test.tsx` | 新增 | 超时兜底自动补发回归测试（断言超时进队 -> 5s tick 自动重派 -> 同 nonce 复用 -> 清除队列） |
| `AGENTS.md` | 补充 | 沉淀第 22 条「移动端图片发送压缩与动态超时及队列自动补发保障」强制规则 |

---

## 4. 验证与测试

- **单元与回归测试**：
  - 新增 `mobile/src/pages/SessionPage.retry.test.tsx`：模拟 `session.send` 首次超时（`-32000`）-> 自动落入本机兜底队列 -> 触发 5s 定时扫描 -> 携带相同 `retryNonce` 自动补发 -> 成功后队列移除，单测全部 PASS；
  - 移动端全量 18 个测试套件（72 个用例）全部通过（`npx vitest run mobile/`）。
- **类型检查与生产构建**：
  - `mobile/` 独立生产构建（`cd mobile && npm run build`）通过，315 模块打包 0 错误；
  - 全项目双配置类型检查（`npm run typecheck`）零错误通过。

> [← 返回总览](../index.md)
