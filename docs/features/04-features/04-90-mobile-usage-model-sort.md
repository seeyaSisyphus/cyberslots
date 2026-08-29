# 4.90 手机端用量统计模型聚合多列排序 · 右上角排序按钮 · 本地持久化与恢复

> 2026-08-29 落地 · 手机端（PWA `mobile/`）用量统计「按模型聚合」卡片功能对齐与交互升级：**① 卡片右上角排序按钮**（卡片头部新增低调中性风格排序按钮 `<ArrowUpDown />` + `排序`，无论何种排序状态均不高亮、不带强调色背景，保持视觉干净克制）；**② 7 维度列排序浮层**（点击展开毛玻璃下拉浮层 `ModelSortMenu`，支持 预估费用 / 请求次数 / 实际上行 / 上行总量 / 下行总量 / 缓存占比 / 模型名称 7 维全列排序，带 `pop-in` / `pop-out` 动效与全屏透明遮罩）；**③ 智能方向切换与桌面同构**（点击未选列默认降序（模型名默认升序），点击已选列即时翻转升降序 `desc ↔ asc`，默认按请求次数降序）；**④ 本地偏好持久化与自动恢复**（排序状态实时落盘 `localStorage`（键名 `cs_mobile_usage_model_sort`），下次进入自动恢复，带损坏数据容错）。功能设计遗漏与移动端交互体验补齐（与 §4.16、§4.53 同源）。

## 背景与用户反馈

用户在实操手机端用量统计页面时提出需求：
> 「手机端用量统计模型聚合，卡片内右上角加个排序按钮？点击则可以像桌面一样根据各种列排序？你设计下逻辑与交互，排序按钮任何时候无需高亮，但要记住用户上次的排序选项下次还恢复（存localstorage即可）」
> 「默认按请求次数排序」
> 「模型下行，改成下行总量」

此前桌面端（`UsageView.tsx`）的「按模型聚合」明细表支持点击各列标头在 7 种维度间自由升降序排序；而手机端（`UsageStatsTab.tsx`）因采用移动端卡片列表布局，此前仅被动按后端下发的原始顺序渲染，用户无法在移动端快速排查「哪个模型花费最多」「哪个模型调用最频繁」「哪个模型缓存命中最高」。

属「手机端用量统计按模型聚合卡片只按原始列表展示规划、未按『多列排序维度对齐桌面 + 移动端 Popover 下拉 + 本地偏好持久化』规划」的功能设计遗漏与移动端体验补齐。

---

## 落地细节

### ① 卡片头部右上角排序按钮（`mobile/src/components/UsageStatsTab.tsx`）

在「按模型」卡片顶部头部布局中：
- 左侧保留「按模型」标题与「跨引擎同名合并」副标题；
- 右侧新增极简紧凑排序按钮（`<ArrowUpDown size={12} />` + `排序` / `Sort`）；
- **严格遵循不高亮规范**：无论当前处于何种排序维度或升降序，按钮本身始终保持低调中性墨色（`text-[var(--ink-soft)]` + 图标 `text-[var(--ink-faint)]`），不带任何高亮背景色或 accent 强调色；
- **点按反馈**：统一 `active:scale-95` 按压微缩与轻触震动（`haptics.impact('light')`）。

```tsx
<div className="mb-2.5 flex items-center justify-between">
  <div className="flex items-baseline gap-1.5 min-w-0">
    <h2 className="text-[13px] font-semibold shrink-0" style={{ color: 'var(--ink)' }}>{t('usageByModel')}</h2>
    <span className="text-[10.5px] truncate" style={{ color: 'var(--ink-faint)' }}>{t('usageMergedByName')}</span>
  </div>
  <button
    ref={sortBtnRef}
    type="button"
    onClick={handleOpenSortMenu}
    aria-label={t('usageSort')}
    className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-[var(--ink-soft)] transition active:scale-95 active:bg-[var(--bg-hover)]"
  >
    <ArrowUpDown size={12} className="shrink-0 text-[var(--ink-faint)]" />
    <span>{t('usageSort')}</span>
  </button>
</div>
```

### ② 7 维度列排序浮层（`ModelSortMenu`）

新增浮层组件 `ModelSortMenu`：
- **测量式锚定弹出**：根据触发按钮的 `getBoundingClientRect()` 精准锚定在按钮下方，右侧与屏幕安全边距对齐；
- **毛玻璃质感与无硬线设计**：采用 `bg-bg-panel/94` 高通透毛玻璃质感（`backdrop-blur-xl`）与圆角 `rounded-2xl`，通过 `createPortal` 挂载至 `document.body`；
- **全屏透明遮罩与滚动自愈**：带有 `fixed inset-0 z-50` 遮罩捕获 click-outside 关闭，并在页面滚动或 resize 时自动收起；
- **进离场动效**：使用 `useEnterLeave(open, 160)` 驱动 `.pop-in` 与 `.pop-out` 平滑过渡。

支持 7 种列排序维度：
1. **预估费用**（`cost`，`costUsd`）
2. **请求次数**（`requests`，`requests`）
3. **实际上行**（`fresh`，`inputTokens - cachedTokens`）
4. **上行总量**（`input`，`inputTokens`）
5. **下行总量**（`output`，`outputTokens`）
6. **缓存占比**（`cacheRate`，`cachedTokens / inputTokens`）
7. **模型名称**（`model`，按字符串本地化排序）

### ③ 智能方向切换与排序算法

- **点击未选列**：切换到该维度（模型名称默认 `asc` 升序，其余 6 种数值指标默认 `desc` 降序），触发选择震动并关闭菜单；
- **点击已选列**：即时翻转排序方向（`desc` ↔ `asc`），触发选择震动并关闭菜单；
- **默认排序**：初次进入或无本地存储记录时，默认采用**按请求次数降序（`requests desc`）**，与桌面端 `UsageView.tsx` 保持一致；
- **选项指示**：菜单内仅在当前选中的项右侧展示升降序方向（如 `降序 ↓` / `升序 ↑`）及强调色指示，未选中的项保持干净整洁。

### ④ 本地持久化与恢复机制

- **持久化键名**：`cs_mobile_usage_model_sort`；
- **结构定义**：`{ key: ModelSortKey, dir: 'asc' | 'desc' }`；
- **实时同步**：用户修改排序后即时写回 `localStorage`；
- **自动恢复与容错**：页面加载时通过 `loadSavedModelSort()` 恢复上次选择；如遇到 JSON 损坏或非法键名，安全回退到默认的 `requests desc`。

### ⑤ 多语言支持（`mobile/src/i18n/`）

在 `types.ts`、`zh.ts` 与 `en.ts` 中补齐相关词条：
- `usageByModel`: `'按模型'` / `'By Model'`
- `usageMergedByName`: `'跨引擎同名合并'` / `'Merged by name'`
- `usageSort`: `'排序'` / `'Sort'`
- `usageSortCost`: `'预估费用'` / `'Est. Cost'`
- `usageSortRequests`: `'请求次数'` / `'Requests'`
- `usageSortFresh`: `'实际上行'` / `'Fresh Input'`
- `usageSortInput`: `'上行总量'` / `'Input Total'`
- `usageSortOutput`: `'下行总量'` / `'Output Total'`
- `usageSortCacheRate`: `'缓存占比'` / `'Cache Rate'`
- `usageSortModel`: `'模型名称'` / `'Model Name'`
- `usageSortAsc`: `'升序'` / `'Asc'`
- `usageSortDesc`: `'降序'` / `'Desc'`

---

## 改动文件清单

| 文件 | 改动性质 | 关键变更 |
|---|---|---|
| `mobile/src/components/UsageStatsTab.tsx` | 功能实现 | 新增 `ModelSortKey` / `ModelSortState` 类型、`loadSavedModelSort` / `saveModelSort` 持久化、`ModelSortMenu` 浮层组件、`sortedByModel` 排序计算与卡片头部排序按钮 |
| `mobile/src/components/UsageStatsTab.test.tsx` | 单元测试 | 新增 4 个测试用例，覆盖本地存储读写容错、7 列排序算法、升降序切换、英文环境渲染及挂载偏好恢复 |
| `mobile/src/i18n/types.ts` | 协议类型 | 补充用量排序相关的 12 个多语言键类型声明 |
| `mobile/src/i18n/zh.ts` | 国际化 | 补充用量排序相关的中文文本（含「下行总量」） |
| `mobile/src/i18n/en.ts` | 国际化 | 补充用量排序相关的英文文本（含「Output Total」） |

---

## 验证情况

1. **类型检查**：
   - `npm run typecheck`（node + web 双配置）零错误通过。
2. **单元测试**：
   - `npx vitest run mobile/src/components/UsageStatsTab.test.tsx` 4 个测试全绿通过；
   - `npm test` 全量 139 个套件（1302 个测试用例）全部 PASS。
3. **真机交互验证**：
   - 排序按钮始终保持中性墨色，无高亮抢焦；
   - 点击流畅弹出毛玻璃菜单，在 7 个排序维度与升降序间切换即时生效；
   - 刷新页面与重启应用后自动恢复上次选中的排序偏好。

---

> [← 返回总览](../index.md)
