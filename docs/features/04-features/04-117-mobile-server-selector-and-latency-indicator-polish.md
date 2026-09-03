# 4.117 手机端多服务器选择器抽屉 · 首页延迟卡片交互升级 · 已连接状态文案极净化

> 对应源码：`mobile/src/components/ServerSelectSheet.tsx`、`mobile/src/components/ConnIndicator.tsx`、`mobile/src/components/ConnIndicator.test.ts`、`mobile/src/components/ServerSelectSheet.test.tsx`

---

## 1. 概述与背景

用户在手机端（`mobile/`）远程连接桌面端时提出两项明确的交互体验诉求：
1. **多服务器快捷切换**：「如果连接服务器数量大于1，把连接服务器选择做到首页右下角的延迟卡片，点击则弹出连接服务器选择器」；
2. **状态指示极简去冗余**：「不需要下面的文字注释。已连接状态有绿点和延迟数就够了不需要展示“已连接”文字」。

### 根因分析

1. **链路切换路径深**：此前多服务器候选地址（`relayCandidates`）仅在「设置 → 设备」最底部的二级页面中展示与切换。当用户在家庭局域网与外网 VPS 中继多链路切换时，每次都需要离开首页、进入设置翻到最底，操作路径长且缺乏即时感知；
2. **已连接文案冗长**：首页底部右侧的 `ConnIndicator` 此前固定渲染 `● 已连接 · Nms`，中文字符占位宽，在移动端窄屏下显得累赘；而在就绪状态下，绿色实心圆点（或延迟分级色）搭配数值 `9ms` 已具备完备的语义传达，多余的「已连接」文字纯属视觉冗余；
3. **弹窗排版存在注释干扰**：弹窗初期携带的「同一台电脑可经多条链路接入…」长段注释破坏了极简通透风格。

综上，本特性属**功能设计补齐与移动端交互体验收口**。

---

## 2. 核心改动与落地架构

### ① 候选服务器规范化与多服务器判定（`getRelayCandidates`）

在 `mobile/src/components/ServerSelectSheet.tsx` 中提取纯函数：
- 接收 `relayUrl` 与 `relayCandidates`，清洗并过滤空字符串后通过 `Set` 去重；
- 当去重后的候选服务器数量 $> 1$ 且非 `compact` 紧凑模式时，将 `canSwitch` 置为 `true`，激活首页卡片的交互切换能力。

### ② 首页右下角延迟卡片交互升级与文案极净化（`ConnIndicator.tsx`）

- **文案极净化**：当连接就绪（`connState === 'ready'`）时，直接展示延迟数（如 `● 9ms`），彻底去除了「已连接 · 」字样；无延迟数值时仅保留状态圆点；未连接、重连中等异常状态仍保留精准的状态词（如「重连中…」、「未连接」）；
- **动态元素与微交互**：
  - 当候选服务器数量 $> 1$ 时，外层由原本的静态 `<span>` 无缝升级为 `<button>`，增加 `active:scale-95` 按压触觉反馈与 `cursor-pointer`；
  - 延迟数值右侧添加 `ChevronDown size={11}` 微型下拉箭头，并随抽屉开合旋转 180°；
  - 当候选服务器数量 $\le 1$ 或处于会话页输入框下方（`compact`）时，保持原样静态微胶囊或极微指示点，不展示下拉箭头，杜绝无意义交互。

### ③ 纯净连接服务器选择器抽屉（`ServerSelectSheet.tsx`）

- **Portal 浮层隔离**：采用 `Sheet` 容器并通过 `createPortal(..., document.body)` 挂载，彻底消除父层底栏 `navbar-in/out` 进出场动画对 `fixed` 视口定位的污染；
- **纯净去硬线与去嵌套框**：
  - 顶部左侧展示服务器图标徽标与标题「连接服务器」，右侧保留关闭叉号，无缝接入 Android 物理返回键（`useBackIntercept`）；
  - 候选地址列表：当前活跃连接标记绿色圆点（`bg-ok`）、粗体与「当前」胶囊，并设置为 `disabled` 防重复触发；其他可用链路展示中性圆点，点击立即触发 `switchRelay` 链路热切，附带 `haptics.impact('light')` 触觉震动与「已切换连接地址」轻提示后关闭抽屉；
  - 彻底移除底部长段注释文本，保持界面纯粹通透。

---

## 3. 研发规范沉淀（`AGENTS.md`）

在 `AGENTS.md` 的「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 33 条：
> 33. **网络延迟卡片极简化与多链路选择抽屉（强制）**：移动端连接指示器（`ConnIndicator`）在已连接（`ready`）状态下严禁堆叠冗余「已连接」文字，仅保留状态圆点与延迟数（`● Nms`）；当可用连接服务器数量 $>1$ 时，首页底栏延迟卡片自动赋予微胶囊按钮交互与微型下拉箭头（`ChevronDown size={11}`），点击通过 `ServerSelectSheet` 悬浮抽屉即时切换网络链路；选择器抽屉严禁堆砌冗余解释说明文字，严格遵循去硬线纯净排版。

---

## 4. 验证与回归

1. **专属单元测试**：
   - `mobile/src/components/ConnIndicator.test.ts`：增加 `getRelayCandidates` 候选列表过滤、去重与数量边界断言；
   - `mobile/src/components/ServerSelectSheet.test.tsx`：完整覆盖单服务器时纯 span 静态展示、多服务器时升级为带下拉箭头的 button、点击弹出抽屉、当前地址高亮禁用、切换链路触发 `switchRelay`、以及抽屉无冗余注释验证，11 项测试全绿通过。
2. **全量测试与类型检查**：
   - 移动端 36 个测试套件（160 项单测）全部 PASS；
   - 桌面端与全局类型检查（`npm run typecheck`）双配置全绿；
   - 移动端生产打包（`npm --prefix mobile run build`）全绿通过。
