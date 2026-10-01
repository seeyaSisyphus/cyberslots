# 4.308 手机端长文字数限制移除与草稿持久化「整条跳过」口径（发送链路去业务闸 · 仅留传输层护栏 · 超长草稿绝不裁剪 · 超时纳入文本体积 · 契约 308）

## 1. 业务背景与用户诉求

用户提请「移动端长文输入有最大字数限制？去掉」，并在说明存在两处上限后确认口径为「**两个都去掉**」，随后进一步明确：**「手机端超长输出不限制，超长的不存 localstorage 就好了」**。

排查确认移动端长文输入路径上确实存在两道**产品级**字数上限，且两者的失败形态都不可见：

1. **发送链路 200k 字符业务闸** —— 服务端远程 RPC 的 `str()` 助手把 `session.send` / `session.goalSet` / `session.enqueue` / `session.steerQueued` 四个方法的入参文本统一卡在 `200_000` 字符，超限抛 `-32602 invalid_params: text too long`；而手机端 `doSend` 的 catch 只识别 `attachment` 关键字，用户看到的是笼统的「发送失败，请重试」—— 正文被整条拒收且无从得知原因。
2. **草稿持久化 20k 字符静默截断** —— `mobile/src/store/remoteStore.ts` 的 persist `partialize` 对每条草稿执行 `t.slice(0, 20_000)`，只在写 localStorage 时截断、内存里仍是全量。用户侧表现为：编辑长文时一切正常，**重载/杀后台再打开后草稿只剩半截**，且无任何提示。

> 注：输入框本身**从未有 `maxLength`**（全仓 `maxLength` 仅用于 80 字符的命名类输入与 6 位直播口令），用户感知到的「字数限制」即上述两处。

---

## 2. 根因剖析与黄金判据

两处均属**功能设计遗漏**（设计时凭空拍出的业务闸/配额保护，未考虑「用户真会写长文」与「失败必须可见」）：

### 2.1 发送闸：把传输层约束误当产品约束
`200_000` 是一道**没有产品依据**的业务闸。真正的硬约束在传输层：host ⇄ relay 的单帧上限是**解压后 32MiB**（`resources/relay-server/relay.js` 的 `MAX_PAYLOAD` ⇄ `src/main/remote/relayLeg.ts` 的 `maxPayload`，两处同口径并由 `relayPayloadLimit.test.ts` 守着）。越过该硬闸时 ws 直接以 **1009 断开连接** —— 那是比「干净的 `-32602`」恶劣得多的失败形态（用户看到掉线而非报错）。因此正确处置是**去掉业务闸、只保留一道远高于人工输入的传输层护栏**，撞上时给明确报错。

### 2.2 草稿截断：配额保护选错了手段
原口径用「截断内容」保护 localStorage 配额，制造的是**看似完整实则残缺**的草稿 —— 属完整性说谎。正确处置是**只决定存不存，绝不裁剪内容**：超限草稿整条跳过持久化，宁可重载后为空（用户可重新粘贴），也不给半截。

---

## 3. 核心落地细节

### 3.1 发送链路去业务闸，仅留传输层护栏（`src/main/remote/rpcHandler.ts`）
新增导出常量并替换五处调用点：

```ts
export const MAX_SEND_TEXT_CHARS = 8 * 1024 * 1024;
```

- 四个发送类方法：`sessionSend` / `sessionGoalSet` / `sessionEnqueue` / `sessionSteerQueued`，由 `str(params.text, 'text', 200_000)` 改为 `MAX_SEND_TEXT_CHARS`；
- `cronSave` 的 `prompt` 同属用户撰写文本，一并换用同常量；
- **取值口径（关键）**：本值计的是 JS `length`（UTF-16 码元），而帧上限计的是**字节** —— 全中文按 3 字节/码元算，8M 字符 ≈ **24MiB**（非 8MB），加附件 ≤5MB 仍在 32MiB 内且留有余量。病态情形（大量控制字符被 JSON 转义成 `\uXXXX`，可达 6 字节/码元）只可能来自异常客户端，此时 1009 断连可接受。

**有意保留（非遗漏）**：`race.create` 的 prompt 上限提取为具名常量 `RACE_PROMPT_MAX_CHARS = 50_000`（值不变）—— 赛马 prompt 会扇出到最多 6 个角色会话（racerA/B/C + judge/builder/auditor），8M × 6 的引擎上下文与落盘放大不可接受，且赛马发令面板不属用户所说的「长文输入」场景。

### 3.2 队列回传投影同口径（`src/main/remote/remoteService.ts`）
`handleQueueConsumed` 把队列项文本回传手机端时，旧口径 `it.text.slice(0, 200_000)` 会把**已收下的长消息截成半截回显**。改用同一常量兜底，达成「**凡被接收的就一定完整回传**」——投影层不再对已通过入参闸的文本砍第二刀。

### 3.3 草稿持久化「整条跳过，绝不裁剪」（`mobile/src/store/remoteStore.ts`）
新增常量并改写 persist `partialize`：

```ts
const DRAFT_PERSIST_MAX_CHARS = 200_000;
// ...
drafts: Object.fromEntries(
  Object.entries(s.drafts)
    .filter(([, t]) => t.trim() && t.length <= DRAFT_PERSIST_MAX_CHARS)
    .slice(-10),
),
```

- 由「`.map(([sid, t]) => [sid, t.slice(0, 20_000)])` 截断」改为「`.filter(...)` 整条跳过」；
- **内存草稿不受影响**：超限草稿在本次会话内仍可正常编辑与发送，只是不落持久化；
- 「只留最近 10 个会话」的既有裁剪口径保持不变。

### 3.4 超时纳入文本体积（`mobile/src/services/images.ts`，M1 修复）
放开字数限制后暴露的**回归**：`sendTimeoutMs` 原先只按**附件**字节缩放，纯文本发送固定 15s 基线。一条 100 万字符的中文正文 ≈3MB UTF-8，在 1Mbps 上需 ≈24s > 15s → 慢链路下**确定性超时** → 气泡被撤 → 本机队列兜底 → 对账补发时又整帧重传，形成循环。修复为**文本与附件一并计入**：

```ts
export function sendTimeoutMs(
  attachments: { dataBase64: string }[] | undefined,
  baseMs = 15_000,
  text?: string,
): number {
  const attBytes = attachments?.reduce((n, a) => n + a.dataBase64.length, 0) ?? 0;
  const attTerm = Math.ceil(attBytes / 1_000_000) * 8_000;      // 既有步进口径，未改动
  const textBytes = text ? text.length * 3 : 0;                  // UTF-8 最坏 3 字节/码元
  const textTerm = Math.floor(textBytes / 125_000) * 1_000;      // 按 1Mbps 线性计入
  return Math.min(120_000, baseMs + attTerm + textTerm);
}
```

- 文本走**线性**（而非附件的整档 `ceil`）是刻意的：整档口径下任何非空文本都会 +8s，会把 `client.ts` 注释里「响应丢失时手机端更快降级本机队列」的既有意图打散；线性口径下短消息取整为 0，日常消息超时**逐字不变**；
- 6 个调用点全部传入文本：`SessionPage` 的 doSend / sendGoal / enqueue 委托 / 本机队列补发，`SideChatOverlay` 的迷你 doSend，`remoteStore` 的 fireRace（`session.steerQueued` 两处本就固定 120s 覆盖，未改）。

### 3.5 超长拒收的可见报错（`mobile/src/pages/SessionPage.tsx`）
`doSend` 的 catch 新增 `text too long` 分支 toast（原先落到笼统的「发送失败，请重试」），撞到传输层护栏时如实报出原因。

### 3.6 文档口径同步（`docs/远程控制实施规格.md`）
`session.send` 专条的「`<=200_000 字符`」口径更新为「无产品级字数上限，仅传输层护栏」；顺带更正同文件三处陈旧的「单帧 8MB」（relay 早已放宽至 32MiB）。

---

## 4. 研发与架构规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀第 308 条强制契约：

> **远程发送类文本无产品级字数上限与草稿持久化不裁剪契约（强制）**：手机端发送类文本（`session.send` / `goalSet` / `enqueue` / `steerQueued` / `cron.save` 的 prompt）**严禁**设置产品级字数闸；只允许保留一道远高于人工输入的**传输层护栏**（`MAX_SEND_TEXT_CHARS`），其取值必须按「UTF-16 码元 ×3 字节」折算后严格低于 relay ⇄ host 的单帧硬闸（32MiB 解压后，两处同口径由 `relayPayloadLimit.test.ts` 守），撞上时给明确 RPC 报错而非静默拒收；队列/消息投影回传文本必须用同一常量兜底（凡被接收的就一定完整回传，严禁二次砍刀）。手机端草稿持久化（`remoteStore` 的 persist `partialize`）对超长草稿**只决定存不存、绝不裁剪内容**：超限整条跳过持久化（内存仍是全量），严禁 `slice(0, N)` 制造看似完整实则残缺的草稿。发送类 RPC 的超时（`sendTimeoutMs`）必须把**文本体积**与附件一并计入，严禁只按附件缩放（否则长文在慢链路下确定性超时并陷入「超时→兜底队列→整帧重传」循环）。

---

## 5. 自动化验证与代码质量

1. **新增/扩展单元测试**：
   - `src/main/remote/rpcHandler.sendTextLimit.test.ts`（新建，4 例）：20 万字符正文放行且逐字落账；100 万字符放行；护栏按**字节对字节**折算后严格低于 32MiB 单帧硬闸；空文本（且无附件）仍被拒 —— 去掉的是字数上限，不是非空校验；
   - `mobile/src/store/remoteStore.drafts.test.ts`（+1 例）：恰好等于上限的草稿原样持久化；超限草稿**整条不在持久化集合内**且内存草稿仍是全量（断言绝不出现「半截」形态）；
   - `mobile/src/services/images.test.ts`（+4 例）：`sendTimeoutMs` 短文本不额外加时、附件与长文叠加、极端体量撞 120s 顶、不传文本时与旧口径逐字一致（向后兼容）。
2. **可失败性反例自检（契约 203）**：将代码改回旧口径（`200_000` / `t.slice(0, 20_000)`）后，对应用例确实转红（`invalid_params: text too long` / 收到半截残稿），还原后全绿。
3. **回归验证**：`npx vitest run src/main/remote mobile/src/store mobile/src/services mobile/src/pages/SessionPage.expand.test.tsx mobile/src/components/SideChatOverlay` → **58 文件通过 / 1 跳过；413 例通过 / 2 跳过**；三个新增/扩展套件 15/15 全绿。
4. **静态类型**：`npm run typecheck`（Node + Web + Mobile 三配置 + hooks-guard / check-reuse / ui-guard）零错误通过。
5. **对抗式审核**：经 `impl-reviewer` 两轮审核，首轮揪出「超时不随文本缩放」主要回归（上文 §3.4）并修复，第二轮结论为**可交付（阻断 0 / 主要 0）**。

### 已知残留（次要，未修）
上行耗时**本身** >120s 的文本（≈437 万字符中文，链路更差时阈值同比下降）撞顶后仍会确定性超时 → 进本机队列补发；而补发周期（退避 ≤120s + 重传 >105s）会越过服务端 nonce 去重 TTL（`SEND_DEDUPE_TTL_MS = 120s`），且同链路下 `getMessages` 对账（固定 30s）也超时 → 对账恒失败 → 每 3~5 分钟重复落账一条。该带在放开字数上限之前**不可达**，止损靠用户手动删队列项；收口方案（在补发分支对「文本估算撞顶且对账从未成功」的项不发送、留待对账成功）已写入 `images.ts` 注释备查。此外草稿整条跳过时**无用户可见信号**（不额外加 toast），亦为已知取舍。
