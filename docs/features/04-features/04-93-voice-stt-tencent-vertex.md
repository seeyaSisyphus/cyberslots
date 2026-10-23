# 4.93 实时语音识别（STT）服务 · 双 provider（腾讯云 ASR 预签名直连 / Vertex Gemini Live 短令牌直连）· 协议时序/握手契约修正 · 移动端 16kHz PCM 实时流式转写与浮层声浪交互重构

> 2026-08-29 落地 · 2026-09-26 回归双 provider · 极简轻量、零中继转发的跨端实时语音转文字（STT）体系：桌面主进程为两条链路**分别**签发凭据 —— 腾讯云走纯内存 HMAC-SHA1 预签名 URL（`stt.getTencentSignedUrl`），Vertex 走 Service Account 换取的 1 小时短期 `access_token`（`stt.getVertexToken`）；两条链路的**音频都不过桌面**。2026-08-29 曾整体移除 Vertex AI / OpenAI 兼容 / 原生驱动以及桌面音频中继代理，2026-09-26 按用户要求以**零中转直连**形态回归 Vertex（非恢复当年那套音频中转），并把配置入口归位桌面；设置页提供独立「语音输入」配置子页与麦克风实时调试器；移动端 PWA 基于 Web Audio API 采集 16kHz 16-bit Mono PCM 音频按约 100ms 分块，经统一工厂按 provider 分派到腾讯云 ASR v2 或 Vertex Live 的 WebSocket 双向流式识别；严格遵循各服务官方协议规范，收口 AppId 必填强校验、服务端 `code=0` 握手确认首帧推流时序与错误码无损透传，配合全局 React ErrorBoundary 错误兜底卡片，提供毫秒级低延迟与高精度的中英文语音输入体验；移动端转写浮层经历纯净化与单手人体工学交互重构，左侧由音量驱动的音频波浪脉冲实时律动，录音按钮右移至发送按钮左邻大拇指黄金操作区。

---

## 背景与根因

用户需要跨桌面端与移动端的高精度、低延迟实时语音转文字输入能力，支持中英文混说、专业术语热词识别与跨网络环境的稳定连接：

### 1. 架构演进与极简预签名直连（彻底移除中继与冗余引擎）
- **传统桌面中继瓶颈**：若移动端录音先发给桌面 Electron 主进程、再由桌面转发给云端 ASR，会造成「移动端录音 → 桌面转发 → 云端识别 → 桌面回包 → 移动端上屏」的双重网络往返与桌面 CPU/带宽额外消耗；
- **腾讯云 ASR 预签名直连（WebSocket API v2）**：桌面端仅负责存储密钥并纯内存计算 HMAC-SHA1 预签名 WebSocket URL，移动端直接连接腾讯云 `wss://asr.cloud.tencent.com/asr/v2/{appId}`，实现零中继转发、毫秒级临时结果（`interim`）流式上屏与确定结果（`final`）上屏；
- **架构极简收敛（2026-08-29）**：移除 Vertex AI（Gemini 驱动、VertexAuth、代理探测）、OpenAI 兼容与系统原生驱动抽象（`types.ts`、`STTService.ts`、`TencentAsrLiveDriver.ts`、中继 RPC 端点 `stt.liveStart/liveChunk/liveEnd/liveAbort/getToken/importVertexCredentials` 全部删除），全链路收敛为高可用、低延迟的腾讯云 ASR 独占预签名直连架构。
  **2026-09-26 修订**：按用户要求**以零中转直连形态回归 Vertex**（见本篇 §⑪）—— 恢复的**不是**被删掉的那套「手机 → 中继 → 桌面 → 云端」音频中转（该删除理由今天依然成立：双重往返 + 桌面 CPU/带宽消耗，且 relay 禁止 client→host 二进制帧、音频只能 base64 膨胀 4/3），而是「桌面持 SA JSON 签短期令牌、手机凭 token 直连、音频不过桌面」的新形态；同时把配置入口从手机归位到桌面（认证与存储本就在桌面）。

### 2. 根因分析（黄金判据：功能设计遗漏与协议契约收口）
1. **腾讯云 ASR 握手协议契约遗漏与 1006 异常断开（功能设计遗漏与协议契约收口）**：
   - **AppId 缺失**：腾讯云 ASR WebSocket API v2 规范要求 URL 路径必须携带 AppId（`wss://asr.cloud.tencent.com/asr/v2/{appId}`），此前 AppId 被错误标记为选填导致路径残缺，触发服务端直接拒绝握手断连；
   - **推流时序违规**：此前在 WebSocket `onopen` 触发后立即推送 PCM 音频分片，违反官方 SDK「必须等待服务端下发首帧 `{"code":0,...}` 确认（`OnRecognitionStart`）后方可开启识别推流」的时序要求，易触发服务端协议违规中断；
   - **错误码被 1006 掩盖**：腾讯云在关闭连接前会先推送包含具体失败原因（如签名过期、参数非法、权限不足）的 JSON 帧，此前断连逻辑被 `onclose` 的 1006 异常关闭事件粗暴覆盖为「连接意外断开 (code=1006)」，掩盖了真实根因；
   - 修复：AppId 改为强校验必填（桌面/移动设置页标注红星必填，签名与 RPC 校验兜底）；移动端重构握手状态机，等服务端首帧 `code === 0` 确认后再进入 ready 状态并启动推流；引入 `lastServerError` 缓存，在断连时精确透传服务端原始错误信息。
2. **移动端实时语音输入链路与错误兜底缺失（功能设计遗漏）**：
   - 移动端此前缺失 Web Audio 录音采集与云端 ASR 实时流式交互链路；
   - 补齐：移动端 `AudioCapture.ts` 实现 16kHz PCM 麦克风重采样，`STTClient.ts` 调度预签名直连与状态机；引入 `mobile/src/components/ErrorBoundary.tsx` 错误边界组件与全局异常监听，杜绝渲染崩溃白屏。
3. **移动端浮层层级冗余与单手操作割裂（交互设计遗漏与体验收口）**：
   - 浮层自带多余的停止行与独立大停止按钮，录音按钮位于左侧工具栏导致声浪挤压模型选择器且单手持机大拇指无法触达；
   - 优化：浮层彻底瘦身为单层毛玻璃卡片（`VoiceWaveform` 音量脉冲律动），录音按钮右移至发送按钮左邻 Thumb Zone 黄金热区并实现原地变形停止。

---

## 落地细节

### ① 桌面端 HMAC-SHA1 鉴权与预签名 URL 签发（`src/main/stt/tencent/TencentAsrAuth.ts`）
- `buildTencentAsrWsUrl` / `createTencentAsrSignature`：基于腾讯云 v2 鉴权规范，纯内存组装鉴权参数并执行 HMAC-SHA1 签名，生成带有效期的 `wss://asr.cloud.tencent.com/asr/v2/{appId}?signature=...` 直连 URL；
- 校验强化：必须包含有效 `secretId`、`secretKey` 与 `appId`，缺任一项立即抛出明确错误提示；
- 支持引擎模型切换（`16k_zh` / `16k_zh_large` / `16k_en` / `16k_yue` / `16k_ja` / `16k_ko`）、热词表 ID（`hotwordId`，腾讯云控制台热词表标识）、标点过滤、顺滑过滤与数字转换参数。

### ② 桌面端独立设置页（`src/renderer/src/components/SettingsVoice.tsx`）
- 设置页「工具」分组下新增「语音输入」（`tool-voice`，Mic 图标）；
- 凭据管理：腾讯云 SecretId/SecretKey 密文切换、AppId（必填标星）、模型引擎选择、数字转换/标点过滤细项配置；
- 麦克风实时音量调试器与设备状态监测。

### ③ 远程 RPC 与移动端流式采集直连（`mobile/src/services/stt/` + `rpcHandler.ts`）
- 远程 RPC 接口：`stt.getTencentSignedUrl`（获取预签名直连链接，主进程只计算签名，音频绝不过桌面）；
- `AudioCapture.ts`：基于 Web Audio API `AudioContext` 与 `ScriptProcessorNode` / `AudioWorklet`，将麦克风输入重采样为 16000Hz 16-bit Mono PCM，按 200ms 分块流式输出二进制 ArrayBuffer；
- `STTClient.ts`（协议时序与错误透传收口）：
  - 向桌面申请预签名 URL 后建立 WebSocket 直连；
  - **时序对齐**：监听首帧 `message`，收到 `code === 0` 服务端确认后再触发 `onReady()` 开启麦克风推流；
  - **错误透传**：捕获服务端返回的非 0 错误帧存入 `lastServerError`，在 `onerror`/`onclose` 时完整透传服务端业务错误文案（如 `签名过期 (code=4001)`），杜绝被 1006 掩盖；
  - 实时接收 `slice_type` 临时（`interim`）与最终（`final`）文本，流式上屏至 Composer 输入框；
- 详尽全链路排查日志：桌面端记签发摘要（脱敏安全），移动端控制台 `[stt]` 记签名耗时、握手耗时、首帧确认与错误帧细节。

### ④ 移动端 React ErrorBoundary 错误兜底（`mobile/src/components/ErrorBoundary.tsx`）
- 新建错误边界组件，捕获所有子组件未捕获的渲染与生命周期异常；
- 崩溃时展示品牌化错误卡片、展示错误摘要与堆栈，提供「重试」与「重新载入」操作；
- `mobile/src/main.tsx`：根部包裹 `<ErrorBoundary><App /></ErrorBoundary>`，并注册全局未处理错误监听，方便手机 USB 调试与远程排查。

### ⑤ 移动端语音输入浮层瘦身与单手黄金操作区重构（`mobile/src/components/VoiceInputOverlay.tsx` & `mobile/src/pages/SessionPage.tsx`）
- **浮层彻底去冗余与去硬线**：彻底移除浮层底部第二行（删除「点击停止录音」文案与独立的黄色大停止圆钮），消除生硬水平分割线 `border-t`；整体采用纯净通透的单层毛玻璃圆角卡片（`color-mix(in srgb, var(--bg-panel) 90%, transparent)` + `backdrop-filter: blur(16px)`）；
- **音频波浪脉冲律动（`VoiceWaveform`）**：
  - **正在倾听态**：未开始说话时，左侧展示 5 根根据麦克风输入音量（0.0~1.0）实时计算高度的金色声浪律动柱，右侧居中展示 `正在倾听…`（连接语音服务时展示 `BrandSpinner` + `连接语音服务中…`）；
  - **实时跳字转写态**：一旦识别出 interim 文本，左侧保持声浪律动，右侧流式展现转写文字并紧跟金色脉冲光标 `▌`，自适应高度并支持多行滚动；
- **录音按钮右移至发送按钮左邻（大拇指黄金热区）**：
  - 录音按钮从原先左侧控件行（引擎/＋旁）移出，安置在**右下角发送按钮左邻**，与 `[↑ 发送]` 并列为 `h-9 w-9 rounded-full` 统一操作群组；
  - 左侧保持纯粹的会话配置区（`[引擎] [+] [Plan]` ... `[模型 ⌵] [深度 ⌵] [环]`），彻底解除声浪展开对模型名称与思考深度的横向挤压；
  - 符合右手持机大拇指舒适区（Thumb Zone）习惯：大拇指原地轻点开始录音，说话完毕原地轻点就地变形的红底白方块 `[⏹]` 停止录音，或右移 20px 立即发送，实现「点按录音 → 说话审阅 → 原地停止/发送」一气呵成。

### ⑥ 移动端语音输入光标定位插入与选区智能替换（`mobile/src/services/stt/sttInsert.ts` / `SessionPage.tsx` / `SideChatOverlay.tsx`）
- **问题根因**：此前语音识别结束时，简单采用 `base ? \`${base.trimEnd()} \${voiceText}\` : voiceText` 强行追加拼接在文本末尾；当用户在长文或句子中间调整了光标想要语音补词、或选中某段文字想语音替换时，转写结果被丢到最末尾，用户不得不手动剪切粘贴，体验严重割裂。属「移动端语音输入回显只按末尾追加规划、漏掉了光标定位与选区替换」的功能设计遗漏。
- **双重守卫光标与选区追踪（`recordSelection`）**：
  - **实时事件监听**：在 `<textarea>` 的 `onSelect`、`onClick`、`onKeyUp`、`onFocus` 事件上实时记录当前 `selectionStart` 与 `selectionEnd` 至 `sttSelectionRef`；
  - **启动主动快照**：在用户点击麦克风触发 `startVoiceInput` 时，主动对当前活跃输入框（主输入框或长文放大框）再次捕获光标，确保 100% 锁死录音前编辑点；未聚焦时兜底为末尾追加。
- **智能切片与语种分词防粘连算法（`spliceVoiceText`）**：
  - **光标在文本中间**：基于光标点拆分为 `before` 与 `after`，将语音文本插入其中；
  - **选区精准替换**：当 `start !== end` 时，选中的内容被语音识别结果直接覆盖替换；
  - **智能语种分词**：纯中文汉字相接时绝不添加多余空格，避免中文断裂；仅当英文/数字相邻相接时智能补充单空格（`padLeft`/`padRight`），防止英文单词与标识符粘连；已有空白符不重复添加；
  - **末尾追加兼容**：光标在末尾时保持追加分词空格，完全兼容历史行为与既有用例。
- **光标自动重定位与焦点同步**：
  - 语音回写后通过 `requestAnimationFrame` 自动调用 `setSelectionRange(newCursor, newCursor)`，光标无缝停驻在刚刚插入的语音文本末尾，用户可立即连贯打字或继续说下一句；
- 全量覆盖主输入框、长文放大弹层（`ExpandedInputSheet`）、分支侧聊（`SideChatOverlay`）、定时任务配置抽屉（`CronSheet`）与发起赛马抽屉（`RaceFireSheet`）全部五大语音入口。

### ⑦ 复杂表单场景语音接入与提交自动收录防丢（`CronSheet.tsx` / `RaceFireSheet.tsx`，详见 §4.148）
- **长 Prompt 表单同构赋能**：在定时任务（`CronSheet`）与发起赛马（`RaceFireSheet`）Prompt 区域同构复用 `VoiceInputOverlay` 与 `spliceVoiceText`，支持选区精准插入与单手黄金热区控制；
- **在途录音直接提交自动收录（`finishVoiceInput`）**：录音状态下点击「保存」或「发令 ▶」时，表单提交函数前置同步调用 `finishVoiceInput` 聚合最新在途识别文本，杜绝未停止录音即提交导致的提示词丢失；
- **弹层销毁安全清理与返回键分层拦截**：弹层关闭或卸载时主动调用 `abort()` 并递增 `sttEpochRef` 纪元代数，彻底防止麦克风后台悬挂；`useBackIntercept` 确保系统物理返回键优先停止录音，再退出弹层。

### ⑧ 移动端语音输入实时浮层流式预览与结束回显闭环（录音不污染输入框 · 发送自动收口 · 放大框语音同构）
- **问题根因**：
  1. 此前移动端在收到腾讯云 ASR `onFinal` 分句确认时，直接调用 `setInput(next)` 实时将确认文本写入 `<textarea>`，导致用户边说、输入框文字边跳动，破坏长文与复杂草稿的稳定阅读；
  2. 录音状态下想直接发走时，因输入框尚未回显文本导致发送按钮处于置灰禁用态（`disabled`），无法一键结束录音并发送；
  3. 放大输入框（`ExpandedInputSheet`）此前缺少语音输入入口。
- **录音期间严格不回显与浮层流式预览**：
  - 录音活跃态（`sttActive`）严格不调用 `setInput`，已确认的分句累计文本（`sttFinalTextRef`）与当前分句中间跳字（`sttInterim`）通过 `useMemo` 合成 `sttLiveText` 单向灌入 `VoiceInputOverlay` 毛玻璃浮层呈现，输入框保持原样；
  - 主动点停止、点浮层、按返回键或报错时，由 `finishVoiceInput()` 将累积识别文本一次性回显（`setInput`）至输入框，并同步重置 STT 状态机。
- **录音中点击发送自动收敛并投递**：
  - 发送按钮可用态收敛为 `canSend = Boolean(input.trim() || sttActive)`，录音期间保持激活可用；
  - `send()` 发送入口前置检测 `if (sttActiveRef.current)`，未结束录音时自动调用 `finishVoiceInput()` 停止录音、回显文本并提取最新完整文本直接投递发送。
- **放大输入框（`ExpandedInputSheet`）语音能力全量同构**：
  - 底部操作栏右侧（发送按钮左邻）挂载与主界面同构的麦克风按钮（空闲灰色麦克风 / 录音红底白方块呼吸态）；
  - 录音时在放大弹层标题下方挂载 `VoiceInputOverlay` 浮层；弹层内支持停止回显以及直接点击发送自动收口。

### ⑨ 移动端语音输入灵动微抽屉与高质感美学重构（`VoiceInputOverlay.tsx` / `SessionPage.tsx` / `mobile/src/styles/index.css`）
- **问题根因**：此前移动端语音浮层采用 `fixed inset-x-0 bottom-28` 固定魔法值悬浮在页面底部，在输入框单行、多行高度自适应变化或携带图片附件时，产生生硬的悬空断层甚至直接遮挡输入框占位符；且浮层带有实线边框与大投影，与下方输入卡片形成双层盒子（Box-in-Box）冲突；声浪波形（`VoiceWaveform`）在静音或小音量时所有柱高收缩为 3px，退化为横排 5 个句号点 `.....` 类似打字省略号，极具粗糙感；录音按钮缺乏收音状态的动态声波扩散反馈。属「移动端语音输入高质感视觉与空间层级」的功能设计遗漏与体验收口。
- **输入卡片附着微抽屉（Attached Drawer）**：
  - 彻底废除 `fixed bottom-28` 悬空定位，将 `VoiceInputOverlay` 重构为**紧贴输入卡片正上方的附着微抽屉**；
  - 无论键盘升起、输入框多行伸缩或携带图片草稿，浮层均随输入区域自适应升降，彻底根除悬空断层与遮挡；
  - 采用通透超轻毛玻璃：`color-mix(in srgb, var(--bg-panel) 84%, transparent)` + `backdrop-filter: blur(24px) saturate(160%)`；
  - 内嵌 `inset 0 1px 0 0 rgba(255, 255, 255, 0.16)` 顶边微高光内描边与柔和弥散阴影（`0 10px 30px -6px rgba(0,0,0,0.14)`），入场挂 `voice-card-enter` 弹性微上浮淡入。
- **拟物声浪与静音微波呼吸（`VoiceWaveform`）**：
  - 5 根声浪柱采用对称高斯正弦分布（`[5, 9, 15, 9, 5]px`），彻底杜绝静音态缩为横排点状方块；
  - 静音/倾听中，5 根柱子通过错峰 120ms 的 CSS `@keyframes voice-wave-idle` 保持优雅微幅呼吸起伏（Wave Shimmer），表达有生命的敏锐捕捉感；
  - 发声转写时根据麦克风输入音量（0.0~1.0）弹性拉伸高度，柱顶全圆角胶囊形，填充金色微渐变（`var(--brand-mid)` $\to$ `var(--brand-hi)`）与金辉微光晕。
- **倾听态流光与转写金色胶囊光标**：
  - 倾听态文案接入系统级 `.activity-text` 中性墨双层流光，右侧配备极简淡雅的「点按完成」微标；
  - 实时转写跳字态尾随 2px 细圆角金色发光胶囊光标（`.voice-cursor` / `@keyframes voice-cursor-glow`），容器内嵌静默平滑滚动条（`.scroll-quiet`）。
- **单手操作区录音按钮双层雷达波纹（Radar Ripple）**：
  - 录音激活态按钮挂载 `.voice-recording-active`，背后向外持续扩散出两层柔和同心半透明雷达波纹（`@keyframes voice-ripple-1/2`），显著提升单手操作区收音状态感知。

### ⑩ 移动端语音输入文字偶发丢失排查与两段式异步冲刷结算状态机（Graceful Flush Window · 客户端 stop 跨会话定时器生命周期看门狗 · 句尾冲刷不丢 · interim 自动提升防吞句 · 迟到 final 去重 · 同步结算落框 · AGENTS.md 契约 167）

- **业务背景与痛点根因**：
  用户在移动端 PWA 频繁使用语音输入（主会话、分支 Sidechat、定时任务 CronSheet、赛马发令 RaceFireSheet）录入长段提示词时反馈偶发丢字：整段录音说完点击停止后输入框依然为空，或者最后一截长句被腰斩丢失。排查确认三个时序与生命周期机制缺陷，属于**移动端语音识别异步收尾冲刷与两段式结算状态机的功能设计遗漏与架构收口**：
  1. **跨会话定时器看门狗缺失（主嫌疑）**：`STTClient.stop()` 内部挂载了 600ms 定时器用于接收服务端最终回包，但该定时器未保存引用、也未受生命周期注销管理。若用户在停止录音后 600ms 内再次点击麦克风说话（极高频的连续交互），上一轮遗留的定时器会在**新录音会话中段**静默触发 `cleanup()`，强行掐断新的 WebSocket 并关闭麦克风采集，且不抛出任何错误回调；此时 UI 浮层依然显示倾听中、按钮依然是红色方块，但底层采集和识别已被杀死，用户说完点击停止时 refs 为空，整段文字彻底丢失；
  2. **收尾时序倒错丢句尾**：旧版 `finishVoiceInput` 在停止录音的第一步就无条件递增 `sttEpochRef` 纪元，随后才向云端发送 end 帧；云端收到 end 帧后回冲的最后一截稳态识别结果（往往是句尾关键短语或结论）到达时全部撞上纪元守卫（`epoch !== sttEpochRef.current`）被当场丢弃；
  3. **interim 分句覆盖吞句**：云端 ASR 协议的 `onInterim` 是当前分句的「全量替换」语义，未定稿文本只能依赖 `slice_type=2`（final）转入累计；若某分句的 final 帧因网络抖动迟到或丢失，新分句（`slice_type=0`）开始时会直接将旧分句的 interim 覆盖抹除，导致前一句话在浮层与 refs 中凭空消失；
  4. **两段式收尾架构缺失**：各调用端将「停止录音推流」与「结算落框」强行焊死为一个同步操作，无法在异步冲刷期间继续接纳迟到尾包，且缺少关键动作（发送、提交、切分支、快速重开）时的强一致同步结算通道。

- **核心落地设计**：
  1. **STTClient 定时器看门狗与收尾信号（`mobile/src/services/stt/STTClient.ts`）**：
     - 维护 `stopTimer` 与 `stopFlushPending` 状态，在 `cleanup()` 与 `start()` 时主动调用 `clearTimeout(this.stopTimer)`，确保旧会话定时器绝不跨界杀死新录音；
     - 新增 `onStopped?: () => void` 回调接口：在收到 final=1、连接关闭或 600ms 兜底超时（任一路径先到即触发且只派发一次）时发出收尾冲刷完成信号；
     - `onInterim` 签名透传 `slice_type` 参数，且在 `slice_type === 0` 即使文本为空时也正常派发，便于上层捕获分句切换边界。
  2. **四端同构两段式收尾状态机（`SessionPage` / `SideChatOverlay` / `CronSheet` / `RaceFireSheet`）**：
     - **两段式解耦**：拆分为 `finishVoiceInput` 与 `completeVoiceFinish` 两层；
     - **冲刷窗口期（Graceful Flush Window）**：点击停止录音时仅触发 `finishVoiceInput`，停止麦克风推流并开启最长 600ms 冲刷窗口，**不递增 epoch**，浮层维持展示并继续吸纳服务端回冲的句尾稳态结果，冲刷结束收到 `onStopped` 自动落框（冲刷期内再点红按钮立即落框）；
     - **同步安全结算（`completeVoiceFinish`）**：关键操作（点击发送按钮、表单提交保存、切会话、切分支、关抽屉、组件卸载、或快速重新点麦克风开启新一轮录音）时，前置调用 `completeVoiceFinish`，强行注销旧纪元、停止采集、提取全部累积文本经 `spliceVoiceText` 一次性回填光标落框，杜绝任何路径文字丢失。
  3. **分句 interim 自动提升与迟到 final 归一化去重（`sttInsert.ts` 与各组件）**：
     - **分句提升防吞句**：新分句开始（`slice_type === 0`）时，若上一分句 interim 未收到 final 结算，自动将其提升转入累计稳态（`sttFinalTextRef`），防止新分句将未决文本直接覆盖；
     - **迟到 final 归一化去重（`sentenceDedupeKey`）**：去除文本首尾两端的空白符与常见中英文句读标点（`。，！？；：、,.!?;:'"“”‘’…—~·`），服务端迟到的 final 帧若与已提升的稳态内容同义，去重后平滑吸收，避免产生双份重复文字；且结算时不再误清当前分句的 interim。
  4. **研发契约固化（`AGENTS.md` 契约 167）**：
     - 严格约束 `STTClient.stop()` 内部定时器清理责任，规范移动端全场景语音输入停止收尾必须遵循「异步冲刷窗口 + 关键动作同步结算」两段式状态机。

### ⑪ STT 双 provider 回归（腾讯云 / Vertex Gemini Live 并存 · 零中转短令牌直连 · 配置入口归位桌面）

- **业务背景与判据**：
  2026-08-29 曾把 STT 收敛为腾讯云独占并整体移除 Vertex 链路（见本篇开篇）。本轮用户重新引入 Vertex —— 但**不是**恢复当年那套「手机→中继→桌面→云端」的音频中转，而是要求「手机端零中转直连」；用户同时明确「认证与存储都在桌面，手机只消费签发的令牌」，故配置入口也必须落在桌面。
  判据为**功能设计遗漏（补齐第二 provider 与配置入口归位）**：单 provider 时代的假设（实例可缓存、provider 不会被改、配置入口在哪都行）在双 provider 下逐条失效。
  真机探针先证实了可行性边界（`scripts/probe-vertex-live.mjs`，真实 SA 凭据 + 真实端点，3×1 矩阵）：**`?access_token=` 查询参数可用**（612ms）、`Authorization` 头可用但**浏览器设不了**（`new WebSocket()` 只接受 url + protocols）、`Sec-WebSocket-Protocol` 被服务端拒绝（`Server sent no subprotocol`）。故浏览器侧唯一可行通道是查询参数 —— 这也决定了 token 必须是短期的。

- **① 共享协议（`src/shared/stt.ts`）** —— `STTProviderType` 扩为 `'tencent-asr' | 'gemini-vertex'`（`DEFAULT_STT_PROVIDER` 保持腾讯云）；新增 `VertexCredentials` / `PublicVertexCredentials` / `STTLiveSessionOptions`，以及端点与报文组装的**纯函数单一真源**：`buildVertexLiveHost`（`global → aiplatform.googleapis.com`；`us`/`eu → aiplatform.{loc}.rep.googleapis.com`；其余 `{loc}-aiplatform.googleapis.com`）、`buildVertexLiveUrl`、`buildVertexModelPath`、`GEMINI_TRANSCRIBE_LIVE_MODEL`（`gemini-3.5-transcribe-live-preview`，**Vertex 侧模型 ID 与 AI Studio 侧不同名**）。另有 `normalizePrivateKeyPem` / `parseVertexServiceAccountJson` / `resolveVertexCredentialsPatch` 三个纯函数 —— 桌面渲染层、桌面 sanitize、手机 RPC **三处共用同一口径**，杜绝双端解析漂移。

- **② 桌面持凭据并签发短期令牌（`src/main/stt/vertex/VertexAuth.ts` + `rpcHandler.ts`）** —— 私钥**只存桌面** `settings.json`；`createVertexJwtAssertion` 用 node `crypto` 纯 RS256 签 JWT（不引 Google SDK），`getVertexAccessToken` 换 OAuth2 token 并缓存（提前 5 分钟视为过期）；新增 RPC `stt.getVertexToken` **只回 token / project / location / model**，私钥绝不出现于任何返回值、事件或公开投影（`toPublicSettings` 只给 `hasPrivateKey` 布尔）。
  **`?access_token=` 的权衡已写入注释**：token 会进 URL、可能落中间设备日志，故必须短期（1 小时）且由桌面按需签发，绝不用长期凭据。

- **③ 手机端直连客户端（`mobile/src/services/stt/VertexLiveClient.ts`）** —— 复用既有 `AudioCapture`（16kHz/16-bit/mono/约 100ms 分块，与 Gemini 要求**完全一致，采集层零改动**），协议层换为 Vertex Live：setup 帧用 `generationConfig.responseModalities: ['TEXT']` + `inputAudioTranscription`（**转写模型的配法与对话 agent 不同**），音频帧为 `realtime_input.audio.{mime_type,data}`，收 `interimInputTranscription`（投机性部分结果）/ `inputTranscription`（定稿）。
  **逐字搬用 `STTClient` 已验证的状态机**（这是上一版最值钱的部分）：`generation` 代际作废、`stopTimer` 跨会话看门狗、`stopFlushPending` 两段式收尾冲刷、迟到建连丢弃（gen + ws 双条件）、`safeDispatch` 组件回调异常隔离。

- **④ 统一工厂与 provider 键控（`mobile/src/services/stt/voiceClient.ts`）** —— `createVoiceClient(provider)` 按 provider 造实例；`resolveLiveOptions` 归一化两 provider 的回调形状（Vertex 无腾讯云的 `slice_type` 分句链，故 interim 归一为 `sliceType=1` —— 已核实**不丢句**：结算时 `completeVoiceFinish` 会把残留 interim 一并 join 落框）。
  `VoiceClientHolder` 按 **provider 键控**：provider 变化时 `abort()` 旧实例并重建。**这是必须的** —— 四个 composer 里 `CronSheet` / `RaceFireSheet` 是**常驻挂载**（只靠 `open` 属性控显隐、组件不卸载），旧实例缓存会跨 provider 切换存活，导致「切到 Vertex 后仍走腾讯云签名」或反之。

- **⑤ 配置入口归位桌面（`SettingsVoice.tsx` / `mobile/src/pages/SettingsPage.tsx`）** —— 桌面设置页补齐 provider 选择 + **整段 SA JSON 粘贴导入**（主路径）+ 逐字段兜底（projectId / location / clientEmail / privateKey，私钥留空 = 保留原有）；手机端**只保留 provider 切换 + 配置状态提示**（已配置则显示项目名，未配置则引导去桌面），删除全部凭据输入框 —— 与「认证与存储在桌面」的架构事实对齐。
  桌面粘贴框做**就地校验**：`parseVertexServiceAccountJson` 失败时显示错误行且不提交，避免畸形 JSON 静默无反应。

- **⑥ 桌面写入路径的凭据保全（`settings.ts`）** —— `sanitizeSTTSettings` 新增可选第二参 `currentVertex`：写入路径（`set()`）传入当前凭据，**加载期（migrate）不传**（维持「不完整即丢弃」的消毒语义）。修的是「用户在桌面全选删除 projectId 准备重输 → patch 带空字段 → 判为三字段不齐 → 整套凭据连同私钥被静默删除且重输也救不回」—— 该缺陷根因是**两条写入路径调用同一共享函数时兜底参数不一致**（手机 RPC 路径传了 `curVertex`，桌面路径漏传）。

- **⑦ 跨端设置广播补齐（`ipc.ts` + `index.ts`）** —— 桌面 `IPC.settingsSet` 此前**只写不广播**（手机 RPC `settings.update` 那条是广播的），而两条路径**共享同一 `settings.json` 真源** → 桌面改了识别服务，手机端一直拿旧快照渲染，甚至下次手机改设置时把桌面改动整表覆盖回去。`registerIpc` 新增 `broadcastSettings` 注入参数（`remote` 在它之后创建、拿不到），`index.ts` 接线为 `webContents.send(IPC.settingsChanged)` + `remote.push('settings.updated', toPublicSettings(next))`，与手机 RPC 路径**完全同口径**。

- **⑧ 敏感凭据清理** —— `scripts/probe-tencent-asr.mjs` 与 `src/main/stt/stt.test.ts` 中**硬编码的真实腾讯云密钥**改为环境变量 / 假凭据（该密钥仍存于历史提交，需用户自行轮换）；手机端 `SettingsPage` 里以泄露密钥前缀充当示例的 placeholder 一并清除。

- **⑨ 验证** —— **真机探针（真实凭据 + 真实端点）**：`scripts/probe-vertex-live.mjs` 判定三种认证通道可用性；真实中文语音（Windows SAPI 合成，7.2 秒 16kHz PCM）经仓库真实实现（`buildVertexLiveUrl` / `buildVertexModelPath`）直连 Vertex，**6/6 关键词命中**（`你好世界，这是一次语音识别测试，请把这句话转成文字。`，自动加标点），interim 增量 8 帧正常；从含**字面 `\n`** 的整段 SA JSON 走 parse → 归一化 → 真签 JWT → **真换 OAuth2 token 成功**（验证用户主路径可用）。
  回归锚点 **111 例**（`src/main/stt/` 6 + `VertexAuth.test.ts` 18 + `settings.sttVertex.test.ts` 14 + `rpcHandler.sttPatch.test.ts` 18 + `VertexLiveClient.test.ts` 11 + `voiceClient.test.ts` 12 + `sttInsert.test.ts` 9 + `STTClient.test.ts` 9 + `SessionPage.voice.test.tsx` 10 + `CronSheet/RaceFireSheet.voice.test.tsx` 各 2），`npm run typecheck` 三配置（node / web / mobile，含 hooks-guard / check-reuse / ui-guard）零错误。
  **可失败性自检（契约 203）**：① 去掉签名前归一化 → 4 条从三层同时报红；② `VoiceClientHolder` 忽略 provider 变化 → 2 条报红；③ blob 导入分支失效 → 2 条报红；④ 桌面 sanitize 去掉 current 兜底 → 3 条报红；⑤ 归一化失效 → 8 条报红。均还原后复绿。
  三轮独立对抗审核（含 opus 两轮）：第一轮 0 阻断 / 2 主要（字面 `\n` 私钥必炸、provider 切换不生效）已复现并修复；第二轮 0 阻断 / 0 主要，1 条主要（桌面清空字段删整套凭据）+ 3 条次要已修；第三轮 0 阻断 / 1 主要（同桌面凭据保全）已修并补锚点。
  **待用户实测**：手机 + VPN 真机端到端（本机只能验证到协议层与 Node 层，麦克风采集与手机跨境链路需实机确认）。
  **已知边界（协议事实，非缺陷）**：Vertex 流式不支持说话人分离、仅话语级时间戳；单会话上限约 10 分钟（未接 session resumption）；模型仅 `global` 区域可用，境内需代理。
---
## 验证

1. **单元测试与端到端回归验证**：
   - 运行 STT 核心与生命周期单测：`npx vitest run src/main/stt/stt.test.ts mobile/src/services/stt/STTClient.test.ts`（10 个用例全部 PASS，新增测试覆盖：快速重开不被旧定时器杀死、冲刷期 final 照常接收、final=1 与 600ms 超时两路触发 onStopped、slice_type=0 派发、空操作 stop 防御）；
   - 运行移动端光标插入与端到端单测：`npx vitest run mobile/src/services/stt/sttInsert.test.ts mobile/src/pages/SessionPage.voice.test.tsx`（18 个用例全部 PASS，新增 4 项时序回归用例：冲刷窗口句尾不丢、分句 interim 自动提升防覆盖、迟到 final 标点去重、冲刷期立即重开互不丢失）；
   - 运行定时任务与赛马发令语音单测：`npx vitest run mobile/src/components/CronSheet.voice.test.tsx mobile/src/components/RaceFireSheet.voice.test.tsx`（4 个用例全部 PASS，覆盖 Prompt 语音录音、直接提交自动收录文本与提交参数对账）；
   - 运行移动端全量单元测试：120 个测试套件 555 项用例 100% 绿灯全绿。
2. **TypeScript 类型检查与生产构建**：
   - 桌面端双配置：`npm run typecheck`（node + web + 162 个 hooks-guard 静态守卫）零错误通过；
   - 移动端类型检查：`cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误通过；
   - 移动端生产编译打包：`cd mobile && npm run build`（Vite 生产构建成功，所有 PWA 图标与 Splash 资源生成完备）。

## 改动文件清单

- `mobile/src/services/stt/STTClient.ts`（定时器生命周期看门狗、stopFlushPending 状态、onStopped 回调与 slice_type 透传）
- `mobile/src/services/stt/sttInsert.ts`（`sentenceDedupeKey` 分句句读与空白归一化判重纯函数）
- `mobile/src/pages/SessionPage.tsx`（会话主输入框两段式收尾状态机、Graceful Flush Window、快速重开与发送同步结算）
- `mobile/src/components/SideChatOverlay.tsx`（分支 Sidechat 迷你输入框同构两段式收尾、发送与切分支同步结算）
- `mobile/src/components/CronSheet.tsx`（定时任务 Prompt 输入框同构两段式收尾、保存与取消安全同步结算）
- `mobile/src/components/RaceFireSheet.tsx`（赛马发令 Prompt 输入框同构两段式收尾、直接发令与关闭安全同步结算）
- `mobile/src/services/stt/STTClient.test.ts`（新增 STTClient 生命周期、定时器回收、分片与冲刷测试套件）
- `mobile/src/pages/SessionPage.voice.test.tsx`（mock onStopped 触发，新增冲刷句尾不丢、interim 提升、迟到去重与连续重开 4 项回归用例）
- `mobile/src/components/CronSheet.voice.test.tsx`（mock onStopped 同步派发回归测试维护）
- `mobile/src/components/RaceFireSheet.voice.test.tsx`（mock onStopped 同步派发回归测试维护）
- `AGENTS.md`（沉淀契约 167 移动端语音识别异步收尾冲刷与两段式结算契约，更新规范 28）
- `src/main/stt/tencent/TencentAsrAuth.ts`（腾讯云 ASR 鉴权、AppId 必填强校验与预签名生成）
- `src/main/stt/stt.test.ts`（STT 鉴权与签名单元测试套件）
- `src/main/remote/rpcHandler.ts`（`stt.getTencentSignedUrl` 远程 RPC 路由与日志记录，中继与 Vertex RPC 清理）
- `src/shared/stt.ts`（共享 STT 类型定义收敛为腾讯云独占）
- `src/renderer/src/components/SettingsVoice.tsx`（桌面端独立语音设置子页面，AppId 必填标星）
- `src/renderer/src/components/SettingsView.tsx`（设置页工具分组挂载 `tool-voice`）
- `mobile/src/services/stt/AudioCapture.ts`（移动端 16kHz PCM 麦克风采集）
- `mobile/src/components/ErrorBoundary.tsx`（移动端 React 错误边界组件）
- `mobile/src/components/VoiceInputOverlay.tsx`（移动端转写灵动微抽屉、高斯拟物声浪、静音微波呼吸与流光跳字）
- `mobile/src/styles/index.css`（语音抽屉入场、声浪微波、金色光标与雷达波纹关键帧动画）
- `mobile/src/pages/SettingsPage.tsx`（移动端设置页语音配置收敛）
- `mobile/src/store/remoteStore.ts`（移除 sttMode 路由持久化残留）
- `mobile/src/main.tsx`（错误边界挂载与全局错误监听）
- `mobile/src/services/stt/sttInsert.test.ts`（光标插入算法 9 项全覆盖单元测试）
- `src/shared/stt.ts`（双 provider 类型与数据模型；Vertex 端点/报文组装、SA JSON 解析与私钥归一化的**纯函数单一真源**）
- `src/main/stt/vertex/VertexAuth.ts`（RS256 JWT 签发、OAuth2 token 交换与缓存、`issueVertexClientToken`；re-export 共享解析函数）
- `src/main/stt/vertex/VertexAuth.test.ts`（18 例：JWT 断言、token 缓存、错误路径、字面 `\n` 私钥归一化端到端）
- `src/main/config/settings.sttVertex.test.ts`（14 例：桌面 sanitize 的双 provider 消毒、字面 `\n` 归一化、**写入路径凭据保全**、provider 不被强制收敛）
- `src/main/remote/rpcHandler.sttPatch.test.ts`（18 例：远程补丁消毒的凭据保全、整段 SA JSON 导入优先级与降级、投影形态补丁不抹凭据）
- `mobile/src/services/stt/VertexLiveClient.ts`（Vertex Live 直连客户端：复用 `AudioCapture`，沿用 `STTClient` 的代际作废/收尾冲刷/异常隔离状态机）
- `mobile/src/services/stt/VertexLiveClient.test.ts`（11 例：端点组装、setup 报文、transcript 提取）
- `mobile/src/services/stt/voiceClient.ts`（provider 中立工厂 `createVoiceClient` / `resolveLiveOptions` + **按 provider 键控**的 `VoiceClientHolder`）
- `mobile/src/services/stt/voiceClient.test.ts`（12 例：provider 分派、回调归一化、holder 切换作废重建）
- `scripts/probe-vertex-live.mjs`（Vertex Live 认证通道真机探针：`Authorization` 头 / `?access_token=` / `Sec-WebSocket-Protocol` 三模式矩阵；凭据只从参数或环境变量读，不落库不硬编码）
- `docs/features/04-features/04-93-voice-stt-tencent-vertex.md`（本功能详解文档）
- `docs/features/04-features/README.md`（模块总表 4.93 标题对齐）
- `docs/features/index.md`（总指引更新）
- `docs/features/00-changelog.md`（变更记录更新）

## STT 状态机 4 合 1 与 useT 引用稳定（2026-10-23 追加）

**背景与判据（功能设计遗漏补齐）**：SessionPage / SideChatOverlay / RaceFireSheet / CronSheet 四处各维护一份约 230 行的 STT 状态机（`VoiceClientHolder` + `sttEpochRef` + `sttFinishingRef` + 800ms 冲刷定时器 + `completeVoiceFinish` / `finishVoiceInput` / `startVoiceInput`），且后三处漏掉 SessionPage 的「异常路径下仍有未结算文本时先落框再开新录音」防丢字修复。本轮新增 `mobile/src/hooks/useVoiceInput.ts`，以 SessionPage 完整实现为基准收口四处，差异通过 `getBaseText` / `commitText` / `getSelection` / `onError` / `resetOnSessionChange` / `hapticOnStop` 注入；`useT()` 同时改为 `useCallback([locale])`，避免移动端 `ctx` memo 被每次渲染的新 `t` 击穿。

**验证**：`useVoiceInput.test.tsx` 3 例（重开先结算、800ms 兜底、跨会话 owner 写回）+ 四处消费点 `SessionPage.voice` / `RaceFireSheet.voice` / `CronSheet.voice` / `SideChatOverlay.attachments` 全绿；`typecheck:mobile` 0 错误。**待用户实测**：主对话/分支/赛马发令/定时任务四端录音、停止、重开、切会话均不丢字。

> [← 返回总览](../index.md)
