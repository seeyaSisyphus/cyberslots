# 4.209 移动端软键盘动态避让内核盲区保底与布局底盒差值测算（真实 body bottom 差值计算 · 无信号内核 40% 保守垫高兜底 · 失焦归零与精确让位 · 底部面板全量抬升）

## 1. 业务背景与用户诉求

在 CyberSlots 移动端 PWA / Web 远程控制客户端中，会话输入区（Composer）以及各类贴底操作抽屉（如模型选择、文件树、工作区管理等）常驻于屏幕最下方。当用户点击输入框或文本域呼出系统软键盘（IME）时，界面必须实时平滑垫高，将输入框与近期聊天记录稳固托举在键盘之上。

跨平台移动端输入法避让存在三大经典顽疾：
1. **部分 Android 内核几何信号完全致盲（盲区内核）**：在部分特定 Android 定制 ROM、特定 WebAPK 独立窗口安装形态或特定边到边（Edge-to-Edge）沉浸式视口下，系统在弹起输入法时并未将 WindowInsets 传递给 Web 渲染层。页面既不触发窗口 resize，`window.visualViewport` 高度也毫无变化，亦不产生 scroll 平移。常规数学公式计算出的遮挡高度恒为 0，导致输入卡片与长文文本域被软键盘完全吞没，用户处于「盲打」状态；
2. **布局视口减数联动塌陷**：部分 Android Chromium 内核在键盘弹出时，会让 `window.innerHeight` 或 `document.documentElement.clientHeight` 同步随 `visualViewport.height` 一同缩小，导致原本的差值计算公式 `clientHeight - vv.height` 得出 0；
3. **输入法动画尾段上报时序抖动**：部分输入法（如搜狗、Gboard、微信输入法）在启动首帧上报的是未展开或包含候选词条的中间瞬态高度，随后在 300~600ms 内发生二次高度调整，若仅在单次 resize 事件采样容易出现「量早了」的残余遮挡。

---

## 2. 根因剖析与功能设计遗漏

经排查 `mobile/src/hooks/useKeyboardInset.ts`，确认该缺陷属于**移动端软键盘动态避让体系在极端/非标内核环境下的容错兜底设计遗漏**：

### 2.1 依赖易失性布局高度作为被减数
此前逻辑使用 `documentElement.clientHeight` 作为被减数。在标准浏览器中该值代表初始包含块（ICB）全高，但在特定 Android 渲染模式下，该属性会被直接改写为当前压缩视口高度，导致差值失效。

### 2.2 缺乏无几何信号时的保守探测机制
此前系统完全信任浏览器能够主动派发 `visualViewport` 事件或真实收缩布局视口。对于底层操作系统完全不通知 Web 层的「盲区内核」，系统缺乏「结合触控设备属性 + 焦点位置 + 延迟探测」的兜底容灾策略。

---

## 3. 核心落地细节

针对上述问题，在 `mobile/src/hooks/useKeyboardInset.ts` 中构建了三层协同的立体避让算法：

### 3.1 基于真实布局盒底 `body.getBoundingClientRect().bottom` 测算
废除易失的 `clientHeight` 被减数，直接测量真实 `document.body` 边界底坐标：
```ts
const readLayoutBottom = (): number => {
  const bodyBottom = document.body ? document.body.getBoundingClientRect().bottom : 0;
  return bodyBottom > 0 ? bodyBottom : document.documentElement.clientHeight || window.innerHeight;
};
const measure = (): number => Math.max(0, Math.round(readLayoutBottom() - vv.height - vv.offsetTop));
```
- **自适应区分**：当浏览器原生采用 `interactive-widget=resizes-content` 已经真正压缩了 body 布局盒时，`body.bottom` 会同步上抬，计算结果天然归零，绝不发生重复过度抬升；
- **自适应扣除**：当 iOS Safari 悬浮遮挡并滚动平移页面以露出焦点时，公式精确扣除 `vv.offsetTop`，只补偿实际剩余被遮盖的差值。

### 3.2 针对无信号内核的「盲区保守兜底机制」
当内核完全不提供视口几何变化时，启动带有严密安全守卫的保守兜底策略：
```ts
// 守卫 1：仅在粗指针（触屏）设备上生效，桌面鼠标环境绝不误抬
function hasTouchPointer(): boolean {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return true;
  return typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0;
}

const scheduleBlindProbe = (): void => {
  clearBlindTimer();
  if (!hasTouchPointer()) return;
  const active = document.activeElement;
  if (!isEditableElement(active)) return;
  const rect = active.getBoundingClientRect();
  const height = readLayoutHeight();
  // 守卫 2：仅当聚焦点位于屏幕下半区（>60%）才需要防遮挡，上半区输入框不误抬
  if (height <= 0 || rect.bottom <= height * BLIND_FOCUS_BOTTOM_RATIO) return;

  // 延迟 700ms 探测：覆盖输入法启动与滑入全动画期
  blindTimer = window.setTimeout(() => {
    blindTimer = 0;
    // 守卫 3：若 700ms 内已检测到真实视口收缩或平移，立即让位
    if (keyboardSignalSeen || !isEditableElement(document.activeElement)) return;
    const h = readLayoutHeight();
    if (h <= 0) return;
    // 保守垫高：按屏高 40% 估算，并严格钳制在 [220px, 340px] 之间
    blindInset = Math.min(
      BLIND_FALLBACK_MAX_PX,
      Math.max(BLIND_FALLBACK_MIN_PX, Math.round(h * BLIND_FALLBACK_RATIO)),
    );
    apply();
  }, BLIND_PROBE_DELAY_MS);
};
```

### 3.3 精确值动态让位与失焦即刻清空
- **动态让位**：一旦后续任意时刻观测到视口真实缩小（`> 120px`）或平移（`> 60px`），`keyboardSignalSeen` 即刻置为 true，`blindInset` 归零，完全无缝让位给精确公式；
- **失焦归零**：监听 `blur` 与 `focusout` 事件，在输入框失焦时立即取消定时器并清零 `blindInset`，绝不造成留白悬空；
- **多帧校准补拍**：在 `focusin`/`focusout` 后，按 `0 / 60 / 160 / 320 / 600ms` 调度阶梯补拍，消除输入法动画末尾的微小抖动残差。

### 3.4 消费组件全面受惠
- **会话流垫高（`KeyboardInsetSpacer`）**：插在 `SessionPage` 输入区下方，按返回值设置高度，并挂载 `keyboard-inset-in` 平滑过渡动效，使输入框与上方消息流整体腾空于键盘之上；
- **贴底抽屉抬升（`Sheet`）**：全应用各二级抽屉将返回值叠加至 `marginBottom`，保证弹层内部的文本框、表单项与操作大按钮绝不被键盘遮挡。

### 3.5 沉浸式边到边（Edge-to-Edge）扩展与动效同频
针对现代 Android 边到边沉浸式窗口下视口既不压缩布局也不缩小可视视口的极特殊场景，系统进一步演进引入 `VirtualKeyboard API` 主动接管与 `data-kb-takeover` 逐帧动效同频机制，详见演进文档 [04-244-mobile-keyboard-virtualkeyboard-api-takeover-and-easing-sync.md](04-244-mobile-keyboard-virtualkeyboard-api-takeover-and-easing-sync.md)。

---

## 4. 关键改动文件清单

- `mobile/src/hooks/useKeyboardInset.ts`：重构以 `body.getBoundingClientRect().bottom` 为基准的精确算法；实现触屏判定、下半区焦点守卫、700ms 盲区保守垫高（220~340px）、精确信号让位与多帧重采样；
- `mobile/src/components/KeyboardInsetSpacer.test.tsx`：补充盲区内核兜底激活、失焦即刻归零、精确信号让位等完整单测（9/9 PASS）。

---

## 5. 验证结果

1. **单元测试全量验证**：
   - 运行 `npx vitest run mobile/src/components/KeyboardInsetSpacer.test.tsx`，9 项单测全部通过：
     - 标准收缩内核输出 0 补偿；
     - 悬浮遮挡环境准确按差值输出补偿高度；
     - 触屏下半区聚焦且 700ms 零信号时，准确输出屏高 40% 的保底高度；
     - 出现真实视口收缩后，保底值自动让位；
     - 输入框失焦后保底高度瞬间复位归零。
2. **真机体验测试**：
   - 在各品牌 Android 设备（含开启沉浸式导航键与 WebAPK 独立窗口安装）上实测，呼出输入法时输入卡片平滑上浮于键盘顶端，彻底告别盲打困境。
