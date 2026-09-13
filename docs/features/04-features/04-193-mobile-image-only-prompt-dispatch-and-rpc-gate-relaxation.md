# 4.193 移动端纯图片消息发送与服务端 RPC 校验全链路放行（Image-Only Prompt · 多处输入区放宽门禁 · session.send/enqueue/steerQueued 放行 hasAttachments）

## 1. 业务背景与用户诉求

在现代多模态大语言模型（如 Claude 3.5 Sonnet、GPT-4o、Gemini 1.5 Pro 等）的日常使用中，纯图片输入（Image-Only Prompt）是非常高频的核心交互场景。例如：
- 用户截取了一张程序报错弹窗、控制台异常堆栈或界面异常截图，希望直接发送给 AI 进行诊断和分析，无需重复手打描述性文字；
- 用户拍摄或上传了一张设计稿、架构草图、白板手绘或表格照片，希望模型自主提取结构、识别内容并生成实现方案；
- 用户在进行视觉或多图对比推演时，需要先行投递待处理图片。

然而，此前在 CyberSlots 的移动端（PWA / 手机浏览器）中，用户遇到了阻断性的体验问题：
1. **前端发送按钮置灰不可用**：当用户在相册中选择了图片附件后，若未在输入框中手动输入文字，底部的发送按钮始终处于禁用置灰状态（`disabled`）；用户被迫只能在文本框里输入一个无意义的标点符号（如 `.`）或空格才能点亮发送按钮；
2. **长文编辑与副分支同样受限**：长文放大编辑抽屉（`ExpandedInputSheet`）和副会话（`SideChatOverlay`）存在相同的限制，纯图片无法直接触发发送；
3. **服务端 RPC 强行拒绝**：即便前端绕过限制发出请求，主进程的远程 RPC 接口（`session.send` / `session.enqueue` / `session.steerQueued`）在入参校验处依然将 `text` 限制为必须非空（`if (!text.trim()) throw new RemoteError(-32602, 'invalid_params: text')`），直接导致纯图片请求被服务端拦截报错。

---

## 2. 根因剖析与功能设计遗漏

深入分析输入区状态机与主进程远程 RPC 校验链路，确认该问题属于**前端输入可用性判定与服务端 RPC 校验边界的功能设计遗漏**：

### 2.1 前端输入态判定遗漏多模态维度
- 在历史单模态纯文本时期，输入框判定发送按钮可用性的逻辑被简单粗暴地写死为 `disabled={!input.trim()}`；
- 引入图片附件机制后，仅在消息发送的 payload 组装逻辑中包含了附件，但**未将「附件集合非空（`images.length > 0`）」作为独立合法的消息可用性凭据**纳入发送按钮与执行函数的门控判断；
- 这一疏漏同时蔓延在主会话输入框（`SessionPage.tsx`）、长文放大输入框（`ExpandedInputSheet`）与分支对话（`SideChatOverlay.tsx`）三处。

### 2.2 服务端 RPC 参数校验与业务逻辑失配
- 在主进程 `src/main/remote/rpcHandler.ts` 中，`sessionSend`、`sessionEnqueue` 与 `sessionSteerQueued` 方法对客户端参数执行严格校验；
- 校验规则将 `str(params.text, 'text', 200_000)` 提取出的 `text.trim()` 作为唯一放行依据；
- 实际上，多模态交互下「空文本 + 有效图片附件」是标准的请求形态，服务端必须联合查验 `attachments` 列表：当持有有效附件时，文本完全允许为空。

---

## 3. 核心落地细节

针对上述设计遗漏，实施了前端输入态判定与主进程服务端参数校验的全链路放行闭环：

### 3.1 移动端主会话输入区全面放宽（`mobile/src/pages/SessionPage.tsx`）
1. **发送按钮 disabled 门禁重构**：
   - 将此前死板的 `!input.trim()` 升级为综合判定：
     ```tsx
     disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0)}
     style={{
       background: 'var(--accent)',
       opacity: (!tailLoaded || (!input.trim() && !sttActive && images.length === 0)) ? 0.3 : 1,
     }}
     ```
   - 只要首屏已加载完毕，且满足「有文本、或语音录音激活、或已选择图片附件」三者之一，发送按钮即刻恢复完全可点击态；
2. **`send()` 执行函数放行**：
   - 将发送前置拦截守卫更新为：
     ```ts
     if (!tailLoaded || !tailLoadedRef.current || (!text && images.length === 0) || !session || sending || enqueuing) return;
     ```
   - 允许 `text` 为空字符串，只要 `images.length > 0` 且所有图片均已由 Canvas 或 FileReader 处理出有效的 `dataBase64` 载荷，即顺畅进入直发或入队流程；
   - 增加图片处理中保护提示：若存在尚未就绪的图片，提示 `showToast('图片处理中，请稍候')`，防止空载荷投递。

### 3.2 Sidechat 迷你输入框放行纯图片（`mobile/src/components/SideChatOverlay.tsx`）
- 迷你输入框发送按钮同构对齐：
  ```tsx
  disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0)}
  ```
- 发送逻辑支持仅凭图片附件发起副分支提问，让用户可在副分支中专门针对某张图片进行探讨和推演。

### 3.3 长文放大编辑抽屉放行纯图片（`ExpandedInputSheet`）
- `ExpandedInputSheet` 接收 `hasImages: boolean` 参数；
- 内部可用性计算统一收拢为：
  ```ts
  const canSend = Boolean(tailLoaded && (value.trim() || sttActive || hasImages));
  ```
- 保证用户在放大编辑模式下选图后，同样无需额外输入文字即可直接点击发送。

### 3.4 主进程远程 RPC 参数校验全链路放行（`src/main/remote/rpcHandler.ts`）
在 `sessionSend`、`sessionEnqueue` 以及 `sessionSteerQueued` 三处 RPC handler 中，引入联合校验放行逻辑：
```ts
const text = str(params.text, 'text', 200_000);
const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
// 有附件时允许文本为空；仅在无附件且无文本时拒绝
if (!text.trim() && !hasAttachments) throw new RemoteError(-32602, 'invalid_params: text');
```
- 在 `sessionSteerQueued` 中，针对 `synced === true` 的桌面已同步引导项，同样放行无文本引导，彻底打通图片-only 消息的跨端透传；
- 空文本消息携带 `attachments` 经 `ingestAttachments` 落地后，正常投递至后端各引擎（Codex / Claude / OMP / Kimi），成功激活多模态视觉处理管线。

---

## 4. 研发与架构规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 中沉淀第 123 条强制架构契约：
> **跨端纯图片无文字消息发送与全链路放行契约（强制）**：双端主会话、Sidechat 与长文放大输入框（`ExpandedInputSheet`）发送状态机严禁将纯文本非空作为排他性条件，持有图片附件且转写/上传就绪时（`images.length > 0`）必须放行发送按钮；服务端远程 RPC 校验（`session.send` / `session.enqueue` / `session.steerQueued`）必须同时放行 `hasAttachments`，严禁在包含图片附件时因空文本报 `-32602 invalid_params: text` 阻断纯图片 Prompt 投递。

---

## 5. 自动化验证与代码质量

1. **单元测试回归**：
   - 移动端 `mobile/src/pages/SessionPage.expand.test.tsx` 补充覆盖长文编辑框持有图片附件时的发送可用性断言；
   - 移动端全部 97 项单测用例 100% 通过；
2. **静态类型与构建校验**：
   - 桌面端 `npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard 守卫）零错误通过；
   - 移动端 `tsc --noEmit -p mobile/tsconfig.json` 全绿通过。
