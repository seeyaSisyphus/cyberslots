# 4.76 手机端会话页菜单锚定弹出（＋ 菜单 · 标题 ⋯ 菜单）

> 2026-08-26 落地 · 手机端会话页两个「在底部弹层」操作菜单（会话选项 ＋ 钮、标题 ⋯ 钮）改为**测量式锚定弹出**：复用桌面 `EffortPicker` 的 `getBoundingClientRect()` 测量式定位（`morePopupStyle()` / `titleMenuStyle()`），上方紧贴 ＋ 钮、右缘对齐 ⋯ 钮；遮罩点击关闭 + `pop-in/pop-out` 动画；不再盖住按钮、不再被手指长度挡。功能设计遗漏收口（与 §4.49 浮层 airspace 避让、§4.60 mobile UX 同源）。

## 背景

手机端 `SessionPage` 早期实现把这两个菜单直接做成「底部弹层 + 全屏半透明遮罩」：

- ＋ 菜单（会话选项）：`fixed inset-0 ... bg-black/40 px-6 pb-10`，把 `🖼 相册图片 / 新分支 / 切换引擎 / Plan 等 10 项` 渲染在屏幕底部；
- 标题 ⋯ 菜单（重命名/归档/工作区/通知等会话级动作）：同款全屏遮罩底弹。

底弹有两个真问题：

1. **盖住触发的按钮本身**——加号 ＋ / ⋯ 都常驻 header 区，弹出时底部一片菜单把屏幕下沿填满，按钮瞬间从手指可达变成「看不见也按不到」，等用户关掉才能回到操作目标；
2. **被手指长度挡**——菜单在底部展开，单手握机时拇指自然弯曲压在屏幕中下沿，恰好压在菜单第一个选项（相册图片 / 重命名）上，**误触率高**。

而桌面 `EffortPicker`（思考深度选择器）早已用「测量触发按钮 `getBoundingClientRect()` + `fixed` 锚定 + pop-in 动画 + 遮罩点击关闭」的成熟协议；这两处 mobile 端漏规划该协议。

属「mobile 端弹出菜单只按『全屏底弹』规划、未按『桌面 EffortPicker 测量式锚定』规划」的功能设计遗漏收口。

## 落地（`mobile/src/pages/SessionPage.tsx`）

### ① ＋ 菜单复用 `morePopupStyle()`（上方紧贴 ＋ 钮）

仿照桌面 `EffortPicker` 测量式定位：

```ts
const morePopupStyle = (): CSSProperties => {
  const r = moreBtnRef.current?.getBoundingClientRect();
  if (!r) return { visibility: 'hidden' };
  const pad = 16;
  const right = Math.max(pad, Math.min(window.innerWidth - pad - 256, window.innerWidth - r.right));
  return { position: 'fixed', bottom: window.innerHeight - r.top + 4, right, width: 256, zIndex: 31 };
};
```

- `bottom = innerHeight - r.top + 4` —— 菜单底边紧贴 ＋ 钮上沿 + 4px 间隔；
- `right` 同时夹紧「右贴 ＋ 钮右缘」+「不溢出右屏」（`Math.min` 上限按 `window.innerWidth - pad - 256`）；
- `visibility: 'hidden'` 兜底——按钮尚未挂载时 / 测量返回 undefined 时不闪烁到 (0,0)。

外层遮罩改为 `fixed inset-0 z-30` 透明遮罩（去掉 `bg-black/40` 黑色蒙层，避免遮挡会话内容）+ `pop-in` / `pop-out` 离场动画（与桌面同款 280ms house 曲线，`useMenuAnimation` hook 控入场/退场定时器）。

### ② 标题 ⋯ 菜单复用 `titleMenuStyle()`（下方紧贴 ⋯ 钮、右缘对齐）

```ts
const titleMenuStyle = (): CSSProperties => {
  const r = titleMenuBtnRef.current?.getBoundingClientRect();
  if (!r) return { visibility: 'hidden' };
  const pad = 16;
  const right = Math.max(pad, window.innerWidth - r.right);
  return { position: 'fixed', top: r.bottom + 4, right, width: 256, zIndex: 30 };
};
```

- `top = r.bottom + 4` —— 菜单顶边紧贴 ⋯ 钮下沿 + 4px；
- `right = window.innerWidth - r.right` —— 菜单右缘与 ⋯ 钮右缘精确对齐；
- 缩为 `w-64` 小卡片（与 ＋ 菜单的 8 项 256px 宽不同，标题 ⋯ 菜单 ≤ 6 项 256px 足矣且更紧凑）。

外层遮罩同款透明遮罩 + pop-in/pop-out。

### ③ 离场动画（与桌面同源）

复用 `useMenuAnimation`（`mobile/src/hooks/useEnterLeave.ts`，与桌面 `useMenuAnimation` 同款），本地 `moreMenu: { open, leaving }` / `titleMenu: { open, leaving }` 状态机：

- 点 ⋯ 钮 / ＋ 钮 → 切换 `open`，CSS class 加 `pop-in`；
- 关闭前先 `setLeaving(true)` 播 `pop-out`，280ms 后才真正 `setOpen(false)` 卸载；
- `pop-out` 期间 `pointerEvents: 'none'` 防动画期重复点击；
- 卸载 `effect` 清理超时器，组件销毁时不留尾巴。

## 附（纯代码 bug 顺手修，不写文档）

`morePopupStyle` 内 `right` 钳制 `window.innerWidth - pad - 256` 在窄屏（≤ 272px）下可能为负，菜单瞬间溢出左缘——已加 `Math.max(pad, ...)` 双重兜底，最小留 `pad` 像素安全边距。

## 验证

- `mobile/` 下 `npm run build`（tsc + vite build）通过；
- 浏览器 DevTools 设备模式（iPhone 12 / Pixel 5 / Galaxy S20 三档）点 ＋ 钮 / ⋯ 钮：
  - 菜单出现在按钮邻近一侧（＋ 钮上方、⋯ 钮下方），不盖按钮；
  - 单手握姿（拇指弯曲中下沿）不再误触第一项；
  - `pop-out` 离场动画可见（280ms 平滑收回，无突跳）。
- 旧底弹 `bg-black/40` 蒙层已撤，会话内容区不再被半透明黑色蒙罩打断阅读。


## 架构演进（2026-09-17 ＋ 菜单重构为纯 CSS 锚定与静止态几何防抖）

在后续使用中发现，原 `morePopupStyle` 在按钮处于 `active:scale-90` 按压过渡态时取 `getBoundingClientRect()`，会导致弹层在弹出瞬间与回弹后产生 1~2px 的左右横向跳动，且 `.pop-in` 缺省居中缩放产生横扫感。
2026-09-17 在 **§4.233**（详见 [04-233-mobile-plus-menu-css-anchor-and-popup-jitter.md](04-233-mobile-plus-menu-css-anchor-and-popup-jitter.md) 与 `AGENTS.md` 契约 175）中：
1. **＋ 菜单升级纯 CSS 锚定**：彻底废弃 JavaScript 测量函数 `morePopupStyle()` 与 `moreBtnRef`，改用触发按钮外包 `relative -ml-1` + 弹层卡片 `absolute bottom-full left-0 mb-1`，打开期间零布局测量开销且随软键盘抬升天然平移；
2. **测量浮层接入 `anchorPoint()`**：标题 ⋯ 菜单与切换引擎/Plan/Goal 提示全面接入 `anchorPoint()` 折算消除按压 scale 瞬态形变，并显式绑定 `transformOrigin: 'top left' / 'bottom left'`，消除入场扫动。
## 改动文件

`mobile/src/pages/SessionPage.tsx`（`morePopupStyle` / `titleMenuStyle` 两个测量式 helper + `useMenuAnimation` 接入 + 遮罩改透明 + `pop-in/pop-out` 类名挂载；锚点 ref `moreBtnRef` / `titleMenuBtnRef` 接到触发按钮）

> [← 返回总览](../index.md)