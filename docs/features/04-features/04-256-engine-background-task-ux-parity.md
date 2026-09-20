# 04-256 · 引擎后台任务表达统一：标题取值 · 派发态识别 · 双端对齐

> 用户起于一句观察：「cc引擎这些后台任务就是执行的脚本？有必要显示出来小字吗？其他引擎为何少有这个提示文案」，
> 随后追加两条硬要求：「**派发时的状态也要识别**」「**手机端需要和桌面功能对齐**」。
> 本文是该轮设计（经 6 轮对抗评审）与实施的收口记录。

## 一、问题事实（逐条代码核实）

1. **公告是"桌面渲染层合成物"，不是会话事实**：`chatStore.ts` 的 `background.status` 分支合成定型文案并落盘；
   主进程只镜像计数（`SessionManager`），remote 旁路原先**没有** `background.status` 分支 → 手机端拿不到任何后台态，
   只看到桌面落盘的系统消息文本。
2. **手机 locale 独立于桌面**（`mobile/src/i18n/index.ts`，`cs_mobile_locale` + navigator）→ 桌面用中文合成的公告，
   在英文手机上原样显示中文。
3. **CC 的公告标题取了命令原文**：`toolSubject()` 对 execute 类工具取 `input.command`，而 CLI 的 Bash 自带人写
   `description`（本机实测 43/43 次后台 Bash 均带）→ 会话流里出现整条 `npx vitest … | sed … | grep … | head -12`。
4. **只有 CC 没接全仓的展示标签清洗**：`@shared/shellCommand` 的 `shellCommandTitle`（剥 shell 包装 + `cd <cwd>` 前缀）
   已被 codex / kimi / omp / KAP / dsh 接入，claude 是唯一漏项。
5. **后台 Bash 卡"派发即完成"**：launch 的 tool_result 走通用收卡被标 `completed`，卡面无任何后台标记 ——
   与"同步命令跑完了"长得一模一样；而同一引擎的后台 **Agent** 卡有 `background` 标记 + 进度行 + 保持 in_progress。
6. **各引擎表达参差**：KAP / omp / opencode 的后台派发已有 `receipt`「派发回执」；kimi ACP、omp 的 bash job、
   antigravity 的异步委派三处**无任何标记**（antigravity 还因此把任务书文本标成「结果」）。
7. **派发失败会假报喜**：`isError` 回滚分支发 `terminated` → 渲染层播报「后台任务已完成」，而命令压根没跑起来。

## 二、设计（定稿要点）

### 1. 标题取值规范
```
公告标题 = 引擎人写标签（description / title / 回执 description）
         ?? shellCommandTitle(命令, {cwd}) 的首行 + 截 60 字
         ?? 工具名
```
- 公告标题与**卡面标题刻意分离**：卡面仍是命令展示标签（`tool.upsert.title` = 显示标签，全引擎一致）。
- 回退路径不得含换行、不得含 ANSI 转义；`toolSubject` 不动（工具卡视觉零影响）。

### 2. 派发态识别（判据二分，不得混用）
| 通道 | 有真终态事件？ | 该打 | 卡头 | 卡终态 |
|---|---|---|---|---|
| claude 后台 Bash（`task_notification`）、claude 后台 Agent、KAP、codex 子线程 | ✅ | `background: true`（text 是回执时并打 `receipt`） | `in background` | 保持 in_progress → 引擎事件收卡 |
| kimi ACP、omp bash job / 单发 task、opencode task、antigravity 异步委派 | ❌ | 只打 `receipt: true` | `dispatched` | 派发即终态（诚实表达） |

**严禁给无终态事件的通道打 `background`** —— 卡会永远转圈（omp 有"台账挂 1 整夜"实证）。

### 3. 公告去噪
- 同轮多条在 **1.2s 窗口**内合并为一条（最多列 3 个任务名 + 计数）；窗口计时器与 `persistTimers` 同处清理清单
  （`deleteSession` 摘除 + `beforeunload` 先兑现），防 ghost 消息文件复活与关窗丢公告。
- 文案入 i18n（桌面 `domains/shell.ts`），规则抽到 `@shared/bgNotice`（选键 + 填参，三处共用）。

### 4. 公告语言对齐（notice 结构化）
`UnifiedMessage` 的 system 变体增可选 `notice: { type:'bgDone'; names: string[]; count: number }`；
合成时**同时写** `text`（旧端/旧记录回退）与 `notice`；两端渲染**优先 notice 按本机 locale 重渲染**。
白名单投影是这条链路的命门：`settingsProjection.toRemoteMessages` 的 system 分支必须透传 `notice`，
否则手机端静默退回桌面语言文本（等于没做）。

### 5. 双端对齐清单（D1.1–D1.6）
| # | 桌面 | 手机端 |
|---|---|---|
| 1 | `Sidebar` 会话行「后台运行中」徽标 | `StatusBadge` 可选 `bg` 参（`digest.bg`） |
| 2 | 门槛 `status ∉ {running,starting,awaiting,error}` 且非 dispatching | 同门槛；优先级 `raceAwaiting/error > bg > interrupted` |
| 3 | `Composer` 占位「后台任务运行中（可继续输入）」 | `SessionPage` 占位链（`runtime.bg`） |
| 4 | — | 后连可见：`session.digests` 随行返回 `bg`（缓存命中/未命中**两条路径统一 overlay**）+ `background.status` 到达时 `markUpdated` |
| 5 | 公告跟随桌面语言 | 公告按**手机本地 locale** 渲染（notice 结构化） |
| 6 | 卡级 `content.background` 无视觉（仅生命周期门控） | **卡头微标签**（本轮新增，两端同构） |

> 已知结构差异：桌面侧栏状态位是"同槽互斥"（bg 盖过未读），手机端未读点是**独立槽位** →
> 裁定**并存不压制**（两者可同时为真），写入契约避免日后被当成不一致。

## 三、实施落点

| 区域 | 文件 | 要点 |
|---|---|---|
| 引擎 | `claude/ClaudeAdapter.ts` | `backgroundTaskTitle`；登记点后移 + 条件收窄；`handleTaskNotification` 无条件清标题 + **补 else 分支收后台 Bash 卡**（含 tombstone 乱序保护）；派发回执发不带 status 的 `{background, receipt}`；isError 回滚改 `reset`；卡面标题接 `shellCommandTitle` |
| 引擎 | `kimi/KimiAdapter.ts` / `omp/OmpAdapter.ts` / `antigravity/AntigravityAdapter.ts` | ACP 回执折进**同帧** content（不建幽灵卡）；omp bash job 复用 task 落点补 receipt；agy 开卡补 receipt |
| 渲染 | `store/chatStore.ts` | 1.2s 合并窗口（按 sessionId 键控）+ 三处不丢 + 文案入 i18n |
| 契约 | `shared/types.ts` / `shared/remote.ts` / `shared/bgNotice.ts` | `notice` 结构化、`SessionRuntimeView.bg`、`SessionDigest.bg`、`RemoteMessage.tool_call.{background,receipt}` |
| 主进程 | `SessionManager` / `remoteService` / `rpcHandler` / `settingsProjection` | 计数访问器；`background.status` → runtime + `markUpdated`；digests overlay；notice / 标记透传 |
| 手机 | `StatusBadge` / `SessionCard` / `SessionPage` / `MessageBubble` / i18n 三件 | 徽标（可选参、门槛照抄）、占位、公告本地语言 |

## 四、验证

- 定点单测：`ClaudeAdapter.test.ts`（新增 5 例：派发态/乱序/标题/回退/不泄漏）、`chatStore.bgNoticeName.test.ts`（8 例：合并/无名/超 3 名/删会话/英文）、`remoteService.background.test.ts`（5 例）、`MessageItem.bgNotice.test.tsx`（5 例）、`SessionCard.bgBadge.test.tsx`（9 例）、`MessageBubble.noticeLocale.test.tsx`（3 例）、`TurnParts.shellBg.test.tsx`（3 例）。
- 双端类型检查：`typecheck:node` / `typecheck:web` / mobile `tsc` 三配置零错误。
- 生产验收（需真机）：CC 会话起 3 条 `run_in_background` 长命令 → 会话流只出现 **1 条**合并公告、标题为人话、
  卡头显 `in background` 且直到 `task_notification` 才收卡；kimi ACP / omp 会话全程无「已完成」字样；
  手机端在桌面窗口开/关两态下均能看到徽标与占位。

## 五、明确不做

后台任务面板；新增引擎事件类型；改动 `bgAlive`/`pendingCont` 与 `reset`/`timeout` 语义；给降级通道伪造完成事件；
手机端自造桌面没有的形态（顶部胶囊）；非后台类公告（Goal / 任务完成）的结构化（另案）。
