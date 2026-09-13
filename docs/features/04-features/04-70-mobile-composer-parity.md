# 4.54 手机端 Composer 同构（控件行瘦身 + 一体化卡片 + 模型口径对齐 + closed 非终态）

> 2026-08-25 落地 · 把手机端 Composer 从「桌面心智的简化版」拉回「远程桌面客户端的同款入口」 —— 4 个独立但同根的功能设计遗漏收口：① 窄屏布局（控件行瘦身 + ＋菜单收纳权限/Plan）② 一体化卡片结构（与桌面 Composer 完全同构）③ 模型显示口径（去 provider 前缀）④ closed 非终态语义。

## ① 控件行瘦身（mobile/src/components/SessionToolbar.tsx）

**问题**：手机宽度有限，把桌面 Composer 控件行原封不动搬过来会挤 —— `⚙ 引擎 / 模型 / 思考 / 权限模式 / Plan / ＋ / 发送` 七个入口在 360px 宽度下横向溢出，Plan/权限模式两个用户使用频率最低的开关被挤到需要横向滚动才能看见。

**解法**：低频入口 `权限模式`（mode select）+ `Plan 开关` 收纳进「＋」弹出菜单（`＋` 点击 → 浮层），保留高频入口在控件行。菜单内含：
- 权限模式下拉（acceptEdits / default / plan / bypassPermissions）
- Plan 开关（toggle）
- 「以上是会话选项」说明文字

**不动**：控件行高频入口（`⚙ 引擎` / `模型 ▾` / `思考 ▾` / `＋` / `发送`）位置、间距、字号全保留；切换模型/思考深度的入口不被收纳（与桌面一致 —— 这两个是「本次提问会用到的参数」，不是「会话级选项」）。

## ② 一体化卡片结构（mobile/src/pages/SessionPage.tsx）

**问题**：手机端 Composer 早期是「输入框卡片」+「控件行卡片」两块拼起来，中间硬卡了一条视觉分割线（border-t border-line），与桌面 Composer「一张卡 = 打字 + 调参 + 发送」的一体化视觉范式不一致 —— 用户切到手机后第一眼觉得「这不是一个完整输入区」。

**解法**：合并成一张圆角卡片：

```
┌─────────────────────────────────┐
│  输入消息…                       │  ← 无边框透明 textarea 嵌在卡片内
│                                 │
│  [⚙ Kimi][模型▾][思考▾][＋] [发送] │  ← 同卡片底部控件行，无内部分割线
└─────────────────────────────────┘
   rounded-2xl · border · bg-input · shadow-sm（与桌面 Composer 同款）
```

- 卡片容器 `rounded-2xl border shadow-sm`，背景 `var(--bg-input)`，边框 `var(--line)`
- textarea 无边框透明嵌在卡片内（`bg-transparent resize-none`）
- 控件行 `flex items-center justify-between`，无 `border-t border-line` 分割
- closed 会话整卡不再降透明度（closed 不再是只读态，详见 ④）
- 头部旧的「引擎」按钮删除（入口统一收到卡片里的 ⚙ chip，点击仍是「fork 新会话」确认层）

## ③ 模型显示口径去 provider 前缀（mobile/src/components/SessionToolbar.tsx）

**问题**：手机端模型下拉与选中值显示完整 slug `provider/modelId`（如 `minimax/minimax-m2`），桌面 `modelDisplayLabel` 同款显示只显示模型名（`minimax-m2`），两边不一致 —— 用户在桌面切换过的模型到手机上看又是另一种格式，心智分裂。

**解法**：下拉选项与选中值都走 `modelDisplayLabel` 同口径显示：
- 目录里若 `displayName` 用之
- 否则对 omp/dsh 等带 `provider/` 前缀的 slug 剥掉前缀只显示模型名
- kimi / codex / claude 这类 id 本身不带前缀的引擎原样显示

**不动**：提交给桌面的仍是**完整 slug**（切换逻辑不受显示影响）；同名不同 provider 的模型在列表里可能显示重名，但值唯一、选择正确（与桌面同款权衡）。

## ④ closed 非终态语义（mobile/src/{pages/SessionPage.tsx, components/StatusBadge.tsx}）

**问题**：用户发现桌面上有 31 个会话标记为 `status: 'closed'`，但桌面对其零特殊处理 ——「已关闭（只读）」的占位与「执行中」胶囊同时出现（self-contradiction），且输入框变灰禁用。

**根因**：原规格把 `closed` 误读为用户可见终态；实测桌面 SessionManager.ts 多处把 `closed` 设为**内部懒挂起标记**：
- 空白会话切引擎（forkToEngine 空历史场景）：`s.meta.status = 'closed'`，注释原话 "revived lazily on first prompt"
- undo 回退：`status: 'closed'`，等待下次 prompt 自动复活
- 桌面 Composer 对 closed 状态**完全无特殊处理**（`grep -n "'closed'" src/renderer/src/components/Composer.tsx` 命中 0 处）

**解法**：手机端和远程 RPC 都按桌面真实语义对待 closed = **普通可聊状态**：
- `assertNotClosed(meta)` 在 rpcHandler 全移除（之前规格加的拦截 4003）
- StatusBadge：closed 与 idle 都显示绿点（running/starting 仍显 BrandSpinner，与桌面 SSOT 一致）
- Composer：`disabled={false}`、`placeholder` 不再有「会话已关闭（只读）」分支、整卡透明度不再降到 0.55
- busy 判定（`busy = sending || session.status in starting/running/awaiting || dispatching[sessionId]`）保留 closed 不在 busy 内（避免「执行中」+「已关闭」同时显示的矛盾）

**结果**：之前显示「已关闭（只读）」的 31 个会话在手机端全部可正常打字发送，引擎首次 prompt 自动复活（与桌面行为完全一致）。


## ⑤ 内容超过五行加号右侧直显放大按钮（mobile/src/pages/SessionPage.tsx）

**问题**：用户输入或粘贴多行长文本时，文本超过 5 行后触发内部滚动，用户需点开 `＋` 菜单寻找「放大输入框」才能进入全屏编辑，操作路径长且不够直观。

**解法**：
- 结合 `input.split('\n').length > 5`（硬换行）与 `textarea.scrollHeight > 108`（软折行）双模判定 `isOverFiveLines`；
- 满足条件时，在底栏 `＋` 菜单按钮右邻直接呈现 `Maximize2` 放大按钮（`h-7 w-7 rounded-lg transition active:scale-95`）；
- 点击直达 `ExpandedInputSheet` 全屏长文编辑弹层；内容回落至 5 行以内时自动隐退。

## ⑥ 联动影响

桌面 `remote/remoteService.ts` 的 `filterHiddenModels`（`settings.antigravityHiddenModels` / `ompHiddenModels` / `opencodeHiddenModels`）也属于本对话收口 —— 详见 [04-53-mobile-pwa-remote-control.md](04-53-mobile-pwa-remote-control.md) §13 规格偏差表第 3 条。

## 改动文件清单

- `mobile/src/components/SessionToolbar.tsx`（控件行 + 模型显示）
- `mobile/src/pages/SessionPage.tsx`（一体化卡片 + closed 透传）
- `mobile/src/components/StatusBadge.tsx`（closed=绿点）

## 验证

- `tsc --noEmit -p tsconfig.json` 通过；改动文件零类型错误
- 行为对照：与桌面 Composer 心智一致 —— 一张卡 = 打字 + 调参 + 发送；低频选项（权限/Plan）收纳进 ＋ 菜单

> [← 返回总览](../index.md)