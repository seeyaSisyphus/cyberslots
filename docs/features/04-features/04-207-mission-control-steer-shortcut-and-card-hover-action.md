# 4.207 总控台会话卡片右上角操作悬浮置换与键盘流一键追加（s 键直达 steer 弹层 · 操作胶囊右上角置换不占高 · 状态指示器与侧栏同构）

## 1. 业务背景与用户诉求

总控台（Mission Control）是 CyberSlots 的全局多引擎任务看板与并发监控大视窗。用户在总控台可以全景纵览正在执行（Running）、等待审批/交互（Awaiting）与近期完成（Done）的全部会话卡片，并配合极速键盘流进行高频日常巡检：
- `j` / `k` 上下移动光标高亮选卡；
- `Enter` 快速切入目标会话；
- `a` 一键归档选定会话。

但在实际高密度使用过程中，用户结合界面截屏反馈关键交互痛点：
1. **卡片底部空白占用空间（空间利用率低）**：用户明确指出「总控台卡片的“追加指令”占用一行，平时不出现，那块就空白。怎么让空间利用率更高一些呢」。原卡片底部的操作按钮行使用常规文档流容器（`mt-2 flex opacity-0`），虽然平时隐藏但仍然占据整整 29px 物理高度，导致卡片在静止态下每张卡片底部都有大截无效空白；
2. **键盘流断层（无法一键追加指令）**：当用户在总控台看到某个正在执行或暂停等待的会话需要追加提示词或指令（Steer）时，必须中断纯键盘流，伸手使用鼠标精确悬停到该卡片并点击微小按钮唤起输入框；
3. **悬停高度抖动与状态指示参差**：卡片底部的操作按钮行在鼠标悬停时浮现，破坏卡片垂直高度稳定性，引起看板列跳动（Height Jitter）；状态指示器与侧栏规范存在局部参差。
---

## 2. 根因剖析与功能设计遗漏

经排查 `src/renderer/src/components/mission/MissionControl.tsx` 与 `SessionCard.tsx`，确认该缺陷属于**总控台全键盘交互流与卡片动态布局空间利用率的功能设计遗漏与视觉收口**：

### 2.1 键盘事件分发机制缺失
`MissionControl.tsx` 的全局键盘分发监听器此前仅处理了导航键（`j`/`k`/上下方向键）、打开键（`Enter`）、归档键（`a`）与搜索键（`/`），没有为「追加指令/Prompt（Steer）」分配专属快捷键，导致总控台强大的键盘操控能力在最核心的「人机交互输入」环节发生断层。

### 2.2 传统底部追加行导致的 29px 物理空白常驻
原卡片结构中，操作按钮作为卡片末尾的常规文档流容器：
```tsx
<div className="mt-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 ...">
```
`opacity-0` 仅隐藏透明度，但依然完整占据文档流的物理高度（`mt-2` 8px + 按钮自身高度约 21px = 累计占位约 **29px**）。总控台执行中卡片平均高度仅在 90px~120px，这块空白占掉了单卡垂直空间的 **25% ~ 30%**。一列 6 张卡片累计浪费了近 **180px** 垂直高度，单屏展示卡片数量直接被砍掉近两张。若简单改用 `hidden group-hover:flex` 则会在鼠标划过时突增 30px 高度造成剧烈布局跳动（Layout Shift）。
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
- **原位置换与空白归零**：彻底从文档流中移除卡片底部的独立操作行容器，静止态卡片高度由内容真实贴合包裹，底部空白彻底归零。单卡平均高度从 ~115px 降至 ~86px，**空间利用率提升 25%~30%**，一屏同屏监控卡片由 3~4 张扩容至 **5~6 张**；卡片平时在右上角展示紧凑的状态指示与相对时间，hover 或 steerOpen 时平滑淡入置换，卡片垂直高度绝对恒定（Zero Height Jitter）；
- **事件闭环与自动收敛**：`SessionCard` 通过 `useEffect` 监听 `mc:steer` 事件，若 `sessionId === meta.id` 则自动翻转 `setSteerOpen(true)`，展开卡内指令输入卡片并自动聚焦输入框；指令键入按 Enter 提交后，自动调用 `setSteerOpen(false)` 收起输入框并调用 `steerLive` 注入后台任务，随后短暂展示成功提示即刻恢复紧凑，达成「平时零占位、用时展开、发完即走」；
- **独立单元测试覆盖**：在 `SessionCard.steer.test.tsx` 建立测试用例，覆盖无底衬空白占位、右上角胶囊渲染、点击与键盘流快捷展开、以及 Enter 提交后自动收起全流程（4/4 PASS）。
- **中止按钮语义与视觉收口（2026-09-17 追加）**：操作胶囊内的单会话中止按钮此前误用细单线框小方块（`<Square size={12} />`），语义模糊易被误读为复选框或占位符；现升级为全应用统一的八角停标 `<OctagonX size={13} />`（与顶部全部停止及赛马中断同构），常态维持胶囊低调中性灰（`text-ink-faint`），鼠标悬停即刻点亮红底警示（`hover:bg-err/15 hover:text-err`），取消在途 BrandSpinner 动效色对齐红色（`var(--err)`），补齐 `aria-label` 属性。
### 3.3 状态指示器与侧栏规范完全同构
对齐 `AGENTS.md` 的「会话状态图标统一映射（SSOT）」规范：
- 执行中（`running`）或后台挂起（`bgRunning`）统一使用 `BrandSpinner size={12} color="var(--accent)"` 三星脉冲动效；
- 等待操作（`awaiting`）使用 `CircleHelp size={13} className="shrink-0 animate-pulse"` 黄问号呼吸动效；
- 被打断状态（`interrupted`）优先呈现琥珀色静态圆点。

### 3.4 未读指示点纳入悬浮置换流与半截遮挡根治（2026-10-02 追加）
- **用户报障与视觉缺陷**：用户附总控台截屏明确指出「总控台未读小圆点和hover后的操作悬浮岛刚好重叠了一半露出来一半，看起来别扭，怎么设计」——卡片右上角金色未读小圆点被右上角淡入的操作胶囊左边框切掉一半，呈现尴尬的半遮半露视觉残破感；
- **根因归因（功能设计遗漏）**：未读小圆点此前直接挂在标题 `span` 之后、右侧淡出容器之外，处于常规流中；鼠标 Hover 时右侧状态淡出，但右上角绝对定位的操作胶囊（`absolute right-2.5 top-2.5`）淡入覆盖原位，胶囊左边缘与常驻的小圆点发生几何重叠，切断小圆点导致半遮挡；
- **置换收敛与交互闭环**：
  1. 将未读小圆点（`meta.unread && !meta.interrupted`）移入右侧常规态信息容器（`transition-opacity duration-150`）首位；
  2. 常态下小圆点位于状态标签左侧（`gap-1.5`，即 6px），信息逻辑同属右侧状态区域；
  3. Hover 或打开追加指令弹层（`steerOpen`）时，未读点连同状态文字与时间整组 150ms 平滑淡出（`opacity-0` 并追加 `pointer-events-none` 消除隐藏态悬浮触发幽灵 Tip 弹窗），原位由悬浮操作胶囊平滑淡入接管；
  4. 胶囊内部「标为已读（`ListChecks`）」按钮接续处理未读状态，操作后小圆点自然消除，根除半截遮挡缺陷；
- **规范与单测固化**：根目录 `AGENTS.md` 契约 135 同步完善；并在 `SessionCard.status.test.tsx` 中建立回归断言，锁定未读小圆点必须位于 `transition-opacity` 及 `group-hover:opacity-0` 容器内部。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/mission/MissionControl.tsx`：键盘流监听中增加 `s` 快捷键，支持派发 `mc:steer` 事件；
- `src/renderer/src/components/mission/SessionCard.tsx`：接入 `mc:steer` 监听，重构操作栏为右上角悬浮置换胶囊，中止按钮由 Square 方块重塑为 OctagonX 停标与悬浮警示红，未读小圆点纳入右侧置换容器并追加 `pointer-events-none`；
- `src/renderer/src/components/mission/SessionCard.steer.test.tsx`：针对 `s` 键触发、输入框展开、发送/取消状态机以及中止按钮样式与调用编写完整单测（5/5 PASS）；
- `src/renderer/src/components/mission/SessionCard.status.test.tsx`：针对状态徽章颜色契约及未读小圆点位于右侧淡出容器内增加断言（15/15 PASS）。

---

## 5. 验证结果

1. **自动化单测验证**：
   - 运行 `npx vitest run src/renderer/src/components/mission/SessionCard.status.test.tsx src/renderer/src/components/mission/SessionCard.steer.test.tsx`，2 个测试文件共 20 项单元测试全量通过：
     - `mc:steer` 事件准确定向唤起指定 `sessionId` 卡片的 Steer 输入框；
     - 派发其他 `sessionId` 的事件不影响当前卡片；
     - 取消或提交操作后 `steerOpen` 准确回置为 false；
     - 中止按钮渲染八角停标、常态中性与悬浮高亮类名正常、点击触发 `cancelSession`；
     - 未读小圆点在 idle/closed 状态下独立于完成徽章，且严格处于右侧 `transition-opacity` 及 `group-hover:opacity-0` 淡出容器内。
2. **工程质量与类型检查**：
   - `npm run typecheck:web`（含 hooks-guard、check-reuse、ui-guard）全量通过，0 错误；
   - `npm run typecheck:node` 全量通过，0 错误。
3. **交互体验实测**：
   - 在总控台使用 `j`/`k` 移动光标，按 `s` 瞬间唤起输入框，键入内容后回车直接向在途会话投递指令；
   - 鼠标滑过总控台卡片时，未读金点连同状态与时间整组平滑淡出，右上角胶囊丝滑淡入置换，整张卡片与看板列没有任何高度跳动或内容抖动，彻底消除半截遮挡缺陷。
