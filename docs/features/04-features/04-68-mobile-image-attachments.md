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
                → 渲染 56×56 缩略图 + ✕ 移除
                  → 点击发送 → session.send { text, attachments: [{name, mime, dataBase64}, ...] }
```

`<input type="file" accept="image/*" multiple>` 在手机浏览器 / PWA 上直接唤起系统相册或照片选择器（iOS Safari / Android Chrome），无需额外权限弹窗（相册选择器本身是系统授权边界）。

## 缩略图与移除

附件区（位于 Composer 卡片上方、`max-h-44 overflow-x-auto` 横向滚动）：

- 每张 56×56 缩略图 + 右上角红 ✕（移除按钮）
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

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/SessionPage.tsx`（隐藏 fileInput + ＋ 菜单项 `onClick={() => { setShowMore(false); fileInputRef.current?.click(); }}`）
- 不动：`session.send` 协议（早于此轮已支持 `attachments`）、服务端落盘逻辑

> [← 返回总览](../index.md)