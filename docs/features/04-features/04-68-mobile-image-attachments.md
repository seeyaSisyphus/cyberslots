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
## 图片缩略图删除按钮顶部截断修复与角标零溢出契约（2026-09-12 收口）

用户在手机端（Chrome Android / PWA）添加图片草稿时反馈并附截图，指出缩略图右上角的删除按钮顶部圆弧被生硬水平截断削平（「图片红色X按钮顶部被截断了」）。

### 根因分析

1. **横向滚动容器隐式纵向裁剪（W3C 标准规范）**：包含多张缩略图的横向滚动容器声明了 `overflow-x: auto`。根据 CSS 规范，当一个容器横向开启滚动时，若其垂直方向为默认的 `visible`，浏览器会自动将其提升为 `auto` / 裁剪容器；任何超出 padding box 区域的像素均会被生硬切除。
2. **负坐标定位溢出父项**：此前的删除按钮采用 `absolute -right-1 -top-1`（即 `top: -4px`），相对于缩略图向上突出了 $4\text{px}$；而外层滚动容器顶部仅设置了 `py-0.5`（$2\text{px}$ 上内边距），导致按钮顶部直接突出了容器内容区 $2\text{px}$（$2\text{px} - 4\text{px} = -2\text{px}$），被外层滚动视口顶部裁成平头；最右侧也存在潜在横向裁剪风险。
3. **字体字符渲染不均**：此前删除按钮使用 Unicode 字符 `✕`（U+2715），在不同安卓字体与系统缩放比例下存在字形向上或向下偏移的问题。

### 收口方案

1. **专属呼吸槽正向留白与零溢出定位（`SessionPage.tsx` / `SideChatOverlay.tsx` / `RaceFireSheet.tsx`）**：
   - 缩略图外包层统一增加正向内边距 `pt-1 pr-1`（内嵌输入框场景，搭配 `h-11 w-11`）或 `pt-1.5 pr-1.5`（表单场景 `RaceFireSheet`，搭配 `h-14 w-14`）；
   - 删除按钮定位由负定位收敛为正向 `top-0 right-0`：按钮完全包裹在子项容器的内边距区域内，无任何负坐标溢出；悬浮角标感完全由正向内边距自然垫出；
   - 外层滚动容器配合挂载 `no-scrollbar` 隐藏原生滚动条，垂直方向预留安全内边距（`py-1` / `pt-2.5 pb-0.5`），彻底杜绝各平台顶部及右边缘裁剪。
2. **统一矢量图标与交互微质感**：
   - 废弃不可控的文本字符 `✕`，统一使用 Lucide 矢量图标 `<X size={9~10} strokeWidth={2.5} />`，严格保证多端绝对居中；
   - 按钮增加 `e.stopPropagation()` 阻止事件穿透触发图片放大预览；
   - 增加 `shadow-sm` 与 `active:scale-90 transition`，增强按下触控回弹反馈。
3. **规范沉淀**：
   - 在 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范】中沉淀第 85 条「移动端横向滚动容器角标零溢出与防裁剪契约（强制）」。


## 多图草稿画廊与连续切换（2026-09-12 收口，详见 §4.159）

输入框内多张图片草稿缩略图点击放大已全面升级为跨端受控图片画廊（`Lightbox`）：
- 支持单指水平滑动切图（带 0.35 边界柔和阻尼与 `.img-swap-in` 160ms 平滑入场动效）、双侧微操切换箭头与底部 `n / m` 计数胶囊；
- 缩略图点击精准定位至当前选中索引，放大态（`scale > 1`）自动锁定为单指平移（Pan）；
- 支持直接在全屏画廊中左右查阅待发图片序列，消除逐张关闭重开的断裂感；
- 详见 [04-159-cross-platform-lightbox-gallery-and-image-switching.md](04-159-cross-platform-lightbox-gallery-and-image-switching.md)。
## 提问级回退原图附件恢复闭环（2026-09-13 收口，详见 §4.175）

用户在手机端执行提问级回退（Undo to prompt，[§4.19](04-19-undo-to-prompt.md)）时，原提问中的图片附件已全面接入恢复闭环：
- 主进程 `session.undo` RPC 在原有物理路径之外，将白名单图片转为自包含 Base64 Data URL 随 `images` 字段返回；
- 移动端 `handleConfirmUndo` 接收 `res.images`，提取 `mime` 与 `dataBase64` 还原为 `LocalImage[]` 灌入当前会话的 `draftImages` 状态；
- 输入框顶部即时恢复 44×44 缩略图（带磨砂微胶囊删除叉号），图文同回，支持修改文字后再次派发；
- 详见 [04-175-mobile-undo-prompt-image-draft-restoration.md](04-175-mobile-undo-prompt-image-draft-restoration.md)。

## 纯图片消息发送与服务端 RPC 放行（2026-09-13 收口，详见 §4.193）

针对多模态模型纯图片输入（Image-Only Prompt）场景，打通移动端输入区与服务端 RPC 校验全链路：
- **前端输入区放行**：主会话输入框（`SessionPage.tsx`）、Sidechat 迷你输入框（`SideChatOverlay.tsx`）与长文放大输入抽屉（`ExpandedInputSheet`）发送按钮门禁放宽为 `disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0)}`，有图片即可点击发送；
- **执行函数守卫**：`send()` 执行函数仅在 `!text && images.length === 0` 时拦截，持有有效图片附件即可正常投递；
- **服务端 RPC 联合放行**：`src/main/remote/rpcHandler.ts` 的 `session.send`、`session.enqueue` 与 `session.steerQueued` 参数校验中支持 `hasAttachments`，有附件时允许 `text` 为空字符串，解决纯图片消息被 `-32602 invalid_params: text` 拦截的缺陷；
- 详见 [04-193-mobile-image-only-prompt-dispatch-and-rpc-gate-relaxation.md](04-193-mobile-image-only-prompt-dispatch-and-rpc-gate-relaxation.md)。

## 验证

- 单元测试：`mobile/src/services/images.test.ts` 覆盖 Base64 Data URL 升级替换、临时 blob 回收、`File[]` 粘贴解析与切会话草稿恢复（4/4 PASS）；
- 全量测试：`npx vitest run mobile` 45 套件 193 项单测全绿；
- 类型检查：`npm run typecheck`（node + web 双配置）与 `scripts/hooks-guard.mjs` 零错误通过；
- 生产打包：`npm run build:mobile` 构建成功。

> [← 返回总览](../index.md)