# 4.287 顶部渐隐遮罩双端单一真源与「回到底部」胶囊唯一实现（8+4 处内联字面量收敛 · check-reuse 新增 R5 门禁 · 契约 202/205）

> 对应源码：`src/shared/fadeMasks.ts`（新建）、`src/renderer/src/components/BackToBottom.tsx`（新建）、`src/renderer/src/components/BackToBottom.test.tsx`（新建）、`test/fadeMasks.parity.test.ts`（新建）、`src/renderer/src/components/MessageItem.tsx`、`MessageList.tsx`、`ChatView.tsx`、`BrowserPanel.tsx`、`ComputerPanel.tsx`、`mobile/src/components/TurnParts.tsx`、`scripts/check-reuse.mjs`

---

### 一、 背景与判据

用户追问「该复用的地方都尽可能复用了吧？」——对上一轮（赛马泳道底部留白 `pb-6` 与 `contentRef` 挂载、子代理转录流贴底竞争收口）的改动做复用性复查。**判据：属「公共件已提取但未全量收口」的功能设计遗漏（AGENTS 契约 202）** —— 同一条样式/锚定值在多处各写一遍，改一处漏一处，且双端分别在两个独立构建里、没有共同的运行时出口，漂移不报错、只静默改观感。

复查覆盖 6 个桌面滚动面（`ChatView` / `SideChatPanel` / `BrowserPanel` / `ComputerPanel` / `RaceLane` / `SubagentTranscript`，`contentRef` 已全部挂载）与手机端 `StreamPane`，发现并收口两处真重复、记录一处刻意保留。

---

### 二、 收口一：顶部渐隐柔化遮罩（8 + 4 → 2 处）

**现状**：同一串 gradient 在双端 6 个站点各写一遍（思考正文 ×4、工具活动窗尾部窗口 ×2），连「低浓度 + 宽羽化带，避免半截字硬切」的说明也各抄一份。任何一次调参（羽化长度、缓冲浓度）都要手动对齐 6 处。

**改法 —— 新建 `src/shared/fadeMasks.ts`（纯常量、零平台依赖）：**

| 常量 | 取值 | 用途 | 为何不能合并 |
|---|---|---|---|
| `BODY_TOP_FADE_MASK` | `linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, 0.22) 20px, #000 40px, #000 100%)` | 思考正文 / 展开的推理正文（限高内滚） | 40px 羽化带配 20px 处 22% 缓冲 |
| `WINDOW_TOP_FADE_MASK` | `linear-gradient(to bottom, transparent 0, #000 22px)` | 工具活动窗折叠态尾部窗口（1~3 行） | 窗口只有 1~3 行（行高 20px），套 40px 带会把整行文字吃掉 |

**消费点（8 + 4 处内联字面量 → 0，全仓仅真源持字面量）**：

- 桌面：`MessageItem.tsx`（ThinkingBlock 正文，×2 属性）、`MessageList.tsx`（ThinkingReveal 正文 ×2 + 活动窗尾部窗口 ×2）
- 手机：`mobile/src/components/TurnParts.tsx`（ThinkingBlock 正文 ×2 + ThinkReveal 正文 ×2 + 活动窗尾部窗口 ×2）

**只搬字符串、不搬行为**：DOM 属性名（`WebkitMaskImage` / `maskImage` 必须成对）与启用判据（`hasScrolledTop` / `tail.length > windowRows`）仍由各调用点持有 —— 那是各自的行为，不是共用的样式。取值逐字节不变（迁移前后对 HEAD 做了字面量计数与包含比对）。

**刻意保留（有证据的不收）**：`hasScrolledTop` + `2px` 阈值 + streaming 吸底这段 hook 逻辑仍有 **4 份**，但只有 **2 种变体**（一份依赖 `[text, streaming, open]` 受 `open` 门控，一份依赖 `[text, streaming]`），且 `src/shared/**` 禁止依赖 React（R2 规则）→ 共享 hook 只能**每端一份**，收益 = 4→2 但新增 2 处无人看守的副本，判为负收益，不动。

---

### 三、 收口二：桌面「回到底部」悬浮胶囊（3 → 1）

**现状**：`ChatView.tsx` / `BrowserPanel.tsx` / `ComputerPanel.tsx` 三处各写一遍同一段胶囊，连注释「与对话区同款胶囊样式」都抄了三份 —— 同一颗按钮在同一屏里换一处样式就长得不一样。

**改法 —— 新建 `src/renderer/src/components/BackToBottom.tsx`**（唯一实现）：

- 定位由**调用方容器**承担（`absolute` 相对各自滚动区的 relative 壳），组件只渲染按钮本身，故三处调用点可以共用同一份实现；
- 三处改为 `<BackToBottom show={…} onClick={…} />`，并删掉各自已无用的 `ArrowDown` import；
- 逐字节核对：HEAD 三处 `className` 去重后 **1 条**，与组件内**完全一致**（含 `absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-line bg-bg-active p-2 text-ink-soft shadow-md transition-colors hover:text-ink`）；
- 手机端对应件是 `mobile/src/components/BackToBottom.tsx`：形态刻意不同款（36px 圆形大钮 + `↓` 字形 + `pop-in/out` 进离场动画，桌面为 30px 图标钮、显隐即时，与同区 `QuestionPin` 胶囊同款手感），故两端各自持有组件、只有遮罩类常量共享。

---

### 四、 门禁：check-reuse 新增 R5（防「抄回去」）

`scripts/check-reuse.mjs` 新增 **R5**：`bottom-3` + `left-1/2` + `-translate-x-1/2` 三元组在唯一实现（`R5_UNIQUE_IMPL` 两件）之外出现即报红并阻断编译。

- **为什么用类名串而非组件名**：站点重抄时**不会**叫 `BackToBottom`（命名各写各的），但那段定位/皮肤类名是逐字抄的 —— 组件名判据对此完全失明；
- 配 `--selftest` 反例自检（1 条合成反例 + 4 条正例无误报，含「只有居中定位的分隔线不误伤」）；
- 主 OK 行新增覆盖面自陈（契约 205 ③）：`R5 回底胶囊唯一实现：2 处在册`。

`test/fadeMasks.parity.test.ts`（4 例）为遮罩侧的门禁：

- 全树扫描（`src/renderer/src` / `mobile/src` / `src/shared` 共 1268 个非测试源文件）断言两个字面量**仅存在于真源**（将来新增第 7 个消费点被同一条判据自动管住，无需回来改测试）；
- 钉住两个常量的取值、断言两者必须不同（相同即有人把其中一个改成了另一个，尾部窗口立刻看不全）；
- 消费点必须真从 `@shared/fadeMasks` 导入（防「删掉字面量但没接上」的假绿）。

---

### 五、 验证

- **可失败性自检（契约 203/205 ①），全部实测**：删掉 `if (!show) return null` → 红；真实 `className` 串漂移 → 红；消费点抄回内联字面量 → 红；新建第 7 个内联点（验证全树扫描覆盖面）→ 红；R5 把一处站点改回手写 → 报 `BrowserPanel.tsx:178` 并 exit 1；两处常量趋同 → 红。全部还原后复验绿。
- **测试**：`BackToBottom.test.tsx` 3 例（`show=false` 返回 null / `show=true` 保留类名 / 点击透传）+ `fadeMasks.parity.test.ts` 4 例 + 受影响组件套件（`MessageList.thinkingFold` / `MessageItem.strayFence` / `MessageItem.taskSummary` / `ToolLine.agentMessage` / `mobile TurnParts.thinkingFold` / `TurnParts.taskCard` 等）**7 文件 17 例全绿**。
- **检查链**：`npm run typecheck`（node + web + mobile + hooks-guard / check-reuse / ui-guard）全绿；`node scripts/check-reuse.mjs --selftest` 与 `--dupes` / `--parity` 三模式均正常。
- **待用户实测**：桌面三处回底钮（主对话 / 浏览器面板 / 电脑面板）的显隐与外观，以及思考正文与工具活动窗折叠态的顶部渐隐 —— 类名逐字节一致可保证零视觉漂移，但不能替代真机目视。
