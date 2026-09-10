# 4.54 手机端会话级工作区调整 + 远程信任闭环

> 2026-08-25 追加：手机端（mobile/ PWA）补齐两条与桌面同口径的会话级能力，桌面已有但手机端原本要回桌面操作的「功能设计遗漏」。**① 会话中途调整工作区**——桌面 `SessionWorkspaceDialog`（§4.1）能力迁手机：增删目录 / 切换 active cwd / 绑定工作区实体；走新增 RPC `session.workspaceUpdate`（委托桌面 `SessionManager.sessionWorkspaceUpdate` 唯一入口，桌面侧含信任门 / 集合指纹自动绑定 / 引擎热重启）。**② 远程信任闭环**——新建会话（`session.create`）和会话中途调整（`session.workspaceUpdate`）走未信任目录时，不再要回桌面打开一次；手机端就地弹「信任并创建 / 信任并更新」确认 → 新增 RPC `trust.confirm` 写本程序记录并传播引擎原生状态 → 原参数自动重试。两条路径都把远程控制从「桌面附属」补到「独立可用」。

## 背景：哪些场景原本要回桌面

桌面 `SessionWorkspaceDialog`（§4.1 会话级工作区）和 `TrustDialog`（§4.10 工作流信任门）共同组成「对话中途跨项目调整 + 授权新目录」两条用户路径。手机端历史规划只覆盖：

- 新建对话（§4.2）：引擎 / 项目 / 工作区三类已有列表 + `fs.browse` 浏览桌面任意文件夹
- 会话列表 + 详情 + 发送附件 / fork / 审批 / 通知

未规划的两类操作：

- **会话中途增删目录 / 切换 active cwd** —— 详情页头部没有「工作区」入口，只能回桌面 ⋯ → 工作区；属「会话级动作只按『桌面拥有』规划」的功能设计遗漏（与 §4.50 重命名同源）
- **信任未授权目录** —— 桌面端弹 `TrustDialog`（带「只信任本次 / 一直信任」），手机端只能 `toast('请先在桌面端打开一次该项目')` 让用户切设备；属「信任门只按桌面规划、手机端按错误回退规划」的功能设计遗漏

本轮把这两条路径都迁到手机端，独立闭环。

## 桌面新增两个 RPC

`src/main/remote/rpcHandler.ts` 路由表 + 实现（方法入口已注册到现有 `disposeCase` switch）：

```ts
case 'session.workspaceUpdate': return this.sessionWorkspaceUpdate(params);
case 'trust.confirm':           return this.trustConfirm(params);
```

### `session.workspaceUpdate { sessionId, members?, activeCwd?, workspaceId? }`

委托 `SessionManager.sessionWorkspaceUpdate`（桌面唯一入口，含信任门 / 集合指纹自动绑定 / 引擎热重启），完整继承桌面语义：

- `members`：会话级目录集合（全量集合，桌面按集合指纹自动绑定已有 WorkspaceInfo 或新建）
- `activeCwd`：工作目录，相对路径基准（成员内选一）
- `workspaceId`：同集合命中多工作区实体时带这个消歧
- busy 预检：`starting/running/awaiting` 或正在 dispatch 时抛 4009「busy」（与桌面 `SessionWorkspaceDialog` 同口径，桌面侧再查一道冗余把关）
- 入参校验：members 必须是数组、最多 32 项、每项 ≤1024 字符；activeCwd / workspaceId 长度上限同上

返回 `RemoteSessionWorkspaceUpdateResult`（`src/shared/remote.ts`）：

```ts
interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;                    // 走白名单投影，含新 workspaceRoots / workspaceId
  ambiguous?: RemoteWorkspaceEntry[];       // 同集合命中多工作区实体：让用户选一个带 workspaceId 重试
  untrusted?: { engine: EngineId; cwd: string };  // 新根未过信任门：确认后走 trust.confirm 再重试
}
```

错误映射：

- `UntrustedWorkspaceError` → 原样透传为 `untrusted` 字段（不是 RPC 错误，手机端按业务分支处理）
- 普通 Error（纯聊天会话 / 至少一个目录等桌面规则） → 转 `-32603`（前 120 字符）
- busy → `4009`

### `trust.confirm { engine, cwd } → { propagated, warning? }`

写本程序信任记录并传播引擎原生状态：

```ts
const r = await trustService.confirm(engineId, cwd);
return { propagated: r.propagated, ...(r.warning ? { warning: r.warning } : {}) };
```

返回体只含 `propagated` 摘要 + 引擎桥接 warning，不暴露引擎原生信任存储路径 / 用户目录等敏感字段（与桌面 `TrustDialog` 写完后页面状态由推送刷新，不需返回体带数据）。`propagated=false` 表示引擎原生层不支持 / 桥接失败（桌面继续生效，本程序侧已记录）。

### 顺带：`session.create` 的 4030 错误体

桌面 `sessionCreate` 原本把 `UntrustedWorkspaceError` 转成普通 RPC 错误（`code/message`），手机端只能看到「请先在桌面端打开一次」之类的提示。本轮把 `data` 透出来：

```ts
if (err instanceof UntrustedWorkspaceError) {
  throw new RemoteError(4030, 'workspace_untrusted', { engine: err.engine, cwd: err.cwd });
}
```

`respondError` 本就透传 `data` 字段（`RemoteError.data`），无需新协议动作。

### `SafeSessionMeta` 白名单扩字段

手机端之前看不到会话级目录集合（`workspaceRoots`），不知道该会话关联几个目录 / 当前是哪个。本轮在 `src/shared/remote.ts` `SafeSessionMeta` Pick 列表加 `workspaceId` + `workspaceRoots`，`src/main/remote/settingsProjection.ts` 投影处同样加这两项：

```ts
// settingsProjection.ts toSafeMeta
workspaceId: m.workspaceId,
workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
```

桌面老版本未带这两个字段时，手机端缺省回退 `[meta.cwd]`（`WorkspaceSheet` 初始化就处理了），行为安全不报错。

## 手机端 `RpcError` 透传 `data`

`mobile/src/rpc/client.ts`：

```ts
export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,    // 新增：桌面 RemoteError.data 透传
  ) {
    super(message);
    this.name = 'RpcError';
  }
}
```

响应解析处：

```ts
const resp = rpc as Envelope['rpc'] extends infer _T ? {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
} : never;
if (resp.error) p.reject(new RpcError(resp.error.code, resp.error.message, resp.error.data));
```

`mobile/src/rpc/protocol.ts` 的 `RpcResponse.error.data?: unknown` 早就在协议类型里，本轮不动。

## 手机端 WorkspaceSheet（详情页工作区调整）

新组件 `mobile/src/components/WorkspaceSheet.tsx` —— 对应桌面 `SessionWorkspaceDialog`（§4.1）的手机弹层：

```
┌────────────────────────────────────────┐
│  工作区                            ✕  │
├────────────────────────────────────────┤
│ 📁 <目录 A>           「工作中」chip  │
│    当前工作目录                          │
│                                        │
│ 📁 <目录 B>          [切换]      [✕]   │
│    /path/to/B                          │
│                                        │
│ ──────────────────────                 │
│ ➕ 浏览电脑文件夹添加…                   │
└────────────────────────────────────────┘
```

交互（与桌面同款逻辑，手机端做收口）：

- **源项目名称还原（worktreeEntries 映射）** —— 隔离会话中根路径实际为 `userData\worktrees\…\cs-MMDD-xxxx` 临时检出；抽屉通过 `meta.worktreeEntries` 映射表将检出路径反向换回**源项目名 + 源仓库物理路径**展示（如 `cyberslots` · `D:\ai-agent\cyberslots`），直通非 git 目录保持原样，消除底层无意义临时分支目录名暴露；桌面端 `SessionWorkspaceDialog` 同步对齐；
- **当前工作目录** —— 与 `meta.cwd` 相等的那项打 chip「工作中」+ 行可点切换（busy 时禁用，根成员 ≤1 时禁移除）；
- **切换** —— 走 `session.workspaceUpdate { activeCwd }`；
- **移除** —— 走 `session.workspaceUpdate { members: roots.filter(r !== root) }`，≤1 个根时按钮禁用；
- **添加** —— 复用 `mobile/src/components/FolderBrowser.tsx`，选中目录 → 走 `session.workspaceUpdate { members: [...roots, dir] }`（已存在时 toast 提示）；

- **busy 状态分级与实时回流**：
  - **状态分级**：对齐桌面端口径，明确区分「引擎启动中，完成后即可调整」（`workspaceBusyStarting`，适用于添加目录后触发的引擎热重启）与「会话进行中，结束后才能调整」（`workspaceBusyWorking`，适用于 AI 推理或等待交互中）；全量接入 i18n 字典，消除硬编码；
  - **实时状态订阅回流**：抽屉由原先只看打开时的静态 `meta.status` 改为直接订阅 `useRemoteStore` 的实时 `session.status`（快照降级兜底）；引擎热重启完成后 busy 提示即时自动消失，按钮恢复可用，无需重新打开抽屉。

`apply(args)` 一份提交函数走完三种返回（`RemoteSessionWorkspaceUpdateResult`）：

```ts
const apply = async (args: UpdateArgs): Promise<void> => {
  pendingRef.current = args;
  const r = await client.call<RemoteSessionWorkspaceUpdateResult>(
    'session.workspaceUpdate',
    { sessionId: meta.id, ...args },
    60_000,
  );
  if (r.ambiguous?.length) { setAmbiguous(r.ambiguous); return; }
  if (r.untrusted)         { setTrustAsk(r.untrusted); return; }
  setRoots(r.meta.workspaceRoots ?? [r.meta.cwd]);
  onChanged(r.meta);     // 详情页用最新 meta 就地刷新
  showToast('工作区已更新');
};
```

- **成功** —— 就地刷新 `roots` + 通过 `onChanged` 让父组件（`SessionPage`）用返回的 `meta` 更新 store；同时 `refreshSessions()` 触发侧栏对账
- **ambiguous** —— 弹层内替换为列表选择器，选中带 `workspaceId` 原样重试（用 `pendingRef.current` 暂存最近动作）
- **untrusted** —— 弹层内替换为信任确认卡（与桌面 `TrustDialog` 类似但更紧凑），确认 → `trust.confirm` → 清 `trustAsk` → 用 `pendingRef.current` 调回 `apply(args)` 再走一遍

`pendingRef` 是关键：用户点完「确认信任」后拿回原动作参数，不丢用户上下文。

## 手机端 HomePage 信任并创建

新建对话流（`HomePage.createSession`）原本的失败回退是 `toast('请先在桌面端打开一次该项目')`——本轮改成弹层内「信任并创建」确认卡：

```tsx
{trustAsk && (
  <div style={{ border: '1px solid var(--warn)', background: 'var(--bg-input)' }}>
    <div>目录尚未受信任</div>
    <div className="font-mono">{trustAsk.cwd}</div>
    <div className="flex gap-2">
      <button onClick={() => setTrustAsk(null)}>取消</button>
      <button onClick={() => void confirmTrustCreate()}>信任并创建</button>
    </div>
  </div>
)}
```

捕获 4030：

```ts
if (err instanceof RpcError) {
  const data = err.data;
  if (err.code === 4030 && data && typeof data === 'object'
      && 'cwd' in data && typeof data.cwd === 'string') {
    const engine = 'engine' in data && typeof data.engine === 'string'
                 ? data.engine : engineId;
    setTrustAsk({ engine, cwd: data.cwd, opts });
  } else if (err.code === 4030) showToast('目录未受信任：请先在桌面端打开一次该项目');
  // …其他错误码
}
```

确认处理：

```ts
const confirmTrustCreate = async (): Promise<void> => {
  if (!trustAsk) return;
  setCreating(true);
  try {
    await client.call('trust.confirm', { engine: trustAsk.engine, cwd: trustAsk.cwd }, 30_000);
    const { opts } = trustAsk;
    setTrustAsk(null);
    await createSession(opts);    // 原参数自动重试
  } catch { showToast('信任确认失败，请重试'); }
  finally { setCreating(false); }
};
```

`opts`（`{ cwd?, workspaceId? }`）由调用方传入并由 `createSession` 缓存在 `trustAsk`，确认后原样重试——支持三种入口：

- 「新建 Chat」 → `opts = {}`（走信任后默认 cwd）
- 「选已有项目」 → `opts = { cwd: project.cwd }`
- 「选已有工作区」 → `opts = { workspaceId: workspace.id }`

打开弹层时清理 `trustAsk`（避免上一次未确认的卡带进新弹层）。

### 与 WorkspaceSheet 信任流的差别

`WorkspaceSheet.confirmTrust` 重试 `apply(args)`（再调 `session.workspaceUpdate`），`HomePage.confirmTrustCreate` 重试 `createSession(opts)`（再调 `session.create`）——同一份 `trust.confirm` 调用，两条不同重试路径。两条都覆盖了「远程走信任门」的全部场景：建会话时未信任 + 调工作区时新根未信任。

## 入口：SessionPage 头部 ⋯ 菜单 → 「🗂 工作区与目录」

`mobile/src/pages/SessionPage.tsx`：

```tsx
<button
  onClick={() => void openWorkspaceSheet()}
  className="w-full rounded-xl px-3 py-2 text-left text-[12.5px]"
  style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
>
  🗂 工作区与目录
</button>
```

仅 work 会话（`chatMode === 'work'`）展示——纯聊天会话没有「多根」概念，留桌面入口即可（与桌面 ⋯ 菜单的「工作区」项隐藏口径一致）。`openWorkspaceSheet()` 先拉一次最新 `SafeSessionMeta` 再开弹层（确保 `workspaceRoots` 投影完整，不是打开后才增量更新）。

弹层挂载：

```tsx
{showWs && wsMeta && (
  <WorkspaceSheet
    meta={wsMeta}
    onClose={() => setShowWs(false)}
    onChanged={(m) => { setWsMeta(m); void refreshSessions(); }}
  />
)}
```

## 验证

- 桌面 `npm run typecheck`（Node + Web 双配置）与 hooks-guard 零错误通过
- 手机端 `npx tsc --noEmit` + `vite build` 打包通过
- 单元测试：`mobile/src/components/WorkspaceSheet.test.tsx`（4/4 PASS，验证源项目映射展示、直通目录原样、starting 与 running 忙碌文案分级、实时状态回流覆盖快照）；桌面端 `SessionWorkspaceDialog` 换回源仓库展示对齐
- 部署提醒：`mobile/dist` 需发布到中继 VPS 才对手机生效

## 与既有模块的关系

- §4.1 会话与侧栏（桌面 `SessionWorkspaceDialog` + `SessionManager.sessionWorkspaceUpdate`）—— 手机端是同一桌面能力的 RPC 镜像入口，本轮补齐源项目名称展示与实时状态感知
- §4.2 新会话页 —— `session.create` 路径复用其未信任错误码，本轮把 4030 的 data 透传走通
- §4.50 手机端会话标题操作菜单 + 重命名 —— 同一类「会话级动作只按桌面规划」功能设计遗漏收口；本轮把「工作区」也迁过来（与重命名同一会话级 ⋯ 菜单）
- §4.10 设置（桌面 `TrustDialog` 工作流信任门）—— 手机端不弹桌面同款双按钮卡，简化为单按钮「信任并创建 / 信任并更新」
- §4.122 会话级 Git Worktree 隔离开发（v2）—— 隔离检出目录通过 `worktreeEntries` 反向还原为用户源仓库名称与路径展示

## 实现

- 桌面：`src/main/remote/rpcHandler.ts`（+`sessionWorkspaceUpdate` / `trustConfirm` / 4030 data 映射）+ `src/shared/remote.ts`（`RemoteSessionWorkspaceUpdateResult` + `SafeSessionMeta` / `SessionSummary` 加 `worktreeEntries` 映射）+ `src/main/remote/settingsProjection.ts`（投影补充 `worktreeEntries`）+ `src/renderer/src/components/workspace/SessionWorkspaceDialog.tsx`（隔离检出源项目还原展示）
- 手机端：`mobile/src/rpc/client.ts`（+`RpcError.data`）+ `mobile/src/components/WorkspaceSheet.tsx`（`worktreeEntries` 源项目映射展示 + `starting`/`running` 忙碌文案分级 + `remoteStore` 实时状态订阅）+ `mobile/src/components/WorkspaceSheet.test.tsx`（4 项单元测试）+ `mobile/src/pages/SessionPage.tsx` + `mobile/src/pages/HomePage.tsx`
- 测试：双端类型检查通过，`WorkspaceSheet.test.tsx` 4/4 PASS，相关全量测试全部通过
> [← 返回总览](../index.md)