# 4.271 提问气泡内实体卡片边距对称与纯卡片等宽环带收口

> 对应源码：`src/renderer/src/components/MessageItem.tsx`、`src/renderer/src/components/MessageItem.bubbleCardPadding.test.tsx`、`AGENTS.md`（契约 239）

---

### 一、 用户诉求与设计根因分析

用户在使用内置浏览器调试抽屉（WebDebugDrawer）向会话发送控制台报错数据后，附实拍截图并连续提出两项极其敏锐的视觉排版与对称性诉求：
1. **用户实拍反馈**：“发送控制台数据卡，上边缘下边缘和提问气泡边缘的padding不一致呢？全面排查各个类别是否有类似问题”；
2. **用户进一步追问**：“四周相等padding吗？”

**判据：功能设计遗漏与气泡排版几何规范收口（卡片外壳内边距与子项外边距割裂收口）**。

#### 1. 为什么控制台数据卡上边缘和下边缘距气泡边缘 padding 不一致？
通过对渲染层 DOM 结构与盒模型样式的几何反解，锁定了关键病因：
- **气泡父容器样式**：
  ```tsx
  <div className="whitespace-pre-wrap rounded-sheet bg-bg-hover px-4 py-2.5 text-body [overflow-wrap:anywhere]">
  ```
  - `px-4` 提供左右 Padding $16\text{px}$；
  - `py-2.5` 提供上下 Padding $10\text{px}$。
- **控制台数据卡（原代码第 636 行）**：
  ```tsx
  <div className="mb-2 rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm">
  ```
  - 历史代码写死了 `mb-2`（$8\text{px}$ 底部外边距）；
  - 当消息包含 `webDebugCard` 时，正文分支 `!msg.webDebugCard` 恒为 `false`（用户输入的 prompt 与报错全文已被折叠整合在卡内，不另渲染外部正文），故数据卡**必定是气泡内的唯一且末位子项**；
  - **不对称结果**：
    - 卡片上边缘距气泡上边缘：$10\text{px}$（气泡自身 `py-2.5`）；
    - 卡片下边缘距气泡下边缘：$8\text{px} (\text{mb-2}) + 10\text{px} (\text{py-2.5}) = 18\text{px}$！
    - 下方外露的灰色气泡底板厚度（$18\text{px}$）接近上方（$10\text{px}$）的两倍，肉眼视觉明显失衡。

#### 2. 全类别排查矩阵：各个类别是否存在同类问题？
经地毯式排查全应用所有能在提问气泡（`UserBubble`）或消息流中呈现的卡片与附件类别：

| 类别 | 渲染组件 | 现状问题分析 | 修复方案 |
|---|---|---|---|
| **控制台数据卡** (`console`) | `WebDebugMagicCard` | 写死 `mb-2`，末位多出 8px，上 10px / 下 18px | 彻底移除 `mb-2`，上下 padding 均由容器保证 |
| **网络数据卡** (`network`) | `WebDebugMagicCard` | 同上，写死 `mb-2` | 彻底移除 `mb-2` |
| **混合数据卡** (`mixed`) | `WebDebugMagicCard` | 同上，写死 `mb-2` | 彻底移除 `mb-2` |
| **存储数据卡** (`storage`) | `WebDebugMagicCard` | 同上，写死 `mb-2` | 彻底移除 `mb-2` |
| **浏览器批注卡** (`annotation`) | `AnnotationSelectionCard` | 写死 `mb-2`；纯批注提问时下边缘虚增至 18px | 动态感知：末位且无后置正文时 `mb-0`；有后置内容时保留 `mb-2` |
| **图片附件区** | `UserAttachments` | 容器首项误写 `mt-1.5`，纯图片提问上 16px / 下 10px；且图文混排时与下方无间隙 | 移除首项 `mt-1.5`；根据是否有后续内容动态挂载 `hasBottomMargin` |
| **独立消息卡**（赛马/计划/错误/任务等） | `RaceResultCard` / `PlanDocCard` / `ErrorCard` / `TaskCard` | 独立顶层卡片，不进入 `UserBubble` 气泡容器 | 自身 `px-4 py-2.5` 上下严格对称，无嵌套边距问题 |

#### 3. 为什么左右与上下不一致？如何实现四周等宽 Padding？
消除卡片残余的 `mb-2` 后，卡片上边缘与下边缘距气泡均为 $10\text{px}$。但由于普通文本气泡采用 `px-4 py-2.5`，卡片左右边缘距气泡边缘为 $16\text{px}$（比上下 $10\text{px}$ 宽出 $6\text{px}$）。
当气泡内包裹的是**纯实体圆角卡片**（无额外文本段落）时，矩形色块对比极为显著。为彻底根除横纵比例失衡并严格对齐**圆角同心契约**（$R_{\text{inner}} = R_{\text{outer}} - \text{padding}$，契约 43 / 111 / 239），纯卡片气泡外壳必须自适应切换为 `p-2.5`（四向均为 $10\text{px}$），形成完全绝对等距的四周等宽环带。

---

### 二、 核心落地细节

#### 1. 纯卡片气泡四向等宽环带自适应（`src/renderer/src/components/MessageItem.tsx`）
在 `UserBubble` 内部建立纯卡片模式判断：
```tsx
// 纯实体卡片（控制台/网络/存储调试卡，或无后置正文与附件的纯批注卡）：
// 四周统一采用 p-2.5（10px 等宽环带），消除普通文字气泡 px-4 py-2.5 带来的左右 16px / 上下 10px 间距失衡，
// 确保卡片四周（上、下、左、右）距气泡外壳 padding 绝对四向等距对称。
const isPureCardBubble = !!msg.webDebugCard || (annSelections.length > 0 && !msg.text.trim() && !msg.attachments?.length);
const bubblePaddingClass = isPureCardBubble ? 'p-2.5' : 'px-4 py-2.5';
```
气泡外壳样式声明为：
```tsx
<div className={`whitespace-pre-wrap rounded-sheet bg-bg-hover ${bubblePaddingClass} text-body [overflow-wrap:anywhere]`}>
```

#### 2. 调试数据卡全类别移除残余 `mb-2` 并修复循环 Key
- `WebDebugMagicCard` 外层容器移除 `mb-2`：
  ```tsx
  <div className="rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm">
  ```
- 顺带将 `card.summary` 映射时的 `key={i}` 移至最外层 `<Tip key={i}>`，消除 React 控制台 warning。

#### 3. 浏览器批注卡边距感知与动态下边距
`AnnotationSelectionCard` 扩展支持 `hasBottomMargin` 控制项：
```tsx
function AnnotationSelectionCard({
  sel,
  hasBottomMargin = false,
  onOpen,
}: {
  sel: Extract<ChatSelection, { kind: 'annotation' }>;
  hasBottomMargin?: boolean;
  onOpen?: (sel: ChatSelection) => void;
}): JSX.Element {
  ...
  return (
    <div
      className={`${hasBottomMargin ? 'mb-2 ' : ''}flex items-start gap-2 rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm...`}
    >
```
在 `UserBubble` 中精确透传：
```tsx
{annSelections.map((sel, idx) => (
  <AnnotationSelectionCard
    key={sel.id}
    sel={sel as Extract<ChatSelection, { kind: 'annotation' }>}
    hasBottomMargin={idx < annSelections.length - 1 || hasFollowingContent}
    onOpen={setViewingSel}
  />
))}
```

#### 4. 用户图片附件首项去 `mt-1.5` 与后置内容感知
`UserAttachments` 容器移除顶部误挂的 `mt-1.5`，首项上边距回归为 0（由气泡 `py-2.5` 保证 $10\text{px}$）；同时通过 `hasBottomMargin` 感知后续内容（仅当后方有卡片或正文时挂载 `mb-2`，纯图片提问下边距归零）。

---

### 三、 规范沉淀与设计契约

在 `AGENTS.md` 沉淀强制研发与排版规范：
- **契约 239（提问气泡内实体卡片边距对称与纯卡片等宽环带契约）**：
  > 提问气泡内嵌套实体圆角卡片（调试数据卡 `WebDebugMagicCard` 与浏览器批注卡 `AnnotationSelectionCard`）时，末位卡片严禁硬编码 `mb-2` 导致下边缘多出 $8\text{px}$ 视觉断层（气泡下边距虚增为 $18\text{px}$ 破坏对称）；仅在卡片后确有正文或其他卡片时方可挂载 `mb-2` 留出呼吸间隔。气泡内容为纯实体卡片时，外层容器必须统一采用 `p-2.5`（$10\text{px}$）四向等宽环带，彻底消除普通文本气泡 `px-4 py-2.5` 导致的左右 $16\text{px}$ vs 上下 $10\text{px}$ 几何失衡，使卡片四周距气泡边缘绝对等距对称；`UserAttachments` 图片附件位于首项严禁挂载 `mt-1.5`，纯图片提问下边距归零保对称。

---

### 四、 验证与证据

1. **8 项专门单测全量通过**（`src/renderer/src/components/MessageItem.bubbleCardPadding.test.tsx`）：
   - 控制台数据卡（`console`）：断言无 `mb-2`，且气泡四向均为 `p-2.5` 等宽
   - 网络/混合/存储数据卡（`network`/`mixed`/`storage`）：断言无 `mb-2`，四向均为 `p-2.5` 等宽
   - 纯批注卡（无正文）：断言末位无 `mb-2`，气泡四向均为 `p-2.5`
   - 批注卡 + 正文：断言卡片保留 `mb-2`，且气泡维持 `px-4 py-2.5` 文本舒适排版
   - 多张批注卡：断言前项带 `mb-2`，末项无 `mb-2`
   - 纯图片提问：断言无 `mt-1.5` 且无 `mb-2`
   - 图片 + 正文提问：断言首项无 `mt-1.5`，带 `mb-2` 隔开文字
   - 图片 + 数据卡混排：断言图片带 `mb-2`，数据卡末位无 `mb-2`
2. **契约 203 可失败性验证**：
   - 故意向 `WebDebugMagicCard` 注入 `mb-2`，对应 2 项测试精准红脸报错，恢复后立即转绿，断言真实具有判别力。
3. **全量门禁检查**：
   - `npm run typecheck`：Node + Web + Mobile 双端编译及 hooks-guard / check-reuse / ui-guard 全部通过，0 错误；
   - `npm run scope:check`：改动范围严格符合 allowed 声明。
