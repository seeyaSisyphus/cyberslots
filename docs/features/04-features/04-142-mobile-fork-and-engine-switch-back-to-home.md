# 4.142 手机端切换引擎与 Fork 分支系统返回键直达首页与草稿无损继承

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 对话管理 / 路由与返回键 / 草稿继承 · 涉及端：移动端 PWA / 手机浏览器 · 模块编号：§4.142

## 一、背景与用户诉求

在 CyberSlots 移动端（PWA / 手机 Web）中，用户在与 AI 交互过程中常常需要：
1. **「创建分支」**（`forkChat`，在标题 ⋯ 操作菜单中发起）：把当前对话克隆进独立分支进行实验；
2. **「切换引擎」**（`forkToEngine`，在标题 ⋯ 菜单或引擎选择抽屉中发起）：将当前上下文无缝分叉给另一引擎（如从 Codex 切换到 Kimi/Oh My Pi）。

用户在实机使用中反馈了一个严重的导航心智断层：
> **「手机端切换引擎或者fork对话的话。 按系统返回键。 现在是返回了主对话。 能否不要再返回主对话，直接返回首页呢？」**

在移动端用户的直觉心智中：
- 首页（`#home`，会话列表）是整个应用的根级母体；
- 无论是直接打开主会话，还是后续派生出的分支或新引擎会话，它们在页面层级上都是**平级**的独立对话视窗；
- 会话页左上角的返回按钮（`<button aria-label="返回首页">`）点击即直接返回首页（`location.hash = '#home'`）；
- 但当用户按下手机底部的系统物理返回键、全面屏侧滑手势返回或浏览器后退按钮时，界面却出乎意料地倒退回溯到了刚刚的主对话，必须连续按两次返回键才能艰难回到会话列表。

---

## 二、根因分析

### 1. 派生跳转采用 `location.hash` 压栈破坏了线性历史栈（功能设计遗漏）
- 在此前 `SessionPage.tsx` 的实现中，`forkToEngine` 和 `forkChat` 在异步 RPC 成功后均直接采用了：
  ```ts
  location.hash = `#session/${r.newSessionId}`;
  ```
- 浏览器会将对 `location.hash` 的直接赋值视作普通的深度链接下钻导航，并在 `window.history` 栈中推入（`pushState`）一条全新的历史条目；
- 此时移动端浏览器的历史栈结构演变为：
  $$\text{Entry 0: \#home} \longrightarrow \text{Entry 1: \#session/原主会话} \longrightarrow \text{Entry 2: \#session/新派生会话}$$
- 当用户在 Entry 2（新派生会话）中按下系统物理返回键时，浏览器原生触发 `history.back()`，当前条目出栈，露出了处于下方的 Entry 1（原主会话）；
- 这不仅完全打破了移动端会话视窗「离开对话即返回列表」的黄金心智，且在用户进行了多次切换引擎或连续 Fork 时，会造成返回历史深达 3~5 层的回溯死循环。

### 2. 抽屉虚拟历史拦截与异步 RPC 之间存在时序竞态
- 在 `forkToEngine` 场景下，用户首先点击唤起引擎选择器抽屉（`showEnginePicker` 为 true）；
- 移动端系统返回拦截机制 `useBackIntercept` 在抽屉打开时压入了一条虚拟历史记录（`history.pushState({ modal: 'engine-picker' })`），以保证用户在抽屉可见时按返回键只关抽屉而不退出对话；
- 原实现将 `setShowEnginePicker(false)` 放在了 `await client.call('session.forkToEngine')` 之后；
- 若在 RPC 返回后才关闭抽屉并修改路由，此时当前历史帧处于抽屉的虚拟条目上，关闭抽屉的微任务与路由跳转同一事件循环交错，导致虚拟条目与主会话条目双重残留，进一步加剧了系统返回键的混乱。

---

## 三、架构与核心设计

为根除回溯原主会话问题，本轮重构从**路由替换机制**与**弹层生命周期前置清理**两个维度彻底收口：

```
【修改前：pushState 压栈导致回溯】
Entry 0: #home ──> Entry 1: #session/主会话 ──> Entry 2: #session/新分支
                                                       │
                     [按手机系统返回键] <───────────────┘
                               │
                               ▼
                     回到 Entry 1 (主会话) ❌

【修改后：replaceState 覆盖历史栈单向直达】
Entry 0: #home ──> Entry 1: #session/主会话
                         │
                         ▼ [replaceState 覆盖替换]
Entry 0: #home ──> Entry 1: #session/新分支
                         │
                         ▼ [按手机系统返回键]
                   回到 Entry 0 (首页列表) ✅
```

### 1. 派生会话全面改用 `replaceState` 原位覆盖主会话历史
- **创建分支（`forkChat`）**：
  在 `session.fork` 成功返回新分支投影后，废弃 `location.hash = ...`，全面升级为：
  ```ts
  history.replaceState(null, '', `#session/${r.sessionId}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  ```
  `history.replaceState` 原地修改当前历史帧的 URL，不改变历史栈长度；原主会话条目在浏览器历史中被完全覆盖抹除，上一级历史帧自然显露为进入会话前的 `#home`。
- **切换引擎（`forkToEngine`）**：
  在非原地切换（`inPlace: false`，即已有消息对话分叉换引擎）时，同样使用 `history.replaceState` 原位替换并派发 `HashChangeEvent`，确保两处派生入口交互完全对齐。

### 2. 引擎选择抽屉在发起异步请求前置收起
- 用户在抽屉中点击目标引擎发起切换的那一瞬间，**前置立即调用 `setShowEnginePicker(false)`**；
- 抽屉平滑滑出收起，其对应的 `useBackIntercept` 监听立即卸载并在微任务中触发 `history.back()`，将打开抽屉时压入的虚拟条目干净出栈；
- 在 1~2 秒的后端分叉 RPC 等待期间，界面浮现 `正在分叉到 Kimi…` 等即时反馈 Toast；
- 当 RPC 完成时，历史栈已稳定回退至 Entry 1（当前主会话），此时执行 `replaceState` 即可精准无误地替换当前帧，彻底杜绝虚拟历史与会话历史交错竞态。

### 3. 双端返回交互契约统一
- 左上角返回按钮（`<button aria-label="返回首页">`）显式执行 `location.hash = effectiveArchivedView ? '#archive' : '#home'`；
- 手机底部的系统物理返回键、全面屏手势侧滑返回与浏览器后退按钮，通过 `replaceState` 清除中间态后，后退目标严格锁定为进入对话前的母体页面（`#home` 或 `#archive`）；
- 实现了双端、物理与虚拟按键在会话视窗退出语义上的 100% 同构一致。

### 4. 切换引擎输入框草稿无损复制继承（正文与图片）
- **草稿数据按会话隔离存储机制**：移动端输入框文字草稿与图片附件草稿在 `useRemoteStore` 中分别以 `drafts[sessionId]` 与 `draftImages[sessionId]` 维护。原实现换引擎派生新会话（`r.newSessionId !== sessionId`）后未做草稿迁移，导致新会话输入框被置空；
- **新会话草稿精准复制**：在 `forkToEngine` 成功判定产生新会话（`inPlace === false` 且 `r.newSessionId !== sessionId`）时，读取当前会话快照中的 `carriedText` 与 `carriedImages`：
  - 存在文本草稿时，调用 `snap.setDraft(r.newSessionId, carriedText)` 写入新会话；
  - 存在图片草稿时，调用 `snap.setDraftImages(r.newSessionId, carriedImages)` 写入新会话（纯内存传递自包含 Data URL 引用，零额外编码开销）；
- **原会话草稿防掏空保护**：仅做复制、不执行删除；原主会话在 store 中的草稿原样保留，用户在派生会话未发送切回原会话时仍可无损继续编辑；
- **空白会话原地切换自然保活**：无消息历史的空白会话切换引擎在主进程走原地切换（`inPlace === true`，返回相同 `sessionId`），`sessionId` 不变，输入框文字与附件草稿自然留在原位，无需复制。

---

## 四、涉及改动清单

| 模块 / 文件 | 改动性质 | 核心改动说明 |
|---|---|---|
| `mobile/src/pages/SessionPage.tsx` | 交互收口 | `forkToEngine` 前置收起引擎选择抽屉清理虚拟历史；新会话跳转使用 `history.replaceState` 覆盖主会话历史并派发 `HashChangeEvent` |
| `mobile/src/pages/SessionPage.tsx` | 交互收口 | `forkChat` 创建分支成功后使用 `history.replaceState` 覆盖主会话历史并派发 `HashChangeEvent` |
| `mobile/src/pages/SessionPage.tsx` | 功能设计补齐 | `forkToEngine` 判定新分支生成时，读取当前 `drafts` 与 `draftImages` 并复制写入新会话 store，原会话草稿完整保留 |
| `mobile/src/pages/SessionPage.forkBack.test.tsx` | 单元测试 | 新增自动化单元测试：验证 `forkChat` 与 `forkToEngine` 成功后调用 `history.replaceState` 零压栈；补充验证切换引擎生成新分支时正文与图片草稿完整复制至新会话且原会话草稿保留 |
| `docs/features/04-features/README.md` | 文档维护 | 更新本模块 4.142 条目标题与功能描述 |
| `docs/features/index.md` & `00-changelog.md` | 文档维护 | 追加 2026-09-11 功能条目与更新总目录 |
| `AGENTS.md` | 规范沉淀 | 沉淀与完善第 69 条「移动端派生会话（Fork/切引擎）历史栈覆盖与草稿继承契约（强制）」 |
---

## 五、验证与实测

1. **单元测试**：
   - 编写 `mobile/src/pages/SessionPage.forkBack.test.tsx`；
   - 覆盖「点击创建分支调用 replaceState 原位覆盖主会话，不推栈」、「切换引擎生成新分支抽屉立即关闭且以 replaceState 覆盖主会话」用例；
2. **场景链路推演验证**：
   - **链路 A（首页 -> 主会话 -> 创建分支）**：历史栈初始为 `[#home, #session/1]`，Fork 成功后以 `replaceState` 更新为 `[#home, #session/2]`。按系统返回键时浏览器执行 `history.back()`，直接回退到 `#home`，不再出现 `#session/1`；
   - **链路 B（首页 -> 主会话 -> 切换引擎）**：点击引擎立即关抽屉，虚拟历史在微任务中出栈，RPC 完成后以 `replaceState` 更新为 `[#home, #session/3]`。按系统返回键同样直达 `#home`；
   - **链路 C（连续多次切引擎/分支）**：每次均执行 `replaceState`，历史栈始终保持单层线性深度（栈长恒为 2），任何时候按系统返回键均一步到家返回首页。
3. **草稿迁移单元测试**：
   - 在 `mobile/src/pages/SessionPage.forkBack.test.tsx` 中新增回归测试用例；
   - 预置 `main-sess-1` 的 `drafts`（`"把这段草稿带到新引擎"`）与 `draftImages`（含 base64 与 Data URL 的 JPEG 图片）；
   - 触发切换至 Kimi 引擎并成功返回新会话 `engine-sess-888`；
   - 断言新会话 store 精准继承该文字草稿与图片草稿，同时原会话 `main-sess-1` 的文字与图片草稿完整保留未被清空；
   - 测试套件全部 PASS。

---

## 六、切换引擎输入框草稿无损继承（正文与图片附件复制迁移，2026-09-11 追加）

### 1. 背景与用户痛点
在移动端日常使用中，用户常常在输入框输入了一长串问题描述、甚至通过 ＋ 菜单从手机相册挑选了多张截图作为附件后，突然意识到当前问题更适合用另一个引擎来解答（如需要深度长文本分析时从 Codex 切换到 Kimi，或需要特定工具能力时切换到 Oh My Pi）。

用户点击左下角引擎图标唤起抽屉、选择目标引擎，系统顺利分叉创建了新引擎分支并完成路由跳转。然而用户立即遭遇了严重的挫败感：
> **「手机端切换引擎后，我辛辛苦苦打好的字和选好的几张图片全都消失了！输入框变回了完全空白，切回原来会话看草稿还在，但分叉出来的新对话就是空的，必须重新手打或者重新从相册一张张选图，极度影响开工体验。」**

### 2. 根因分析：功能设计遗漏
- **状态存储边界**：移动端输入框正文草稿（`drafts: Record<string, string>`）与图片附件草稿（`draftImages: Record<string, LocalImage[]>`）均设计为**按 `sessionId` 隔离索引**，以支持多会话独立记忆输入内容；
- **分叉生命周期断层**：在桌面端，切换引擎若产生分支会话，用户通常是在已发生过多轮对话的上下文中进行，桌面端有完整的历史消息回放与输入持久化；但在移动端，用户高频在**首条提问草拟阶段**或**上一轮刚回答完准备发下一问阶段**切换引擎；
- **漏掉了草稿数据继承流**：`SessionPage.tsx` 中的 `forkToEngine` 逻辑此前只规划了：
  1. 异步请求 `session.forkToEngine`；
  2. 收到返回的新会话投影 `r.session` 并更新列表；
  3. 调用 `history.replaceState` 切换路由至 `#session/${r.newSessionId}`。
  完全遗漏了：在路由跳转到新 `newSessionId` 之前，将旧 `sessionId` 暂存的未发送草稿同步复制一份到新 `newSessionId` 的设计。
- 结果就是：新会话挂载时以 `r.newSessionId` 从 store 读取 `drafts` 与 `draftImages`，自然返回 `undefined`，输入框重置为空白。属典型的**功能设计遗漏**。

### 3. 架构与设计决策

```
【切换引擎分叉时草稿迁移流】
当前会话 (sessionId):
  ├── drafts[sessionId]: "问题正文..."
  └── draftImages[sessionId]: [图片1, 图片2]
            │
            │ session.forkToEngine 成功 (产生 newSessionId)
            ▼
    ┌───────────────────────────────────────────────┐
    │ 读取 snap.drafts 与 snap.draftImages          │
    │ 若存在则向 newSessionId 复制一份引用          │
    └───────────────────────────────────────────────┘
            │
            ├──> 写入 drafts[newSessionId]: "问题正文..."
            ├──> 写入 draftImages[newSessionId]: [图片1, 图片2]
            │
            ▼ 原会话草稿严格保留 (不 delete/不 reset)
当前会话草稿原封不动 (切回原会话继续可见) ✅
新会话挂载时直接无感显现已有正文与图片附件 ✅
```

1. **纯前端 Store 状态迁移，零网络开销**：
   草稿本就属于移动端本地纯内存/客户端持久化状态（图片草稿更是纯内存闭环），迁移过程完全在 `SessionPage.forkToEngine` 的 RPC 成功回调内以纯同步方式完成，无需任何后端协议变更，不产生额外网络往返。
2. **复制而非剪切（原会话防掏空）**：
   部分用户可能切换引擎体验后，发现新引擎表现不如预期，又通过侧栏/首页切回原会话继续提问。若采用剪切清空原会话草稿，会导致原会话输入丢失。因此采用**单向副本复制**机制：新旧会话各自拥有一份独立草稿状态，互不干扰。
3. **自包含 Base64 图片引用直接复用**：
   得益于此前移动端图片附件已改造为「自包含 Base64 Data URL 闭环」（临时 blob URL 在选图后已即时释放），图片对象数组不依赖特定组件实例或临时的 ObjectURL 句柄。复制给新会话后，新会话可直接无缝渲染预览图并在点击发送时组装 payload，零额外转码或重读开销。
4. **原地换引擎免除冗余操作**：
   空白会话切换引擎时，主进程 `SessionManager` 会在原会话上直接修改引擎（`inPlace === true`，`newSessionId === sessionId`）。此时草稿本就挂在该 `sessionId` 下，直接保留，不需要也不执行任何复制操作。

### 4. 关键代码实现
在 `mobile/src/pages/SessionPage.tsx` 的 `forkToEngine` 回调中，于跳转前执行状态迁移：

```ts
if (inPlace) {
  showToast(isZh ? '已切换引擎' : 'Engine switched');
  void loadRuntime(sessionId)
    .then((v) => setRuntime(sessionId, v))
    .catch(() => undefined);
  void refreshSessions();
} else {
  // 输入框草稿（正文/图片）随切换引擎带到新会话：fork 分支复制一份到
  // 新会话 id，原会话草稿保留（切回原会话仍可继续编辑）；原地换引擎
  // 时 id 不变，无需复制。图片草稿为纯内存，复制引用即可。
  const snap = useRemoteStore.getState();
  const carriedText = snap.drafts[sessionId];
  const carriedImages = snap.draftImages[sessionId];
  if (carriedText !== undefined) snap.setDraft(r.newSessionId, carriedText);
  if (carriedImages !== undefined && carriedImages.length > 0) {
    snap.setDraftImages(r.newSessionId, carriedImages);
  }
  showToast(isZh ? '已创建新会话' : 'New session created');
  // 切换引擎生成新会话时以 replaceState 覆盖当前主会话历史，
  // 确保后续按手机系统返回键时直接回到首页，而不会回溯到上一个主对话。
  history.replaceState(null, '', `#session/${r.newSessionId}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
```

### 5. 沉淀规范与防线
在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范】第 69 条中明确立下强制契约：
> 切换引擎（`forkToEngine`）派生新会话前必须将原会话输入框正文草稿（`drafts`）与图片附件（`draftImages`）无损复制迁移至新会话，原会话草稿原位保留，杜绝切引擎后输入框清空造成用户打字与配图丢失。

## 七、切换引擎弹层复用 EnginePicker（2026-11-03）

### 1. 背景与判据
手机端会话内切换引擎弹层此前在 `SessionPage.tsx` 手写了一套独立的引擎网格：DSH 的 4 个模式复用了与一级引擎相同的实心边框与字号，视觉上成为「4 个无图标的假引擎块」混在一级引擎里；`col-span-2` 强跨两列在奇数位后留下半行空洞，模式组与下方引擎零分隔、白卡内再套 11 个实线小盒，且浮层限宽 `300px` 把 `Claude Code` 截断。用户提出「是否可以复用新建对话里的组件」，属「同一套引擎/模式选择只规划了新建对话一处、会话内动作面板另写第二套」的功能设计遗漏收口。

### 2. 落地
- **公共动作型包装（`mobile/src/components/EnginePicker.tsx` 的 `EngineSwitchPicker`）**：直接复用 `EnginePicker` 三列定宽引擎网格与 DSH 模式附翼；弹层每次打开把选中引擎复位为当前会话引擎（`open` 上升沿），关闭重开不残留上一次悬停态；预检 / fork 在途统一传 `disabled` 禁用全部引擎与模式胶囊。
- **交互路径统一为「叶子项点按即切」**：点非 DSH 引擎一步触发 `requestEngineSwitch(id)`；点 DSH 只把滑块移到 DSH 并平滑展开底部模式条（有可用模式时；不发起 RPC），点任一模式即以 `'dsh' + agentPreset` 预检并 fork；当前会话已是 DSH 时打开即展开附翼，并按 `session.agentPreset`（真实生效值）高亮，未回填时不猜默认。
- **浮层几何（`mobile/src/pages/SessionPage.tsx`）**：`enginePopupStyle` 的 `maxWidth` 由 `300` 放宽到 `min(420, 100vw - 16)`，与底部输入卡左右齐平，三列网格与模式行完整排开；离场仍走 `useEnterLeave` 的 `pop-out`，遮罩点击关闭不变。
- **三列网格等分居中与对称滑块（`mobile/src/components/EnginePicker.tsx`）**：网格按钮挂载 `w-full min-w-0 items-center justify-center` 并在单元格中心居中对齐；根除左对齐时短名字项（DSH / Pi）向左挤占导致的中间列视觉偏左与右侧大段空旷（实测中间列与左右两列间隙绝对均等），选中白底滑块等宽三等分滑动覆盖。
- **全场景 100% 元素同构与四模式舒展自适应（2026-11-03 追加，契约 265 修订）**：附翼全场景常驻保留金色小鲸鱼图标与「模式」标签（杜绝元素差异引发认知割裂）；Segmented `size="sm"` 恢复 `px-2.5 py-1.5 text-[12px] gap-1.5` 舒适舒展排布，消除过度压缩导致的拥挤感与右侧留白，各端单行呈现不拥挤不换行。
- **模式说明小字全端移除（2026-11-03 追加）**：删除 `EnginePicker` 的 `dshPresetDisplay` 说明渲染与 `hidePresetDescription` 开关，新建对话、自动任务、切引擎三处都只留模式名胶囊；生效态一律看 `Segmented` 的 `aria-pressed` / 滑块高亮。用户裁决：面向专业用户，模式名已自解释，无需额外说明与指示符。
- **浮层自适应描边与 360° 全向轻度羽化阴影（2026-11-03 追加，契约 101 修订）**：卡片边框由 `border-white/10`（在浅色模式下白底叠白线完全隐形）替换为自适应 `border-line/60`；以 `.popup-ambient-shadow`（`0 12px 36px -4px rgba(0,0,0,0.22), 0 0 20px rgba(0,0,0,0.1)`）替换单向下偏的 `shadow-2xl`，使卡片四周（特别是顶部与底层正文交汇处）具有 20px 柔和环境光晕，白底卡片在纯白背景上方轮廓一眼可辨，无需整屏变暗遮罩（方案 B 零过度设计）。

### 3. 关键文件与验证
- 文件：`mobile/src/components/EnginePicker.tsx`、`mobile/src/components/Segmented.tsx`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/styles/index.css`、`mobile/src/components/EnginePicker.test.tsx`、`mobile/src/components/Segmented.test.tsx`、`mobile/src/pages/HomePage.dshMode.test.tsx`、`mobile/src/components/CronSheet.dshPreset.test.tsx`、`mobile/src/pages/SessionPage.forkBack.test.tsx`、`docs/agents/mobile.md`。
- 定向 5 文件 / **50 例全绿**；`npm run typecheck` 四配置 + 静态门全绿；`npm run build:mobile` 成功；真实 Chromium + 生产 CSS 探针实测弹层卡片宽 `374 / 344 / 337px` 下四档模式按钮 `top` 全部相等、轨道无换行、omp 按钮与滑块尺寸严格吻合。按契约 417 **未跑全量**。
- **待用户实测**：手机端新建对话与切引擎弹层确认为同款组件（含鲸鱼图标与「模式」标签），无说明小字，四模式单行排齐，选中 omp 时白底边框内边距两端严格对称，浅色白底下弹层具有自适应细线边框与 360° 柔和环境羽化阴影。

## 八、切换引擎弹层的引擎清单「网格 / 加载 / 重试」三态与四路自动补拉（2026-11-27）

### 1. 背景与判据

用户附截图报：
> **「进入对话在引擎启动完成前打开切换引擎菜单就显示这样，等引擎切换完成后再打开就还是这样」**

截图里弹层只有一个高约十像素的空白圆角边框盒 —— 既没有引擎按钮，也没有任何提示，且**等待引擎启动完成、关掉菜单重开都不会恢复**。

判据：**功能设计遗漏**（不是纯代码 bug）。会话页的引擎清单只规划了「进会话时拉一次」这条路：

- `useSessionMessages` 在 `[sessionId, effectiveArchivedView]` 变化时发一条 `engine.listAvailable`，用默认 20s 超时，并以 `.catch(() => undefined)` 静默吞错；
- 既没有在途态，也没有失败态，更没有任何「失败后再拉」的通道 —— 冷启动抢跑（连接尚未 `ready`）、引擎启动期（`starting`）宿主繁忙、探测超时、连接级限流（4029）任一命中就得到空表，此后引擎启动完成 / 连接恢复 / 关掉菜单重开都不会再拉；
- 弹层直接 `<EngineSwitchPicker engines={engines} />` 渲染三列网格，空数组照样画出容器骨架（`rounded-2xl` + 内边距），于是「拉不到」被画成「什么都没有的框」。

### 2. 落地

1. **会话页引擎清单提升为独立 hook（`mobile/src/pages/session/useSessionEngines.ts`，新增）**：
   - 初值继承 `useRemoteStore.engines`（首页新建抽屉已拉过则首帧直出，不重付探测成本）；
   - in-flight 单飞复用（`inFlightRef`）+ 卸载防竞态（`mountedRef`），预算 `30_000ms`；回包只收在册引擎 id；拉回**含可用项**的清单时回写 `useRemoteStore.engines`，供首页与下一次进会话直出；
   - **四条自动补拉通道**：① 进 / 切会话；② `connState` 进入 `ready`（冷启动 / F5 / 断线恢复晚于挂载）；③ 会话从 `starting` 收尾（引擎启动完成）；④ 打开切换菜单时仍无可用引擎 —— 后两者在已有「全 `available: false`」快照时带 `{ force: true }` 强制绕过宿主 10s 缓存重探；
   - `retryEngines` 显式重试：连接未 `ready` 时先 `ensureForegroundConnection()` 再以 `{ force: true }` 拉取。
2. **弹层三态（`mobile/src/pages/session/SessionOverlays.tsx`）**：有可用在册引擎 → 原 `EngineSwitchPicker` 三列网格；在途或连接握手中（`connState` 为 `connecting` / `authenticating`）→ `BrandSpinner` + 「正在获取引擎…」；其余 → 「暂无可用选项 · 重试」可点按钮（点击即 `retryEngines`）。**空数组不再渲染网格容器**。
3. **判据单一真源（`mobile/src/components/EnginePicker.tsx`）**：导出 `hasAvailableKnownEngines(engines)`（在册 id + `available` 同时成立），与网格自身过滤不可用引擎的 `hide` 口径同源，避免「判空说没有、网格说没有但画了框」两套标准。
4. **首页可用清单入 store（`mobile/src/pages/HomePage.tsx`）**：`adoptEngines` 在存在可用引擎时把收敛后的清单写入 `useRemoteStore.engines`（`clearCreateCacheForTest` 同步复位），让进会话首帧不再是空的。
5. **超时预算统一（`mobile/src/rpc/client.ts`）**：`engine.listAvailable` 覆写为 `30_000ms`（与设置页 / 赛马发令页同口径；冷启动要并行探测各 CLI，20s 默认值本就偏紧）。
6. **摘除原单次拉取（`mobile/src/pages/session/useSessionMessages.ts` / `SessionPage.tsx`）**：`setEngines` 参数整段移除，引擎清单与加载态 / 重试回调统一由 hook 经 `SessionOverlays` 透传。

### 3. 关键文件与验证

- 文件：`mobile/src/pages/session/useSessionEngines.ts`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/pages/session/SessionOverlays.tsx`、`mobile/src/pages/session/useSessionMessages.ts`、`mobile/src/components/EnginePicker.tsx`、`mobile/src/pages/HomePage.tsx`、`mobile/src/rpc/client.ts`、`mobile/src/pages/SessionPage.forkBack.test.tsx`、`docs/agents/mobile.md`。
- 定向 `npx vitest run` **5 文件 / 57 例全绿**，其中本对话新增 5 例（`SessionPage.forkBack.test.tsx`）：请求在途时打开菜单显示加载态而非空网格、返回后就地填充；首轮因未 `ready` 失败后连接进入 `ready` 自动补拉；4029 失败后给重试按钮且点击带 `{ force: true }` + `30_000` 超时；`starting → idle` 自动补拉；主进程返回全 `available: false` 时开菜单即带 `{ force: true }` 且刷新后正常渲染。
- `npm run typecheck:web`（含 hooks / ui / arch-budget / rpc-wire 等全链静态守卫）、`typecheck:mobile`、`typecheck:tests` 通过；`npm run lint` 违规 124 ≤ 基线 131。按契约 417 **未跑全量**（`typecheck:node` 当次红在并行会话在途的 `antigravitySubagentController.test.ts`，与本次改动无关）。
- **待用户实测**：手机端重新部署 PWA 后，直接进一个 `starting` 状态的对话，点输入框左侧引擎图标打开切换菜单 —— 应看到「正在获取引擎…」转圈占位而非空白边框盒；等引擎启动完成或断线重连后再开，应直接列出可用引擎；若仍失败，点「暂无可用选项 · 重试」可恢复列表。
