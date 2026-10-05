# 4.213 屏幕边缘发光指示（ControlGlow）范围配置化（分控制源控制 · browser/computer use 执行可见性提示分级 · 4 档偏好切换 · 设置持久化与首帧未回流安全兜底）

## 1. 概述与设计背景

在桌面端（`src/renderer/`）中，当 AI 引擎调用 browser use（受管浏览器）或 computer use（桌面控制，Windows-only）工具时，屏幕四周会自动浮现品牌主题色（`--brand-star`，浅色 `#a9832d` / 深色 `#cea54b`）的全屏脉冲阴影光晕（`ControlGlow.tsx`），旨在向用户提供全局明确的「程序正在自动接管键鼠 / 正在自动控制浏览器或桌面」的安全视觉提示。

然而，在既有实现中（2026-08-12 早期引入），该指示光晕是**无条件全量点亮**的（订阅 `browser.acting || computer.acting`），未提供任何偏好配置项：
1. **用户偏好差异**：部分用户在频繁使用受管浏览器（browser use）时已习惯内嵌面板的动作预览，全屏脉冲发光容易分散注意力；另一些用户则在桌面控制（computer use）真实模拟真实鼠标点击与按键注入时必须保留最高可见性警告；
2. **缺乏独立分流控制**：用户提请支持自主定制发光提示行为——支持完全关闭、或针对浏览器控制与桌面控制分别单独设置生效范围，而无需粗暴关闭工具本身。

本功能为屏幕边缘发光指示增加了细粒度的分控制源偏好配置，允许用户在「完全关闭」、「仅浏览器控制」、「仅桌面控制」以及「两项均点亮」之间自由切换，设置即选即存且即时生效。

---

## 2. 根因分析与黄金判据

### 2.1 判据结论：功能设计补齐与控制源分流收口

本项变更属于**功能设计补齐 / 体验优化**：
- 早期设计仅规划了「全局执行态可见性提示」这一单向机制，直接硬编码为双控制源并联（`browser.acting || computer.acting`）；
- 漏掉了「不同自动化控制场景下的视觉扰动容忍度不同，用户需要独立开关或按控制源分流控制」的用户偏好配置需求；
- 补齐该配置项后，既维持了默认行为（`both`）对新老用户的 100% 向后兼容，又赋予了用户对全局视觉指示的精细掌控能力。

---

## 3. 关键实现细节

### 3.1 跨端配置类型与主进程模型消毒（`src/shared/types.ts` / `src/main/config/settings.ts`）

定义 4 档范围枚举 `ControlGlowScope`，并纳入应用程序持久化设置接口 `AppSettings`：

```ts
/** 屏幕边缘发光指示范围（settings.controlGlow）：browser / computer use 工具执行
 *  期间程序窗口四周的品牌色脉冲光晕（渲染层 ControlGlow 覆盖层）。
 *  off = 完全关闭；browser = 仅浏览器控制时点亮；computer = 仅桌面控制时点亮（默认）；
 *  both = 两种控制源都点亮。 */
export type ControlGlowScope = 'off' | 'browser' | 'computer' | 'both';
```

在 `src/main/config/settings.ts` 中维护健壮的迁移与消毒状态机：
- **默认值**：`DEFAULTS.controlGlow = 'computer'`（2026-10-01 优化：浏览器操作高频且内嵌面板已具备充足视觉反馈，全屏脉冲发光容易形成视觉噪音；受管桌面操控具有系统级键鼠注入接管属性，默认仅对桌面控制保留发光提示）；
- **老配置迁移回填**：老版本 `settings.json` 缺少 `controlGlow` 字段时，自动补填 `'computer'`，同时确保既有 `computerUse`、`computerUseMode` 等所有周边配置完整保留不被冲刷；
- **消毒器显式放行 `both`（防隐式压制）**：消毒器判定为 `s.controlGlow === 'off' || s.controlGlow === 'browser' || s.controlGlow === 'computer' || s.controlGlow === 'both' ? s.controlGlow : DEFAULTS.controlGlow`。此项极关键：原实现中由于默认档恰好为 `'both'`，消毒器省略了对 `'both'` 的显式判断；在默认档改为 `'computer'` 后，必须将 `'both'` 补入放行链，否则用户在设置页显式选取的 `'both'` 会在下次启动时被消毒器误当非法值压回默认档 `'computer'`；
- **非法值防御回退**：若传入非枚举值（如非法字符串、布尔值等），自动回退为安全默认值 `'computer'`；
- **set 通道持久化**：通过 `store.set({ controlGlow })` 写入后原子落盘，跨实例重启读取一致。

### 3.2 渲染层门控状态机与首帧未回流兜底（`src/renderer/src/components/ControlGlow.tsx`）

在 `ControlGlow` 组件中，动态从 `useChatStore` 读取 `settings.controlGlow`，并结合各控制服务的执行态（`browser.acting` 与 `computer.acting`）执行严格分流：

```tsx
export default function ControlGlow(): JSX.Element | null {
  const browserActing = useChatStore((s) => s.browser.acting);
  const computerActing = useChatStore((s) => s.computer.acting);
  const scope: ControlGlowScope = useChatStore((s) => s.settings?.controlGlow) ?? 'computer';

  let active = false;
  if (scope === 'both') active = Boolean(browserActing || computerActing);
  else if (scope === 'browser') active = Boolean(browserActing);
  else if (scope === 'computer') active = Boolean(computerActing);
  // scope === 'off' 时 active 恒为 false

  if (!active) return null;
  return <div className="control-glow-overlay" aria-hidden="true" />;
}
```

- **首帧未回流安全兜底**：在客户端启动首帧、主进程 IPC `settingsGet` 尚未返回（`settings === null`）时，采用 `?? 'computer'` 优雅回退，与 `settings` 默认档强一致，杜绝未定义状态下发生未捕获异常或开机瞬态全亮误报；
- **样式与层级保真**：激活时依然渲染全屏 `.control-glow-overlay`（`pointer-events-none` 绝不阻断用户鼠标穿透交互，`z-[90]` 位于常规弹层下方、启动蒙层下方），保持原有 1.6s 呼吸阴影与深浅主题自适应。

### 3.3 设置页交互与双语 i18n（`src/renderer/src/components/SettingsView.tsx` / `i18n`）

在设置面板「工具」大类的「浏览器 / 桌面控制」（`tool-browser`）子页中，于「操作模式」下方无缝增设发光指示配置行：
- **即选即存**：监听下拉框 `onChange` 事件，调用 `commit({ controlGlow: e.target.value as ControlGlowScope })`，无需用户手动保存或重启程序，内存与磁盘同步落地，下一秒工具执行即刻生效；
- **设置检索集成**：在 `CATEGORY_SEARCH_TERMS['tool-browser']` 中追加 `'controlGlowLabel'`，支持在设置全局搜索栏中搜索“发光”、“边缘”、“glow”等关键词直达定位；
- **中英文完整词条（`src/renderer/src/i18n/domains/settings.ts`）**：
  - `controlGlowLabel`：屏幕边缘发光指示 / Screen edge glow
  - `controlGlowHint`：browser / computer use 工具执行时，程序窗口四周浮现品牌色脉冲光晕；可按控制来源单独关闭（只影响提示光晕，不影响工具本身）
  - `controlGlowBoth`：浏览器 + 桌面控制都亮 / Browser + computer use
  - `controlGlowBrowser`：仅浏览器控制时亮 / Only during browser use
  - `controlGlowComputer`：仅桌面控制时亮（默认） / Only during computer use (default)
  - `controlGlowOff`：关闭 / Off

---

## 4. 验证结果

1. **配置持久化与消毒单测（`src/main/config/settings.test.ts`）**：
   - 新装配置下默认返回 `'computer'`；
   - 老版本缺省配置加载后回填 `'computer'`，且既有 `computerUse` 与 `computerUseMode` 字段无损保留；
   - `'off'`、`'browser'`、`'computer'`、`'both'` 四个合法枚举值经消毒器原样保留（`both` 显式保留测试）；
   - 非法值（`'screen'`、`true` 等）通过消毒器正确回退为 `'computer'`；
   - 写入 `'off'`、`'browser'`、`'computer'` 等合法档位后原子落盘，重启后实例重读一致。
2. **渲染层门控契约单测（`src/renderer/src/components/ControlGlow.test.tsx`）**：
   - `both` 模式：browser 或 computer 任一 `acting: true` 均渲染 `.control-glow-overlay`，两项均 false 时不渲染；
   - `browser` 模式：仅在 `browser.acting === true` 时渲染，`computer.acting === true` 时静默不渲染；
   - `computer` 模式：仅在 `computer.acting === true` 时渲染，`browser.acting === true` 时静默不渲染；
   - `off` 模式：任何控制源 `acting: true` 时均不渲染；
   - `settings === null` 未回流态：安全回退为 `computer` 逻辑（浏览器单独 acting 时不亮、桌面 acting 时点亮）。
3. **可失败性变异自检（契约 203）**：
   - 故意将消毒器中的 `'both'` 放行条件剔除，单测立刻失败报警（证明单测具备真实拦截隐式压制的能力）；
   - 故意将渲染层首帧兜底恢复为 `'both'`，组件单测立刻报错（证明兜底逻辑受单测精准看守）。
4. **全局静态与类型守卫**：
   - 执行 `npm run typecheck`（Node + Web + Mobile 三套配置 + 四项 AST 守卫）零错误通过；
   - 全量测试 `613` 个测试套件、`5978` 项测试全部通过（0 失败）。

---

## 5. 历史演进

- **2026-08-12**：首次引入屏幕边缘发光指示器（`ControlGlow`），无配置项，双控制源并联全量常驻点亮；
- **2026-09-13**：屏幕边缘发光指示范围配置化落地，支持 4 档偏好切换与设置持久化，开箱默认维持 `both`；
- **2026-10-01**：用户反馈高频使用浏览器时全屏边缘发光干扰过大，默认档位收敛至仅桌面控制点亮（`computer`），首帧兜底对齐为 `?? 'computer'`；同时修复消毒器遗漏显式放行 `both` 的缺陷，契约 140 规范固化。

> [← 返回总览](../index.md)
