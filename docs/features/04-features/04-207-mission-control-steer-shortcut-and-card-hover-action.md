# 4.207 总控台会话卡片右上角操作悬浮置换与键盘流一键追加（s 键直达 steer 弹层 · 操作胶囊右上角置换不占高 · 状态指示器与侧栏同构）

## 1. 业务背景与用户诉求

总控台（Mission Control）是 CyberSlots 的全局多引擎任务看板与并发监控大视窗。用户在总控台可以全景纵览正在执行（Running）、等待审批/交互（Awaiting）与近期完成（Done）的全部会话卡片，并配合极速键盘流进行高频日常巡检：
- `j` / `k` 上下移动光标高亮选卡；
- `Enter` 快速切入目标会话；
- `a` 一键归档选定会话。

但在实际高密度使用过程中，用户反馈两项关键交互体验痛点：
1. **键盘流断层（无法一键追加指令）**：当用户在总控台看到某个正在执行或暂停等待的会话需要追加提示词或指令（Steer）时，必须中断纯键盘流，伸手使用鼠标精确悬停到该卡片并点击微小按钮唤起输入框；
2. **卡片悬停高度抖动（Height Jitter）**：卡片的操作按钮行（追加消息、停止、标记已读）原先位于卡片底部独立行，虽然平常用 `opacity-0` 隐藏，但仍参与底部外边距排版，hover 展开时破坏卡片垂直高度的稳定性，扫读时视觉跳动明显；
3. **状态指示器规范不齐**：卡片头部的运行中指示曾与侧栏规范存在局部参差。

---

## 2. 根因剖析与功能设计遗漏

经排查 `src/renderer/src/components/mission/MissionControl.tsx` 与 `SessionCard.tsx`，确认该缺陷属于**总控台全键盘交互流与卡片动态布局空间利用率的功能设计遗漏与视觉收口**：

### 2.1 键盘事件分发机制缺失
`MissionControl.tsx` 的全局键盘分发监听器此前仅处理了导航键（`j`/`k`/上下方向键）、打开键（`Enter`）、归档键（`a`）与搜索键（`/`），没有为「追加指令/Prompt（Steer）」分配专属快捷键，导致总控台强大的键盘操控能力在最核心的「人机交互输入」环节发生断层。

### 2.2 传统底部追加行造成的排版挤压
原卡片结构中，操作按钮作为卡片末尾的常规文档流容器（`mt-2 flex items-center gap-1`）。当卡片内部已包含工件列表、分支指示或工作区信息时，hover 浮现底部操作行会向上挤压正文内容或导致整卡高度发生肉眼可见的撑大抖动，破坏了看板列整洁紧凑的韵律。

---

## 3. 核心落地细节

针对上述问题，在总控台主控制器与卡片组件中实现了无缝闭环：

### 3.1 键盘流扩展：新增 `s` 键一键唤起 Steer 弹层（`MissionControl.tsx`）
在 `MissionControl` 的键盘事件处理器中注册 `s` 快捷键：
```tsx
} else if (e.key === 's' && idx >= 0) {
  const item = flat[idx]!;
  if (item.kind === 'session') {
    e.preventDefault();
    window.dispatchEvent(new CustomEvent('mc:steer', { detail: { sessionId: item.id } }));
  }
}
```
当用户在总控台选中任意会话卡片并敲击键盘 `s` 键时，无需触碰鼠标即可直接派发 `mc:steer` 自定义事件。

### 3.2 卡片右上角悬浮置换胶囊（`SessionCard.tsx`）
彻底废除原卡片底部的独立操作行，改为右上角绝对定位微胶囊设计：
```tsx
{/* 常规态右侧：状态指示 + 相对时间（hover/打开追加时淡出让位给操作胶囊） */}
<div
  className={`flex shrink-0 items-center gap-1.5 transition-opacity duration-150 ${
    steerOpen ? 'opacity-0' : 'group-hover:opacity-0 group-focus-within:opacity-0'
  }`}
>
  ...
</div>

{/* 操作行：右上角悬浮胶囊，hover 时平滑淡入置换，平时完全不占卡片高度 */}
<div
  className={`absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg border border-line/60 bg-bg-panel/95 p-0.5 shadow-sm backdrop-blur-sm transition-opacity duration-150 ${
    steerOpen
      ? 'opacity-100'
      : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
  }`}
  onClick={(e) => e.stopPropagation()}
>
  {/* 追加指令按钮、中止按钮、标为已读按钮 */}
</div>
```
- **原位置换**：卡片平时在右上角展示紧凑的状态指示与相对时间；当鼠标悬停或打开 Steer 输入框时，常规状态信息平滑淡出，操作按钮胶囊在同一物理空间平滑淡入，卡片垂直高度绝对恒定（Zero Height Jitter）；
- **事件闭环**：`SessionCard` 通过 `useEffect` 监听 `mc:steer` 事件，若 `sessionId === meta.id` 则自动翻转 `setSteerOpen(true)`，展开卡内指令输入卡片并自动聚焦输入框；发送或 Esc 关闭后恢复。

### 3.3 状态指示器与侧栏规范完全同构
对齐 `AGENTS.md` 的「会话状态图标统一映射（SSOT）」规范：
- 执行中（`running`）或后台挂起（`bgRunning`）统一使用 `BrandSpinner size={12} color="var(--accent)"` 三星脉冲动效；
- 等待操作（`awaiting`）使用 `CircleHelp size={13} className="shrink-0 animate-pulse"` 黄问号呼吸动效；
- 被打断状态（`interrupted`）优先呈现琥珀色静态圆点。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/mission/MissionControl.tsx`：键盘流监听中增加 `s` 快捷键，支持派发 `mc:steer` 事件；
- `src/renderer/src/components/mission/SessionCard.tsx`：接入 `mc:steer` 监听，重构操作栏为右上角悬浮置换胶囊，对齐状态图标规范；
- `src/renderer/src/components/mission/SessionCard.steer.test.tsx`：针对 `s` 键触发、输入框展开与发送/取消状态机编写完整单测（4/4 PASS）。

---

## 5. 验证结果

1. **自动化单测验证**：
   - 运行 `npx vitest run src/renderer/src/components/mission/SessionCard.steer.test.tsx`，4 项单元测试全量通过：
     - `mc:steer` 事件准确定向唤起指定 `sessionId` 卡片的 Steer 输入框；
     - 派发其他 `sessionId` 的事件不影响当前卡片；
     - 取消或提交操作后 `steerOpen` 准确回置为 false。
2. **交互体验实测**：
   - 在总控台使用 `j`/`k` 移动光标，按 `s` 瞬间唤起输入框，键入内容后回车直接向在途会话投递指令；
   - 鼠标滑过总控台卡片时，右上角胶囊丝滑淡入置换，整张卡片与看板列没有任何高度跳动或内容抖动。
