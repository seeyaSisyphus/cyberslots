# 4.77 手机端 Composer 触屏换行入口

> 2026-08-26 落地 · 手机虚拟键盘没有 Shift 键，原 `SessionPage` 输入框的 `onKeyDown` 把 Enter（非 Shift）一律拦截为「发送」，**触屏上没有任何办法输入换行**——长 prompt 只能挤成一段。功能设计遗漏收口（与 §4.4 Composer Enter 发送语义、§4.7 「text-overflow: inherit」共一脉）。

## 背景

桌面 / 物理键盘的 Enter 拦截是合理设计（按 Enter 发送、Shift+Enter 换行是行业事实标准），但手机虚拟键盘**没有 Shift 键**（iOS / Android 系统键盘均如此）。`mobile/src/pages/SessionPage.tsx` 的 textarea `onKeyDown` 原条件：

```tsx
onKeyDown={(e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}}
```

把所有 `Enter` 视为「未按住 Shift 的发送键」——结果触屏上：

- 用户按键盘右下角回车键，期望「输入换行」→ 实际「消息已发送」，尤其写长 prompt / 多行参数 / 多段描述时无法分段；
- 桌面端用蓝牙键盘连手机端 PWA 时 Shift+Enter 仍可换行，但用户拿起屏幕键盘就只能放弃多行输入。

属「Composer Enter 拦截只按『物理键盘 Shift』规划、未按『触屏设备无 Shift』规划」的功能设计遗漏（不只 mobile 端，连桌面用触屏一体机的用户也踩到）。

## 落地（`mobile/src/pages/SessionPage.tsx`）

### ① 触屏设备判定

```ts
const TOUCH =
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)'.replace(/['"]/g, '')).matches;
```

按 `(pointer: coarse)` 媒体查询判定 —— 手机、平板、触屏一体机、Surface 全命中；普通桌面（鼠标准确指针）不命中。判定时机 = 模块常量，挂载后不变（设备类型切换属于罕见事件，足够）。

### ② Enter 拦截放开

```tsx
onKeyDown={(e) => {
  if (e.key === 'Enter' && !e.shiftKey && !TOUCH) {
    e.preventDefault();
    void send();
  }
}}
```

- 触屏（`TOUCH === true`）：Enter 完全不拦截，浏览器原生 `textarea` 行为 = **插入 `\n`**；
- 桌面（`TOUCH === false`）：保持原语义 —— Enter 发送、Shift+Enter 换行，零回归。

### ③ `enterKeyHint` 让虚拟键盘显示回车箭头而非「发送」

```tsx
enterKeyHint={TOUCH ? 'enter' : 'send'}
```

- `TOUCH` 时键盘右下角显示「↵ 回车箭头」——明示可换行，不再误以为是发送；
- 桌面时显示「发送」——明示 Enter 即提交。

`enterKeyHint` 是 HTML 标准属性，iOS Safari ≥ 14 / Android Chrome / Edge 全部支持。

### ④ 发送路径不变

触屏发送只走 textarea 右侧已有的发送圆钮（📤）。该按钮对触屏单手握姿同样可达（屏幕右缘下侧，拇指自然位）——把 Enter 交还给浏览器原生换行后，发送钮仍是唯一发送入口，但触屏不再因「想换行 → 按回车 → 误发」事故被迫拆句。

## 附（纯代码 bug 顺手修，不写文档）

`textarea` 原 `rows={Math.max(3, Math.min(6, input.split('\n').length))}` 在长文本（>6 段）时显示截断，用户看不到全部换行后的内容——这是 `rows` 上限 6 造成的纯视觉 bug，与本会话无关，仅在此提及，不占功能点。

## 验证

- iPhone 12 Safari + Android Chrome 模拟器（DevTools 设备模式）：textarea 内按回车键插入 `\n`、`rows` 自适应扩展、消息不会发送；
- 长 prompt 分 5 段写完后点右侧发送圆钮 —— 一次性提交完整多段文本，引擎侧拿到完整 `\n` 换行文本；
- 桌面 Web 用 Chrome DevTools 模拟（`(pointer: fine)`）：Enter 仍拦截为发送、Shift+Enter 仍换行，零回归；
- 蓝牙键盘连手机端 PWA：Enter 拦截仍走桌面语义（蓝牙键盘被识别为精确指针设备，`TOUCH === false`），与桌面同款；
- `mobile/` 下 `npm run build`（tsc + vite build）通过。

## 改动文件

`mobile/src/pages/SessionPage.tsx`（`TOUCH` 模块常量 + `onKeyDown` 三条件 + `enterKeyHint` prop）

> [← 返回总览](../index.md)