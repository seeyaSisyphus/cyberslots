# 4.148 移动端定时任务与赛马发令输入框语音输入（STT）· 提交自动收录防丢 · 弹层生命周期安全销毁与系统返回键分层拦截

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 语音转写 / 定时任务 / 大模型赛马 · 涉及端：移动端 PWA / 手机浏览器 · 模块编号：§4.148

---

## 一、背景与用户痛点

在 CyberSlots 移动端 PWA 中，实时语音转文字（STT，§4.93）已在主会话输入框（Composer）中实现极简预签名 WebSocket 直连与流式转写体验。用户通过手机麦克风可以高效输入长段自然语言 Prompt。

然而，随着移动端向全功能作业演进，用户在手机端配置**定时任务（CronSheet，§4.95）**以及发起**多模型竞争赛马（RaceFireSheet，§4.20 / §4.144）**的工作流越来越高频。这两个场景均需编写详尽复杂的长文本提示词（Prompt）：
1. **输入场景能力割裂（功能设计遗漏）**：
   - 会话 Composer 支持麦克风实时转写，但定时任务创建/编辑表单与赛马发令弹层此前均未规划麦克风入口；
   - 触屏用户在手机虚拟键盘上敲击复杂长任务提示词与定时指令极其痛苦，破坏了移动端独立作业闭环。
2. **在途录音直接提交时的文本丢失隐患**：
   - 用户在按下麦克风边说边核对表单，说完后往往习惯直接点击底部的「保存/执行」或「发令 ▶」主按钮；
   - 若未设计提交时的在途转写文本同步收录机制，尚未触发最终 final 帧的 interim 文本或刚转写出的内容会被表单直接忽略，导致用户说了一大段但提交的 Prompt 为空或残缺。
3. **弹层关闭与后台连接悬挂风险**：
   - 定时任务与赛马发令均为半屏或全屏贴底抽屉（Sheet dock）；
   - 用户在录音过程中如果意外点击背景遮罩退出、点关闭按钮或按 Android 系统返回键，若缺乏严密的生命周期清理机制，会导致后台麦克风音频采集流与云端 ASR WebSocket 持续悬挂推流，造成电量与 API 额度浪费，且可能在弹层重新打开时产生竞态写回污染。

---

## 二、核心架构与分层落地

本轮改动对齐了移动端语音转写的统一交互规范与状态机契约，并在 `CronSheet` 与 `RaceFireSheet` 中完成像素级同构接入：

### 1. 定时任务表单语音转写接入（`mobile/src/components/CronSheet.tsx`）

- **单手黄金热区与无障碍状态**：
  - 在 `TaskForm` 的 Prompt 文本框区域右上角/右下角集成轻量麦克风控制按钮；
  - 空闲状态展示灰底麦克风图标（`<Mic size={13} />`），具备 `aria-label` 与 `aria-pressed={sttActive}` 无障碍标注；
  - 录音激活状态就地平滑变形为红底白方块（`<Square size={11} fill="currentColor" />`），附带 `voice-recording-glow` 呼吸光晕与触感反馈（`haptics.impact('light')`），支持点击原位停止。
- **动态声浪浮层与选区智能替换**：
  - 录音激活时在输入区域上方浮出轻柔毛玻璃卡片 `VoiceInputOverlay`，展示 5 根根据麦克风音量律动的金色声浪柱（`VoiceWaveform`）与实时跳字（`sttLiveText`）；
  - 结合 `spliceVoiceText` 与文本选区跟踪（`TextSelection`），支持在光标位置精准插入或覆盖选中文本，中文相接不加空、英文数字智能加空，写回后光标自然跟随至插入末尾。
- **有效性校验联动**：
  - `hasPrompt` 与 `canSave` 校验逻辑纳入语音状态：`Boolean((task.prompt?.trim()) || (sttActive && (sttFinalText.trim() || sttInterim.trim())))`，允许用户纯靠语音输入且在未停止前即可激活保存按钮。

### 2. 赛马发令抽屉同构接入与状态收敛（`mobile/src/components/RaceFireSheet.tsx`）

- **Prompt 区域无缝嵌入**：
  - 发令任务输入框右下角绝对定位集成麦克风切换按钮；
  - 同样复用 `STTClient`、`VoiceInputOverlay` 与 `spliceVoiceText`，保持与会话页、定时任务页一致的操作心智与视觉语言。
- **防御性数据收敛**：
  - 在 `engineOptionsFor`、`engineLabel` 与引擎列表到达回调中引入 `Array.isArray(engines)` 防御性保护，避免异常数据结构导致渲染中断；
  - 补齐 `aria-pressed` 状态与 `duration-150` 过渡。

### 3. 在途录音直接提交自动收录防丢与两段式结算机制（`finishVoiceInput` & `completeVoiceFinish`，契约 167）

- **问题场景**：用户在录音状态下直接点击 CronSheet 的「保存并执行 / 保存」或 RaceFireSheet 的「发令 ▶」按钮，或者在停止录音后的异步冲刷窗口期间直接提交。
- **两段式收尾与强一致结算设计**：
  - **异步冲刷窗口（`finishVoiceInput`）**：用户主动点击麦克风停止录音时，系统仅停止推流并开启最长 600ms 的 Graceful Flush Window，不递增 epoch，浮层保持展示，继续吸纳云端 ASR 回冲的句尾稳态结果；收到 `onStopped` 信号（final=1 / 断连 / 600ms 到点）自动触发落框；
  - **同步强制结算（`completeVoiceFinish`）**：在 `handleSubmit` 或 `submit` 提交入口，以及关闭抽屉或快速重新开启录音时，前置执行 `completeVoiceFinish`，强行注销旧纪元、停止音频推流与麦克风采集，将最新已确认文本与在途 interim 经 `spliceVoiceText` 立即一次性合并回填光标处，并返回合并后的完整 Prompt 文本直接供提交 payload 使用；
  - **分句提升与迟到去重**：新分句（`slice_type === 0`）到来时若上一句 final 缺失，自动提升 interim 进入稳态；服务端迟到的 final 经 `sentenceDedupeKey` 句读与空白归一化去重平滑吸收；
  - **效果**：用户说话完毕无需手动先点「停止」再点「发令」，单次点击发令或保存自动收录所有语音内容并提交，冲刷窗口与提交动作无缝交接，杜绝丢字。
### 4. 弹层关闭生命周期安全销毁与物理返回键分层拦截

- **弹层关闭安全清理**：
  - 在 `useEffect` 监听 `open` 状态变化：一旦检测到弹层关闭（`!open`）或组件卸载（unmount），立即执行：
    1. `sttEpochRef.current += 1`（递增纪元代数，废弃所有在途的异步转写回包，杜绝竞态写回）；
    2. `sttClientRef.current?.abort()`（立即掐断麦克风推流与 WebSocket 连接）；
    3. `sttActiveRef.current = false` 并重置所有 React 状态；
  - 彻底根除用户直接关闭弹层后麦克风在后台偷跑或下次打开时污染输入框的问题。
- **系统返回键分层拦截（`useBackIntercept`）**：
  - 建立严格的分层拦截契约：
    1. 首层拦截：若正在语音录音（`open && sttActive`），按下系统返回键优先调用 `stopVoiceInput` 停止录音，保持当前弹层不关闭；
    2. 次层拦截：语音未激活时，返回键依次关闭内部策略选择器、引擎选择器；
    3. 顶层拦截：所有内部子状态收起后，返回键才关闭发令/定时任务弹层本体。

### 5. 局域网中继静态资源即时热生效机制

- 本地打包桌面端运行环境（`dist/win-unpacked`）自带独立的局域网中继静态资源目录（`resources/relay-server/mobile`）；
- 扩展 `scripts/deploy-lan.mjs` 机制，在构建移动端产物后自动同步至运行中桌面的对应静态资源目录；
- 利用局域网 Web 服务的动态磁盘按需读取特性，实现手机端免重启桌面即可通过下拉刷新即时加载最新的语音输入交互。

---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 28 条与第 167 条沉淀表单级语音接入与两段式结算契约：

> 表单/子抽屉场景（如定时任务 CronSheet 与发起赛马 RaceFireSheet）接入语音输入必须同构遵循单手黄金热区与无障碍规范；录音期间直接点击保存/提交/发送按钮必须同步收录在途已识别与临时文本（两段式收尾 completeVoiceFinish），杜绝文本丢失；弹层关闭或组件卸载必须主动 abort 客户端连接并递增 epoch 销毁生命周期，防麦克风与异步回调悬挂。（AGENTS.md 契约 28 & 契约 167）
---

## 四、自动化测试与验证

1. **新建专项单元测试套件**：
   - `mobile/src/components/CronSheet.voice.test.tsx`：
     - 测试 1：Prompt 输入框显示语音输入按钮，点击后开始录音并展示 VoiceInputOverlay；
     - 测试 2：录音中直接点击保存按钮，自动收录转写文本并触发提交。
   - `mobile/src/components/RaceFireSheet.voice.test.tsx`：
     - 测试 1：发令面板打开时 Prompt 输入框显示语音输入按钮，点击后开始录音并展示 VoiceInputOverlay；
     - 测试 2：录音中直接点击发令按钮，自动收录转写文本并提交发起赛马。
2. **测试与类型检查结果**：
   - `npx vitest run mobile/src/services/stt/STTClient.test.ts mobile/src/components/CronSheet.voice.test.tsx mobile/src/components/RaceFireSheet.voice.test.tsx`：9/9 测试全部通过（覆盖定时器生命周期看门狗、冲刷窗口派发、表单中录音与提交自动同步收录）；
   - `npm run build:mobile`：移动端 TypeScript 编译与 Vite 生产构建零错误；
   - `npm run typecheck`：Node 与 Web 双配置类型检查零错误；
   - 局域网 Web 访问验证：HTTP 200，入口脚本指向上线版本。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
