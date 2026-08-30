# 04-109 · 手机端不可见会话溯源与通知定位文案精确化

> **模块**：移动端（PWA `mobile/`） / 远程控制 RPC 交互 / 通知中心与会话生命周期  
> **归属**：[04-53 移动端 PWA 远程控制](04-53-mobile-pwa-remote-control.md) · [04-27 应用内通知中心](04-27-notification-center.md) · [04-71 手机端会话卡左滑归档手势](04-71-mobile-swipe-to-archive.md) · [04-104 跨端通知已读同步与系统通知栏对账](04-104-cross-platform-notification-read-sync-and-push-dismiss.md)  
> **日期**：2026-08-29  
> **状态**：已落地（as-built）

---

## 1. 背景与用户诉求

用户在手机端通知中心进行会话导航时反馈：
> 「手机端通知里有该对话的通知，然后把该对话归档了。再去点击通知，提示该对话不可在手机查看。这里能把原因做得更详细具体吗，比如此时的提示应该是该对话已归档？」

在真实多端协作与日常使用场景下：
1. 会话在执行回合产生通知（任务完成、等待审批、执行报错等），通知行携带有 `sessionId`；
2. 用户在手机端（左滑归档）或电脑端（侧栏归档）将该会话**归档**；
3. 用户随后在手机端首页「通知」Tab 点击该历史通知卡片，屏幕弹出的 Toast 提示却是冷冰冰且缺乏行动指引的：
   > `该会话不可在手机查看`
4. 用户困惑：这个会话到底去哪了？是被彻底删除了？还是引擎类型不支持？明明之前还能正常对话；
5. 类似地，如果用户通过历史书签或特定 hash 直达已被归档的会话（`#session/:id`），在 4s 列表同步宽限期超时后，界面直接显示：
   > `会话已删除`
   这也是严重的**状态误报**——归档只是在侧栏与手机端列表隐藏，数据完好保留在桌面端，可在电脑端一键还原，绝非彻底丢弃的「已删除」。

---

## 2. 根因分析与黄金判据

- **根因分析**：
  1. **手机端会话列表白名单硬过滤与信息丢失**：手机端的 `sessions` 列表为保障安全隐私与界面精炼，严格使用 `isRemoteVisible` 过滤（`!m.archived && !m.sidechat && !m.raceId`），因此归档会话、赛马角色会话、分支会话从一开始就不在手机端本地会话列表中；
  2. **桌面端现有 RPC 接口语义过宽**：桌面端此前方法（如 `requireRemoteSession` / `session.getMeta`）对于不可见会话一律按不存在处理并抛出 `4004 session not found`，手机端无法向桌面区分一个 ID 究竟是「真不存在（已删除）」还是「被归档」抑或是「特殊会话类型」；
  3. **手机端通知卡片点击只做了粗暴的本地二值判定**：此前 `NotificationCard` 仅判断 `sessions.some(x => x.id === item.sessionId)`，不在本地列表就统统判定为 `该会话不可在手机查看`；
  4. **会话详情页（SessionPage）缺失态判定粗糙**：4s 宽限期后直接写死「会话已删除」，误导了归档会话的用户。
- **黄金判据**：
  属于**远程控制手机端会话生命周期与通知定位溯源机制的功能设计遗漏收口**。设计会话隐藏与通知系统时，只规划了「普通可见会话点通知跳转」，漏掉了「会话生命周期流转（如归档/删除）后通知点击的细分溯源」与「只泄露存在性/分类但不外发正文的轻量查询协议」，导致用户获得模糊甚至错误的反馈。

---

## 3. 架构与数据流

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户
    participant NotifCard as 手机端通知行 (NotificationCard)
    participant RPC as 桌面 RPC 路由 (rpcHandler.ts)
    participant SessionMgr as 桌面主进程 (SessionManager)

    User->>NotifCard: 点击通知行 (item.sessionId)
    alt 本地 sessions 列表存在该 ID
        NotifCard->>NotifCard: 直接跳转 #session/:id
    else 本地 sessions 列表中不存在
        NotifCard->>RPC: session.locate({ sessionId })
        RPC->>SessionMgr: sessions.list().find(id)
        alt 会话不存在 (未找到记录)
            RPC-->>NotifCard: { found: false }
            NotifCard->>User: Toast "该会话已删除"
        else 会话存在但已归档 (m.archived)
            RPC-->>NotifCard: { found: true, reason: 'archived' }
            NotifCard->>User: Toast "该会话已归档，请在电脑端还原后再查看"
        else 会话存在但属于赛马角色 (m.raceId)
            RPC-->>NotifCard: { found: true, reason: 'race' }
            NotifCard->>User: Toast "赛马角色会话不在手机展示"
        else 会话存在但属于分支会话 (m.sidechat)
            RPC-->>NotifCard: { found: true, reason: 'sidechat' }
            NotifCard->>User: Toast "Sidechat 会话不在手机展示"
        else 会话存在且可见 (本地列表滞后未同步到)
            RPC-->>NotifCard: { found: true } (无 reason)
            NotifCard->>NotifCard: refreshSessions() 对账并直接跳转 #session/:id
        end
    end
```

---

## 4. 落地细节与关键实现

### 4.1 桌面轻量溯源端点 `session.locate`（`src/main/remote/rpcHandler.ts`）
- 挂载在 `RpcHandler` 查询方法组；
- **轻量隐私与安全边界**：只回答「存在性（`found: boolean`）」与「不可见原因类别（`reason?: 'archived' | 'race' | 'sidechat'`）」，**绝不外发会话标题、正文、路径等任何业务内容**（与桌面端轻量权限约束保持同构）；
- 核心实现：
  ```ts
  /** session.locate — 通知点击定位：只回答「该会话在手机上为何不可见」，
   *  不外发标题/正文等任何内容。可见 = { found:true }；不可见带 reason
   * （archived=已归档 / race=赛马角色 / sidechat=分支）；不存在 =
   * { found:false }。requireRemoteSession 对隐藏会话一律按不存在拒绝，
   * 手机端无从区分 —— 这里补一个只泄露存在性与类别的旁路查询，让
   * 「点击前刚被归档」的场景给出准确文案而非笼统的「不可在手机查看」。 */
  private sessionLocate(params: Record<string, unknown>): { found: boolean; reason?: 'archived' | 'race' | 'sidechat' } {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
    const m = this.deps.sessions.list().find((s) => s.id === sessionId);
    if (!m) return { found: false };
    if (isRemoteVisible(m)) return { found: true };
    return { found: true, reason: m.archived ? 'archived' : m.raceId ? 'race' : 'sidechat' };
  }
  ```

### 4.2 手机端线上协议声明（`mobile/src/rpc/protocol.ts`）
```ts
/** session.locate 响应 — 通知点击定位：found=false 会话不存在；
 *  found=true 无 reason = 手机可见（本地列表滞后）；reason = 不可见原因。 */
export interface SessionLocateResult {
  found: boolean;
  reason?: 'archived' | 'race' | 'sidechat';
}
```

### 4.3 手机端通知卡片点击精准原因分流（`mobile/src/components/NotificationCard.tsx`）
- 提取 `locateMessage` 纯函数，支持中/英多语言：
  - `!r.found`：`该会话已删除`（Session deleted）
  - `archived`：`该会话已归档，请在电脑端还原后再查看`（Session archived, restore on desktop to view）
  - `race`：`赛马角色会话不在手机展示`（Race subagent session not visible on mobile）
  - `sidechat`：`Sidechat 会话不在手机展示`（Sidechat session not visible on mobile）
- 点击流程：
  1. 无关联会话：提示 `该通知未关联会话`；
  2. 本地会话列表存在：直接更新 `location.hash` 导航；
  3. 本地列表不存在：调用 `client.call<SessionLocateResult>('session.locate', { sessionId })`；
  4. 若桌面端仍可见（`!r.reason`，本地列表滞后）：自动调用 `refreshSessions()` 对账并直接导航进会话；
  5. 若网络异常或查询失败：优雅降级到原文案 `该会话不可在手机查看`，绝不白屏或崩溃。

### 4.4 手机端会话详情页缺失状态误报消除（`mobile/src/pages/SessionPage.tsx`）
- 在 4s 宽限期超时且会话仍未匹配到时，自动调用 `session.locate` 查询具体原因；
- 记录 `missingNote` 状态：若属于 `archived`，明确渲染 `该会话已归档，请在电脑端还原后查看`；
- 彻底消除此前归档会话在直达时误报为「会话已删除」的误导缺陷。

---

## 5. 研发规范与防缺陷复发

1. **代码注释沉淀**：在 `rpcHandler.ts`、`NotificationCard.tsx` 与 `SessionPage.tsx` 关键逻辑处增加防复发注释，标明桌面隐藏过滤与手机可见性策略的映射关系。
2. **规范沉淀至 `AGENTS.md`**：
   在 `AGENTS.md` 的移动端规范章节追加第 19 条强制规则：
   > 19. **远程隐藏会话定位与通知跳转文案精细化**：手机端可见性白名单（`isRemoteVisible`）过滤的会话（已归档/赛马/分支）在通知跳转与直达页缺失判定时，严禁使用粗暴笼统的「不可在手机查看」或误报「会话已删除」；必须通过 `session.locate` 轻量 RPC 精确查询生命周期类别（`archived`/`race`/`sidechat`），针对已归档明确提示「该会话已归档，请在电脑端还原后再查看」，杜绝把归档误报为删除或不可见。

---

## 6. 验证结果

1. **双端类型检查**：
   - 桌面端：`npm run typecheck:node`（覆盖 `src/main/remote/rpcHandler.ts`）0 错误通过；
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 0 错误通过。
2. **场景实测验证**：
   - 会话归档后点击该会话通知：准确定位并 Toast 提示「该会话已归档，请在电脑端还原后再查看」；
   - 删除会话后点击通知：准确提示「该会话已删除」；
   - 无关联会话通知：准确提示「该通知未关联会话」；
   - 本地列表延迟同步的可见会话：自动对账列表并平滑跳转入会话。

---

> [← 返回功能索引](../index.md) · [模块总表](README.md)
