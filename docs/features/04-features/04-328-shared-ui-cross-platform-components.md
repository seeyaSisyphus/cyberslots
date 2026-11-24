# 4.328 跨端共享表现层 `src/shared-ui`（P4）—— 4 个逐字同构组件下沉唯一真源 + R7 门禁（2026-10-21）

## 1. 背景与判据

桌面端（`src/renderer/src/components`）与移动端（`mobile/src/components`）存在一批**逐字同构**的纯表现组件：两端的 JSX、class、SVG path 与对齐算法完全一致，只是各自维护一份。调一次样式要改两处，漏一端就出现「桌面已修、手机没修」的静默分叉。

P4 的目标是把这类组件下沉到**唯一真源**，双端只留薄包装器。判据是「纯表现」：不依赖 i18n hook、全局 store、平台服务、DOM 全局或模块级副作用，端内差异只允许通过 props / slot 注入。按此判据实地侦察后，方案中的部分候选被证伪：

- `EngineIcon`：命中 antigravity 冻结面（AGENTS.md「Antigravity 引擎冻结」），不提取。
- `BrandSpinner`：122 个消费点，且带模块级 DOM 监听 / 动画注册，生命周期与端点耦合，不提取。
- 最终只下沉 4 个经证据确认逐字同构的组件（DiffStat / RaceHorse / PlanetOrbit / CompactionCard）。

本轮是**纯架构重构，零用户可见行为变化**；旧实现与共享实现同批落地（契约 202，禁止半迁移）。

## 2. 架构与依赖方向

`src/shared-ui` 与 `src/shared` **平级**，不是 `src/shared/ui`：

```
renderer (Electron) ─┐
                     ├─→ src/shared-ui ─→ src/shared
mobile (PWA) ────────┘
```

- `src/shared` 的 R2 纯净性门禁**原样保留**（仍禁 React / react-dom / electron / zustand / DOM / Node 内置）；`src/shared-ui` 是独立的纯表现层，另立 R7 门禁。
- 依赖方向只能向前：`src/shared`、`src/main`、`src/preload` 不得 import `@shared-ui`（主进程没有 React，shared 必须保持非交互）。
- `@shared-ui` 别名只在 renderer / mobile / vitest / 两端 tsconfig 接线；main / preload 刻意不接。

## 3. 四个组件与双端包装器

| 组件 | 共享实现 | 桌面包装器 | 移动包装器 | 跨端差异 |
|---|---|---|---|---|
| **DiffStat** | `src/shared-ui/components/DiffStat.tsx` | `src/renderer/src/components/changeStats.tsx`（3 行 barrel） | `mobile/src/components/changeStats.tsx`（3 行 barrel） | 无；列宽算法仍来自 `@shared/changeStats`，`changeStatCh` 由 barrel 转发 |
| **RaceHorse** | `src/shared-ui/components/RaceHorse.tsx` | `src/renderer/src/components/RaceHorse.tsx`（1 行 re-export） | `mobile/src/components/RaceHorse.tsx`（1 行 re-export） | 无；`PRANCE_PATH` 来自 `@shared/raceGlyphs` |
| **PlanetOrbit** | `src/shared-ui/components/PlanetOrbit.tsx` | 纯 re-export + `Omit<PlanetOrbitProps,'fallbackStarRadius'>` | memo 适配器 | 移动端只覆盖 `starSizes [2.8,2.2,1.8]` / `strokeWidth 0.8` / `fallbackStarRadius 2.0`；桌面默认值即共享实现默认值（`[2.4,1.9,1.5]` / `0.75` / `1.8`） |
| **CompactionCard** | `src/shared-ui/components/CompactionCardView.tsx` | memo 适配器，`wrapMetrics=false` | memo 适配器，`wrapMetrics=true` | 双端各自用 `useT()` 注入 6 条 `labels` 与端点自有 `BrandSpinner`；移动端指标行允许 `flex-wrap` |

公开 API 纪律：包装器保留既有公开名与默认导出 —— `CompactionCard` 作为 `CompactionCardView` 的公开别名、`export default` 指向同一绑定；`PlanetOrbit` / `RaceHorse` / `changeStats` 的既有导入路径与命名不变。`DiffStat` 的 `changeStatCh`、`PlanetOrbit` 的 `orbitStarPath` 作为合法转发符号登记在 `extraExports`。

CompactionCard 的分支顺序**逐字保留**（历史事故的不可变判据）：`failed/canceled → in_progress → !parsed（空标题返回 null）→ completed`。终态分支必须排在 `in_progress` 之前，否则中断/重启留下的卡会被重新判成进行中并永远转圈。

## 4. 共享组件契约（R7-P 的判据来源）

共享层禁止：

- i18n hook（`useT()`）—— 文案必须由包装器以 `labels` props 注入；
- 全局 store（zustand）、平台服务（electron / node 内置 / `@/` / `@test/`）；
- DOM 全局与 Node 全局（`document` / `window` / `process` / `Buffer` / `__dirname` 等）、裸 `globalThis`（含点/方括号/解构/一层别名）；
- 模块级副作用（`setInterval` / `fetch` / `new Audio` / class static block / enum / namespace / 装饰器 / 顶层纯方法链回调等加载期求值）；
- `fixed + inset-0`（共享组件不得自持视口级遮罩，交给调用端 Portal）；
- antigravity 字符串（该引擎已冻结）、原生 `title=`（悬浮提示由调用端 `Tip` 包裹）。

允许的注入面：`labels`（文案）、`spinner`（平台组件）、`wrapMetrics`（排版分叉）、`className` / 尺寸 / 颜色等纯展示 props。共享层只允许裸模块 `react` / `react/jsx-runtime` / `lucide-react` / `@shared/*`，相对 import 必须留在 `src/shared-ui` 内。

## 5. 构建接线

| 面 | 接线 |
|---|---|
| Electron renderer | `electron.vite.config.ts` renderer alias `@shared-ui` → `src/shared-ui` |
| 移动端 Vite | `mobile/vite.config.ts` alias `@shared-ui`；`resolve.dedupe: ['react','react-dom','lucide-react']`（根与 `mobile/node_modules` 各一份物理 React） |
| Vitest | `vitest.config.ts` alias + `resolve.dedupe` + `server.deps.inline: ['zustand']` |
| TypeScript | `tsconfig.web.json` paths + include；`mobile/tsconfig.json` paths |
| Tailwind | 根 `tailwind.config.js` 与 `mobile/tailwind.config.ts` 的 content 均加 `src/shared-ui/**/*.{ts,tsx}`；只用两端共有的 token，避免 `dark:` 变体 |
| 覆盖率 | `scripts/coverage-guard.mjs` 新增 `src/shared-ui` 分区；`coverage-baseline.json` 由定向覆盖率播种（40/40 = 100%） |
| 守卫扫描根 | hooks-guard ROOTS、ui-guard U1/U2/U3/U4 SCAN_ROOTS、mobile-guard `MOBILE_INPUT_DIRS`、`test/fadeMasks.parity.test.ts` 均纳入 `src/shared-ui` |

**React 单例探针**：`mobile/src/components/sharedUiReactSingleton.test.tsx` 通过 `src/shared-ui/__fixtures__/HookProbe.tsx` 验证移动端打包/测试时共享组件拿到的是同一份 React —— 没有 `dedupe` 时会触发 invalid hook call，有则通过。

## 6. R7 门禁（`scripts/check-reuse.mjs` + `scripts/shared-ui-registry.json`）

R7 与 R1-R6 同文件、同一次扫描，分四组：

- **R7-P 纯净性**：上述禁止面 + 顶层副作用扫描（含 class 表达式 / heritage / 装饰器 / enum / namespace）；只判值位置，类型注解、`forwardRef<HTMLDivElement>`、`typeof process` 不误报。
- **R7-D 方向与反抄**：`src/shared` / `src/main` / `src/preload` 不得 import `@shared-ui`；共享组件与包装器的最长公共 token run 超过 `copyRunTokens`（默认 40，条目覆盖硬上限 60）即判「包装器内联旧实现」。
- **R7-W 包装器 parity**：读取注册表，逐条校验三端路径分层（shared 在 `src/shared-ui/components/`、desktop 在 `src/renderer/`、mobile 在 `mobile/src/`）、`..` 穿越与测试文件拒绝、共享文件存在且命名导出、包装器导出的**绑定真的来自共享模块**（type-only / 端内旧实现 / 注释里的 namespace 都不算）；`publicExports` 与 `defaultExport` 单独解析绑定身份；`extraExports` 校验来源必须是 `@shared/*` 或注册共享文件；包装器自有行/语句/token 不超预算（默认 40/8/260，硬上限 60/12/400）；`src/shared-ui/components` 下未登记的 `.tsx` 报错。
- **R7-C 接线**：alias（resolve/join/URL 组合求值后精确比较）、dedupe、tailwind content、tsconfig paths+include、各守卫扫描根、package.json 的 check-reuse 命令与退出码传播、run-gates 的 `reuse:selftest` cmd/args 全部 fail-closed；结构判据只认顶层声明、重复键拒绝、配置解析失败报错；并校验门禁自身的 `SCAN_ROOTS` 没有被收窄。

注册表 `scripts/shared-ui-registry.json` 是包装器 parity 的单一真源：当前 4 条，每条登记 `name` / `shared` / `desktop` / `mobile` / `exports` / 可选 `extraExports` / `publicExports` / `defaultExport` / `adapter` 说明 / `wrapperBudget` / `copyRunTokens`。

**自检**（`node scripts/check-reuse.mjs --selftest`）：R7-P 74 条反例 + 17 条正例、R7-D 6 + 3、R7-W 68 项、R7-C 72 项、真实仓库 8 项。门禁挂在 `typecheck:web` 链与 `run-gates` 的 `reuse:selftest`（`ci-static` 聚合）。

## 7. 未提取项（如实登记）

- **EngineIcon**：桌面/移动各一份，但属于 antigravity 冻结范围，本轮不动。
- **BrandSpinner**：122 个消费点、模块级 DOM 监听与动画注册；提取会把生命周期复杂度搬进共享层，收益不足，保持端点自有。
- **其他候选**：侦察阶段因「非逐字同构 / 依赖端内状态 / 仅一端存在」被排除，未强行凑数。

## 8. 验证

- `npm run typecheck`（node / web / mobile + hooks / airspace / check-reuse / ui / agents-md / notes / test-policy 门禁链）通过。
- `node scripts/check-reuse.mjs` exit 0：1699 文件（收尾复跑口径；实施时 1695）/ 4 个组件在册 / R7 纯净性+方向+包装器+接线全过。
- `node scripts/check-reuse.mjs --selftest` exit 0：计数见 §6。
- 定向 **18 文件 / 119 例全绿**（收尾复跑：shared-ui 四个组件 + 双端 changeStats / CompactionCard / PlanetOrbit + React 单例探针 + 共享 changeStats）。
- `npm run build:mobile` 通过；产物 CSS 含 `border-err/35` 的 `color-mix`（Tailwind 扫到 shared-ui 的金丝雀）；`react-vendor` 140.91 kB，无双份 React。
- `npm run verify:artifacts` + `--selftest` 通过。

按契约 417 **未跑全量测试与全量 coverage**；`src/shared-ui` 覆盖率基线由定向覆盖率播种。

## 9. 已知边界与待办

- R7 门禁单文件已增至约 6.8k 行（74+6+68+72 条自检）。当前约 3.5s、fail-closed，可接受；按文件内注释，组件数超过 ~10 个或再加一类判据前应拆到 `scripts/shared-ui-guard.mjs`。
- `airspace-guard` 仍只扫 `src/renderer/src`，`src/shared-ui` 未纳入；当前共享组件不含浮层，风险低。
- 移动端 `PlanetOrbit` 是外层 memo 套共享实现内层 memo，且 `starSizes` 默认数组每次渲染新建；功能无害，后续可把默认元组提到模块级。
- CSS 类名 / 关键帧的跨端契约尚未门禁化（当前靠两端 Tailwind 共同 token 与人工对照）。
- **待用户实测**：移动端 `CompactionCard` 失败态 / 完成态视觉等价性 —— 旧实现用 inline `color-mix`，新实现改为 `border-err/35` + `text-err` class；产物 CSS 已确认生成等价规则，但未做真机像素级对比。建议触发一次 `status=failed` 的压缩回执查看。
- 全量 `test:full` / `check:ci:coverage` 未跑（契约 417），发布/CI 全量入口需复核 `src/shared-ui` 分区。

## 10. 后续新增（2026-11-25）：会话搜索三枚积木

会话搜索面（桌面全局搜索 / 桌面归档搜索 / 手机端搜索抽屉）此前是「1 套共享逻辑 + 3 套手写 UI」，本轮按同一条判据再下沉三枚纯表现组件（详见 [04-35-session-search.md](04-35-session-search.md) 的 4.35.10 小节）：

| 组件 | 共享实现 | 桌面包装器 | 移动包装器 | 跨端差异 |
|---|---|---|---|---|
| **SearchFilterTabs** | `src/shared-ui/components/SearchFilterTabsView.tsx` | `src/renderer/src/components/SearchFilterTabs.tsx` | `mobile/src/components/SearchFilterTabs.tsx` | `variant` 三档：`desktop-bar`（弹窗次顶栏）/ `desktop-inline`（归档搜索框内联）/ `mobile`（圆角胶囊，契约 43） |
| **SearchHitList** | `src/shared-ui/components/SearchHitListView.tsx` | `src/renderer/src/components/SearchHitList.tsx` | `mobile/src/components/SearchHitList.tsx` | `variant='compact'`（归档）改 `pl-6` 紧凑排布；桌面通过 `getTitleButtonProps` / `getContentButtonProps` 注入键盘游标，移动端不传即纯触控态 |
| **SearchSessionCard** | `src/shared-ui/components/SearchSessionCardView.tsx` | `src/renderer/src/components/SearchSessionCard.tsx` | `mobile/src/components/SearchSessionCard.tsx` | `titles` 档单层直达行 / 其余档分组卡；`leadingSlot` / `trailingActionsSlot` / `wrapHeader` / `onHeaderClick` 承担归档批量勾选、悬停动作与端内 `<Tip>` |

注册表由 21 条增至 **24 条**，`node scripts/check-reuse.mjs` 报 3335 文件 / R7 24 个在册+接线 / 0 条已知债；三枚积木均无 i18n hook、无 store、无平台全局，文案统一由包装器以 `labels` 注入，符合 R7-P。
