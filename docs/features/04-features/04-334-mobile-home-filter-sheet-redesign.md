# 4.334 移动端首页排序与筛选弹层重构（视图置顶 Segmented + 排序单选行 + 过滤幽灵 Switch 行 + 顶栏条件重置 · 契约 1/2/57/149/234/475）

## 背景与用户诉求

用户在移动端首页使用排序与筛选菜单时提出关键架构与体验疑问：
1. 「手机端筛选菜单样式怎么设计下呢，上面是各个排序项，底下一个胶囊筛选隔开，下面两个选项其实是过滤规则，总感觉过滤规则应该配置成类似 switch 开关的形式呢，说说你的设计」；
2. 在讨论并裁定「视图置顶 → 排序 → 过滤 Switch 卡」后，用户真机实测并附截图追问：「过滤项应该有灰色背景吗」。

原 `HomePage.tsx` 浮层菜单（`sortOpen`）存在三处严重体验与设计割裂：
- **语义混淆与伪单选行**：把 5 选 1 的互斥排序项、双向切换的视图模式、以及两个正交布尔过滤规则混在同一个弹层里，过滤规则关闭态右侧完全空白，视觉上无法识别是可交互开关还是静态文字标签；
- **排版割裂（三明治断层）**：手写的双按钮「视图」胶囊被夹在排序项与过滤项中间，将弹层生硬切成 4 段；
- **卡中卡与低对比度**：过滤区套层 `bg-bg-panel/75` 浅灰卡片与 `divide-y` 分割线，违反契约 1（去硬线）与契约 2（去嵌套框）；且关态滑槽浅灰（`--bg-active`）压在浅灰卡底（`--bg-panel`）上对比度极低。

## 根因与定性

属**功能设计遗漏与视觉交互体验收口**：
- 移动端浮层菜单原直接抄自桌面轻量下拉的简易版本，缺少对触屏多维度数据操控（分段模式 / 单选 / 布尔开关）的系统性分层规划；
- 过滤项原本仅以文本行点按勾选（与排序行同形），关闭时无任何状态指示，误用 Inset Grouped Card 灰卡后又引入了浮层内部的「卡中卡」与对比度损耗。

## 方案与实现

### 1. 三段式信息架构（按语义分治控件形态）

抽取独立组件 `mobile/src/components/HomeFilterSheet.tsx`：
1. **视图置顶（满宽 Segmented 滑动胶囊）**：
   - 移至顶栏正下方首位，统领全局列表形态；
   - 拓展 `mobile/src/components/Segmented.tsx` 支持可选 `fullWidth` 满宽属性，按钮 `flex-1 justify-center` 等分居中（实测 `151px / 151px` 严格等分），滑动高亮块（`ResizeObserver` 同步）严格保持 `rounded-xl p-0.5` + `rounded-[10px]` 同心圆角几何（契约 43/57）；
   - 接入 i18n 字典 `viewByProject`（「按项目」）与 `viewFlat`（「平铺」），消除原代码内写死中文。
2. **排序方式（N 选 1 单选列表）**：
   - 独立 `排序` 小标题（`px-3 text-[11px] uppercase tracking-wider text-ink-faint`）；
   - 3 选 1 单选列表（`role="radiogroup"` / `role="radio"` / `aria-checked`），选中项呈现柔和背景色（`var(--accent-soft)`）+ 品牌金字 + 右侧 `✓`，点击触发 `haptics.selection()`；选项集与默认项 2026-11-25 已与桌面 `FilterMenu` 同源收敛为「进行中优先 / 更新时间 / 创建时间」（见文末追加小节）。
3. **过滤规则（无底衬幽灵 Switch 行）**：
   - 独立 `过滤` 小标题，移除旧版孤立的 `合流` 标题与底部两行低频注脚（契约 38）；
   - 撤掉外层灰底卡片与横向分割实线（契约 1/2），改为 `space-y-0.5` 容器 + `rounded-xl px-3 py-2 active:bg-bg-hover` 幽灵行（整行 `308×36px`，文本左缘 `x=53px` 与上方标题及排序项绝对同轴贯通）；
   - 右侧承载 `h-5 w-9` 轨道 + `h-4 w-4` 圆白滑块（整行 `role="switch"` / `aria-checked` 可点，触屏点按触发 `haptics.impact('light')`），关态浅灰滑槽衬在悬浮纯白底上，对比清晰锐利；
   - 平铺视图联动：「隐藏无对话的工作区与项目」整行常驻置灰禁用（`disabled + opacity-40`）并保留原偏好设置，严禁高度坍塌跳变。

### 2. 顶栏条件显现「重置」入口

- 顶栏右上角在 `filterActive === true`（非默认排序、平铺模式、开启仅看待合流、或关闭隐藏空组）时动态显现 `重置`（`text-accent font-medium`）；
- 点击一键复位四项状态（恢复按项目分组、进行中优先排序、关闭待合流、开启隐藏空组），复位后「重置」按钮平滑自动隐藏；
- 关闭按钮收敛为 `h-7 w-7` 1:1 正圆热区（契约 234）。

### 3. 持久化状态抽离与宿主减负

- 在 `HomeFilterSheet.tsx` 内部封装 `useHomeFilterPrefs()` hook，统管 `sortKey`、`groupByProject`、`hideEmptyGroups` 的 `localStorage` 恢复与同步，避免分散的小函数污染宿主；
- `HomePage.tsx` 净减少 32 行代码，分支数由 503 降至 479、语句数由 934 降至 902、字节数由 134.5KB 降至 128.6KB，彻底消除架构体量超标风险。

### 4. 国际化（i18n）双端四处齐备

在以下 4 处补齐键值定义（契约 25/206）：
- `src/renderer/src/i18n/domains/shell.ts`（桌面 zh/en）
- `mobile/src/i18n/types.ts`
- `mobile/src/i18n/zh.ts`
- `mobile/src/i18n/en.ts`
新增键：`sortBy`、`filter`、`reset`、`viewByProject`。

## 规范沉淀

在 `docs/agents/mobile.md` 沉淀契约 475：
> **475. 移动端排序与筛选弹层语义分层与去卡中卡幽灵行契约（强制）**：移动端排序与视图弹层（`HomeFilterSheet`）必须严格按「视图置顶（满宽 Segmented 滑动胶囊）→ 排序方式（N 选 1 单选列表）→ 过滤规则（无底衬幽灵 Switch 行）」三段式展开；悬浮菜单白卡内严禁再套层 `bg-bg-panel` 灰底与 `divide-y` 分割线（去卡中卡与硬线，契约 1 / 2），过滤项一律采用透明行（`rounded-xl px-3 py-2 active:bg-bg-hover`），保证关态浅灰滑槽衬于纯白底时具备清晰对比度；平铺视图下空组过滤行常驻置灰禁用（`disabled + opacity-40`）并保留原偏好，严禁高度坍缩跳变；顶栏必须在非默认状态下露出重置入口（契约 234），底部严禁堆叠低频说明注脚（契约 38）。

## 关键文件与改动面

- `mobile/src/components/HomeFilterSheet.tsx`（新增，排序与筛选抽屉组件 + `useHomeFilterPrefs` hook）
- `mobile/src/components/HomeFilterSheet.test.tsx`（新增，三段式结构、角色语义、置灰联动、重置及英文分流测试）
- `mobile/src/components/Segmented.tsx`（新增 `fullWidth` 满宽等分支持与 `ResizeObserver` 观测）
- `mobile/src/components/Segmented.test.tsx`（补充 `fullWidth` 测试用例）
- `mobile/src/pages/HomePage.tsx`（接入 `HomeFilterSheet` 与 `useHomeFilterPrefs`，移除内联重复逻辑）
- `mobile/src/pages/HomePage.hideEmptyGroups.test.tsx`（更新开关 `role="switch"` / `aria-checked` 断言）
- `src/renderer/src/i18n/domains/shell.ts`、`mobile/src/i18n/types.ts`、`mobile/src/i18n/zh.ts`、`mobile/src/i18n/en.ts`（补齐 i18n）

## 验证结果

1. **真实 Chromium 390×844 离屏测量与实拍**：
   - 浅色/暗色双主题下验证通过；
   - 弹层总宽 342px，外框左右轴（标题、Segmented 轨道、选中排序行、过滤开关行）严格锁定在 `[41px, 349px]`（宽 308px，残差 0.00px）；
   - Segmented 双钮 `151px / 151px` 严格等分；
   - 内层文字左轴（`排序`、排序项、`过滤`、开关文案）全部锁定在 `x=53px`（残差 0.00px）；
   - 弹层总高度收敛至 `434.5px`（去注脚与紧凑排版后立省 ~45px）。
2. **定向单测**：
   - `npx vitest run mobile/src/components/Segmented.test.tsx mobile/src/components/HomeFilterSheet.test.tsx mobile/src/pages/HomePage.hideEmptyGroups.test.tsx mobile/src/pages/HomePage.pendingMerge.test.tsx test/i18nParity.test.ts`
   - **5 文件 23 用例全部通过**；
   - 执行了契约 203 变异自检（改坏纵向顺序、破坏置灰联动、回退加回灰底与分割线，用例均能精准转红）。
3. **架构与质量门禁**：
   - `npm run typecheck:mobile`、`npm run typecheck:tests`、`npm run lint`、`node scripts/hooks-guard.mjs`、`node scripts/check-reuse.mjs`、`node scripts/ui-guard.mjs`、`node scripts/arch-budget-guard.mjs`、`npm run verify:artifacts` 全部通过；
   - `HomePage.tsx` 体量明显低于棘轮基线；
   - 按契约 417 未跑全量。

---

## 2026-11-25 追加：排序选项与默认项同桌面口径（进行中优先 / 更新时间 / 创建时间）

### 背景与判据

用户附手机端与桌面端「排序与视图」两张截图提请「**手机端首页排序和桌面做成一样的，默认进行中优先。规则与选项统一。**」桌面侧栏自 2026-11-16（`c320b78c`）起 `DEFAULT_FILTER.sort = 'status'`、菜单项序为 进行中优先 → 更新时间 → 创建时间；手机端弹层仍是 5 项（最近更新 / 最早更新 / 标题 A-Z / 进行中优先 / 未读优先）、默认 `updatedAt`，因此默认态下手机端实际是「最近更新」、桌面是「进行中优先」。属**双端排序口径同源收口**（同一个「排序与视图」交互，两台端各自维护了一张选项表与一个默认值），非纯 bug；契约 682 登记。

### 改法

* **选项与默认项（`mobile/src/components/HomeFilterSheet.tsx`）** —— `SessionSortKey` 收敛为 `'status' | 'updated' | 'created'`；`HOME_SORT_OPTIONS` 与桌面 `FilterMenu` 同序三项（项序即优先级）；新增 `DEFAULT_HOME_SORT = 'status'` 作为默认值与重置目标的唯一真源（`useHomeFilterPrefs` 与 `HomePage` 的 `filterActive` / 重置共用）。历史 `localStorage` 遗留键（`updatedAt` / `updatedAtAsc` / `title` / `unread`）白名单不命中即静默回落 `status`，用户无需手清缓存；非默认排序才高亮筛选按钮。
* **i18n** —— `mobile/src/i18n/{types,zh,en}.ts` 新增 `sortUpdated`（更新时间 / Updated）与 `sortCreated`（创建时间 / Created）；`sortRecent` / `sortOldest` / `sortTitle` 等保留给归档页。
* **排序算法与分组同源**（算法细节见 [04-293](04-293-mobile-family-sort-archive-universe-parity.md) 的 2026-11-25 小节）：弹层只决定 `sortKey`，列表与分组的排序规则、家族冒泡与归档穿透仍全部在 `sessionTree.tsx` / `homeHelpers.ts` 内闭环。

### 验证

* 定向 `npx vitest run mobile/src/components/sessionTree.test.ts mobile/src/components/HomeFilterSheet.test.tsx mobile/src/pages/homeHelpers.test.ts mobile/src/pages/HomePage.raceSort.test.tsx test/i18nParity.test.ts` → **5 文件 / 49 例全绿**；全套定向（含其余 `HomePage.*` 用例）**25 文件 / 186 例全绿**；`typecheck:mobile` / `typecheck:tests`、`hooks-guard` / `ui-guard` / `check-reuse` / `oxlint` 通过；按契约 417 **未跑全量**。
* **待用户实测**：打开手机端「排序与视图」应只看到且默认勾选「进行中优先」，其下依次「更新时间」「创建时间」（英文 Running First / Updated / Created）；切到「创建时间」再点「重置」应回到「按项目 + 进行中优先」。

