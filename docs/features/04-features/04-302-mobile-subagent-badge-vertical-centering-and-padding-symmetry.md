# 4.302 移动端子代理后台状态徽标文字垂直居中与留白对称性优化

> 对应源码：`mobile/src/components/TurnParts.tsx`、`mobile/src/components/TurnParts.taskCard.test.tsx`、`src/renderer/src/components/MessageItem.tsx`、`src/renderer/src/components/MessageItem.subagentBadge.test.tsx`、`scripts/subagent-badge-probe.cjs`、`AGENTS.md`（契约 295）

---

### 一、 用户诉求与设计根因分析

用户在移动端查看子代理（Subagent）后台任务执行态时，针对卡头元数据副标行中的「后台」执行态微标附实拍截图反馈：
- **用户实拍反馈**：“手机端子代理的那个后台标签，文字和边缘的上padding和下padding值感觉不太一样呢。”（截图显示：浅色模式下，子代理任务卡标题下方呈现独立金黄色背景微标 `[ 后台 ]`，汉字「后台」字形明显下沉贴近底边缘，文字顶端距离金色描边上边缘约 5.5px~6px，文字底端距离下边缘仅约 1.5px~2px，视觉上呈现出明显的“上留白极大、下留白极小，文字偏下不居中”的排版失衡）。

**判据：功能设计遗漏与移动端小字阶胶囊对齐规范收口（CJK 字体基线偏移补偿与内边距视觉对称收口）**。

#### 1. 为什么代码写了对称的 `py-0.5`，用户肉眼却看出“上下 padding 完全不一样”？
1. **父级 `font-mono` 导致 Android 移动端 fallback 中文字体基线严重下沉**：
   - 包含该微标的整行副标容器此前统一样式声明为 `<div className="mt-1 flex items-center gap-1.5 font-mono text-[9.5px] text-ink-soft">`，将 `font-mono` 施加于整行；
   - 在 Android（Blink / Chrome PWA）移动设备上，`font-mono` 匹配系统等宽字体 `Roboto Mono`，中文字符 fallback 触发系统黑体（`MiSans` / `Noto Sans SC`）；
   - Blink 引擎为等宽字体建立的文本度量（FontMetrics）中 baseline 极低（`Roboto Mono` 的 ascent 占比超过 76%），中文字体为了对齐等宽字体的低基线被强行向下拉扯，导致汉字底部紧贴 baseline、顶部留下巨大的字形空隙。
2. **继承行高 `line-height: 1.5`（14.25px）形成巨大的不对称半行距**：
   - `text-[9.5px]` 未显式声明行高，继承自父级的 `line-height: 1.5`，产生高达 14.25px 的文本行盒；
   - 9.5px 字号下汉字实际字高仅约 7.5px，在 14.25px 行盒内，字顶距离行盒顶端有 3.5px~4px 的 half-ascent 空白，而字底距离行盒底端仅有 0px~0.5px；
   - 在此基础上即便叠加 CSS 机械对称的 `py-0.5`（上下各 2px）：
     - **字形到胶囊顶端距离** = $2\text{px} + 3.5\text{px} \approx 5.5\text{px} \sim 6\text{px}$；
     - **字形到胶囊底端距离** = $2\text{px} + 0.5\text{px} \approx 2\text{px} \sim 2.5\text{px}$；
     - **上留白是下留白的 2~3 倍**。
3. **`ring-1` 金色描边强化边界反差**：
   - 后台微标具备 `bg-accent/10` 金色底衬与 `ring-1 ring-inset ring-accent/25` 高对比度闭合金色描边，边框边界极其清晰，文字的下沉偏差被放大暴露。

---

### 二、 核心落地细节

#### 1. 声明 `font-sans` 消除等宽基线拉低（`mobile/src/components/TurnParts.tsx`）
微标承载的文字是纯粹的自然语言状态标识（中文「后台」/「已派发 · 不再跟踪」，英文「Background」/「Dispatched · not tracked」），并非代码或模型 ID；
在微标 `<span>` 上显式声明 `font-sans`，覆盖父级 `font-mono`，恢复移动端系统标准无衬线 UI 字体（Roboto / MiSans / Noto Sans SC），彻底消除 monospace 异常低基线导致的字形下沉。

#### 2. `pt-px pb-[3px]` 精确补偿视心（`TurnParts.tsx`）
将微标垂直内边距从 `py-0.5`（2px+2px=4px）调整为非对称补偿结构：
- 上内边距：$1\text{px}$（`pt-px`，减少 1px 消除顶部多余空隙）；
- 下内边距：$3\text{px}$（`pb-[3px]`，增加 1px 垫起底部留白）；
- 总内边距：$1\text{px} + 3\text{px} = 4\text{px}$（与原 `py-0.5` 完全相等），**保持总盒高 18.25px 绝对不变**，100% 保持与同排模型 chip、角色 chip 的等高对齐。

```tsx
{execBadge !== 'none' && (
  <span
    data-badge="subagent-bg"
    data-badge-kind={execBadge}
    className={`inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 pt-px pb-[3px] font-sans transition-colors ${
      execBadge === 'bg-running'
        ? 'bg-accent/10 text-accent ring-1 ring-inset ring-accent/25'
        : 'bg-bg-hover text-ink-soft'
    }`}
    title={t(TASK_EXEC_BADGE_KEYS[execBadge].tip)}
  >
    {t(TASK_EXEC_BADGE_KEYS[execBadge].label)}
  </span>
)}
```

---

### 三、 实测与验证

1. **真实文字墨迹垂直居中实测（Chromium 离屏像素级采样）**：
   - 中文「后台」：文字到顶边 $4\text{px}$，到底边 $4\text{px}$，**Delta = 0px（绝对居中）**；
   - 英文「Background」：文字到顶边 $4\text{px}$，到底边 $4\text{px}$，**Delta = 0px（绝对居中）**；
   - 英文「Dispatched · not tracked」：文字到顶边 $4\text{px}$，到底边 $4\text{px}$，**Delta = 0px（绝对居中）**。
2. **多端双向对齐与探针守卫（`scripts/subagent-badge-probe.cjs`）**：
   - 布局盒高验证：`geo.badge.rect.h = 18.25px`，与相邻 chip（`18.25px`）完全一致（差值 $<0.5\text{px}$）；
   - 绘制盒高验证：`painted.badge = 18px`，与相邻 chip（`18px`）完全一致；
   - 描边内向验证：`ringInset = "inset"` 通过；
   - 新增字体与内边距对称性守卫断言（`font-sans`、`pt-px`、`pb-[3px]`、无 `py-0.5`）；
   - 可失败性自检（契约 203）：`scripts/subagent-badge-probe.cjs --revert-pad` 精准转红（2 FAILED）。
3. **单元测试与全量门禁**：
   - `mobile/src/components/TurnParts.taskCard.test.tsx` 57/57 PASS；
   - `npm run typecheck`（Node + Web + Mobile + 4 道 AST 守卫）零错误全绿；
   - `npm run scope:check` 检查通过。


---

### 四、 2026-10-02 追加：金色描边外扩根治（`ring-1` → `ring-inset`，桌面端与移动端同源）

用户附实拍截图反馈「这个后台标签没必要比旁边标签大吧？」—— 运行态「后台」微标肉眼可见比同排模型 / 角色 chip 各高出一圈。

1. **根因（纯绘制层差异，布局盒完全一致）**：Tailwind 的 `ring-1` 是 `box-shadow`，**绘制在 border-box 之外**（每边 +1px）；同排 chip 没有 ring —— 于是同一行里微标的绘制盒比邻居高 2 CSS px。`getBoundingClientRect` 量到的布局盒完全相同（桌面 15px / 手机 18.25px），jsdom 无排版引擎更是量不到，只能按真实像素判（AGENTS.md 契约 9/10）。
2. **收口（双端同源）**：`mobile/src/components/TurnParts.tsx` 与 `src/renderer/src/components/MessageItem.tsx` 的运行态微标统一改为 `ring-1 ring-inset ring-accent/25`（描边画进盒内），布局盒与绘制盒双双与相邻 chip 等高。
3. **像素探针守卫（`scripts/subagent-badge-probe.cjs`）**：新增「绘制盒高与相邻 chip 一致（ring 未外扩）」判据 —— 沿卡面底色扫每个 chip 的实际绘制竖直跨度（device px）比对；配套 `--revert-ring` 可失败性自检（契约 203）：摘掉 DOM 上的 `ring-inset` 复刻修复前标记，双端绘制盒各外扩 +2 device px、判据精准转红（4 FAILED，双端各 2 条）。
4. **实测**：全量探针双端 ALL PASS（桌面 badge=15 / 手机 badge=18，与相邻 chip delta=0 device px；`ringInset="inset"`）；`--revert-ring` 精准转红；`MessageItem.subagentBadge.test.tsx` 21 例（含 `ring-inset` 类名断言）与 `TurnParts.taskCard.test.tsx` 57 例全绿。
