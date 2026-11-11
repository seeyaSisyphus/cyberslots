# 4.89 手机端渐进式加载滚动跳拽消除 · 首屏完整回合保障与 Paint 前滚动恢复 · 异步图片等高骨架网格

> 进入手机端长会话后立刻上划，用户会经历 2-3 次画面跳变并被强行拽回底部；历史用户消息图片异步回包后，原 16px 文字徽标突变为 64px 网格也会导致视口被向下顶偏；且切入会话时低延迟与高延迟场景下均会出现「首屏先渲染一帧尾部正文，紧接着突变为中间工具调用屏」的剧烈视觉闪变。均属「渐进式加载与首屏渲染只按数据分批与 paint 后异步恢复规划、未按『用户主动意图即时解守卫 + 异步骨架等高防抖动 + 首屏完整回合补齐 + paint 前同步恢复滚动』规划」的功能设计遗漏与交互平滑性收口。

## 问题根因分析

### 1. 进会话上划 2-3 次跳拽闪动

长会话消息采用渐进式分批加载：首屏渲染尾部一小窗后，后台定时器（`queueAutoLoad`，首屏后 700ms 启动，后续每 170ms+RPC 一页）连续向前分页拉取历史并前插到消息列表中。

在进入会话初期，列表存在 500ms 的 `switchGuard` 贴底守卫期（用于屏蔽程序化切会话、恢复滚动位置时触发的 `onScroll` 事件对「离底」的误判）：
- 在 500ms 守卫期内，用户主动上划（离开底部）的操作在 `onScroll` 中被直接丢弃，`stickToBottomRef.current` 仍被判定为 `true`；
- 后台渐进式加载此刻正在密集前插历史，每次前插提交后，三个拉回底部的机制（`+500ms` 恢复定时器、窗口提交 layoutEffect、`ResizeObserver` 内容高度变化）因误以为用户「依然贴底」，均会执行 `scrollTop = scrollHeight`；
- 结果是用户划上去一次、就被强行拽回底部一次，形成 2-3 次剧烈的跳变闪动。

### 2. 异步用户图片回包顶偏视口

手机端用户消息历史投影出于性能只回传图片张数 `imageCount`，图片 base64 数据由前端按需异步拉取。
此前未回包时仅展示一行约 16px 的「📷 N 张图片」文本徽标：
- 当图片数据回包后，突变渲染为 `h-16 w-16`（64px）的缩略图网格（两行时高达 132px）；
- 若用户已离底浏览上方内容，气泡高度暴增会将视口下方的正文猛烈向下顶偏，产生明显的阅读断层。

### 3. 切入会话正文与工具调用屏闪变（首屏半截回合与 Paint 后异步恢复跳变）

用户在移动端进入长会话时，无论网络处于低延迟（<200ms）整段加载还是高延迟渐进式加载，屏幕均容易出现先闪现一帧底部正文，随即突变为中间工具调用折叠屏的晃动：
- **低延迟整段加载路径**：首屏提交时无条件钉底（`windowCommitPinRef = true`），而滚动位置恢复原本置于 `useEffect` 中（在浏览器完成首帧绘制之后才异步执行）。浏览器第一帧必然先把视口画在消息最底部的正文，随后下一帧 `useEffect` 才根据 `scrollCache` 强行将 `scrollTop` 跳回上次离开时的中段工具调用区域，形成肉眼可见的画面闪变；此外若列表未就绪（如 F5 直达）过早消费 `restoredRef`，真正渲染时无法正确恢复历史位置；
- **渐进式加载路径**：首屏仅取尾部 80 条小窗；当最后一轮存在密集工具调用或长思考导致回合超过该窗口时，尾窗中缺少当前回合的 `user` 提问。原逻辑仅固定最多向前补 3 页（`FIRST_PAINT_BACKFILL_MAX = 3`），超限后直接将半截正文提交上屏并结束 loading；900ms 后后台静默前插把工具调用注入，再次把正文屏覆盖替换为工具屏。

---

## 落地方案

### ① 用户意图即时解除贴底守卫（`mobile/src/pages/SessionPage.tsx`）

新增 `onListUserIntent` 监听列表容器的 `onPointerDown` 与 `onWheel` 事件：

```ts
const onListUserIntent = useCallback(() => {
  // 手指落屏或滚轮介入：立即解除切会话/恢复滚动期间的贴底守卫。
  // 程序化恢复滚动（scrollTop 赋值）不派发 pointer/wheel 事件，故解除安全；
  // 解除后用户初次上划能即时翻转 stickToBottom，防渐进式历史前插将视口拽回底部。
  switchGuardRef.current = false;
}, []);
```

- **程序化安全**：代码对 `scrollTop` 赋值不会触发 `pointerdown` 或 `wheel`，守卫机制对纯代码切会话依然有效；
- **即时响应**：用户手指一触屏或滚轮介入，`switchGuardRef.current` 瞬间置为 `false`；随后的上划操作在 `onScroll` 中即刻将 `stickToBottomRef.current` 翻转为 `false`；
- **平滑前插**：解除贴底后，后续的后台历史前插精准命中 `capturePrependAnchor` 锚点高度补偿逻辑（`useLayoutEffect` 中 `scrollTop += newHeight - oldHeight`），阅读视口牢牢钉在当前位置，跳拽彻底消除。

### ② 异步图片等高骨架网格（`mobile/src/components/MessageBubble.tsx` / `mobile/src/styles/index.css`）

废弃旧版文字徽标，替换为与真实已加载网格**完全同构**的骨架网格：

```tsx
// MessageBubble.tsx
{!previews?.length && !!msg.imageCount && (
  <div className="mb-1 flex flex-wrap gap-1">
    {Array.from({ length: msg.imageCount }, (_, i) => (
      <div key={i} className="img-ph flex h-16 w-16 items-center justify-center rounded-lg">
        <Image size={20} className="text-ink/25" />
      </div>
    ))}
  </div>
)}
```

- **结构保证等高**：占位容器与缩略图网格采用完全相同的类组（`mb-1 flex flex-wrap gap-1`）、单格固定尺寸（`h-16 w-16 rounded-lg`）与数量（`msg.imageCount`）。无论容器宽度如何变化，其折行与总高与真实图片完全一致；图片回包替换时 DOM 尺寸逐像素等高，列表高度零突变、视口零位移；
- **视觉质感（`.img-ph`）**：
  - 底衬采用 `color-mix(in srgb, var(--ink) 7%, transparent)` 柔和墨洗，在 `accent-soft` 气泡上浅色（通透暖米灰）与深色（深金墨黑）均自然沉浸；
  - 中央配置 20px 低对比度 `Image` 图标（`text-ink/25`）；
  - 叠加 2.2s 微弱高光扫掠（`shimmer-slide`，仅 6% 浓度），克制表达「图片拉取在途中」；
- **降级语义**：桌面读不到图时（`userImageMissedRef`）定格为静态占位块，不再无限轮询，也不会残留文字误导。

### ③ 已结束回合首屏持续向前补齐提问（`mobile/src/pages/SessionPage.tsx`，Commit `7c93a8f`）

对于已结束/静止回合，取消首屏固定 3 页补页上限：
- **完整回合门禁**：首屏尾窗若未包含当前回合 `user` 提问，持续以 `FIRST_PAINT_BACKFILL_CHUNK = 120` 向前补页，直到把本回合提问完整补出或已到最早一条才提交首屏并结束 loading；
- **首帧完整性**：第一帧直接呈现完整的「Worked for 工具折叠 + 正文」，从根本上消除半截正文先画出再被前插冲跑的闪变；
- **进行中回合防护**：流式推流中回合仍保留 3 页上限，避免流式落盘 `total` 不断变动导致 loading 空转饿死；异常空页即时跳出防死循环。

### ④ 滚动位置恢复前移至 useLayoutEffect 与非贴底缓存尊重（`mobile/src/pages/SessionPage.tsx`，Commit `7c93a8f`）

- **尊重非贴底滚动缓存**：首屏提交时检查 `scrollCache.get(sessionId)`，若上次离开时处于非贴底状态，不先行强钉底（`windowCommitPinRef.current = false; stickToBottomRef.current = false;`），交由后续恢复逻辑处理；
- **Paint 前同步恢复（useLayoutEffect）**：滚动恢复从 `useEffect` 迁移至 `useLayoutEffect`，在浏览器绘制首帧之前同步将 `scrollTop` 写入缓存位置，彻底杜绝先画底部正文再跳回工具调用屏的单帧闪变；
- **列表未就绪守卫**：若 `listRef.current` 尚未挂载（`!el`），不消费 `restoredRef.current`，将 `listLoaded` 与 `sessionReady` 加入依赖，等 DOM 真实挂载就绪后再精准恢复。
---

## 验证

1. **类型检查**：
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误；
   - 桌面端与全仓：`npm run typecheck` 双配置（node + web，含 hooks-guard）全部通过。
2. **像素级等高实测**：
   - 编写 Electron 离屏渲染探针 `scripts/_img-ph-probe.html` 与 `scripts/_img-ph-probe.cjs`（`force-device-scale-factor=1`）；
   - 在 390px 移动端视口下渲染 5 张图（两行），实测骨架网格（`ph`）与已加载网格（`loaded`）尺寸：
     - Light 主题：`ph` 132px × 289.84px，`loaded` 132px × 289.84px（完全一致）；
     - Dark 主题：`ph` 132px × 289.84px，`loaded` 132px × 289.84px（完全一致）。
   - 截图产物 `scripts/_img-ph.png` 实拍确认骨架与气泡各元素视觉对齐良好。

3. **首屏加载与防闪变验证**：
   - 检查 `mobile/src/pages/SessionPage.tsx` 渐进式加载补页分支与 `useLayoutEffect` 滚动恢复逻辑，`git diff --check` 无格式异常；
   - 验证已结束回合、进行中回合及低延迟整段加载三类场景，确认首屏视口平滑稳定，无正文至工具调用区的闪跳。

## 2026-11-12 增量：按需加载边界与手势期前插避让

渐进式加载不再无界补历史：低延迟整段首屏仅限 300 条以内的短中会话，超长会话先上 80 条尾窗；后台自动暖加载封顶 240 条，更早历史由用户上滑、点击或目录跳转按需触发。分页回包若落在触屏拖拽或离手惯性中，先延后至停手，再以多候选锚点同帧补偿；程序化补偿同步滚动基线，避免 scroll 回声被当成用户上滑。首屏尾窗请求采用同代单飞，冷启动探活并行不阻塞。详见 §4.69「长对话按需加载边界与前插手势避让」。

> [← 返回总览](../index.md)
