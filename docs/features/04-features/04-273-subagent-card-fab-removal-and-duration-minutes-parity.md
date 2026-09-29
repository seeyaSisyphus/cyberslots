# 4.273 子代理内嵌卡片视图去悬浮回底 FAB 与任务卡耗时超 60 秒分秒格式化

> 对应源码：`mobile/src/components/StreamPane.tsx`、`mobile/src/components/SubagentTranscript.tsx`、`mobile/src/components/TurnParts.tsx`、`src/renderer/src/components/MessageItem.tsx`、`AGENTS.md`（契约 241）

---

### 一、 用户诉求与设计根因分析

用户在多端使用与过程监控中，连续提出两项关键交互与信息可读性诉求：
1. **用户实拍反馈 1（移动端双贴底混淆与遮挡）**：“subagent卡里的帖底和主对话的一起出现，有理解成本，怎么设计呢”（附手机端实拍截图：主会话消息流中展开的子代理任务卡内部正中央悬浮着一个 36px 向下箭头回底圆钮 `↓`，同时屏幕下方主视口底部也悬浮着一个一模一样的向下箭头回底圆钮 `↓`，两者在同一垂直纵轴上串联出现，且卡内的圆钮直接遮盖了卡内代码片段与列表第 4 项文字末尾）；
2. **用户实拍反馈 2（大裸秒难以理解）**：“这个1500s谁知道是多久，这种超过60s的转成分钟？”（附截图：子代理任务卡展开后顶部指标行显示 `⚡ 132.4k tok ⏱️ 1560.3s 🔧 85 tools`，四位数裸秒让用户无法直观换算具体耗费了多少分钟）。

**判据：功能设计遗漏与全链路交互体验规范收口（内嵌组件视口复用越界收口与耗时格式化规范统一收口）**。

#### 1. 为什么会出现「双回底悬浮按钮」打架与正文遮挡？
- **组件复用越界**：此前在抽象移动端通用只读消息流视口 `StreamPane` 时，将「赛马泳道执行过程大抽屉（`RaceLaneSheet`，82vh 贴底抽屉）」与「子代理转录查看（`SubagentTranscript`）」的滚动逻辑统一打包，并在 `StreamPane` 底层硬编码了 `<BackToBottom />` 悬浮按钮；
- **视口尺度与定位失调**：
  - 82vh 全屏大抽屉遮蔽了底层主对话，视口唯一，居中 36px 悬浮 FAB 按钮合理且能快速帮用户从历史跳回实时输出；
  - 但子代理卡片就地展开态（`SubagentTranscript`）是一个被限高在 `maxHeight = 260px` 的**局部内嵌小视口**。在仅有约 6~7 行字高的小空间里强行居中塞入一个 36px 的大 FAB，直接吃掉近 1/5 垂直高度遮挡代码，并与主对话底部的 FAB 形成中轴线串联混淆。
- **心智定位**：卡片就地展开是 **Peek（速览）**，手指轻拨 0.15 秒即可触底，不需要悬浮 FAB；只有点击卡片右上角 `⤢` 放大进入 82vh 独立抽屉时，才需要沉浸式回底 FAB。

#### 2. 为什么子代理耗时会出现 `1560.3s` 四位数大裸秒？
- 移动端 `TurnParts.tsx` 与桌面端 `MessageItem.tsx` 在渲染 `subagent.stats` 时，均硬编码了 `(stats.totalDurationMs / 1000).toFixed(1) + 's'`；
- 忽略了项目 `@shared/format` 中既有的耗时紧凑格式化规范（`fmtDurationShort`），导致长耗时子代理（如执行了 26 分钟的任务）输出为极难直观理解的 `1560.3s`。

---

### 二、 核心落地细节

#### 1. 只读流视口增加回底按钮显隐门禁（`StreamPane.tsx`）
在 `StreamPane.tsx` 中增加 `showBackToBottom?: boolean`（默认 `true`）：
```tsx
export function StreamPane({
  items, ctx, scrollKey, initialPosition = 'bottom', before, after, empty,
  className = 'min-h-0 flex-1', style,
  showBackToBottom = true,
}: {
  // ...
  /** 是否启用回到底部悬浮圆钮（默认 true；内嵌限高卡片传 false 避免双重悬浮按钮混淆）。 */
  showBackToBottom?: boolean;
}): JSX.Element {
  // ...
  {showBackToBottom && (
    <BackToBottom show={!atBottom && items.length > 0} onClick={() => {
      const el = bodyRef.current;
      if (!el) return;
      pinRef.current = true;
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    }} />
  )}
}
```

#### 2. 子代理转录内嵌卡与大抽屉分层解耦（`SubagentTranscript.tsx`）
- **内嵌卡速览（`SubagentTranscript`）**：显式传入 `showBackToBottom={false}`，彻底移除悬浮 FAB，保留自然手势滑动与流式推流自然跟随，卡内零遮挡，主屏幕全局有且仅有底部一个唯一的 `BackToBottom`；
- **全屏沉浸抽屉（`SubagentTranscriptSheet`）**：保持默认 `showBackToBottom={true}`，全屏抽屉向上翻看历史时依然拥有顺畅回底能力；
- **赛马泳道抽屉（`RaceLaneSheet`）**：全屏大抽屉保持默认 `showBackToBottom={true}`，两处全屏大抽屉触控体验 100% 同构。

#### 3. 双端任务卡指标耗时格式化接入 `fmtDurationShort`（`TurnParts.tsx` / `MessageItem.tsx`）
- 移动端 `TurnParts.tsx` 将指标行耗时由 `{(stats.totalDurationMs / 1000).toFixed(1)}s` 替换为 `{fmtDurationShort(stats.totalDurationMs)}`；
- 桌面端 `MessageItem.tsx` 同样引入并接入 `{fmtDurationShort(stats.totalDurationMs)}`；
- **格式化效果**：
  - `< 60s`：保持精确秒数（如 `2.3s`、`45s`）；
  - `≥ 60s`：自动转为分秒呈现（如 `1560300ms` $\to$ **`26m 0s`**、`65400ms` $\to$ **`1m 5s`**），彻底消除四位数大裸秒。

---

### 三、 研发与设计契约（`AGENTS.md` 契约 241）

> 241. **子代理内嵌卡片视图去悬浮回底 FAB 与任务卡耗时超 60 秒分秒格式化契约（强制）**：子代理卡片（`SubagentTranscript`）内嵌于主会话流（限高 260px）时，严禁渲染 `BackToBottom`（`↓`）悬浮圆钮（`showBackToBottom={false}`）——消除局部内嵌小视口与主对话视口在同一垂直中轴线上出现两个 36px 悬浮 FAB 的双胞胎视觉混淆，并杜绝悬浮圆钮遮挡卡内代码与正文；全屏沉浸大抽屉（`SubagentTranscriptSheet`）与赛马执行过程（`RaceLaneSheet`）保持开启（`showBackToBottom={true}`）；双端子代理任务卡（`MessageItem.tsx` 与 `TurnParts.tsx`）性能指标行耗时（`stats.totalDurationMs`）统一接入 `@shared/format` 的 `fmtDurationShort`（`< 60s` 保持精确秒数、`≥ 60s` 自动转为 `Nm Ns` 分秒呈现），严禁直接输出四位数大裸秒（如 `1560.3s`），消除长任务耗时歧义。

---

### 四、 验证结果

1. **自动化测试与覆盖**：
   - `mobile/src/components/StreamPane.test.tsx`：验证 `showBackToBottom=false` 时离底不渲染回到底部按钮；
   - `mobile/src/components/SubagentTranscript.test.tsx`：验证内嵌速览卡（`SubagentTranscript`）离底无 FAB，全屏大抽屉（`SubagentTranscriptSheet`）离底有 FAB；
   - `mobile/src/components/TurnParts.taskCard.test.tsx`：验证移动端耗时超过 60 秒转分秒（如 `1560300ms` $\to$ `'26m 0s'`）且不含 `'1560.3s'`；
   - `src/renderer/src/components/MessageItem.taskStats.test.tsx`：验证桌面端耗时小于 60 秒为 `'2.3s'`，超过 60 秒为 `'26m 0s'`；
   - 4 个测试套件 51 项测试全部 100% 绿灯 PASS。
2. **测试可失败性自检（契约 203）**：
   - 临时改回各处原逻辑，4 处专属单测均精准变红阻断，证明断言具有真实防退化效力。
3. **构建与门禁检查**：
   - `npm run typecheck`（node + web + mobile 三端全通，hooks-guard 595 文件通过，check-reuse 1080 文件通过，ui-guard 62 处通过）；
   - `npm run scope:check`：改动面检查通过。
