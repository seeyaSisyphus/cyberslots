# BP-UI-002：文件选择器 accept 用扩展名 token，触发 Android 媒体选择器

- **症状**：手机端点「添加文件」弹出的是系统媒体选择器（只有「录像 / 照片和视频」），文件选择器根本不出现；功能入口完全不可用。
- **根因**：`accept` 由扩展名派生（`.pdf,.doc,…,ts,…`）。Chromium 把 accept 里的扩展名按内置 MIME 表映射，其中 **`.ts` → `video/mp2t`**；accept 一旦包含媒体类型，Android 的 Intent 解析就把整个选择器判成媒体来源，直接弹 Photo Picker。同表里 `.py/.go/.rs` 等还会映射出各种非标准类型。
- **修复模式**：`accept` **只列 MIME**——由共享 MIME 表去重、过滤 `image/` 与 `video/`，再补 `text/*` 兜底；**严禁**扩展名 token，也严禁把 `video/mp2t` 写回 accept。类型白名单在 `onChange` 后由 `attachmentKindFor` 兜底。
- **错误示例**：
  ```ts
  // ❌ `.ts` 被 Chromium 映射成 video/mp2t → Android 弹相册
  const ACCEPT = EXTENSIONS.map((ext) => `.${ext}`).join(',');
  ```
- **正确实现**：
  ```ts
  // ✅ 只列 MIME；text/* 覆盖 txt/md/csv/代码
  const ACCEPT = [
    'text/*',
    ...new Set(
      EXTENSIONS.map((ext) => MIME_BY_EXT[ext]!).filter(
        (mime) => !mime.startsWith('image/') && !mime.startsWith('video/') && !mime.startsWith('text/'),
      ),
    ),
  ].join(',');
  ```
- **回归锚点/守卫**：`mobile/src/services/attachments.test.ts` 断言 accept 不含任何以 `.` 开头的 token、不含 `image/` `video/` `mp2t`；`AttachmentDraftRow.test.tsx` 同断言。破坏性自检：改回扩展名派生 → 1 例立即转红。
- **已知代价**：`.ts` 源码在 Android 上被系统标成视频，文档选择器里可能置灰（平台映射问题，不能靠写回 `video/mp2t` 解决）。
- **相关模式**：契约 468（`docs/agents/mobile.md`）。
