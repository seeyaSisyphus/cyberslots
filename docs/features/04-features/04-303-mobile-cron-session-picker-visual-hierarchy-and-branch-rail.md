# 4.303 移动端自动任务选择对话视觉层级重构与树形导轨同轴贯通体系

> 2026-10-01 落地 · 手机端（PWA `mobile/`）自动任务（定时任务，`CronSheet`）绑定目标对话选择器（`SessionPickerSheet`）视觉层级与树形血统导轨体验收口：**① Project 组头独立 Section Header 底衬卡片化重构**（依照移动端卡片分层与 Inset Grouped 心智，组头升级为独立 `rounded-xl bg-bg-hover` 底衬容器，标题强化为 `text-[12px] font-semibold text-ink` 加粗呈现，文件夹图标点亮品牌 Accent 金色，右侧选择计数升级为独立微胶囊药丸 `rounded-full px-2 py-0.5 text-[10.5px] font-mono`，未选中低调灰底、有勾选点亮金色加粗高亮，彻底消除 Project 组头与旗下普通会话行完全同构、误被当作第一条对话的视觉混淆缺陷）；**② 分支指示符号分叉根除**（彻底移除同引擎分支在 Checkbox 后面冗余追加的 `↳` 字符，分支层级完全由左侧精准导轨线表达，仅跨引擎派生保留 `⇄` 切换微标，彻底根除用户可见的「左边 L 线 + 中间复选框 + 右边 ↳」双重分叉错乱）；**③ 树形导轨线几何绝对同轴贯通重构**（干线基于梯级缩进步长精确锚定在父级 Checkbox 垂直中心轴 $X = 24\text{px}$ / $44\text{px}$，拐角横向引线以 `rounded-bl-[8px]` 饱满圆角平直引出 12px 严密对接子级 Checkbox 方块左边框 $X = 36\text{px}$ / $56\text{px}$，残差 0.0px；垂直进线区间严格限制在 $[0,\; 50\% - 7\text{px}]$ 并在圆弧起点无缝接力，彻底根除直垂线穿透圆弧在拐角下方多戳出 10px 向下悬空尾巴的严重几何缺陷；父节点在有展开子分支时自 Checkbox 底边向下引出 1.5px 垂线直达底边，配合容器 `-top-0.5` 跨越 2px 行间隙形成完整树形血统闭环；末尾子分支下延线数量恒为 0）。

---

## 背景与根因

用户在手机端配置自动任务绑定目标对话时，打开「选择对话」弹窗（`SessionPickerSheet`），截图标注并连续反馈两项严重的排版与导轨几何痛点：
1. **第一张截图**：「分支线没对齐而且有分叉」（白笔标注子分支左侧引线悬空断裂、复选框后多出一个 `↳` 箭头形成两道分叉线）；
2. **第二张截图**：「project和旗下对话样式很像」（项目组头 "cyberslots" 呈现为透明底、普通文字与小图标，与下方普通会话完全同构平铺，看不出是分组标题还是对话）；
3. **修复后验证截图**：「还多出来一块」（红圈标注子分支 L 拐弯转折处下方，直垂线向下多刺出了一截悬空的竖线尾巴）。

### 根因分析（黄金判据：功能设计遗漏与设计规范收口）

1. **Project 组头缺乏独立容器分层（功能设计遗漏）**：
   - 旧版 `SessionPickerSheet.tsx` 中的组头渲染为无底色透明行，其左侧 Checkbox 槽位（`px-1.5`）、单色小图标（13px Folder vs 14px EngineIcon）、标题字阶与右侧普通文本（如 `0/112` vs `刚刚`）与旗下普通会话行完全同构；
   - 旗下会话对于组头无任何背景或层级视觉区分，导致用户无法辨识 Project 是分组容器还是普通会话项，严重违反分组列表信息架构设计规范。
2. **分支符号双重渲染致视觉分叉（功能设计收口）**：
   - 开发者早期自桌面端 `SessionPickerModal` 移植时，抄入了 `{row.isBranch ? <span>↳</span> : null}`；后续又在移动端引入了 CSS 导轨线组件 `PickerBranchRail`；
   - 导致在子分支行上，左侧既绘制了一条 L 形导轨引线，复选框右侧又紧跟着一个 `↳` 拐弯箭头，两套分支指示器同时存在并夹着复选框，直接引发视觉分叉。
3. **导轨坐标脱节与直垂线穿透圆角（几何缺陷与样式失衡）**：
   - **横向脱节**：父级 Checkbox 中心轴位于 $X = 24\text{px}$，旧 `PickerBranchRail` 干线硬编码在 $X = 8\text{px}$，左移偏心达 16px；且横向引线仅 14px 宽，引至 22px 处提前中断，距离子级 Checkbox 方块左边（36px）留出 14px 巨大悬空断裂；
   - **穿透刺出**：顶部进线高度被硬编码为 `calc(50% + 2px)`，而拐角圆弧自身起点在 `calc(50% - 8px)`；垂直进线直直向下穿过整个圆弧直插到底，在圆弧底部下方外露出一截长达 10px 的直线，形成刺眼的直角凸刺；
   - **纵向断链**：导轨容器未向上跨越 `space-y-0.5`（2px gap），且父节点在有展开子分支时 Checkbox 底边未向下引出接力线，导致子分支的竖线在顶部凭空截断冒出。

---

## 落地细节

### ① Project 组头独立 Section Header 底衬卡片化（`mobile/src/components/cron/SessionPickerSheet.tsx`）

- **底衬卡片与外壳**：组头容器升级为 `flex w-full items-center gap-2 rounded-xl px-2 py-1.5`，配置 `style={{ background: 'var(--bg-hover)', color: 'var(--ink)' }}`，赋予温润清晰的灰底圆角外形，在浅色/深色主题下均与透明底的普通会话拉开鲜明视觉分层；
- **品牌图标点睛**：项目组图标升级为 `<Folder size={13} style={{ color: 'var(--accent)' }} />` 品牌金色 Accent 高亮，聊天组呈现 `<MessageSquare size={13} className="text-ink-soft" />`，与会话行的引擎图标形成强烈心智区隔；
- **标题字阶强化**：组名升级为 `text-[12px] font-semibold tracking-tight`，半粗体主墨色字阶建立清晰的层级骨架；
- **微胶囊药丸选择计数**：右侧选择统计升级为独立圆角药丸胶囊 `rounded-full px-2 py-0.5 text-[10.5px] font-mono tabular-nums`，无选中时呈现低调 `bg-bg-active text-ink-faint`，有勾选时点亮 `bg-accent-soft text-accent font-semibold`，交互反馈极为敏锐；
- **组间呼吸留白**：组与组之间配置 `pt-2.5 pb-2`（首项 `pb-2`），组头与旗下列表配置 `mt-1`，列表层次井然有序。

### ② 根除分支符号分叉

- 彻底移除同引擎分支在 Checkbox 后面冗余追加的 `{row.isBranch ? <span className="text-[10px] text-ink-faint">↳</span> : null}`；
- 分支层级完全交由左侧精密树形导轨线承担，仅跨引擎派生（`isSwitched`）时保留 `⇄` 切换微标，根除多重符号冲突。

### ③ 树形导轨线几何绝对同轴贯通与区间解耦（`SessionPickerSheet.tsx`）

- **梯级缩进公式**：基准内边距 $P_0 = 8\text{px}$，步长 $S = 20\text{px}$：
  - depth = 0：`paddingLeft = 8px`，Checkbox 方块（16px）居中于 32px 按钮内，范围 $16\text{px} \sim 32\text{px}$，中心轴 $X = 24\text{px}$；
  - depth = 1：`paddingLeft = 28px`，Checkbox 方块范围 $36\text{px} \sim 52\text{px}$，中心轴 $X = 44\text{px}$，方块左边缘 $X = 36\text{px}$；
  - depth = 2：`paddingLeft = 48px`，Checkbox 方块范围 $56\text{px} \sim 72\text{px}$，中心轴 $X = 64\text{px}$，方块左边缘 $X = 56\text{px}$。
- **干线对齐与横向引线**：
  - depth = 1 干线钉在 $\text{trunkLeft} = 24\text{px}$，绝对对齐父级 depth=0 Checkbox 中心；
  - depth = 2 干线钉在 $\text{trunkLeft} = 44\text{px}$，绝对对齐父级 depth=1 Checkbox 中心；
  - 拐角圆弧宽度恒定为 $36 - 24 = 56 - 44 = 12\text{px}$，平直引线平齐严密贴合子级 Checkbox 方块左边框，残差 0.0px。
- **垂直区间解耦与消除穿透刺出**：
  - 拐角圆弧高度定为 8px（`rounded-bl-[8px]`），顶端在 `calc(50% - 8px)`，底边精准锚定在行垂直中轴线 $Y = 50\%$；
  - 顶部进线区间严格限制在 $[0,\; 50\% - 7\text{px}]$，高度设为 `calc(50% - 7px)`，在圆弧起点无缝接力（1px 安全重叠），**绝对不向下穿透圆弧区**；
  - 拐角下方下延线（$[50\%,\; 100\%]$）受 `!isLastChild` 严格门控：末尾子分支（`isLastChild: true`）下延线数量恒为 0，拐角底边向右平滑转入 Checkbox 后自然收口，下边缘 100% 纯净平整，彻底消除向下悬空尾巴；
  - 父节点在有展开子分支时（`row.hasChildren && !row.childrenCollapsed`），自其 Checkbox 底边（`calc(50% + 8px)`）在 $X = 24\text{px}$ / $44\text{px}$ 向下引出 1.5px 垂线直达行底边，子节点容器挂载 `-top-0.5` 跨越 2px 行间隙接力，实现父子节点无缝闭环。

---

## 验证与测试保障

1. **单元测试**：
   - 执行 `npx vitest run mobile/src/components/cron/SessionPickerSheet.test.tsx`：8 项全绿通过；
   - 覆盖：1) Project 组头 Section Header 样式、Accent 文件夹图标与微胶囊选择计数断言；2) 树形导轨线存在且同引擎分支严禁出现 `↳` 断言；3) 各层级 `paddingLeft`（8px / 28px / 48px）梯级缩进断言；4) 父节点有展开子分支时向下引出垂线（left: 24px）断言；5) 一级分支导轨干线 left: 24px、引线宽度 12px 断言；6) 二级分支干线 left: 44px、引线宽度 12px 断言；7) 末尾子分支 `spans.length === 2` 且下延线数量为 0、顶部进线在 `calc(50% - 7px)` 终止、拐角高 8px 底边锁定在 50% 断言。
2. **类型检查**：
   - 执行 `npm run typecheck:mobile`：`tsc --noEmit -p mobile/tsconfig.json` 0 错误全绿通过。
3. **改动面守卫**：
   - 执行 `npm run scope:check`：0 个越界改动全部通过。

> [← 返回总览](../index.md)
