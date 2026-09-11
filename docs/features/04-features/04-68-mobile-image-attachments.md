# 4.58 手机端 ＋ 菜单图片附件入口（系统相册唤起 + 多图发送）

> 手机端 Composer 控件行宽度有限，无法像桌面那样把「权限模式 / 计划模式 / 附件」全部横向铺开。本轮把低频控制项（权限模式 / 计划模式 / 附件）统一收进 ＋ 菜单（`showMore` 弹层），本模块聚焦附件入口：点「🖼 相册图片」唤起系统相册选择器、选图 → 走既有 `session.send` 附件管线。

## 触发链路

```
＋ 按钮（控件行）
  → showMore 弹层（fixed bottom-0 z-40）
    → 「🖼 相册图片」按钮（最多 6 张提示）
      → fileInputRef.current?.click()
        → <input type="file" accept="image/*" multiple hidden>
          → 系统相册/照片选择器
            → onChange(e.target.files) → addImageFiles
              → WHITELIST 内走 FileReader / 外走 canvas（§4.57）
                → 渲染 44×44 缩略图 + 磨砂 ✕ 移除
                  → 点击发送 → session.send { text, attachments: [{name, mime, dataBase64}, ...] }
```

`<input type="file" accept="image/*" multiple>` 在手机浏览器 / PWA 上直接唤起系统相册或照片选择器（iOS Safari / Android Chrome），无需额外权限弹窗（相册选择器本身是系统授权边界）。

## 缩略图与移除

附件区（位于 Composer 输入卡片内部置顶、`overflow-x-auto` 横向滚动）：

- 每张 44×44 缩略图（`h-11 w-11 rounded-lg`）+ 右上角暗色磨砂微胶囊 ✕ 移除钮（`bg-black/65`，9px 细线条叉号）
- 移除时 `URL.revokeObjectURL(im.previewUrl)` 释放内存 + 同步更新 `images` 列表
- 移除后其余缩略图位置自动重排（纯 flex gap）

## 附件载荷

```ts
interface RemoteUserAttachment {
  name?: string;     // 仅日志/扩展名兜底用
  mime: string;
  dataBase64: string;
}
```

`session.send` 接受可选 `attachments: RemoteUserAttachment[]`，手机端组装 `imgs.map((im, i) => ({ name: \`photo-${i + 1}\`, mime: im.mime, dataBase64: im.dataBase64 }))`，主进程 `rpcHandler.sessionSend` 落盘后走既有附件管线（与桌面 `composer.fileAttachments` 同）。

## 乐观回显与对账

带图发送走既有的「乐观回显 + 对账阶梯」（同无图 prompt）：

- 乐观气泡 `imageCount: imgs.length` + 本机 `previews[localId] = previewUrls`（object URL 直渲染）
- 拉到真实 messageId 后 `pending` 中替换 id、previews 键迁移
- 失败 → 撤下乐观气泡 + 还原输入框 + 图片列表

## 图片草稿按会话保留与生命周期规范（2026-09-03 收口）

用户在手机端输入框添加图片附件并输入文字后，切换到其他对话再切回时，正文文字可正常恢复，但图片缩略图会丢失。根因与收口方案如下：

1. **自包含 Data URL 闭环与 blob URL 即时回收（`services/images.ts`）**：
   - 选图时以 `URL.createObjectURL(f)` 生成占位缩略图并即时入列；
   - 异步处理完成（Canvas 压缩生成 JPEG 或 FileReader 读取直通格式 GIF/WebP）后，**同步将 `previewUrl` 升级为自包含 Base64 Data URL（`data:${mime};base64,...`）**；
   - 主动调用 `URL.revokeObjectURL(slot.previewUrl)` 释放临时句柄，杜绝组件卸载、相册临时授权脱离作用域后因系统注销导致切回 404 破裂；
   - 补齐 `img.onerror` 发生时的 `FileReader` 自动降级解析逻辑，避免网络中断或页面切出时误删图片。
2. **剪贴板直接粘贴图片支持（`onPaste`）**：
   - `addImageFiles` 扩展支持 `FileList | File[] | null`；
   - `SessionPage.tsx` 主输入框与长文放大输入框（`ExpandedInputSheet`）均接入 `onPaste` 监听，移动端从相册复制截图后长按粘贴可直接作为附件进入草稿。
3. **纯内存按会话隔离生命周期（`useRemoteStore`）**：
   - 草稿图片仅存储于 `useRemoteStore.draftImages[sessionId]` 纯内存状态字典中；
   - 不序列化进 `localStorage`（防止大尺寸 Base64 撑爆移动端 Web Storage 配额并拖慢应用）；
   - 切会话原位恢复，发送成功/排队即时清空，关闭应用后自然释放，与桌面端草稿附件机制严格同构。


## 结构咬合归位与内嵌一体化重构（2026-09-11 收口）

用户在手机端输入框添加图片附件草稿且上方存在等待发送队列（或赛马/合流/Goal 状态 Rail）时反馈界面断裂破损：上方等待发送 Pill 采用 `rounded-t-xl -mb-px border-b-0` 设计，原本意图与下方输入框顶边直接咬合，但图片预览容器被错误渲染在 Pill 与输入框之间，导致 Pill 底边敞开悬空，图片缩略图孤立漂浮且刺眼的高饱和度红底 ✕ 按钮破坏界面质感。收口方案如下：

1. **结构咬合归位（`SessionPage.tsx` / `SideChatOverlay.tsx`）**：
   - 将图片预览容器从输入卡片外部移入 `rounded-[24px]`（分支对话为 `rounded-2xl`）输入卡片本体内部最顶端；
   - 无论用户是否添加图片，上方 TopRail Pill（队列/赛马/合流/Goal）的 `-mb-px` 与 `border-b-0` 永远与输入卡片顶边紧密相接，彻底消除悬空断裂；
2. **缩略图几何与移除按钮重构**：
   - 缩略图尺寸规整为 `h-11 w-11`（44×44px，`rounded-lg`），横向平铺滚动（`px-3.5 pt-2.5 pb-0.5`）；
   - 废弃原先突兀的纯红底圆圈（`var(--err)`），升级为极简暗色磨砂微胶囊按钮（`bg-black/65 text-white/90 backdrop-blur-md`，9px 细线条叉号），与桌面端极简风格同构；
3. **输入框内边距动态收紧**：
   - 当存在图片草稿时，下方 `textarea` 顶部 padding 动态调整为 `pt-1.5`（无图片时 `pt-3`），使缩略图与文字正文垂直间距紧凑自然（8px 呼吸留白）；
4. **规范沉淀**：
   - 在 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范】中沉淀第 70 条「移动端输入框内嵌图片草稿与顶栏 Rail 咬合契约（强制）」。
## 验证

- 单元测试：新增 `mobile/src/services/images.test.ts`（4/4 PASS），覆盖 Base64 Data URL 升级替换、临时 blob 回收、`File[]` 粘贴解析与切会话（`s1 -> s2 -> s1`）草稿恢复；
- 全量测试：`npx vitest run mobile` 38 套件 167 项单测全绿；
- 类型检查：`npx tsc --noEmit -p mobile/tsconfig.json` 与全项目 `npm run typecheck` 零错误通过；
- 生产打包：`npm run build:mobile` 构建成功。

> [← 返回总览](../index.md)