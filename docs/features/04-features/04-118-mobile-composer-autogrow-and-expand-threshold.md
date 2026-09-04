# 4.118 手机端输入框行数自适应增高与长文放大按钮阈值优化

## 1. 需求与背景

在 CyberSlots 移动端（PWA / 手机浏览器）日常对话与分支对话（Sidechat）输入长短消息时，原有输入框存在两项核心交互体验与视觉失衡问题：
1. **输入框高度静态单调，初始单行过矮失衡**：原有输入框仅采用静态 `min-h-[56px]` 与基于 `\n` 计数的 `rows`（未考虑无换行自然折行撑高），单行状态下仅 32px 高度，相比底栏整体约 36px 高度的按钮控件显得过于窄瘪（如一条细缝），触控热区过小容易误触下方按钮或上方边框；且缺乏桌面端 `Composer.tsx`（`min-h-[3.25rem] max-h-32`）随内容动态平滑增高（Auto-grow）的能力；
2. **长文放大按钮出现阈值过高（需超出 5 行）**：原逻辑规定当内容行数超过 5 行（即 $\ge 6$ 行）才在加号右侧出现放大按钮；但在手机狭窄视口中，用户在输入到第 4 行时输入框已严重遮挡或进入纵向滚动状态，急需大编辑区，原 5 行阈值严重滞后；
3. **内容截断缺乏透出指引**：当输入长文本时，原有定高截断要么刚好卡在整行底边，要么在非整数位置无序遮挡，用户难以在没有明显滚动条的前提下感知“下方还有内容尚未显示”。

---

## 2. 根因分析与黄金判据

- **黄金判据**：属于**功能设计遗漏与交互体验收口**。
  - 原输入框只规划了基于 `\n` 粗略切行数的 `rows` 属性，漏掉了「随真实 `scrollHeight` 平滑自适应增高（Auto-grow）+ 维持 2 行保底黄金触控比例 + 3.5 行最大截断透出视觉暗示 + $\ge 4$ 行适时浮出放大按钮」这一整套成熟移动端输入体验设计。

---

## 3. 核心设计与参数推导

以字号 $13\text{px}$、行高 $20\text{px}$（`leading-[20px]`）、上下对称内边距各 $6\text{px}$（`py-1.5`，垂直 padding 合计 $12\text{px}$）为基准严格数学推导：

### 3.1 各行数高度与状态阶梯

| 内容行数 | scrollHeight | 实际渲染高度 | 视觉表现与交互语义 |
|---|---|---|---|
| **0 ~ 1 行（空/单行）** | $\le 32\text{px}$ | **$52\text{px}$（保底 2 行）** | 呼吸舒适，与桌面端 `min-h-[3.25rem]`（52px）同构，触控热区安全，占位符舒展 |
| **2 行** | $52\text{px}$ | **$52\text{px}$** | 恰好填满 2 行，高度恒定无跳动 |
| **3 行** | $72\text{px}$ | **$72\text{px}$** | 随第 3 行文字输入自动丝滑撑高 $+20\text{px}$ |
| **3.5 行（最大截断）** | $82\text{px}$ | **$82\text{px}$（封顶锁定）** | 最大高度锁定；容器开启内部纵向滚动 `overflow-y-auto` |
| **4 行及以上** | $\ge 92\text{px}$ | **$82\text{px}$** | **截断透出**：第 4 行露出一半（$10\text{px}$ / $50\%$ 的字头笔画），直观传达下方有剩余内容 |

### 3.2 放大按钮显示阈值（$\ge 4$ 行）

- **判定条件**：
  $$\text{isOverThreeLines} = (\text{input.split}('\backslash\text{n}').\text{length} \ge 4) \lor (\text{scrollHeight} > 72\text{px})$$
  同时覆盖显式回车换行与窄屏下长文本无换行自然折行撑高；
- **显示时机**：
  - $\le 3$ 行时：加号右侧保持整洁，不显示放大按钮；
  - $\ge 4$ 行时：加号右侧自动浮现放大按钮（`<Maximize2 size={13} />`），点击直接打开 `ExpandedInputSheet` 全屏长文编辑抽屉；
  - 退回 $\le 3$ 行时：放大按钮平滑收起，输入框高度平滑缩回对应行数。

---

## 4. 关键改动文件与落地细节

1. **`mobile/src/pages/SessionPage.tsx`（主会话输入区）**：
   - 移除原 `scrollOverFive` / `isOverFiveLines`（阈值 108px / 5行），引入 `scrollOverThree`（阈值 72px）与 `adjustInputHeight` 高度测量状态机；
   - `adjustInputHeight` 在 `useLayoutEffect` 同步执行，先将 `el.style.height = 'auto'`，计算 `nextHeight = Math.min(82, Math.max(52, el.scrollHeight))`，设置回元素；并保留 `prevScrollTop` 避免输入过程中视口颠簸；
   - 监听 `window.resize`（旋转屏/键盘弹出时重算）；
   - textarea 挂载 `rows={1}`、`max-h-[82px] min-h-[52px]`、`overflow-y-auto` 与 `leading-[20px]`。
2. **`mobile/src/components/SideChatOverlay.tsx`（分支会话输入区）**：
   - 同步接入 `adjustInputHeight` 与 `max-h-[82px] min-h-[52px]`，分支对话内输入长短文同样享受 2 行保底至 3.5 行封顶的平滑自适应体验。
3. **`mobile/src/pages/SessionPage.expand.test.tsx`（单元回归测试）**：
   - 更新测试用例断言：3 行时不显示放大按钮，4 行时立即出现放大按钮，删除回 3 行按钮消失；
   - 补充 1 行（52px 保底）、2 行（52px）、3 行（72px）、4 行（82px 截断）及删除缩回（52px）的全量高度阶梯自动化测试。

---

## 5. 验证结果

- **自动化单测**：`npx vitest run mobile/src/pages/SessionPage.expand.test.tsx` 全部 4 项测试 100% 通过；
- **移动端全量测试**：`npx vitest run mobile/src` 31 个测试套件、123 项测试全部通过；
- **类型检查**：`npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫）零错误通过；
- **生产构建**：`npm run build:mobile` 顺利完成生产构建打包。
