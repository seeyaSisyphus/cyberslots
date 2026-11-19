# 4.58 手机端 ＋ 菜单图片附件入口（系统相册唤起 + 多图发送）

> 手机端 Composer 控件行宽度有限，无法像桌面那样把「权限模式 / 计划模式 / 附件」全部横向铺开。本轮把低频控制项（权限模式 / 计划模式 / 附件）统一收进 ＋ 菜单（`showMore` 弹层），本模块聚焦附件入口：点「🖼 相册图片」唤起系统相册选择器、选图 → 走既有 `session.send` 附件管线。

## 触发链路

```
＋ 按钮（控件行）
  → showMore 弹层（fixed bottom-0 z-40）
    → 「🖼 相册图片」按钮（提示「最多 N 张」，N 随当前引擎取 5/10，见下文引擎感知配额）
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

## 引擎感知图片配额与「超限不丢图」自适应压缩（2026-10-05 收口，功能设计遗漏）

用户追问「手机端的相册图片为何是最多六张 / 这个数字现在应该放宽多少、各个引擎一样吗」，实测后确认原 6 张 / 5MB 是**手机端与服务端各自手写**的一对常量，既没有按引擎分档，也没有把「整帧撞 32MiB 硬闸会 1009 断连」计入。属「附件配额只按单端单档规划，漏了引擎差异与整帧体积」的功能设计遗漏，本轮收口为**单一真源 + 双端同源 + 超限不丢图**。

### ① 配额单一真源（`src/shared/mobileImagePolicy.ts` 新建，双端共用）

- `imageLimitForEngine(engine)`：**omp → 5 张，其余引擎 → 10 张**。omp 的 5 张不是产品口味 —— 已装 18.4.x 对**未知 provider** 的图片预算是**整个请求上下文** 5 张，超出会**静默裁掉最旧图片且无回执**（本机 provider 名 trae / wb / qoder / workbuddy 均不在其内置表内，全部落兜底 5）；其余引擎按产品额度收口 10 张（本端适配器实时路径不截断，上游逐模型视觉上限未实测，**不宣称模型一定能识别 10 张**）。
- `MOBILE_IMAGE_BASE64_MAX = 7MiB`（普通会话）、`RACE_IMAGE_BASE64_MAX = 5MiB`（赛马，图片会扇出给多名选手）、`MOBILE_FRAME_MAX_BYTES = 30MiB`（整帧安全线，低于 relay ⇄ host 的 32MiB 解压后硬闸）。
- `imageDraftIssue(images, engine, opts)`：`count / processing / bytes` 三态互斥判据，发送前统一调用。
- `raceImageLimitForEngines(engines)`：任一**实际收图选手**为 omp 时整场收口到 5 张（已核源码：赛马图片只随选手 A/B + 可选 C 的规划回合下发，`runPreJudge` 不传附件）。

### ② 超体积改为「保留草稿 + 自适应压缩」，不再撤图（`mobile/src/services/images.ts`）

- 旧实现产出的 base64 一旦超限就**把该图从草稿里撤下**，用户选完的图凭空消失；现改为**保留**，由发送前判据阻止发送并提示「移除部分图片或分两条」。
- 静默降档阶梯 **2048/q90 → 2048/q75 → 1568/q80**（1568 为用户确认的静默下限，再低会吃掉代码截图的字形），且**按整批预算顺序编码**（一次只编码一张，每张能看到前序真实占用；并发编码会各选高档位、整批被拦）；不为静默档挂角标（静默档视觉无损，挂标即噪音）。
- GIF/WebP 仍原样保留（不转 JPEG、不丢动画帧）。

### ③ 发送前统一护栏 + 整帧安全闸

- 主会话 `doSend` / `send()` / `sendGoal`、Sidechat `doSend` / `send()`、本机队列补发 `resendGoal` 全部前置 `imageDraftIssue`：**不可发送时不清空草稿、不创建乐观气泡**；队列补发按**当前**引擎复判（排队期间切到 omp 也不会偷跑）。
- 选图入口（相册 / 粘贴 / 分支对话 / 长文放大输入框）统一传入当前引擎额度，UI 文案「最多 N 张」随引擎变化。
- `mobile/src/rpc/client.ts` 的 `call()` 在 `ws.send` 之前按**真实 `JSON.stringify` 的 UTF-8 字节数**校验整帧（30MiB 安全线）：文本护栏最坏约 24MiB + 图片 7MiB 已能拼出越闸整帧，而撞闸不是干净报错而是 **ws 1009 断连**；越闸时本地拒绝并回 `frame_too_large`，双端给出「内容过大，请分两条发送」。

### ④ 服务端信任边界同源（`src/main/remote/rpcHandler.ts`）

- `ingestAttachments` 增加 `limits: { count?, base64? }` 参数：`session.send` / `session.goalSet` / `session.enqueue` / `session.steerQueued` 按 `meta.engine` 取额度，`race.create` 按实际收图选手取额度；省略时保持旧 6 张 / 5MiB（cron 路径行为不变）。
- 张数溢出 `invalid_params: too many attachments`、体积溢出 `attachment_too_large`，**均先于落盘与消息落账**；顺手修正过期注释（原写「host ws maxPayload 8MB」，实际为 **32MiB** 解压后硬闸）。

### 验证

- 定点：`src/shared/mobileImagePolicy.test.ts`、`mobile/src/services/images.test.ts`、`mobile/src/rpc/client.imageFrame.test.ts`、`src/main/remote/rpcHandler.mobileImages.test.ts` 共 **26 例通过**；回归面 `src/main/remote`（53 文件 367 例）、`mobile/src/rpc` + `mobile/src/services`（12 文件 96 例）、`mobile/src/components` + `SessionPage.*`（28 文件 111 例）全绿。
- 契约 203 能红自检：故意把 omp 额度改回 6 并忽略传入 limit → 4 例红；关闭整帧闸 → 1 例红；恢复后全绿。
- 类型检查 `typecheck:node` / `typecheck:web`（含 hooks-guard / check-reuse / ui-guard / agents-md / notes）/ `typecheck:mobile` 全绿；改动面 `scope:check` 通过。
- **待用户实测（真机 PWA）**：① 非 omp 会话选 10 张、再选第 11 张 → 保留 10 张并提示；② omp 会话选第 6 张 → 不加入并提示「最多 5 张」；③ 10 张草稿切到 omp → 草稿全在、发送被阻止，删到 ≤5 张可发；④ 多张大图 → 静默降到 1568 内直接发出，仍超则提示分条；⑤ 长文 + 满图 → 本地拒绝而非掉线。

### 边界（如实声明）

- **omp 仍按 5 张实施**：本地补丁版 omp 只在临时目录做过 ACP 握手验证，**未部署**，不当作已生效能力；源码构建受原生 addon 版本所限未打通。
- **「其余引擎 10 张」是产品额度**，不是上游视觉能力保证；DSH 另有已证实的每消息 20 张硬闸（高于本额度，不构成约束）。
- **omp 的历史累积裁图无法在客户端预判**（预算统计整个请求上下文的图片总数），本轮只保证「当次发送不超过 5 张」，历史累积需另立方案（会话内说明 / Vision 转写）。

## 系统选择器唤起收敛为 click() 单一通道（2026-10-06 收口，契约 358）

用户反馈「手机端点 ＋ 菜单的『相册图片』，**有时**相册弹不出来，关掉 PWA 重启可解」。判据为**纯代码 bug**（实现与既定设计不符，非功能设计遗漏）：唤起链路本身齐备，坏在派发通道的选择上。

### 根因（引擎源码级，非推测）

原 `triggerImagePicker` 是「优先 `showPicker()`，抛错才降级 `input.click()`」，两处不对称：

- **手势凭据语义不同** —— WebKit 的 `showPicker()` 要求并**消耗**瞬时激活（`HTMLInputElement.cpp`：`window->consumeTransientActivation()`，失败抛 `NotAllowedError`）；而 `click()` 走 `FileInputType::handleDOMActivateEvent`，只**检查** `UserGestureIndicator::processingUserGesture()` 而**不消耗**。同一枚手势凭据在两条通道上语义不同，混用会让「谁消耗了凭据」不可推理。
- **成功返回 ≠ 选择器已弹出** —— WebKit 对无 picker 的控件按规范**静默 no-op**（[WebKit #237192](https://bugs.webkit.org/show_bug.cgi?id=237192) 评审串结论为 intentional）。于是 `showPicker()` 正常返回但什么都没弹时，`triggered = true` 使代码不再走 `click()`，失败被静默吞掉、零信号 —— 正是「点了没反应」的形态。

### 收口方案（`mobile/src/services/images.ts`）

- **单一派发通道**：只调 `input.click()`，`showPicker()` 不再被调用；手势不足这类失败至少是**可观测**的（Blink 打 console 警告并 return，不静默假成功）。**不要改回双通道** —— 那会把可观测的失败重新变回静默失败。
- **保留既有两条纪律**：派发严格先于触觉反馈（vibrate 属 Consuming API，抢在派发前会消耗手势凭据）；浮层收起延迟 30ms（防同帧重渲染给浮层挂 `pointer-events: none`）。
- **失手留痕**（scope `ui.picker`）：`input` 为 null 时记 warn 返回；`!input.isConnected` **只记日志、照常派发** —— 查 `WKFileUploadPanel.mm` 确认元素不可见时 WebKit 回退用 `lastInteractionLocation` 作锚点，脱离文档**仍可能正常唤起**，提前 return 会凭空造出新的静默失败面。真机复现时据该日志可直接区分「本端 ref 悬空」与「内核层静默忽略」。

### 验证

- 回归守卫 3 条（`mobile/src/services/images.test.ts` / `mobile/src/pages/SessionPage.photo.test.tsx`）：`showPicker` 一次都不被调用；派发严格先于触觉反馈；脱离文档仍派发。
- **契约 203 能红自检**：恢复双通道（2 例红）、触觉反馈提前（2 例红）、去掉 `isConnected` 记录（1 例红），还原即绿。
- 定点 6 文件 37 例全绿；`typecheck:mobile` 通过；`notes:guard` 通过；`npm run build:mobile` 成功，**产物核验** `showPicker()` 派发调用 0 处、实际为 `e.click()` 单通道。

### 边界（如实声明）

- **平台层问题未消除**：iOS/PWA「程序化唤起偶发失效、重启恢复」是系统问题（WebKit #206219 / #235891 / #282327），非本仓可解。本轮修的是本端可修的那一层隐患，让失败不再无声。
- **待真机实测**：结论基于引擎源码与打包产物，**未在真机验证**。最小复现：手机 PWA → 会话页点 ＋ → 「相册图片」→ 期望弹出系统相册；若未弹，查日志是否出现 `ui.picker` 记录。

## 验证

- 单元测试：`mobile/src/services/images.test.ts` 覆盖 Base64 Data URL 升级替换、临时 blob 回收、`File[]` 粘贴解析与切会话草稿恢复（4/4 PASS）；
- 全量测试：`npx vitest run mobile` 45 套件 193 项单测全绿；
- 类型检查：`npm run typecheck`（node + web 双配置）与 `scripts/hooks-guard.mjs` 零错误通过；
- 生产打包：`npm run build:mobile` 构建成功。

## 「添加文件」入口选到图片自动分流（2026-11-18 收口，契约 609）

用户实测：手机端 ＋ 菜单「添加文件」（系统文件管理器）里选中一张图片 → 提示「不支持该文件类型」；同一张图点「相册图片」通道正常。**判据：功能设计遗漏**（非纯 bug）—— 手机端把附件规划成「相册图片」与「添加文件」两条互斥管道：

- 「添加文件」的 `DRAFT_DOCUMENT_ACCEPT` 为防 Android 把文档选择器劫持成系统 Photo Picker，**刻意只列非媒体 MIME**（契约 468），但系统文件管理器里照样能点选图片；
- `addDocumentFiles` 只放行 `attachmentKindFor(...) === 'document'`，图片（`.png/.jpg/.gif/.webp` 判 `'image'`，`.heic/.bmp` 等判 `null`）一律被 `attachmentTypeUnsupported` 顶掉；
- 桌面端只有一个附件入口，内部按 `IMAGE_RE` 自动分流（`useComposerMediaAndDrafts.addFiles`），手机端漏了这一步对齐。

与具体引擎无关：拦截发生在手机端入草稿阶段，任何引擎都到不了；`DRAFT_DOCUMENT_ACCEPT` 保持原样不变（改回含媒体 MIME 会重新把 Android 弹成相册，见契约 468）。

### 分流实现

- **共享判据 `isRoutableImageFile`（`mobile/src/services/images.ts`）**：`attachmentKindFor` 判 `'image'` → true（含安卓文件管理器返回空串 / `application/octet-stream` 时按扩展名归一的情形）；判 `'document'` → false；其余只放行可由 canvas 转码的已知图片扩展名（`heic/heif/bmp/avif/svg`）或无扩展名但声明 `image/*` 的剪贴板/相册图 —— **伪装成 `image/*` 的 `.exe` / `.zip` 一律拒收**（真正准入仍由服务端白名单与 `attachmentKindFor` 兜底）。
- **`addDocumentFiles(..., { imageTarget })`（`mobile/src/services/attachments.ts`）**：先把可路由图片整批交 `addImageFiles`（canvas 重采样 → JPEG、引擎感知张数/体积），剩余非图片继续走原有「类型白名单 → 张数 → 单文件 / 合计体积 → 顺序读取」判据；只选了图片时直接返回，不再误报「不支持该文件类型」，也不占文档额度。
- **五处入口同源**：主会话 ＋ 菜单与长文放大框回形针（`mobile/src/hooks/useDocumentDrafts.ts`，引擎取会话实际引擎 → `imageLimitForEngine`，`omp` 5 张 / 其余 10 张）、分支对话（`SideChatOverlay`）、赛马发起（`RaceFireSheet`，6 张 / ≤5MiB）、赛马泳道引导（`RaceLaneSheet`，按泳道引擎配额）。
- **解码兜底收紧**：`img.onerror` 的原字节直读降级只对服务端白名单（png/jpeg/gif/webp）开放；`heic` / `bmp` 等非白名单格式在浏览器解不出 JPEG 时直接撤下并提示「该图片格式不支持」，不再把原始字节塞进草稿被主进程拒收或污染会话；临时 `blob:` 预览 URL 同帧回收。

### 验证与边界

- 定向 `npx vitest run mobile/src/services/images.test.ts mobile/src/services/attachments.test.ts mobile/src/pages/SessionPage.fileChips.test.tsx mobile/src/components/RaceFireSheet.attachments.test.tsx mobile/src/components/RaceLaneSheet.test.tsx` → **5 文件 86 例全绿**（含「配置 `imageTarget` 时选中图片自动分流至图片通道，不报『不支持该文件类型』且不受文档满额阻塞」「图 + 文档混选各自入桶，伪装成 `image/*` 的 `.exe` 仍被拒」）。
- `npm run typecheck`（node / web / mobile / tests 四段 + 静态门禁链）exit 0；按契约 417 **未跑全量**。
- **待用户实测（真机 PWA）**：① ＋ → 「添加文件」→ 在文件管理器里选一张 `.jpg/.png` → 不再提示「不支持该文件类型」，图片进缩略图栏可正常发送；② 同时选一份 `.pdf` + 一张图 → 文档进文件胶囊、图片进缩略图栏；③ 选 `.exe` / `.zip` → 仍提示「不支持该文件类型」；④ 「相册图片」通道行为不变。
- **边界**：`DRAFT_DOCUMENT_ACCEPT` 不变，Android 上「添加文件」仍唤起系统文件管理器（不会跳相册）；iOS「文件」App 里选图同样走该分流，但其 `heic` 原图能否转码取决于浏览器 `<img>` 能否解码（解不出时按第 4 条撤下并提示，不静默发坏字节）。

> [← 返回总览](../index.md)