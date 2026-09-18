# 4.192 移动端 Sidechat 语音输入接入与应用内删除确认模态窗（STT 实时转写微抽屉 · 录音雷达动效 · 自动收敛发信 · 废除 window.confirm 替换应用内弹窗 · 独立返回键栈帧）

## 1. 业务背景与用户诉求

在 CyberSlots 的移动端（PWA / 移动浏览器）交互体系中，**Sidechat**（副对话 / 分支对话，`SideChatOverlay`）是用户在不污染主会话上下文的前提下，针对局部代码逻辑、技术方案推演或探索性问题进行临时探讨的核心组件。

随着移动端多模态与无障碍交互的不断完善，此前主会话（`SessionPage`）已深度整合了实时语音识别（STT，接入腾讯云 ASR 与 Google Vertex AI）、紧贴输入框的附着微抽屉（`VoiceInputOverlay`）、光标选区智能插入（`spliceVoiceText`）以及录音双层雷达波纹动效。然而，用户在实际移动端使用 Sidechat 时遇到了两处显著体验痛点与设计断层：
1. **Sidechat 缺少语音输入能力**：Sidechat 迷你输入框底栏此前仅保留了相册选图、模型切换与上下文圆环，缺少语音输入（麦克风）入口；在移动出行或单手操作等打字不便的场景下，用户无法在 Sidechat 中像主会话一样流畅地语音提问；
2. **删除分支沿用系统原生 `window.confirm`**：用户点击 Sidechat 顶栏垃圾桶按钮（`Trash2`）删除该分支（阅后即焚）时，系统此前直接调用了浏览器或 WebView 原生的 `window.confirm(t('sidechatDeleteConfirm'))`。原生系统弹窗在移动端存在严重缺陷：
   - **视觉割裂**：白底灰框或系统默认弹窗与应用的暗黑/明亮高通透毛玻璃风格完全割裂；
   - **阻塞线程**：原生弹窗同步阻塞 JavaScript 事件循环，可能导致流式事件积压；
   - **无返回键拦截**：在 Android WebAPK / PWA 全屏或独立窗口模式下，系统原生 confirm 无法接入系统的返回键栈帧管理，用户按物理返回键极易发生穿透或意外关闭整个覆盖层。

---

## 2. 根因剖析与功能设计遗漏

深入分析 `mobile/src/components/SideChatOverlay.tsx` 的实现与交互状态机，确认该问题属于典型的**功能设计遗漏与移动端交互规范收口**：

### 2.1 功能设计遗漏：全应用通用能力未下沉至副分支
- 原设计在规划 Sidechat 时，将其定位于「轻量临时分支」，误以为用户在副分支中只需简短打字，因而未将主会话已成熟的 STT 客户端（`STTClient`）和转写抽屉（`VoiceInputOverlay`）同步引入；
- 实际上，Sidechat 探讨的往往是复杂的技术方案，语音提问在移动端更是刚需；且由于副分支具备独立的输入框与发送生命周期，若未规划录音中切换分支、发送消息或物理返回键打断的处理机制，会导致麦克风后台悬挂或丢字。

### 2.2 交互规范遗漏：违反移动端无硬线与应用内弹窗红线
- 移动端设计规范明确规定：全应用严禁使用系统原生 `window.alert` 与 `window.confirm`，必须统一采用应用内自绘的居中或贴底模态层，并由 `useBackIntercept` 挂载独立返回键栈帧；
- Sidechat 的删除操作此前遗留了 `window.confirm`，不仅交互体验生硬，而且缺乏符合 iOS / Android 心智模型的二段确认与按压反馈。

---

## 3. 核心落地细节

针对上述设计遗漏，在 `mobile/src/components/SideChatOverlay.tsx` 中进行了完整的功能补齐与状态机闭环：

### 3.1 语音输入（STT）全链路接入与附着微抽屉（`SideChatOverlay.tsx`）
1. **麦克风控件与雷达扩散动效**：
   - 在底栏右侧控制组中引入麦克风按钮（`Mic`），受 `settings?.stt?.enabled` 门控感知，保证未开启语音服务时不显示；
   - 录音激活态（`sttActive`）下，按钮就地平滑变形为红底白方块（`Square size={12} fill="currentColor"`），并挂载系统级 `.voice-recording-active` 双层柔和雷达波纹动效（`box-shadow: 0 0 14px rgba(220, 38, 38, 0.35)`），与主会话保持一致的单手黄金操作区反馈；
2. **附着微抽屉自适应交互（`VoiceInputOverlay`）**：
   - 将 `VoiceInputOverlay` 紧贴在 Sidechat 迷你输入框正上方作为附着抽屉渲染，随输入框单行/多行或带图预览高度自然升降，彻底避免悬空断层；
   - 抽屉内完整支持 5 根拟物高斯声浪柱呼吸（`sttVolume`）、倾听中中性墨双层流光（`.activity-text`）、实时转写跳字预览（`sttLiveText`）与 2px 细圆角金色发光胶囊光标（`.voice-cursor`）；
3. **光标选区智能回写与两段式收尾发送收敛（`finishVoiceInput` & `completeVoiceFinish`，契约 167）**：
   - 录音期间文本不在输入框实时跳动，仅在微抽屉流式预览以减少视觉抖动；
   - 点击停止按钮时仅开启最长 600ms Graceful Flush Window 异步冲刷窗口，不封纪元，继续吸纳云端回冲的句尾稳态结果；冲刷结束或收到 `onStopped` 自动结算落框；
   - **发送按钮强制同步结算**：若用户在录音过程中直接点击发送按钮，系统自动触发 `completeVoiceFinish` 强制结算落框，将在途识别出的完整语音文本与既有草稿无缝拼接后立即执行 `send()`，确保副分支中录音 100% 零丢失；
   - **分句提升与去重**：分句切换若上一句 final 缺失自动将 interim 提升累计防覆盖，迟到 final 经 `sentenceDedupeKey` 归一化去重；
4. **生命周期防护与返回键拦截**：
   - 切分支、重新打开录音或组件卸载时，前置触发 `completeVoiceFinish` 同步清算落框，递增 `sttEpochRef` 并调用 `sttClientRef.current?.abort()`，彻底释放麦克风音频流并避免旧定时器杀死新会话；
   - 挂载 `useBackIntercept(sttActive, stopVoiceInput, { modal: 'voice-input' })`，录音期间用户按物理返回键优先停止录音，而非关闭 Sidechat 覆盖层。

### 3.2 废除 `window.confirm`，引入应用内自定义删除模态窗（`SideChatOverlay.tsx`）
1. **应用内居中模态卡片**：
   - 彻底移除 `window.confirm` 原生调用；新增 `showDeleteConfirm` 状态驱动的应用内居中模态弹层（`fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-8 backdrop-blur-sm`）；
   - 卡片外壳严格遵循现代几何层级规范：饱满大圆角 `rounded-2xl p-5`、实体主题底色 `var(--bg)`、纤细微边框 `1px solid var(--line)`，彻底杜绝白底弹窗的突兀感；
2. **操作分层与触觉按压反馈**：
   - 标题与描述清晰传达阅后即焚语义：「删除分支」「确定删除该分支对话吗？主对话不受影响，此操作不可撤销」；
   - 底部按钮采用主次分明排版：取消按钮为浅底中性胶囊（`bg-bg-panel`），确认按钮为实色危险红钮（`bg-err text-white`），均配备 `active:scale-[0.98]` 触觉反馈；
   - 支持点击外部遮罩自然取消退出；
3. **独立返回键栈帧管理**：
   - 声明 `useBackIntercept(showDeleteConfirm, () => setShowDeleteConfirm(false), { modal: 'sidechat-delete-confirm' })`；
   - 当删除确认弹窗打开时，用户按系统返回键优先收起确认弹层，绝不连带触发底层 Sidechat 覆盖层退出，实现先进后出（LIFO）的多层级弹框回退闭环。

### 3.3 发送按钮状态机与多态对齐
- 发送按钮接入统一状态机判定：
  ```tsx
  disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0)}
  ```
- 只要首屏已加载且（有文字输入、或正在语音录音、或已添加图片附件），发送按钮立即点亮；
- 执行态展示实色背景与 15px `BrandSpinner`，回合进行态支持一键点击停止按钮中断生成。

---

## 4. 研发与架构规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 中沉淀第 122 条强制架构契约：
> **移动端 Sidechat 语音输入闭环与删除应用内弹窗契约（强制）**：移动端 Sidechat 迷你 composer（`SideChatOverlay`）语音输入必须与主会话同构接入 `VoiceInputOverlay` 附着微抽屉与录音状态机，发送或切分支时自动结束录音并回显完整文本，系统返回键优先拦截停止录音；删除分支严禁调用系统原生 `window.confirm`，必须采用应用内自定义居中模态弹层（`showDeleteConfirm`），并由 `useBackIntercept` 挂载独立返回键栈帧安全退出。

---

## 5. 自动化验证与代码质量

1. **移动端单测回归**：
   - 移动端 Vitest 测试套件全量通过，覆盖语音录制结束回显、直接发送收敛、系统返回键拦截等用例；
2. **静态类型与构建校验**：
   - 移动端 `tsc --noEmit -p mobile/tsconfig.json` 100% 零错误通过；
   - 桌面端 `npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard 守卫）全绿通过；
   - 移动端生产打包 `npm --prefix mobile run build` 成功完成。
