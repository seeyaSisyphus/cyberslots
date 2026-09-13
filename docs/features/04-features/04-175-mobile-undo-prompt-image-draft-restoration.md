# 4.175 手机端提问级回退原图附件 Base64 提取与输入框草稿恢复闭环 · 桌面物理路径转 Data URL · 移动端 handleConfirmUndo 图片草稿与聚焦对齐

## 1. 概述与背景

在多端（桌面客户端 + 移动端 PWA / 手机浏览器）协同开发体系中，提问级回退（Undo to prompt，[§4.19](04-19-undo-to-prompt.md)）是一项核心的对话历史截断、影子 Git 文件回滚与重发编辑能力。用户长按某条提问气泡点击「回退到此处」确认后，系统将撤销该提问及后续所有回复，并将该提问的内容放回输入框（Composer），供用户在此基础上调整文字或参数后重新发送。

在桌面端，回退提问时（`SessionManager.undoToMessage` + `chatStore.undoToMessage` → `restorePaths`），不仅能够完整恢复提问正文（包括原位还原文件与选区引用胶囊），还会将提问关联的图片附件通过 `inlineImageDataUrl` 异步读取为 Data URL 填回 `composerDrafts`，使输入框立即恢复真实的图片缩略图，实现图文 100% 忠实还原。

然而在手机端实际使用中，用户明确反馈问题：「手机端回退提问后，原提问里的图片没有带回输入框」。

经端到端排查定位，该问题并非单纯的代码偶发缺陷，而是**跨端架构在提问回退链路中的功能设计遗漏**：
1. **服务端 RPC 下发格式脱节沙盒环境**：主进程远程 RPC 处理层 `session.undo` 原本仅原样返回了 `SessionManager.undoToMessage` 产出的 `attachments?: string[]`，该字段记录的是桌面宿主操作系统的物理文件绝对路径（如 `D:/.../photo.png`）。在移动端浏览器与独立 PWA 沙盒环境中，前端既无权也无法访问宿主操作系统的物理文件路径，即使拿到绝对路径也无法展示；
2. **移动端确认回退丢弃附件草稿**：移动端 `SessionPage.tsx` 的回退确认处理函数 `handleConfirmUndo` 收到 RPC 响应后，仅调用了 `setInput(res.text)` 将提问文字回填到草稿，完全忽略了附件数据，导致带图提问回退后图片彻底蒸发。

本功能属**功能设计遗漏收口与双端体验对齐**：在服务端 `session.undo` 中复用白名单图片提取与大小校验机制，将物理磁盘图片就地转为自包含的 Base64 Data URL 随 `images` 字段下发；跨端协议 `RemoteUndoResult` 补充 `images?: string[]` 字段；移动端 `handleConfirmUndo` 接收 `res.images`，提取 `mime` 与 `dataBase64` 还原为 `LocalImage[]` 灌入当前会话的图片草稿区，并自动聚焦输入框光标至末尾，实现手机端提问回退后图文 100% 完整还原。

---

## 2. 根因分析

此前跨端提问回退链路的设计缺陷具体表现在以下两层：

1. **RPC 层只传物理磁盘路径，忽略移动端沙盒无权读盘的现实**：
   - 桌面端主进程 `undoToMessage` 会将截断提问的消息快照从磁盘备份提取，其原始消息中记录的 `attachments` 是桌面绝对路径数组；
   - 桌面端渲染层运行在同机 Electron 环境下，可通过 IPC `window.cyberslots.attachmentDataUrl(path)` 直接向主进程按需读取图片内容；
   - 但移动端运行在移动设备（如手机 Chrome、Safari 或 WebAPK）上，与桌面端完全跨网络隔离。RPC 处理器 `rpcHandler.ts` 的 `sessionUndo` 未做格式适配，直接返回桌面物理路径，导致移动端拿到不可访问的死路径；
2. **移动端 `handleConfirmUndo` 仅消费 `res.text`，草稿状态机缺少图片对接**：
   - 移动端 `SessionPage.tsx` 此前在确认执行回退后的逻辑如下：
     ```ts
     const res = await client.call<RemoteUndoResult>('session.undo', { sessionId, messageId: undoTarget.msgId }, 30_000);
     if (res.text) {
       setInput(res.text);
       setTimeout(() => {
         const textarea = inputRef.current;
         if (textarea) {
           textarea.focus();
           textarea.setSelectionRange(res.text.length, res.text.length);
         }
       }, 50);
     }
     // 缺失对 res.attachments 或图片的任何处理逻辑
     ```
   - 移动端自身已有完善的按会话纯内存图片草稿字典（`useRemoteStore.draftImages[sessionId]`，见 [§4.68](04-68-mobile-image-attachments.md)）以及 `setImages` 更新通道，但在回退完成时完全漏掉了回填对接，导致图片被直接扔掉。

---

## 3. 核心设计与实现细节

### 3.1 服务端 RPC 图片白名单提取与 Base64 转换（`src/main/remote/rpcHandler.ts`）

在 `sessionUndo` 方法中，执行 `undoToMessage` 成功后，遍历提问的原附件列表：
- **MIME 白名单过滤**：通过 `inlineImageMime(p)` 严格过滤仅支持内联展示的安全图片格式（`.png`、`.jpg`、`.jpeg`、`.gif`、`.webp`），过滤掉非图片附件或不支持内联的文件；
- **体积预算守卫**：检查图片文件大小，严格限制不超过 `USER_IMAGE_RETURN_MAX_BYTES`（约 1.5MB），防止超大图片撑爆 WebSocket 单帧载荷；
- **自包含 Data URL 转换**：调用 `inlineImageDataUrl(p)` 将图片二进制读取并编码为 `data:${mime};base64,...`；
- **文件异常安全防护**：对文件读取增加 `try...catch` 包裹，若磁盘上的旧文件已被用户手动移动或删除，静默跳过该图片，绝不阻断回退主事务；
- **结果扩充**：当提取到有效图片时，返回 `{ ...res, images }`，向后兼容保留 `res.attachments`。

```ts
// src/main/remote/rpcHandler.ts
const res = await sessions.undoToMessage(meta.id, messageId);
log.info(SCOPE, 'session undo executed via remote', { sessionId: meta.id, messageId });
this.deps.service.push('session.invalidate', { sessionId: meta.id });

// undoToMessage 只截断消息不删附件文件，转 data URL 安全；文件被移动/删除时跳过该图。
const images: string[] = [];
for (const p of res.attachments ?? []) {
  if (!inlineImageMime(p)) continue;
  try {
    if (statSync(p).size > USER_IMAGE_RETURN_MAX_BYTES) continue;
    const url = inlineImageDataUrl(p);
    if (url) images.push(url);
  } catch {
    // 保留其它图。
  }
}
return images.length > 0 ? { ...res, images } : res;
```

### 3.2 跨端协议与移动端类型对齐（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）

在桌面共享协议 `src/shared/remote.ts` 及移动端同构协议 `mobile/src/rpc/protocol.ts` 中同步扩充 `RemoteUndoResult` 接口：

```ts
/** session.undo 返回（被移除的提问文本与附件，供输入框回填）。 */
export interface RemoteUndoResult {
  text: string;
  attachments?: string[];
  /** 原提问中图片附件的 Base64 Data URL 列表（供移动端输入框图片草稿回填）。 */
  images?: string[];
}
```

### 3.3 移动端 `handleConfirmUndo` 图片草稿回填与光标聚焦（`mobile/src/pages/SessionPage.tsx`）

在移动端 `SessionPage.tsx` 的回退确认回调中接入图片回填：
- 收到服务端下发的 `res.images` 数组后，解析出各图片的 `mime` 与 `dataBase64`，组装为 `LocalImage` 对象；
- 调用组件内的 `setImages`，直接写入当前会话的图片草稿状态；
- 输入框卡片内部立即重新渲染内嵌的 44×44 缩略图（`h-11 w-11`，带磨砂微胶囊删除叉号），支持直接点击唤起灯箱画廊（`Lightbox`）大图查阅；
- 与文本回填协同：正文文本填入 `input` 并延迟 50ms 自动获得软键盘焦点、光标定位至文末；用户只需轻按发送，即可连同文字与原图原样重新提交。

```ts
// mobile/src/pages/SessionPage.tsx
// 2. 输入框回填原提问正文与图片（data URL 拆回 mime+base64，同队列失败回填范式）
if (res.text) {
  setInput(res.text);
  setTimeout(() => {
    const textarea = inputRef.current;
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(res.text.length, res.text.length);
    }
  }, 50);
}
if (res.images?.length) {
  setImages(res.images.map((url) => {
    const mime = url.slice(url.indexOf(':') + 1, url.indexOf(';'));
    return { mime, dataBase64: url.slice(url.indexOf(',') + 1), previewUrl: url };
  }));
}
```

---

## 4. 涉及文件与模块

| 文件 | 角色与定位 | 改动内容 |
|---|---|---|
| `src/main/remote/rpcHandler.ts` | 服务端 RPC 处理层 | `sessionUndo` 在回退执行后提取图片附件并转为 Base64 Data URL，挂入 `images` 字段返回 |
| `src/shared/remote.ts` | 跨端通信 SSOT 协议 | `RemoteUndoResult` 接口扩充 `images?: string[]` 字段 |
| `mobile/src/rpc/protocol.ts` | 移动端同构协议拷贝 | `RemoteUndoResult` 接口同步补充 `images?: string[]` 字段 |
| `mobile/src/pages/SessionPage.tsx` | 移动端会话交互层 | `handleConfirmUndo` 收到 `res.images` 时拆解并调用 `setImages` 灌入图片草稿，与文本一同恢复 |
| `AGENTS.md` | 项目全局研发规范 | 在移动端规范章节沉淀第 109 条契约：移动端提问回退原图恢复与草稿闭环契约（强制） |

---

## 5. 研发与设计规范沉淀

在根目录 `AGENTS.md` 的【移动端无硬线/无生硬嵌套框一体化规范（强制）】章节中沉淀第 109 条规范：

> **移动端提问回退原图恢复与草稿闭环契约（强制）**：移动端执行提问级回退（`session.undo` / `handleConfirmUndo`）时，必须将原提问文本与图片附件完整恢复至输入框；服务端必须将物理路径图片转为 Base64 Data URL（`images` 字段）下发，移动端前端必须将 `images` 解析为 `LocalImage` 注入 `draftImages` 并立即聚焦输入框，严禁仅回填正文而丢弃配图草稿导致还原断层。

---

## 6. 验证与测试

1. **双端 TypeScript 类型检查**：
   - 桌面端：`npm run typecheck`（覆盖 Node + Web 双 tsconfig 与 193 个 hooks-guard 规则）100% 零错误通过；
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 编译零错误通过。
2. **全流程功能闭环验证**：
   - 在手机端发送包含文字和图片附件的提问；
   - 等待 AI 回复一轮或多轮后，长按该提问气泡弹出操作菜单；
   - 点击「↺ 回退到此处」唤起 `UndoSheet`，点击「确认回退」；
   - 观察输入框：文字立即回填至 textarea，顶部内嵌的图片附件缩略图完整带回，点击缩略图可唤起灯箱查看大图，用户无需重新上传图片即可修改文字重新发送。

---

> [← 返回总览](../index.md)
