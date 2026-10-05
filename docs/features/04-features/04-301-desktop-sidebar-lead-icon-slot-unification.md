# 04-301 桌面侧栏首列图标定宽居中插槽与垂直贯通对齐体系

## 1. 概述与用户诉求

在桌面端使用过程中，用户发来侧栏截图，指出侧栏左侧第一列所有图标应当严格垂直对齐：
> 「这条红线里的所有图标应该是严格对齐的， 检查」

经像素级测量与排查，发现侧栏左侧第一列图标存在多处显著的几何错位：
1. **工作区与项目组头整体右偏 1.5px**：工作区（`WorkspaceGroup`）和项目（`ProjectGroup`）组头外包了 `w-[18px]` 的 span 插槽（用于承载折叠在跑时的 `PlanetOrbit` 天体星轨动效）；18px 居中 15px 图标后中心线落在 $X = \text{nav}(8\text{px}) + \text{div}(8\text{px}) + \frac{18\text{px}}{2} = \mathbf{25.0\text{px}}$，导致所有的 `Layers` 图标和 `Folder` 图标比下方的会话行和底栏图标整体向右凸出 1.5px，中心轴线发生断裂（25.0px vs 23.5px，偏差 1.5px）。
2. **会话行内部影子常量导致几何分叉**：`SessionRow` 内部重复声明了同名局部常量 `const LEAD_SLOT_CLS = 'flex w-[15px] shrink-0 self-center items-center justify-center'`，缺少 `relative` 与 `h-[18px]` 定高，遮蔽了模块级导出，导致折叠箭头按钮高度退化为内容包裹（约 11px），缺少统一几何标准。
3. **无分支普通根会话占位槽未收拢**：根会话在无分支时保留的 15px 占位槽采用手工手写 span，未收归统一组件体系。

本功能点对桌面端侧栏（`Sidebar.tsx`）首列图标体系进行组件化重构，建立统一的 `SidebarLeadSlot` 单一真源与 `LEAD_SLOT_CLS` 几何契约，实现全列图标与文字首字双轴绝对贯通。

---

## 2. 根因分析（功能设计遗漏与样式规范收口）

1. **缺乏首位图标单一真源插槽组件**：
   - 侧栏右侧状态指示区在契约 14 中已统一沉淀了定宽定高的 `w-[17px] h-[17px]` 插槽（`RowIndicator`），待办卡与工具明细行也各自拥有统一插槽规范；但侧栏左侧首列图标此前长期缺乏单一真源组件，各业务行自行手写 `span` 或 `button`。
2. **动效容器外推导致槽位规格膨胀（18px vs 15px）**：
   - 工作区与项目头部为了挂载 `PlanetOrbit` 天体星轨动效，此前直接将容器定宽定高放大为 `w-[18px] h-[18px]`；然而 `PlanetOrbit` 自身采用 `pointer-events-none absolute inset-0 overflow-visible` 自居中渲染，完全无需外层实体容器扩张至 18px，外层放大反而破坏了整体对齐。
3. **局部常量遮蔽模块级导出**：
   - `SessionRow` 内部曾遗留未完全迁移的局部 `const LEAD_SLOT_CLS`，其缺少 `relative` 和 `h-[18px]` 声明，导致作用域内的折叠小箭头按钮无法继承模块级统一的几何标准。

---

## 3. 设计方案与落地实现

### ① 几何契约体系（`LEAD_SLOT_CLS`）

在 `src/renderer/src/components/Sidebar.tsx` 中确立侧栏首列图标定宽插槽基类常量：

```tsx
export const LEAD_SLOT_CLS = 'relative flex h-[18px] w-[15px] shrink-0 self-center items-center justify-center';
```

- **定宽 15px 与双轴绝对贯通**：
  - 图标轴：外层与卡片内边距 8px 叠加，图标中心点绝对恒定为 $\text{nav}(8\text{px}) + \text{card}(8\text{px}) + \frac{15\text{px}}{2} = \mathbf{23.5\text{px}}$；无论装载 15px 图标（Layers/Folder）、12px 图标（EngineIcon）还是 11px 折叠箭头（ChevronRight），内部 `items-center justify-center` 保证所有图标中心绝对锁定在 $X=23.5\text{px}$ 垂线上。
  - 文字轴：行内容器统一以 `gap-2`（8px）衔接，标题文字首字绝对锁定在 $16 + 15 + 8 = \mathbf{39.0\text{px}}$。
- **与树形导轨干线零残差同轴**：
  - 完美咬合契约 157 规定的树形导轨系统（`RAIL_BASE_X = 15`，`RAIL_STEP = 24`，`RAIL_LEAD_W = 9`）；导轨 1px 细线中心 $15 + 0.5 = 15.5\text{px}$ 与卡片内边距 8px + 槽中心 7.5px = 15.5px **绝对同轴贯通，残差 0.0px**。
- **定高 18px 与垂直基线守卫**：
  - `h-[18px]` + `self-center` 在 `items-baseline` 卡片容器内垂直居中不漂移，且高度严格小于 `text-ui` 的 20px 行高，永不撑高卡片（行高恒由文字主导）。

### ② 动效自包含通用插槽组件（`SidebarLeadSlot`）

```tsx
export function SidebarLeadSlot({
  children,
  orbit = false,
  hoverFade = false,
  className = '',
}: {
  children?: React.ReactNode;
  orbit?: boolean;
  hoverFade?: boolean;
  className?: string;
}): JSX.Element {
  return (
    <span
      className={`${LEAD_SLOT_CLS} ${hoverFade ? 'opacity-0 transition-opacity duration-150 group-hover:opacity-100' : ''} ${className}`}
    >
      {children}
      {orbit && <PlanetOrbit targetSize={15} orbitRadius={11} starSizes={[2.2, 1.7, 1.4]} />}
    </span>
  );
}
```

- `orbit=true` 时内嵌天体星轨动效，槽宽收窄为 15px 后星芒虚线环依然与图标中心绝对同心；
- `hoverFade=true` 时封装 `opacity-0 transition-opacity duration-150 group-hover:opacity-100`，普通会话平时纯净无图标、悬浮原位淡入，文字零抖动。

### ③ 业务站点全量收口接入

1. **工作区组头（`WorkspaceGroup`）**：彻底移除 `w-[18px]` 手工 span，接入 `<SidebarLeadSlot orbit={orbitActive}>`，图标中心由 25.0px 归位至 23.5px。
2. **项目组头（`ProjectGroup`）**：同构接入 `<SidebarLeadSlot orbit={orbitActive}>`。
3. **SessionRow 局部常量清理**：彻底删除 1659 行局部 `LEAD_SLOT_CLS`，折叠小箭头按钮直接消费模块级 `LEAD_SLOT_CLS`，补齐 18px 触摸热区与 relative 契约。
4. **根会话悬浮槽**：接入 `<SidebarLeadSlot hoverFade>`，内嵌 12px `EngineIcon`。
5. **例外契约保护**：严格坚守契约 157 规定——无子分支的叶子分支行（`isBranch && !hasChildren`）依然省略占位槽，使 EngineIcon 紧贴卡片左侧（8px 内边距），实现导轨引线末端与引擎图标紧密咬合，消除 31px 虚空。

---

## 4. 研发规范沉淀

在根目录 `AGENTS.md` 沉淀第 291 条契约：
* **《桌面侧栏首列图标 15px 定宽居中插槽与垂直贯通对齐契约（强制）》**：桌面侧栏所有行首图标（工作区组头、项目组头、会话行占位槽）一律使用 `w-[15px] h-[18px]` 定宽居中插槽 `<SidebarLeadSlot>`（或折叠箭头合并 `LEAD_SLOT_CLS` 常量）；图标中心恒定锁定在 $X=23.5\text{px}$ 垂线上，与树形导轨干线（`RAIL_BASE_X = 15`，中心 15.5px）保持 0.0px 残差同轴贯通；文字首字锁定在 39.0px 轴线；叶子分支行按契约 157 严格省略占位槽保持紧贴导轨。

---

## 5. 验证结果

- **测试套件绿灯**：`src/renderer/src/components/Sidebar.arrange.test.tsx` 27/27 PASS（全量通过分支树编排、导轨对接几何、折叠连接线同轴、叶子分支省略占位与普通根行保留占位等断言）。
- **静态指标与无残余**：
  - `w-[18px]` 全文件清零（仅 LEAD_SLOT_CLS 定义内作为高度保留）；
  - `PlanetOrbit` 手工散落调用彻底清零，统一收纳于 `SidebarLeadSlot` 单一真源内；
  - SessionRow 内部局部影子常量彻底清除。
- **全量类型检查**：`npm run typecheck`（Node + Web 双配置）零错误。
