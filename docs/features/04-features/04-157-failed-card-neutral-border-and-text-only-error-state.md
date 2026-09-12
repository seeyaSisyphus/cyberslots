# 4.157 双端工具与任务卡片失败态去红色边框 · 中性纤细边框收敛 · 显式红色 Failed 状态文字契约

> 状态：✅ 已上线 · 2026-09-12
> 涉及端：移动端（`mobile/src/components/TurnParts.tsx`）+ 桌面端渲染层（`src/renderer/src/components/MessageItem.tsx`）
> 影响范围：文件编辑卡片（`EditCard`）、子代理任务卡片（`TaskCard`）、工作流卡片（`WorkflowCard`）、工具消息流排版
> 对应单测：`mobile/src/components/TurnParts.edit.test.tsx`

---

## 1. 背景与用户反馈

在多端（移动端 PWA / 手机浏览器与桌面客户端）的代码编写与工具调用流中，当 Agent 执行文件编辑（`edit`）或者派发子代理任务（`task`）发生异常失败（`status === 'failed'`）时，界面上的卡片容器会发生视觉突变。
用户在手机端实际使用中反馈并提供截图：
> **「failed边框不需要红色吧，太显眼了有failed红色文字就够了」**

### 截图问题诊断与根因分析

1. **红色边框破坏界面灰度与视觉层级（刺眼噪音）**：
   - 正常完成的文件编辑卡片（如 `shell.ts +4`、`types.ts +2`、`zh.ts +2` 等）均使用优雅克制的中性纤细边框（`border-line`，配合极淡底衬）；
   - 此前为了标示失败，不仅在卡片右侧渲染了显式的红色 `Failed` 状态文字，还在外层容器上叠加了浅红色边框 `border-err/30`（移动端 `EditCard`、移动端 `TaskCard`、桌面端 `TaskCard`、桌面端 `WorkflowCard`）；
   - 在连续的卡片流中，一整圈全包围的红框瞬间形成高对比度视觉重心，反客为主地抢夺用户对代码上下文与当前正在执行步骤的注意力。
2. **违背「完成态静默收敛为中性纤细边框」的设计契约**：
   - 根据设计规范（AGENTS.md），卡片生命周期在终态时应当静默收敛为统一的纤细边框与中性底色；
   - 结果的差异性（成功、失败、取消）完全由右侧紧凑的状态指示文本承担（成功显示增减统计或静默省略、失败显式标红 `Failed`、取消显式标灰 `Canceled`）；
   - 额外加一圈红框属于过度装饰与视觉噪音，造成多端视觉语言不一致。

经研判，此问题属于**卡片终态视觉设计遗漏收口与双端中性边框一致性对齐**。

---

## 2. 核心改动与落地架构

### ① 移动端卡片容器失败红框移除（`mobile/src/components/TurnParts.tsx`）

- **文件编辑卡片（`EditCard`）**：
  移除 `msg.status === 'failed' ? 'border-err/30'` 分支，统一收敛为与桌面端完全一致的标准三态边框：
  ```tsx
  className={`overflow-hidden rounded-xl border transition ${
    active ? 'border-accent/35' : proposed ? 'border-warn/40' : 'border-line'
  }`}
  ```
  失败时卡片边框恒定保持 `border-line`，仅右侧渲染 `text-err` 红色 `Failed` 文本；
- **子代理任务卡片（`TaskCard`）**：
  移除 `failed ? 'border-err/30 bg-bg-panel'`，统一收敛为中性纤细边框与半透明底衬：
  ```tsx
  className={`overflow-hidden rounded-xl border transition-all duration-200 ${
    active
      ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
      : 'border-line bg-bg-panel/60'
  }`}
  ```

### ② 桌面端卡片边框同步对齐（`src/renderer/src/components/MessageItem.tsx`）

- **子代理任务卡片（`TaskCard`）**：
  移除容器上的 `msg.status === 'failed' ? 'border-err/30'`，失败时与成功态同样保持 `border-line`：
  ```tsx
  <div className={`overflow-hidden rounded-lg border transition ${active ? 'border-accent/35' : 'border-line'}`}>
  ```
- **工作流卡片（`WorkflowCard`）**：
  同步移除 `msg.status === 'failed' ? 'border-err/30'`，收敛为 `active ? 'border-accent/35' : 'border-line'`。

---

## 3. 研发与设计契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 81 条明确追加约束：
- **双端工具与任务卡片失败态去红框与中性边框收敛契约（强制）**：文件编辑卡（`EditCard`）、子代理任务卡（`TaskCard`）与工作流卡（`WorkflowCard`）在终态失败时（`status === 'failed'`）外层容器一律使用中性纤细边框（`border-line`），严禁使用带色的红色边框（`border-err` / `border-err/30`）造成刺眼视觉重心与版面割裂；失败语义完全由右侧显式标红的 `Failed` 状态文字（`text-err`）承担，卡片外框双端恒定保持纯净克制。

---

## 4. 自动化测试与验证

### ① 单元测试覆盖（`mobile/src/components/TurnParts.edit.test.tsx`）

新增专项单测用例：
```tsx
it('ToolStandalone 在 EditCard 处于 failed 态时边框保持中性 border-line，仅右侧渲染 Failed 红色状态文字', async () => {
  const failedMsg: ToolCallMsg = {
    kind: 'tool_call',
    id: 'tc3-failed',
    turnId: 1,
    title: 'edit D:/ai-agent/cyberslots/src/components/ArchivedView.tsx',
    toolKind: 'edit',
    status: 'failed',
    createdAt: 1000,
    locations: ['D:/ai-agent/cyberslots/src/components/ArchivedView.tsx'],
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(<ToolStandalone msg={failedMsg} />);
  });

  expect(host.textContent).toContain('ArchivedView.tsx');
  expect(host.textContent).toContain('Failed');

  const cardOuter = host.firstElementChild as HTMLElement;
  // 边框必须保持普通中性 border-line，严禁使用刺眼的 border-err
  expect(cardOuter.className).toContain('border-line');
  expect(cardOuter.className).not.toContain('border-err');

  await act(async () => root.unmount());
  host.remove();
});
```

### ② 全量验证结果

- **单元测试**：`mobile/src/components/TurnParts.edit.test.tsx` 7/7 用例全部 PASS；移动端全量 45 套测试 192 用例全部 PASS；
- **类型检查**：根目录 `npm run typecheck`（Node + Web 双配置 + 193 文件 hooks-guard 扫描）零错误通过；
- **移动端构建**：`npm run build:mobile` 生产构建成功，PWA 图标与资产打包正常。
