# 4.87 手机端 Plan 模式交互降噪与防误触 · 控件行纯图标化 · 顶栏减负 · 气泡释义与退出按钮

> 2026-08-28 落地 · 手机端（PWA `mobile/`）Plan 计划模式呈现与交互全面降噪优化：**① 顶栏减负**（移除右上角常驻的 `Plan` 徽章标签，为长会话标题和执行状态指示腾出横向空间）；**② 控件行纯图标化**（原 `📋 Plan ✕` 宽胶囊收敛为纯金色高亮图标按钮 `ClipboardList`，尺寸 `h-7 w-7` 与旁侧引擎/＋号按钮对齐，释放 40px+ 宽度彻底解决右侧模型名与 Effort 截断）；**③ 点击图标弹出 Tip 释义与防误触退出**（点击 Plan 图标展开无硬线毛玻璃气泡，左侧显示模式状态与说明「仅规划方案，不修改代码」，右侧独立「退出」按钮，带 `pop-in` / `pop-out` 进离场动效与系统返回键拦截）；**④ 多语言适配与生命周期重置**（补齐中英文字段，切换会话或退出模式时自动关闭弹层）。功能设计遗漏与移动端交互体验收口（与 §4.70、§4.76、§4.80 同源）。

## 背景与用户反馈

用户在实操手机端时针对 Plan 模式交互提出设计重构需求：
> 「plan模式，输入框里只有plan图标即可不需要plan文字，右上角也不需要plan字样，plan图标不常驻一个x，点击图标出tip，说当前是plan模式，右边跟一个点击退出的按钮，合理吗，你的设计是？」

经体验审计，此前手机端 Plan 模式存在明显的三处体验断裂与设计冗余：
1. **多重冗余展示挤占空间**：顶栏右上角有 `Plan` 标签、输入框内有 `📋 Plan ✕` 宽胶囊、输入框 placeholder 还有「输入规划诉求（计划模式：仅规划方案，不修改代码）…」，存在三重重复表达；且顶栏挤占了长标题空间，底部输入栏宽达 ~75px 的胶囊将右侧模型选择器（如 `kimi-k3`）严重挤压截断成 `k3...`；
2. **常驻 ✕ 造成视觉噪点**：在紧凑的工具栏里强行在文字右侧常驻小 `✕` 破坏了控件行的整洁感；
3. **单点直接退出极易误触**：此前单点胶囊直接退出 Plan 模式（1-tap 退出），在触屏单手滑动或点击输入法附近时极易误触导致退出计划模式。

属「移动端 Plan 模式只按字面状态直白堆叠规划、未按『空间释放 + 纯图标指示 + 点击 Popover 自解释 + 二级防误触退出』规划」的功能设计遗漏与移动端交互体验收口。

---

## 落地细节

### ① 顶栏右上角减负（`mobile/src/pages/SessionPage.tsx`）

移除标题栏固定右侧的 `isPlan && <span ...>Plan</span>` 徽章：
- 消除顶栏与输入区的重复展示，标题栏只保留会话标题、定时任务入口与执行中状态徽章；
- 会话长标题获得更宽裕的排版展示空间，避免在窄屏上过早截断。

### ② 输入框控件行 Plan 纯图标化（`mobile/src/pages/SessionPage.tsx`）

将原先的文本胶囊 `📋 Plan ✕` 替换为与左侧引擎按钮、＋ 按钮同规的圆角图标按钮：

```tsx
{/* 核心知情交互：Plan 激活时动态浮出金色图标按钮，提供即时状态感知与点击弹出 Tip 退出能力 */}
{isPlan && (
  <button
    ref={planBtnRef}
    type="button"
    onClick={() => setShowPlanTip((v) => !v)}
    aria-label={t('planMode')}
    className="relative flex h-7 w-7 shrink-0 items-center justify-center self-center rounded-lg transition active:scale-95 shadow-xs"
    style={{
      background: 'var(--accent)',
      color: '#fff',
    }}
  >
    <ClipboardList size={14} />
  </button>
)}
```

- **视觉一致**：`h-7 w-7 rounded-lg`，采用品牌高亮金色底色（`var(--accent)`）与纯白 `ClipboardList` 图标（14px），与灰色常规按钮鲜明区分，扫一眼即知当前处于特殊计划状态；
- **空间释放**：宽度从 ~75px 缩减为 28px，释放 40px+ 横向空间，使右侧模型名、Effort 档位和 ContextRing 完整排布不被压缩截断。

### ③ 点击图标弹出 Tip 释义与防误触退出（`mobile/src/pages/SessionPage.tsx`）

新增测量式锚定浮层组件与交互状态机：

```tsx
// Plan 模式提示浮层定位：锚定 Plan 图标上方、左缘与图标对齐（向右展开）
const planPopupStyle = (): CSSProperties => {
  const r = planBtnRef.current?.getBoundingClientRect();
  if (!r) return {};
  const width = Math.min(270, window.innerWidth - 16);
  return {
    position: 'fixed',
    bottom: window.innerHeight - r.top + 6,
    left: Math.max(8, Math.min(r.left - 4, window.innerWidth - width - 8)),
    width,
    zIndex: 40,
  };
};
```

浮层渲染结构与动效：
```tsx
{/* Plan 模式状态 Tip 浮层：纯净无硬线卡片，说明当前处于计划模式并提供退出按钮 */}
{planTipMenu.mounted && (
  <div
    className={`fixed inset-0 z-30 ${planTipMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
    style={planTipMenu.leaving ? { pointerEvents: 'none' } : undefined}
    onClick={() => setShowPlanTip(false)}
  >
    <div
      style={{ ...planPopupStyle(), background: 'var(--bg)', pointerEvents: planTipMenu.leaving ? 'none' : undefined }}
      className={`rounded-2xl p-2.5 shadow-2xl border border-white/10 ${planTipMenu.leaving ? 'pop-out' : 'pop-in'}`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            <ClipboardList size={13} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
              {t('planModeTipTitle')}
            </div>
            <div className="truncate text-[11px] leading-tight mt-0.5" style={{ color: 'var(--ink-soft)' }}>
              {t('planModeTipDesc')}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            setShowPlanTip(false);
            togglePlanMode(false);
          }}
          className="flex shrink-0 items-center rounded-full px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95 shadow-xs"
          style={{
            background: 'var(--bg-active)',
            color: 'var(--ink)',
          }}
        >
          {t('exitPlanModeShort')}
        </button>
      </div>
    </div>
  </div>
)}
```

- **纯净无硬线排版**：遵循移动端设计规范，无生硬嵌套方框与边框分割线；
- **自解释与防误触**：左侧展示计划模式图标、标题与说明「仅规划方案，不修改代码」；右侧提供微型药丸按钮「退出」，点击后调用 `togglePlanMode(false)` 并自动收起气泡给出 Toast 反馈；
- **进离场动效与返回拦截**：使用 `useEnterLeave(showPlanTip, 160)` 管理 `pop-in` / `pop-out` 与 `overlay-in` / `overlay-out` 动画；接入 `useBackIntercept` 确保物理返回或手势返回时只关闭气泡不退出对话；
- **生命周期自愈**：在 `isPlan` 变为 `false` 或切换 `sessionId` 时，自动重置 `showPlanTip(false)`。

### ④ 多语言支持（`mobile/src/i18n/`）

在 `types.ts`、`zh.ts` 与 `en.ts` 中补齐三处国际化字段：
- `exitPlanModeShort`: `'退出'` / `'Exit'`
- `planModeTipTitle`: `'当前处于计划模式'` / `'Plan Mode Active'`
- `planModeTipDesc`: `'仅规划方案，不修改代码'` / `'Design only, no file edits'`

---

## 改动文件清单

| 文件 | 改动性质 | 关键变更 |
|---|---|---|
| `mobile/src/pages/SessionPage.tsx` | 交互重构 | 移除顶栏 Plan 徽章；控件行 Plan 改为金色 `ClipboardList` 图标按钮；新增 `planTipMenu` 气泡浮层与 `planPopupStyle` 定位计算 |
| `mobile/src/i18n/types.ts` | 协议类型 | 补充 `exitPlanModeShort` / `planModeTipTitle` / `planModeTipDesc` 类型定义 |
| `mobile/src/i18n/zh.ts` | 国际化 | 补充中文文本 |
| `mobile/src/i18n/en.ts` | 国际化 | 补充英文文本 |

---

## 验证情况

1. **类型检查**：
   - 移动端 TypeScript：`cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误通过；
   - 桌面与主进程：`npm run typecheck`（node + web 双配置）零错误通过。
2. **单元测试**：
   - `npm test` 全量通过（141 个测试套件，1311 个测试用例全部 PASS）。
3. **视觉与交互实测**：
   - 顶栏无冗余 Plan 标签，长标题展示完整；
   - 控件行金色 Plan 图标醒目精致，右侧模型选择器完整显示不折行不截断；
   - 点击金色图标平滑弹出说明卡片，点击「退出」成功切回 Agent 模式并收起卡片。

---

> [← 返回总览](../index.md)
