# 4.276 桌面端侧栏分支导轨流线大圆角与图标紧密咬合重构（彻底消除 31px 悬空虚空与 5px 生硬直角 · 9px 四分之一纯正圆弧 · 契约 157 升级）

## 1. 用户诉求与设计根因

用户附实拍截图提问：「桌面端这个分支线就不如手机端好看呢，怎么设计」。
截图中，桌面端侧栏分支会话展现出明显的几何不自然与视觉脱节：
1. 父会话折叠小箭头（`v`）下方直直垂下一根细长竖线；
2. 到底部后以仅仅 5px 的微型圆角突然急转弯，横向伸出一截短线后戛然而止（像水管直角，缺乏流线美感）；
3. 引线终止于缩进卡片的外边缘，而卡片内部距离子会话引擎图标（如 `π` 或 `✳️`）之间留下了**高达 31px 的巨大空旷留白**，视觉上引线像是悬空断头在半空中，与实际内容彻底脱节。

### 根因剖析：几何受促与叶子分支冗余占位槽造成的“断头虚空”

1. **扁平化 6px 微盒与局促的 5px 假圆角**：
   - 原实现中，拐角容器被声明为 `top: 10px; height: 6px; width: 9px; rounded-bl-[5px]`。在整行 32px 高度下，上段直线垂落 11px，然后在最后 6px 内陡然拐弯。受限于 6px 的高度，圆角在垂直方向被严重压缩，视觉上退化为生硬的 90° 直角折线，没有手机端 `rounded-bl-[16px]` 的舒展感。
2. **叶子分支盲目继承 15px 空占位，制造 31px 虚空空洞**：
   - 原 `SessionRow` 在没有子级的会话（`hasChildren === false`）前统一占位 `<span className="w-[15px]" />`，本意是为了保证所有普通根会话的标题对齐；
   - 但对于缩进的分支会话（`isBranch === true`），其本身已经具备了缩进层级（`depth * RAIL_STEP`）与分支引线，并紧接着渲染 12px 的 `EngineIcon`；
   - 盲目追加 15px 占位槽导致卡片内部呈现 `[padding 8px] + [空白 15px] + [gap 8px] = 31px` 的巨大空旷荒漠！引线对接在卡片左边缘，距离 `EngineIcon` 足足相隔 31px，造成极其强烈的“引线指在虚空里、截断掉的盲肠”感。

**判据：功能设计遗漏 / 视觉几何对齐收口** —— 分支导轨几何曲率未按桌面行高（32px）黄金分割匹配，且叶子分支误套用根节点占位槽导致视觉咬合断裂。

---

## 2. 核心决策与落地方案（方案 A：流线大圆角 + 图标紧密咬合）

经评估多种设计路径（方案 A 流线地铁大圆角 vs 方案 B Linear 极简拐钩 vs 方案 C 站台点阵），用户明确裁决采纳 **方案 A**：

```
【修改前：5px 僵硬直角 + 31px 荒漠断头】
v 赛马方案 (父)
│
├──[5px 角]───────| (卡片外边) ····· 31px 虚空 ····· [π] 赛马-子分支 (悬空断头)
│
└──[5px 角]───────| ································ [✳️] 谷歌实验-子分支

【修改后：9px 饱满大圆弧 + 紧贴图标咬合】
v 赛马方案 (父)
│
╰──╮ (9px 饱满四分之一圆流线平滑划入)
   ╰─[π] 赛马-子分支（引线平齐插在卡片圆角边缘，内部紧贴图标，浑然一体）
      [✳️] 谷歌实验-子分支
```

### ① 纯正 $9\text{px} \times 9\text{px}$ 四分之一圆流线大圆弧（`SessionBranchRail`）

- 拐角盒子升级为 `top: 7px; height: 9px; width: 9px; rounded-bl-[9px]`：
  - 盒顶位于 $y = 7\text{px}$，盒底位于 $7 + 9 = 16\text{px}$（正好是行垂直中心基线，对齐文字与图标）；
  - 盒左位于干线 $x$，盒右位于 $x + 9 = x + \text{RAIL\_LEAD\_W}$（卡片左边缘）；
  - 这是一个在数学上宽高完全对等的纯正四分之一圆弧（Quarter Circle），垂直切点在 $(x, 7)$，水平切点在 $(x+9, 16)$，$C^1$ 一阶连续平滑无缝接入，彻底消除直角水管感。
- 上半段垂直进线调优为 `top: 0; height: 8px`（在 $y=7\sim 8\text{px}$ 与拐角盒子重叠 1px 融合），消除浮点亚像素渲染可能产生的微白缝；
- 下半段垂直出线调优为 `top: 15px; bottom: 0`（与拐角盒子底端在 $y=15\sim 16\text{px}$ 重叠 1px 融合），保证连续兄弟分支纵穿无缝。

### ② 叶子分支行彻底省略 15px 占位，实现图标紧密咬合（`SessionRow`）

- 会话行内部对折叠箭头与占位槽的条件分流精准重塑：
  ```tsx
  {hasChildren ? (
    <Tip content={childrenCollapsed ? t('branchExpand') : t('branchCollapse')}>
      <button onClick={...} className="...">
        <ChevronRight size={11} ... />
      </button>
    </Tip>
  ) : isBranch ? null : (
    <span className="w-[15px] shrink-0 self-center" />
  )}
  {isBranch && (
    <EngineIcon engine={meta.engine} size={12} className="shrink-0 self-center text-ink-soft" />
  )}
  ```
- **叶子分支行（`isBranch && !hasChildren`）**：彻底省略 `<span className="w-[15px]" />`，卡片内首项直接渲染 `EngineIcon`。卡片左边缘（导轨引线末端）到 `EngineIcon` 仅有 8px 舒适内边距（`px-2`），形成「导轨划过 $\to$ 稳稳托住引擎图标」的紧凑视觉流向；
- **普通根会话行（`!isBranch && !hasChildren`）**：继续保留 15px 占位槽，确保无子分支的根会话标题文字与有子分支的根会话标题在同一纵线上绝对贯通对齐。

---

## 3. 研发规范沉淀

同步更新至根目录 `AGENTS.md` 契约 157：
- **桌面端树形导轨线几何与双端祖先穿透防断线契约（强制）**：
  桌面侧栏会话树层级关系采用 `24px` 步长等比缩进（`CARD_LEFT = depth * RAIL_STEP`，`RAIL_STEP = 24`，`RAIL_BASE_X = 15`，`RAIL_LEAD_W = 9`），干线坐标（`15 + (L - 1) * 24px`）与上一层级折叠小箭头中心绝对同轴贯穿；树线采用 `1px` 纤细线宽与 `color-mix(in srgb, var(--ink) 12%, transparent)` 极淡微墨色（保证低调优雅不喧宾夺主），拐弯处以 `rounded-bl-[9px]` 饱满流线大圆角（高 9px × 宽 9px，Quarter Circle）与 9px 平直引线在行中心（$y=16\text{px}$）水平延伸并平齐对接缩进后卡片的左边缘圆角；无子级的叶子分支行（`isBranch && !hasChildren`）彻底省略内部 15px 空白占位槽，使 EngineIcon 紧贴卡片左侧（内边距 8px），彻底消除原 31px 虚空空洞，达成导轨引线末端与引擎图标的视觉紧密咬合；轨道槽与交互卡片彻底解耦，高亮严格局限在卡片自身范围内。

---

## 4. 验证与测试

1. **单元测试与反例自检（`src/renderer/src/components/Sidebar.arrange.test.tsx`）**：
   - 用例 1（流线大圆角几何）：断言 `SessionBranchRail` 渲染 `rounded-bl-[9px]`，容器 `top: 7px; height: 9px; width: 9px`，上半垂直线 `top: 0; height: 8px`，下半垂直线 `top: 15px; bottom: 0`；
   - 用例 2（叶子分支省略占位）：断言 `depth: 1, isBranch: true, hasChildren: false` 时，卡片内**绝对不存在** `span.w-[15px]` 占位，首个图标直接为 `EngineIcon`；
   - 用例 3（根会话保留占位）：断言 `depth: 0, isBranch: false, hasChildren: false` 时，卡片内**依然保留** `span.w-[15px]` 占位；
   - **契约 203 可失败性验证**：
     - 反向改坏 `rounded-bl-[9px]` 为 `rounded-bl-[5px]`，用例 1 精准飘红（`expected null to be truthy`）；
     - 反向改坏 `isBranch ? null :` 为 `false ? null :`，用例 2 精准飘红（`expected <span class="w-[15px] ..."> to be null`）；
     - 恢复正确实现后全部确定性转绿（22/22 passed）。
2. **全系统静态检查与门禁**：
   - `npm run typecheck` 全量通过（node + web + mobile 全绿，`hooks-guard` / `check-reuse` / `ui-guard` 零违例）；
   - `node scripts/scope-guard.mjs` 改动面检查通过（零越界）。
