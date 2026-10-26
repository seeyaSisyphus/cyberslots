# 4.332 移动端贴底就地展开滚动容器统一收敛（点按即时释放触摸态 + StreamPane 内容 ResizeObserver 跟随 + 废除卡片级补底与 rAF 循环 · 契约 467 重构）

- 涉及文件：
  - `mobile/src/pages/SessionPage.tsx`（手势层区分 tap/drag，点按零位移同步释放 `touchActive` 并补齐流式漂移，让紧随的 click 展开由 RO 同帧钉底）
  - `mobile/src/components/StreamPane.tsx`（只读阅读区挂载直接子节点 `ResizeObserver` + `MutationObserver` 补挂，展开增高即时触发 `writeBottom`）
  - `mobile/src/components/TurnParts.tsx`（彻底删除 WorkflowCard 私有 `scrollPinRef` / `rememberScrollPin` / 逐帧补底 `useLayoutEffect` / `findScrollContainer`）
  - `mobile/src/components/WorkflowAgentRow.tsx`（`onToggle` 清理冗余的 `target: HTMLElement` 参数，单一真源收敛）
  - `mobile/src/pages/SessionPage.questionJump.test.tsx`（新增用例 L：点按就地展开同帧钉底 + 拖动手势保留 80ms 惯性宽限对照）
  - `mobile/src/components/StreamPane.test.tsx`（新增用例：就地展开增高由 RO 同帧钉底 + 上翻打断后不强行拉回底部）
  - `mobile/src/components/TurnParts.workflowCard.test.tsx`（删除旧卡片私有钉距底量的无效测试）
  - `mobile/src/components/WorkflowAgentRow.test.tsx`（更新 `onToggle` 签名断言）
  - `docs/agents/mobile.md`（契约 467 全面重构为「移动端卡内就地展开 / 收起的贴底由滚动容器统一兑现契约」）
  - `AGENTS.md`（同步契约 467 索引标题）
- 关联文档：
  - [4.3 对话流](04-03-conversation.md)
  - [4.319 Claude Code 动态工作流卡双端接线与字段补齐](04-319-claude-code-dynamic-workflow-card.md)
  - [BP-UI-003：手势结束宽限期误伤点击展开，贴底内容被顶出视口再上浮闪动](../../bug-patterns/BP-UI-003.md)
  - [00-changelog.md](../00-changelog.md)
  - [index.md](../index.md)

---

## 一、用户报障与诉求

用户在手机端（移动端 PWA / 局域网 Web）使用实时对话时报障：
> **“手机端实时输出贴底时，点击展开 subagent，工具调用，thinking 等各种可以展开的，都会把最下面一行先往下顶到视野外，再上浮回来。观感就是屏幕闪一下。之前 workflow 卡专门处理过这个问题，但今天发现是通用问题，只要展开都有问题。怎么通过架构设计，统一处理好这个问题呢”**

此前，WorkflowCard 曾经做过一个局部的契约 467 补丁（自建 `scrollPinRef`，在点击瞬间捕获 `bottomGap`，然后在卡片组件内开 `useLayoutEffect` + rAF 逐帧钉距底量）。但这种「每种卡片各自写一套滚动补偿」的模式存在严重架构缺陷：
1. **不能泛化**：Thinking 折叠区、ToolShellCard 命令卡、Subagent 任务卡、执行过程抽屉等数十种具有就地折叠展开能力的面，各自写一份必将导致严重的代码膨胀与漏补；
2. **职责颠倒**：滚动容器（`SessionPage`、`StreamPane`）才是管理视口滚动条的单一真源；卡片作为渲染树子节点自行去向上查找 `[data-session-scroll]` 并自写 `scrollTop`，构成了第二个甚至第三个写入方，违反了单一真源与契约 202（公共件收口）。

---

## 二、底层机制与根因分析（Root Cause）

通过代码级时序跟踪与真实 Chromium 探针测量，锁定了三重深层根因：

### 1. 触摸滚动事件手势层未区分点按（tap）与拖动（drag）（核心根因）
- 在 `SessionPage.tsx` 的 `finishTouch` 中，为了防止 Android / iOS 原生惯性滚动过程中的 `scroll` 事件被误判为「已贴底」，系统设置了 80ms 的惯性保护宽限期：
  ```ts
  window.setTimeout(() => {
    touchActiveRef.current = false;
    // ...
  }, 80);
  ```
- 在宽限期内，`touchActiveRef.current === true`。而主消息列表的 `ResizeObserver` 贴底追高分支明确守卫了：
  ```ts
  if (stickToBottomRef.current && !userInterruptRef.current && !upwardGestureRef.current && !touchActiveRef.current) {
    el.scrollTop = el.scrollHeight;
  }
  ```
- **真实时序竞态**：
  1. 用户手指轻触卡片并抬起（`touchstart` $\to$ `touchend`），位移仅 0~2px；
  2. 抬手瞬间 `finishTouch` 启动 80ms 计时器，`touchActiveRef` 仍为 `true`；
  3. 浏览器合成并派发 `click` 事件（通常在 `touchend` 后 0~10ms 发生）；
  4. 点击触发 React 状态更新（如 `setOpen(true)`），`Collapsible` 展开动画启动，DOM 树高度开始剧烈增加；
  5. **在展开动画的前 80ms 内，ResizeObserver 每一拍回调都被 `touchActiveRef.current === true` 拒写！** 导致视口未跟随贴底，最底部的一行被迅速下推至屏幕视野之外；
  6. **80ms 计时器到点**，`touchActiveRef` 恢复为 `false`，下一次 RO 或定时器补钉一把将 `scrollTop` 拉回底部。
- **视觉结果**：底部内容先下坠 80ms，再猛烈上浮归位，造成明显的跳动与屏幕闪烁。旧版契约 467 误以为是「ResizeObserver 晚一拍」，实则是手势宽限期被错误施加到了零位移的点按手势上。

### 2. 抽屉式共享阅读区（`StreamPane`）未挂载内容 ResizeObserver
子代理大窗与赛马泳道执行过程使用的是 `StreamPane` 共享组件。该组件此前仅在 `useLayoutEffect` 中监听 `items` 引用变化才触发 `writeBottom`。
当用户在抽屉内就地展开一个子代理或折叠段时，`items` 列表数组本身并未变化，`StreamPane` 完全没有 ResizeObserver 机制，导致抽屉内的就地展开根本不会自动同帧追高，必须等待下一个网络 stream 帧到来才将视口拉回。

### 3. WorkflowCard 局部补丁治标不治本
旧版 WorkflowCard 在组件内部通过 `findScrollContainer` 向上抓取父容器，在内部记录 `bottomGap` 并开 `useLayoutEffect` 与 260ms 的 rAF 循环。该补丁因直接绕过 `touchActiveRef` 强写 `scrollTop` 而侥幸避免了闪烁，但引入了双写入方竞争风险，且收起时易受浏览器自发钳位影响多滚一屏。

---

## 三、架构设计与工程落地

遵循「滚动容器是唯一写入方、卡片纯表现零滚动依赖」的架构原则：

### 1. 手势层交互分类：点按即时释放，拖动保留宽限
在 `mobile/src/pages/SessionPage.tsx` 的手势生命周期中建立交互分类：
- 追踪手势期间是否发生过位移：`movedBeyondTap = Math.abs(dx) > 8 || Math.abs(dy) > 8`。
- `finishTouch` 判定：当事件为 `touchend`、且 `!movedBeyondTap` 且手势前后 `scrollTop` 位移 $\le 1\text{px}$ 时，确认为标准**点按（tap）**。
- **点按处理**：立即同步将 `touchActiveRef.current = false` 置为 false，并在跟随态下立刻对齐一次 `el.scrollTop = el.scrollHeight` 消除手指按压期间可能积累的流式微漂移，然后直接退出；不进入 80ms 定时器。
- **拖动处理**：保持既有的 80ms 延时宽限，确保手指快速甩动与惯性滑行的连续性不被打断。
- **效果**：紧随点按到达的 `click` 事件使内容增高时，`ResizeObserver` 在同帧（浏览器布局完成之后、绘制呈现之前）无阻碍执行 `el.scrollTop = el.scrollHeight`，且过渡动画（`Collapsible` 220ms）的每一帧均同帧贴底，实现视觉上绝对平稳的零下坠、零闪烁展开。

### 2. 共享阅读区（`StreamPane`）补齐直接子节点 ResizeObserver 跟随
在 `mobile/src/components/StreamPane.tsx` 中补齐自动跟随链路：
- 挂载 `ResizeObserver`，观察滚动容器直接子节点与容器自身尺寸。
- 搭配 `MutationObserver`（`childList: true`），当直接子节点发生替换（如空态切换为列表、追加 before/after 元素）时动态补挂 `observe` 与 `unobserve`。
- 不采用额外的包裹 div，保持空态 `h-full` 对父容器高度百分比的严格几何解析。
- 所有贴底写入一律收口经过 `writeBottom` 的位置归属校验，保证用户一旦手动向上滑动阅读，增高绝不强行将视口拽回。

### 3. 彻底清除卡片级私有滚动逻辑（Clean Cutover）
- 在 `mobile/src/components/TurnParts.tsx` 中彻底删除 `findScrollContainer`、`rememberScrollPin`、`scrollPinRef` 以及 35 行复杂的 `useLayoutEffect` + rAF 循环。
- `WorkflowCard` 内部所有的展开触发按钮（卡头、说明 ⓘ 按钮、阶段行、失败原因行）退化为纯状态切换，不再包含任何滚动副作用。
- `mobile/src/components/WorkflowAgentRow.tsx` 的 `onToggle` 接口剔除冗余的 `target: HTMLElement` 参数，与桌面端架构保持一致。

### 4. 契约 467 重构
将 `docs/agents/mobile.md` 契约 467 重新定名为：
**「移动端卡内就地展开 / 收起的贴底由滚动容器统一兑现契约（强制）」**，并在规则索引中同步对齐。

---

## 四、验证与回归防线

1. **SessionPage 单元测试回归（`SessionPage.questionJump.test.tsx`）**：
   - 新增用例 L：测试贴底状态下点按消息卡片，随后 DOM 增高 300px 并触发 `ResizeObserver`，断言 `distToBottom()` 同步为 0（同帧完成贴底）。
   - 可失败性自检（契约 203）：临时阻断点按释放逻辑，测试立即红屏报警（`expected 300 to be +0`）。
   - 对照测试：拖动手势结束后仍受 80ms 宽限保护，宽限期内 RO 拒写，宽限期后平滑恢复贴底。
2. **StreamPane 单元测试回归（`StreamPane.test.tsx`）**：
   - 新增用例：在数据列表不更新的情况下，内容由于就地展开增高 300px，RO 触发后 `scrollTop` 从 800 准确跟随至 1100；上翻打断后增高保持当前位置不动。
3. **TurnParts 单元测试收口（`TurnParts.workflowCard.test.tsx` / `WorkflowAgentRow.test.tsx`）**：
   - 清理测试中针对旧版卡片私有 `scrollPinRef` 的用例，更新 `WorkflowAgentRow` 签名断言，全套 58 项单测全部绿灯通过。
4. **全套页面级测试**：
   - `npx vitest run mobile/src/pages/SessionPage*` 31 个测试文件 144 个用例 100% 通过。
   - `npx tsc --noEmit -p mobile/tsconfig.json` 0 错误。
   - `npx oxlint` 检查通过。
   - `node scripts/scope-guard.mjs --check` 10 个修改全部在白名单内。
