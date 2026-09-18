# 4.252 桌面端内置浏览器侧栏折叠态三态觉醒指示与感知气泡（2026-09-18）

## 业务背景与设计意图

用户在使用桌面端内置浏览器（WebBrowserPanel / Globe）时，提出核心状态感知与交互诉求：
> “内置浏览器如果打开了网页，右侧面板收起状态下，是否应该内置浏览器图标加个小黄点或者什么样式来告诉用户有内置浏览器任务呢？怎么设计”

经产品交互研判与设计规范核对：
1. **坚决不用「小黄点」（红线与语义冲突）**：
   在 CyberSlots 的设计系统规范（`AGENTS.md` 会话状态图标统一映射 SSOT）中，**金色小圆点（`bg-accent`，即小黄点）是全应用唯一的「未读消息 / unread」专属状态指示**；琥珀色小圆点（`bg-warn`）是「被打断 / interrupted」；黄色脉冲问号是「等待操作 / awaiting」。若在侧栏图标上悬挂黄色圆点，必然引发用户“内置浏览器有未读消息”或“AI 回复了什么”的严重认知混淆；且网页一旦打开长驻后台，黄点就会永久常驻无法消除，造成视觉疲劳。
2. **状态混淆的动静分离**：
   用户的诉求本质包含两个层面的状态：
   - **动态任务态（Active / Loading）**：页面正在加载网络资源或 AI 正在通过工具操作页面（需向用户反馈“它正在忙”）；
   - **静态存活态（Alive / Idle）**：后台有存活标签页打开，但处于静止就绪状态，面板当前已折叠收起（需告知“后台有网页驻留，无需重复打开”）。

本轮改造遵循黄金判据判定为**功能设计遗漏与侧栏觉醒状态机收口**：确立「动静分离、互斥让位」的侧栏觉醒指示体系 —— 动态任务态采用**金色天体引力公转星轨动效（PlanetOrbit）**、静态存活态采用**Mac Dock 式底部中性微底点（Subtle Dot）**，并搭配**结构化悬浮感知气泡（webRailTip）**。

---

## 核心设计与落地方案

### 1. 状态优先级与视觉互斥降级链

右侧 Rail 内置浏览器（Globe）图标严格按照以下优先级单向降级，杜绝多重指示器重叠打架：

```
[P0: 高敏录制中] ──→ 右上角红色呼吸脉冲点（bg-err animate-pulse，最高优先级审计警示）
       │ (未处于录制)
[P1: 动态任务中] ──→ 金色引力虚线星轨 + 3 颗错峰脉冲星芒公转绕转（PlanetOrbit）
       │ (任务静止)
[P2: 静态存活态] ──→ 按钮底边居中 4px 极淡中性微点（Mac Dock 心智，展开面板时自动隐退）
       │ (无存活页面)
[P3: 默认闲置态] ──→ 纯净默认 Globe 图标
```

### 2. 动态任务态：桌面端通用天体引力公转星轨（`PlanetOrbit.tsx`）

新建桌面端通用组件 `src/renderer/src/components/PlanetOrbit.tsx`（与移动端 `PlanetOrbit` 完全同构复用）：
- **虚线星轨几何**：公转半径 $R = 12.5\text{px}$（在 $32\text{px} \times 32\text{px}$ 按钮中居中，留出 $4.5\text{px}$ 完美环隙，外贴 $16\text{px}$ Globe 地球图标）：
  ```svg
  <circle cx="16" cy="16" r="12.5" stroke="var(--accent)" strokeWidth="0.75" strokeDasharray="1.5 2.5" opacity="0.35" />
  ```
- **3.2s 匀速公转**：外层容器挂载 `.engine-orbit-ring` 顺时针匀速旋转；
- **三星黄金角错峰脉冲**：三颗四角凹菱星芒（✦）按 $120^\circ$ 角度烘焙在 SVG 路径上，挂载 `.brand-sparkle`（1.2s 错峰呼吸脉冲）：
  - 12 点钟主星（-90°）：半径 $2.2\text{px}$，`animationDelay: '0s'`；
  - 4 点钟次星（30°）：半径 $1.8\text{px}$，`animationDelay: '-0.8s'`；
  - 8 点钟伴星（150°）：半径 $1.5\text{px}$，`animationDelay: '-0.4s'`。
- **任务完成即隐退**：网页加载完毕或任务停止即刻平滑卸载，绝不残留多余标记。

### 3. 静态存活态：Mac Dock 极简居中底点（`RailButton`）

在 `src/renderer/src/components/ChatView.tsx` 的 `RailButton` 中接入 `alive` 属性：
- **位置**：按钮底部外边缘正中 `absolute bottom-1 left-1/2 -translate-x-1/2`；
- **尺寸与色彩**：$4\text{px}$ 极小实心圆（`h-1 w-1 rounded-full`），采用低对比度中性弱墨色 `bg-ink-faint`；
- **互斥让位**：仅在 `webAlive && !panelOpen && !webLoading && !webRecording` 时显示，右侧面板展开时按钮本身高亮、底点自然隐去。

### 4. 结构化悬浮感知气泡（`webRailTip`）

在 `ChatView.tsx` 中将悬浮 Tip 升级为结构化卡片：
- 未开启时展示默认名称 `内置浏览器（网页预览与批注）`；
- 有存活页面时，首行展示标题与动态状态微标：加载中展示高亮金色 `· 正在加载…`、独立窗口展示 `· 独立窗口运行中`、多标签页展示 `({n} 个标签页)`；
- 次行展示活动页面的真实标题（`webView.title`）或 URL，自适应截断（`max-w-[240px] truncate text-ink-soft`）。

### 5. 双语国际化词条（`src/renderer/src/i18n/domains/panels.ts`）

- 中文：`railWebLoading: "正在加载…"`, `railWebTabsCount: "{n} 个标签页"`, `railWebPopped: "独立窗口运行中"`
- 英文：`railWebLoading: "Loading…"`, `railWebTabsCount: "{n} tab(s)"`, `railWebPopped: "Running in detached window"`

---

## 涉及改动文件清单

- `src/renderer/src/components/PlanetOrbit.tsx`（新建桌面端通用天体引力公转动效组件）
- `src/renderer/src/components/PlanetOrbit.test.tsx`（新建 PlanetOrbit 单元测试套件）
- `src/renderer/src/components/RailButton.test.tsx`（新建 RailButton 状态指示测试套件）
- `src/renderer/src/components/ChatView.tsx`（接入 PlanetOrbit、alive 底点与 webRailTip 动态气泡）
- `src/renderer/src/i18n/domains/panels.ts`（补充中英文国际化词条）
- `docs/features/04-features/04-40-builtin-browser-panel.md`（更新模块文档）
- `docs/features/04-features/04-252-builtin-browser-rail-state-orbit-and-dock-dot.md`（新建功能独立文档）
- `docs/features/04-features/README.md`（登记 4.252 模块）
- `docs/features/00-changelog.md`（登记变更记录）
- `docs/features/index.md`（登记最新追加功能）

---

## 验证结果

1. **单元测试矩阵**：
   - `PlanetOrbit.test.tsx`（3/3 PASS）：覆盖星芒路径生成、默认引力虚线圆环与三颗星芒错峰 delay 分布、自定义半径/尺寸/颜色渲染；
   - `RailButton.test.tsx`（6/6 PASS）：覆盖默认无点无环、动态任务态 orbit 挂载、静态存活态 Mac Dock 底点、高敏录制态红点优先压制、orbit 与 alive 互斥、active 选中高亮；
   - 内置浏览器弹出窗与链接回归套件 `WebBrowserPanel.popupFocus.test.tsx`、`MdLink.test.tsx`（38/38 PASS）全绿。
2. **静态代码与规范校验**：
   - `npm run typecheck`（Node + Web 双配置 + 516 个 hooks-guard 文件 + 906 个 check-reuse 符号检查）全部零警告零错误通过。
