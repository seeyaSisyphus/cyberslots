# 4.152 跨端 RPC null 语义保真契约与移动端回退快照缺损容错防御降级

## 背景与痛点

在多端（桌面客户端 + 移动端 PWA / 手机浏览器）协同开发体系中，提问级回退（Undo to prompt，[§4.19](04-19-undo-to-prompt.md)）是一项关键的破坏性变更撤销与上下文重置能力。用户在手机端使用由其他引擎切换/派生出的会话（例如从 Kimi 切换至 OMP，调用 `session.forkToEngine` 产生全新 `sessionId`）时，长按某条提问点击「回退到此处」打开回退确认抽屉（`UndoSheet`）瞬间，页面立即白屏并抛出未捕获异常：

```
[error] [mobile:ui.error] component crash boundary hit {message: "Cannot read properties of undefined (reading 'length')", stack: ...}
```

触发全局错误边界（ErrorBoundary）阻断渲染，导致用户无法查看变更文件清单，更无法执行确认回退。同时，此前提问回退链路中原提问所包含的图片附件在回填时容易丢失（服务端返回桌面绝对路径手机端无法读取，且移动端未接入图片草稿接单回填），破坏了提问回退后「文字与图片草稿 100% 忠实还原」的核心心智。

## 根因分析（功能设计遗漏与协议契约判据）

经日志回放、全保真 fixture 模拟与端到端链路排查，定位到根本缺陷在于跨端协议层的兜底篡改与移动端数据容错防御缺失的双重盲区，属于典型的**功能设计遗漏补齐与协议收口**：

1. **RPC 协议层 null 语义被强制篡改**：
   在 JSON-RPC 规范及前后端远程通信设计中，`null` 具备明确且合法的语义（例如 `session.undoPreview` 在目标会话无影子快照时返回 `null` 表示“此提问无快照”）。但主进程远程派发层（`src/main/remote/remoteService.ts` 的 `handleClientRpc`）在构造响应时误用了空值合并操作符：
   ```ts
   // 历史错误写法：
   this.respond(connId, id, result ?? {});
   ```
   由于 `null ?? {}` 表达式求值结果为 `{}`，导致所有合法返回 `null` 的 RPC 接口其响应帧中的 `result` 全被强制篡改为了空对象 `{}`。
2. **派生会话无影子快照是客观常态**：
   影子 Git 的逐提问快照（ChangeTracker `marks`）按会话 ID 隔离记账，用户切引擎派生会话（`forkToEngine`）或定时任务/纯聊天注入的提问天然没有本会话的历史 mark 快照。此时服务端调用 `changeTracker.undoPreview` 必然返回 `null`。
3. **移动端非快照/未知载荷防御缺失**：
   移动端 `UndoSheet.tsx` 原逻辑仅做了 `if (preview === null)` 与 `else files.map(...)` 的简单二分判断。当收到被篡改的真值 `{}` 时，因 `preview !== null` 直接穿透进入文件列表渲染分支，读取 `preview.files.length` 即刻触发 `TypeError: Cannot read properties of undefined (reading 'length')`，导致整个 React 组件树彻底崩溃崩溃。
4. **回退提问图片附件链路断裂**：
   桌面端服务端 `session.undo` 原本仅返回 `attachments?: string[]`（包含桌面物理磁盘路径如 `D:/.../image.png`）。在移动端沙盒环境下，手机前端既无法读取桌面路径，也没有挂载接收附件图片并回填至 `draftImages` 的逻辑，导致回退后的提问仅保留了正文，配图直接丢失。

## 架构设计与实现细节

### 1. 跨端 RPC null 语义保真契约（`src/main/remote/remoteService.ts`）

服务端在 `handleClientRpc` 方法中修正响应封装逻辑，严格将 `null` 视为合法有效响应原样下发，仅对 `undefined`（无返回值的 void RPC 方法）补充 `{}` 占位，确保符合 JSON-RPC 响应帧规范同时绝不破坏数据语义：

```ts
// src/main/remote/remoteService.ts
const result = await this.rpc.handle(method, params, ctx);
// null 是合法结果（如 session.undoPreview 无快照时返回 null），必须原样下发；
// 仅 undefined（void 方法）补空对象，保证响应帧始终带 result 字段。
// 历史 bug：result ?? {} 把 null 改成 {}，手机端 UndoSheet 读 preview.files.length 直接崩到错误边界。
this.respond(connId, id, result === undefined ? {} : result);
```

### 2. 移动端 UndoSheet 容错防御与优雅降级（`mobile/src/components/UndoSheet.tsx`）

移动端确认回退抽屉对入参 `preview` 进行严格的结构校验与安全解构：

```ts
// mobile/src/components/UndoSheet.tsx
// 畸形 preview 防御：旧版桌面会把 null 结果改写成 {} 下发（remoteService result ?? {}），
// preview 为真值但 files 缺失时按「无快照」分支渲染，绝不能让整页崩到错误边界。
const files = preview != null && Array.isArray(preview.files) ? preview.files : undefined;
const unattributed = preview != null && typeof preview.unattributed === 'number' ? preview.unattributed : 0;
```

在视图渲染分支中：
- `preview === undefined`：展示加载中态（`BrandSpinner` + `undoPreviewLoading`）；
- `preview === null || files === undefined`：优雅展示「未找到此提问的代码快照，回退将仅移除消息记录并将提问文本放回输入框」（`undoConfirmNoSnapshot`），放行确认回退按钮，绝不崩溃；
- `files.length === 0`：展示「此提问未修改任何工作区文件」及未归属差异提示；
- `files.length > 0`：正常展示受影响的文件清单与变更状态色标。

双向防御后，即使连接未更新的老版本桌面服务端（仍下发 `{}`），移动端也能平稳降级展示无快照提示；而新版桌面下发原汁原味 `null` 时亦完美命中无快照分支。

### 3. 原提问图片附件 Base64 提取与草稿回填（`src/main/remote/rpcHandler.ts` / `mobile/src/pages/SessionPage.tsx`）

- **服务端**：`session.undo` RPC 响应在 `attachments` 磁盘路径之外，新增 `images?: string[]` 字段。主进程自动过滤出图片附件，通过 `inlineImageDataUrl` 将其读取转换为自包含的 Base64 Data URL（`data:image/png;base64,...`）一并随 RPC 下发；
- **移动端**：`SessionPage.tsx` 的 `handleConfirmUndo` 收到 `res` 响应后，在调用 `setInput(res.text)` 回填文本的同时，将 `res.images` 安全转换为 `LocalImage[]` 注入 `useRemoteStore.draftImages[sessionId]`，使输入框立即恢复图片缩略图，实现图文 100% 完整还原。

## 涉及文件与模块

| 文件 | 变更类型 | 核心改动 |
|---|---|---|
| `src/main/remote/remoteService.ts` | 核心修复 | `result ?? {}` 改为 `result === undefined ? {} : result`，保持 `null` 结果原样下发 |
| `mobile/src/components/UndoSheet.tsx` | 防御加固 | 提取 `files` 前校验 `Array.isArray`，非数组/空快照安全回退至无快照提示，阻断整树崩溃 |
| `src/main/remote/remoteService.multiRelay.test.ts` | 回归测试 | 新增 RPC `result === null` 保真测试用例，断言下发数据帧 `frame.rpc.result === null` |
| `mobile/src/components/UndoSheet.test.tsx` | 回归测试 | 新增畸形 preview（`{}` 与缺失 files 数组）容错测试，断言不崩溃且正确渲染无快照提示 |
| `AGENTS.md` | 规范沉淀 | 沉淀第 75 条契约：跨端 RPC 结果 null 语义保真与移动端数据容错契约（强制） |

## 验证与测试

1. **服务端 RPC null 保真单测**：
   - 运行 `npx vitest run src/main/remote/remoteService.multiRelay.test.ts`，测试断言 `handleClientRpc` 处理返回 `null` 的方法时，客户端收到的数据帧明确包含 `result: null` 而非 `{}`，全量通过。
2. **移动端组件容错单测**：
   - 运行 `npx vitest run mobile/src/components/UndoSheet.test.tsx`，覆盖正常文件列表展示、标准 `null` 无快照、畸形 `{}` 载荷以及 `files: 'invalid'` 非法结构，全量通过且无任何控制台报错。
3. **端到端回放探针**：
   - 运行全保真回放脚本 `probes/_undo-omp-repro.cjs`，模拟在切引擎无快照会话上打开回退抽屉，页面稳定渲染无快照提示、点击「确认回退」正常完成消息截断与文本回填，`CRASHED: false`。
4. **全工程质量校验**：
   - `npm run typecheck`（Node 与 Web 双配置 + 211 个 hooks 守卫）零错误通过；
   - `mobile` 独立 `npx tsc --noEmit -p tsconfig.json` 零错误通过；
   - 全项目 179 套测试套件、1555 项单测全部 PASS。

> [← 返回总览](../index.md)
