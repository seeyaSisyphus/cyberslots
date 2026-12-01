# 双端 UI 规范 — CyberSlots 规则

> 本文件是根 `AGENTS.md` 的分域正文（由 `scripts/agents-md.mjs` 拆分而来）。
> 契约编号为全局稳定 ID，代码中以「契约 N」引用；**编号不随分域改变**。
> 修改后运行 `node scripts/agents-md.mjs sync` 重生成 `docs/agents/INDEX.md` 标题索引。

## 具名规范

## 快捷键体系约定

新增全局快捷键一律走 `src/renderer/src/shortcuts.ts` 的 `installGlobalShortcuts` 统一注册，守卫 predicate（`isEditableTarget` / `inTerminal` / `inCodeMirror`）复用该模块；弹层 Esc 关闭用 `src/renderer/src/hooks/useEscClose.ts` 共享 hook。不要再散落写 window keydown。完整键位表见设置页「快捷键」。

## 弹窗点击外部关闭策略（强制）

编辑/输入类弹窗（含表单、文本框、日期选择等有用户输入的弹窗）禁止 click-outside 关闭——防止误触丢失编辑中的数据，只允许通过取消/关闭按钮或 Esc 关闭。通知、只读详情、下拉菜单、图片预览等无输入数据损失风险的浮层允许 click-outside 关闭。确认对话框（纯按钮选择，无输入框）可保留 click-outside 关闭。轻量只读详情卡（如顶栏用量）的外部点击关闭优先采用 document 捕获阶段 pointerdown 坐标命中测试，避免使用全屏阻断遮罩影响底层正文或控件交互。

## Tooltip 规范（强制）

所有悬浮提示一律使用本程序自己的 `src/renderer/src/components/Tip.tsx` 的 `<Tip content={…}>` 组件；禁止原生 `title` 属性，禁止再引入其他 tooltip 库或自造浮层。`content` 支持 `string | ReactNode`——多行/表格类内容直接传 ReactNode（自带布局），不要传 `\n` 字符串（Tip 不做 pre-line 处理，换行会被折叠成空格）。数据列表与文本行（如 Headers、URL、日志、键值等）上的文本 Tip 必须携带 `onlyOverflow` 属性，仅在文本实际发生截断省略时才弹出，未截断的简短内容严禁弹窗遮挡。超长截断文本（如侧栏会话标题）悬浮展示完整内容必须搭配 `delay={500}` 防抖延时与 `onlyOverflow` 门禁，避免鼠标划过列表频繁误触发遮挡；结构化浮层（如目录窥探器）严禁复读触发宿主行已有标题/数量等显性信息造成信息冗余，严禁套用带边框小方盒（Box-in-Box）导致浮层笨重；列表项采用极淡微细线（divide-y）一体化排版并依主次属性做视觉阶梯与超长省略保护，应按需声明 `maxWidth`（如 380px）与 `w-max` 动态自适应，保障路径等长内容舒展排版；动态变化内容（如二段确认文案切换）下 Tip 必须在绘制前（`useLayoutEffect`）按最新测量宽高自动重算锚定坐标，坐标未变时复用旧引用阻断重渲染死循环，严禁浮层沿用旧坐标产生错位悬空。可换行内联触发元素（正文链接、行内路径 chip）的锚定必须按 `@shared/tooltipAnchor` 取**指针所在的行片段**，严禁用 `getBoundingClientRect()` 的并集矩形居中（tip 会飘到段落中部、悬在无关文字上）。承载长列表/目录结构等内容型浮层必须显式开启 `interactive: true` 走 hover 宽限接管与 `--tip-avail-h` 视口自适应内部滚动，严禁沿用被动只读模式导致指针无法移入与滚动被拒（见契约 254）。紧贴标题行下方的短信息行（如卡片归属行）必须显式声明 `side="bottom" align="start"` 向下弹出（默认 `top` 会盖住紧邻上方的标题），且触发热区必须收紧为内容真实宽度（`w-fit`，块级全宽容器会让 Tip 取整行中心而飘离触发内容）。

## 品牌 loading 动效规范（强制）

所有「进行中 / 等待 / 加载」指示一律使用品牌组件 `src/renderer/src/components/brand.tsx`，禁止通用 spinner。
实现任何 loading / 等待 / 进行中效果时，**必须先查本节**，按决策树选型，不得引入 lucide / 系统 spinner。

### 三级品牌动效层级

品牌动效共三级，级别越高视觉分量越重，按容器大小和场景语义选择：

#### Lv1 — BrandSpinner（行内脉冲）

```tsx
<BrandSpinner size={14} />           // 默认 14px，running 态
<BrandSpinner size={16} spinning />  // 显式 running
<BrandSpinner size={14} spinning={false} />  // 暂停/停止态：三星定格，不闪
```

- **动效**：三颗 AI 星芒 ✦✦✦ 错峰脉冲（1.2s 周期，各错开 0.4s），视觉语义 = 「三个 agent 轮流思考」
- **尺寸范围**：11–18px（`size < 11` 三星退化为灰点，失去品牌辨识度）
- **适用场景**：按钮进行中态、列表行 loading、输入框附属指示、Toast 角标、任何行内小图标位
- **典型写法**：`{busy ? <BrandSpinner size={14} /> : <OriginalIcon />}`

#### Lv2 — BrandHero（大场面全叙事）

```tsx
<BrandHero size={48} />   // 面板级，最小推荐
<BrandHero size={96} />   // 启动屏 / 空状态页，默认
```

- **动效**：完整拉霸仪式（3.2s 循环）— 拉杆下压 100° → 弹性回弹 → 机身微震 → 三颗星芒逐颗点亮 → 齐亮 → 同步熄灭；金色三档渐变（`--brand-hi/mid/lo`，暗色为 Onyx 香槟金）
- **尺寸范围**：≥ 48px（小于 48 细节退化，请降级到 BrandSpinner）
- **适用场景**：整页/面板级等待（面板宽 ≥300px 且高 ≥60px）、空状态占位、启动屏、仪式感操作（赛马开跑、会话 fork 等）
- **布局**：居中 flex 列，图标下方配说明文字（如 `正在加载…`）

#### Lv0 — BrandMark（静态 logo，非动效）

```tsx
<BrandMark size={16} />   // 程序名前缀，size < 20 自动省略窗内细节
<BrandMark size={24} />   // 含窗内细节的完整线稿
```

- **动效**：无，纯静态 SVG 线稿
- **用途**：标题栏 / 侧栏程序名前缀、关于页、版权行等**非 loading 场景**
- **注意**：不表达任何「进行中」语义，不要用于 loading

### AI 选型决策树

实现 loading / 等待效果时，按以下顺序判断：

```
需要表达「进行中 / 等待 / 加载」？
│
├─ 是会话/任务状态徽章（执行中 / 等待操作 / 被打断 / 已完成…）
│   └─→ 查「会话状态图标统一映射」表（执行中=BrandSpinner，纯状态=静态圆点）
│
├─ 容器宽 ≥300px 且高 ≥60px（面板级 / 整页占位）
│   └─→ BrandHero size={48~96}（Lv2）
│
├─ 行内 / 按钮 / 列表行 / 小区域（容器 < 60px）
│   ├─ running 态  → BrandSpinner size={11~18} spinning（Lv1）
│   └─ 暂停/停止态 → BrandSpinner size={11~18} spinning={false}（Lv1 定格）
│
└─ 非 loading（程序名 / 关于 / 版权等静态展示）
    └─→ BrandMark（Lv0，无动效）
```

### 会话状态图标统一映射（SSOT）

「会话/任务当前处于什么状态」的**状态徽章 / 状态指示**，与「操作进行中」的 loading 是两件事：
loading 按上方决策树选型；状态指示必须按下表，**全应用同一表达**（同一状态不得一处 spinner 一处圆点）。

| 状态 | 图标 | 写法 |
|---|---|---|
| running（执行中，含发送/投递在途 dispatching） | BrandSpinner（Lv1） | `<BrandSpinner size={12~13} />` |
|starting（引擎启动中；**不是对话进行中**）|桌面侧栏无图标（显时间） / 总控台金点 / 手机端无图标|桌面侧栏直接显示相对时间、不绘制任何图标与圆点（防与未读金点混淆）；总控台等面板单独出现用静态金点；手机端列表不绘制|
| awaiting（等待操作） | 黄问号呼吸 | `<CircleHelp size={13~14} className="animate-pulse text-warn" />` |
| interrupted（被打断） | 琥珀静态圆点 | `<span className="h-1.5 w-1.5 rounded-full bg-warn" />` |
| error（出错） | 红点或红叹号 | `bg-err` 圆点 / `<CircleAlert className="text-err" />` |
| idle / closed（已完成） | 绿点（看板卡片已完成统一绿点与文字，消除生命周期同文案异色；纯关闭态指示灰点） | `bg-ok` / `bg-ink-faint` |
| unread（未读） | 金色小圆点 | `<span className="h-1.5 w-1.5 rounded-full bg-accent" />` |

规则：

- 新增或修改任何会话状态展示（侧栏、总控台、计划面板、通知等），必须同步 `src/renderer/src/components/Sidebar.tsx` 的 `RowIndicator` 与 `src/renderer/src/components/mission/SessionCard.tsx` 两处既有实现，禁止同一状态在不同位置长得不一样。
- 「执行中」是对话进行中语义，一律用 BrandSpinner（Lv1）。**引擎启动中（starting）是引擎生命周期状态，与对话是否进行中无关**：桌面侧栏会话行单独出现时直接显示相对时间、不绘制任何图标与圆点（防误判为未读小黄点），总控台等面板单独出现时用静态金点（可配「正在启动」文字），不得用 BrandSpinner / 流光 / 呼吸动效；手机端列表一律不绘制指示图标（用户决策：移动端无人关注引擎握手进度，勿把金点移植回手机端）；仅当 `starting` 叠加发送或主进程投递在途（dispatching）时，才按对话进行中展示。
- 状态徽章行内 BrandSpinner 推荐 12–13px（侧栏 13 / 总控台 12），保持 11–18px 红线内；行内需配状态文字时保持 `gap-1` 混排。

### 硬性规则

- 禁止 `lucide Loader2` / `animate-spin` / `animate-pulse` 表达 loading；禁止无动效的纯文字「加载中…」——文字可保留，但必须搭配 BrandSpinner 或 BrandHero。
- 图标按钮的进行中态写法：`{busy ? <BrandSpinner size={n} /> : <原图标 />}`。
- 面板横幅类等待（宽 ≥300px、高 ≥60px）必须用 `BrandHero`，不要塞 15px 以下的 BrandSpinner（三星过小会退化成「三个灰点」，无品牌辨识度）。
- 暂停/停止态用 `<BrandSpinner spinning={false} />` 定格，不要让动画误导「仍在运行」。
- 品牌动画不加 `prefers-reduced-motion` 降级——loading 是运行状态语义而非装饰（历史决策，勿「规范化」回来）。
- **品牌星芒动画族全实例相位同步（强制）**：桌面 `brand.tsx` 与移动 `BrandSpinner.tsx` 的模块级 `animationstart` 监听必须把三星脉冲 `brand-sparkle-pulse` 与星轨公转 `engine-orbit-rotate` 的 `startTime` 一并钉到文档时间轴零点；新增任何品牌星芒动画类必须纳入同一监听，禁止在实例上用 `Date.now()` 等重算 `animation-delay`（重渲染会重定时导致漂移）。
- 同一状态语义全应用必须同一表达（见「会话状态图标统一映射」），禁止一处 BrandSpinner、另一处呼吸灯圆点表达同一个「执行中」。
- 进行态文字禁止把 `background-clip:text` / `-webkit-background-clip: text` 渐变遮罩直接挂到正文：遮罩绘制路径丢 LCD 亚像素抗锯齿，文字发虚。如需流光动效，一律用 `.activity-text` + `data-text` 双层流光（底层 `ink-faint` 实色文字保 LCD 清晰，`::after` 以 `content: attr(data-text)` 复制一层、只让这层高光 ramp 到 `--shimmer-hi` 走遮罩流光——全主题 `--shimmer-hi` 统一为 `var(--ink)` 主墨色拉开对比度，波形统一为 `38%~62%` 紧凑短光束搭配 `44%/56%` 处 `color-mix 60%` 双翼羽化，光斑聚拢在 2~3 字符宽轻盈掠过，杜绝过宽大面积发黑或窄尖峰闪黑带）并搭配 BrandSpinner。进行态文字一律中性墨配色、不用金色。思考深度等静态配置文字严禁挂载流光动效（动效专属于在途进行态）；思考深度各档位（含最大档）双端同构统一采用中性墨色（`text-ink-soft`，与普通档完全一致），不加粗（保持 `font-medium`）、不带金色、无流光动效，界面克制纯净。
- BrandSpinner 内部默认绑定品牌主体色（`var(--accent)`），无需调用方手动传参；仅在定制语义（实色按钮 `color="#fff"`、警告 `text-warn`、错误 `text-err`、定格 `text-ink-faint` 或大占位 `var(--brand-star)`）时显式覆盖；文字与图标混排时，文字保持中性墨色流光，图标保持金色主体色，严禁把 BrandSpinner 与文字打包置于同色深灰容器中。
- **例外（不属于 loading，不受本规范约束）**：静态状态点与状态呼吸灯——仅限纯存在状态（被打断 / 出错 / 已完成 / 未读圆点）、引擎启动中（starting）、等待操作黄问号（`CircleHelp` + `animate-pulse`）、待回答提醒、当前阶段高亮等 `animate-pulse` 状态指示。「执行中」是进行中语义，必须用 BrandSpinner，不适用本例外。

### SVG 动效技术红线（改 brand.tsx 时）

- 渐变必须 `gradientUnits="userSpaceOnUse"`——纯横/竖线段的 objectBoundingBox 为零面积，渐变会失效导致线段不渲染。
- 定位平移必须放外层 `<g transform="translate(…)">`，动画类只挂内层元素——CSS 动画的 transform 会整体覆盖元素自身的 SVG transform 属性，同层会让图形飞回原点。

## 页面过渡动画规范（强制）

所有页面级视图切换（全屏覆盖层弹出/收起、模态弹窗开合）必须有优雅的进/出场动画过渡，禁止硬切（瞬间出现/消失）。

### 基础设施

- **`useOverlayTransition(open, duration?)`** — `src/renderer/src/hooks/useOverlayTransition.ts`：页面过渡状态机 hook。接管「关闭时保持渲染播离场动画」的生命周期，返回 `{ mounted, stage }`（`stage: 'entering' | 'visible' | 'leaving'`）。所有覆盖层/弹窗组件必须使用此 hook 而非直接 `if (!open) return null`。**内部状态翻转必须用 `useLayoutEffect`（勿改回 `useEffect`）**——见下方硬性规则「useLayoutEffect 红线」。
- **`useMenuAnimation(open)`** — `src/renderer/src/hooks/useMenuAnimation.ts`：下拉浮层/悬浮小窗开合状态机，返回 `{ menuOpen, leaving }`（`leaving` 期间挂 `pointer-events-none`）。默认时长 `MENU_SWAP_MS=160ms`（与 pop-in/out CSS 同步）。**同样必须用 `useLayoutEffect`**。
- **CSS 动画类** — `src/renderer/src/styles/index.css`：
  - 全屏覆盖层：`overlay-slide-in` / `overlay-slide-out`（右侧滑入 + 淡入，280ms）
  - 模态弹窗本体：`modal-scale-in` / `modal-scale-out`（中心缩放 + 轻浮，200ms）
  - 模态弹窗遮罩：`overlay-fade-in` / `overlay-fade-out`（纯淡入淡出，200ms）
  - 侧栏分组折叠/展开：`group-collapse` + `.expanded`（CSS grid-template-rows 0fr↔1fr，240ms，`cubic-bezier(0.32,0.72,0,1)`）
  - 主视图淡入：`view-enter`（淡入 + 轻微上浮，220ms）
  - 下拉弹出菜单：`pop-in` / `pop-out`（缩放弹入弹出，160ms，配合 `useMenuAnimation`）
  - RightDock tab 条开合：`tab-in` / `tab-out`（右滑入/滑出，160ms）
  - RightDock 内容面板切换：`panel-in`（右侧滑入 + 淡入，240ms，`cubic-bezier(0.32,0.72,0,1)`）
  - RightDock 展开/收合：`DockReveal`（CSS grid-template-columns 0fr↔1fr，280ms，`cubic-bezier(0.32,0.72,0,1)` + 外层 `justify-end` 轨道右对齐）

### 用法模式

#### 全屏覆盖层（设置页、用量统计等 `absolute inset-0 z-30` 的页面）

```tsx
import { useOverlayTransition } from '../hooks/useOverlayTransition';

const { mounted, stage } = useOverlayTransition(open);
if (!mounted) return null;

return (
  <div className={`absolute inset-0 z-30 … ${stage === 'leaving' ? 'overlay-slide-out' : 'overlay-slide-in'}`}>
    …
  </div>
);
```

#### 模态弹窗（定时任务、归档会话、赛马配置等 `fixed inset-0 z-40` + 居中卡片）

```tsx
import { useOverlayTransition, MODAL_DURATION } from '../hooks/useOverlayTransition';

const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
if (!mounted) return null;

return (
  <div className={`fixed inset-0 z-40 … bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
    <div className={`… rounded-2xl bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}>
      …
    </div>
  </div>
);
```

#### 侧栏分组折叠/展开（Workspaces / Projects / Chats 等分组）

```tsx
import { CollapsibleGroup } from './CollapsibleGroup';

<GroupHeader collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} />
<CollapsibleGroup expanded={!collapsed}>
  {/* 分组内容 */}
</CollapsibleGroup>
```

`CollapsibleGroup` 利用 CSS `grid-template-rows: 0fr↔1fr` 实现高度平滑动画，内容高度任意变化均可自适应。首次渲染 expanded=true 时跳过动画（避免页面加载时全部分组一起滑出）。

#### 主视图切换（NewSessionView / MissionControl / ChatView / RaceView）

主内容区域视图切换（条件渲染 unmount/remount）时，外层 div 加 `view-enter` 类即可获得淡入 + 轻微上浮动画：

```tsx
return <div className="view-enter flex h-full ...">…</div>;
```

#### 下拉弹出菜单（输入框 + 号 / 模型选择 / 思考深度 / 权限选择）

使用 `useMenuAnimation(open)` 管理离场动画生命周期，`pop-in` / `pop-out` CSS 类控制弹入弹出，`overlay-in` / `overlay-out` 控制遮罩淡入淡出：

```tsx
import { useMenuAnimation } from '../hooks/useMenuAnimation';

const [open, setOpen] = useState(false);
const { menuOpen, leaving } = useMenuAnimation(open);

{menuOpen && (
  <>
    <div className={`fixed inset-0 z-10 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={close} />
    <div className={`… ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>…</div>
  </>
)}
```

#### RightDock tab 条与内容面板（右侧辅助面板开合 / 切换）

- **tab 条开合**：`DockTab` 始终挂 `tab-in`（新增 tab 滑入）；关闭走延迟卸载——先把 tab id 记入 `closingTabs` 集合播 `tab-out`（160ms），动画结束后才真正调 `onCloseTab`，两处卸载时机与 CSS 时长同步（RightDock 内 `requestCloseTab` 已封装，新增 tab 关闭必须走它）。
- **内容面板切换**：条件渲染的面板（SideChat / PlanDoc / Browser / Computer / pending）根元素挂 `panel-in`，随挂载播放滑入动画；终端面板用 `hidden` 保活缓冲，可见时挂 `panel-in`（display:none→flex 会重新触发 animation，每次唤起都重播）；WorkspacePanel 内部文件↔变更切换用 `key={tab}` + `panel-in` wrapper 重播。
- **RightDock 下拉**（「全部标签页」列表 / "+" 菜单）：同 `useMenuAnimation` + `pop-in`/`pop-out` 模式。

### 硬性规则

- **禁止硬切**：新增任何全屏覆盖层或模态弹窗时，必须使用 `useOverlayTransition` + 对应 CSS 动画类。直接 `if (!open) return null` 无过渡的写法会被 review 打回。
- **时长同步**：CSS keyframes 时长必须与 hook 的 `OVERLAY_DURATION`（280ms）/ `MODAL_DURATION`（200ms）保持一致。修改任一处时必须同步另一处。
- **离场期 pointer-events**：离场动画期间 CSS 类已自带 `pointer-events: none`（`overlay-slide-out` / `modal-scale-out` / `overlay-fade-out`），不要重复添加。
- **缓动曲线**：全屏滑入用 `cubic-bezier(0.32, 0.72, 0, 1)`（与侧栏滑动同曲线），模态弹入用同一曲线，弹出用 `ease-in`。结构性位移与大面板开合（DockReveal / group-collapse / panel-in / sheet-dock / Segmented 胶囊）一律采用平滑减速贝塞尔曲线（`cubic-bezier(0.32, 0.72, 0, 1)` 或移动端 Decelerate `cubic-bezier(0.22, 1, 0.36, 1)`），严禁使用末端缺乏阻尼刹车的裸 `ease-out` 或线性动画。
- **useLayoutEffect 红线**：`useOverlayTransition` / `useMenuAnimation` 的状态翻转**必须保持 `useLayoutEffect`（勿改回 `useEffect`）**——`useEffect` 在浏览器绘制后才跑，open→false 时派生值（`menuOpen=open||leaving` / `mounted=open||stage==='leaving'`）会先变 false 把浮层**硬切卸载一帧**、effect 再置 leaving 重挂载播离场动画——表现为「闪一下 + 离场动画根本没播」（pop-out/slide-out 每次都是先硬切消失再重挂载）。`useLayoutEffect` 绘制前同步跑、二次渲染合并进同一帧。改回 `useEffect` 会重新引入此 bug（实测踩坑）。
- **动画只用 transform/opacity；will-change 只给离场类**：进场/常驻类（`view-enter` / `panel-in` / `tab-in` / `pop-in` 等）不再挂 `will-change`——它们常在动画结束后继续留在 DOM，常驻 `will-change: transform, opacity` 会让整棵子树停在 GPU 合成层，小号文字纹理化后丢失亚像素抗锯齿、表现为发虚（Windows 低 DPI 尤甚，2026-08-18 清晰度收口）。只有 `*-out` 离场类（动画结束即随 DOM 卸载）保留 will-change 防首帧掉帧。新增动画**只用 transform/opacity 两个 compositor 可处理属性**（不触发 layout/paint），禁止动画 layout 属性（margin/top/width/height 等；侧栏折叠的 `grid-template-rows` 是唯一例外，见下条）。
- **group-collapse 禁 opacity（侧栏分组折叠）**：`.group-collapse` 容器**禁止加 opacity 过渡**——侧栏频繁重渲染（会话状态变更等 store 更新）时 `opacity 0→1` 过渡会被样式重算意外重播、分组内容闪烁；`grid-template-rows: 0fr` + 内层 `overflow: clip` 已足够隐藏折叠内容（**必须 `clip` 不能 `hidden`**：`hidden` 会建立可编程滚动容器，`scrollIntoView` / 焦点追踪会去滚这个 0 高度内层（scrollTop 不可见），外层侧栏列表反而不滚 —— 2026-11-10 总控台点击对话定位失败的根因；`clip` 只裁剪不建滚动容器）。内层 `.group-collapse-inner` 已挂 `contain: layout style` 隔离 grid 过渡的重排范围，勿移除。
- **大小窗串行衔接**：`fixed z-50` 浮层与 `z-30` 覆盖层同屏时，浮层层级更高会叠在覆盖层之上——浮层收起与覆盖层开启动画必须**串行**（先播完浮层收起再开覆盖层，延迟 = 浮层收起动画时长）；悬浮触发的浮层在「覆盖层已打开、或正等串行开覆盖层的窗口期」内不得弹出（守卫在 show 的延迟回调里查覆盖层 open 状态 + 等待定时器，按同类实现`show()`/`openBig()` 的 `bigTimer` 模式）。
- **fixed 定位必须 portal 到 body**：主视图根挂 `view-enter` 动画类；虽然该 class 已不再常驻 will-change（见上条），但动画运行中的 transform 仍会暂时让 fixed 后代相对该元素定位，按视口坐标（getBoundingClientRect）定位的浮层会偏移。主视图内任何 `position: fixed` 浮层（下拉、tooltip 等）一律 `createPortal(…, document.body)`（RightDock 下拉、DotMenu、Sidebar 菜单已接入）。
- **已应用的组件**：SettingsView / UsageView（全屏覆盖层）、ScheduledView / ArchivedView / RaceSetup / RoleTuneDialog（模态弹窗）、Sidebar 四大分组 + WorkspaceGroup / ProjectGroup（折叠展开）、NewSessionView / MissionControl / ChatView / RaceView（主视图淡入）、Composer 全部弹出菜单（pop-in/pop-out）、RightDock tab 条 + 内容面板 + 下拉（tab-in/tab-out/panel-in/pop-in）、用量悬浮小窗（pop-in/pop-out + 大小窗串行）已全部接入。新增同类组件必须遵循。
- **主视图动态列表独立限高与内部滚动防顶出**：主视图（如 `NewSessionView`）整体居中且主视口 `overflow-clip` 时，内部动态衍生列表（Projects/Workspaces 等）严禁无界平铺；必须抽取常量显式封顶（`maxHeight`）并开启内部静默滚动（`overflow-y-auto overscroll-contain scroll-quiet`），确保顶部引擎选择器等核心入口在任何条目数量下均锁定在可见视窗。
- **滑动高亮胶囊几何与宽度同构（导航/分段选择器）**：选项切换的平移高亮胶囊（如 `SettingsView` 侧栏导航、`NewSessionView` 引擎选择、`Segmented` 组件）必须严格基于选中按钮真实 DOM 测量（`left: el.offsetLeft, width: el.offsetWidth`）并保持 `rounded-lg/rounded-md` 圆角；严禁改写为 `left: 0; width: 100%` 直角通栏或添加单边偏移（如 `PILL_PAD_L`），确保未选中 hover 态与选中态的背景尺寸、位置与圆角 100% 同构对齐，切项与悬停期间宽度恒定无跳变。
- **浮层防悬空 scroll 监听与内部滚动穿透隔离**：为防止页面滚动时 fixed 浮层与锚点脱节悬空而在 `window` 上捕获监听 `scroll` 关闭浮层时，回调必须首先判断事件源是否位于浮层内部（`popRef.current?.contains(e.target as Node)`），若在内部必须直接忽略，严禁将浮层自身内容滚动误判为页面滚动而意外收起；同时浮层内可滚动列表必须挂载 `overscroll-contain`，杜绝边缘滑动穿透联动外部页面。
- **下拉浮层二级导航头规范（Header Bar）**：从主菜单深入二级子视图（如子代理模型选择）时，顶部严禁使用普通菜单项或名词（如「主模型」）充当返回按钮（易被误判为页面标题或选项引发层级倒错）；必须采用带返回箭头的二级导航头（`‹` + 当前视图标题，如 `‹ 子代理模型`）并配合整行点击大热区与底部分割线，与主菜单入口文案 100% 同构，消除操作歧义。
- **输入框底栏响应式收纳与平滑动效规范**：控件条挤压收缩时，核心认知资产（模型名与发送按钮）死守到底，严禁无视可用宽度对模型名施加 `max-w-[100px]` 等死板截断限制；左侧低频与模式开关必须按留存优先级（Plan > Permission > Swarm > Race > Goal）单项精确识别逐个收纳进 `+` 菜单，禁止一锅端打包粗暴收起；收纳与展开必须通过 `AnimatedBarItem` 包装实现 200ms 平滑进出场动效（宽/透明度/微缩放协同），并以负 margin 消除 Flex 容器 gap；`AnimatedBarItem` 容器挂载 `overflow-hidden` 与 `scale(transform)` 会裁剪后代浮层并将 `position:fixed` 降级为相对本容器定位，其内部子控件的弹出层（如 `PermissionPicker` 权限菜单、`RaceToggle` 赛马菜单、`ContextRing` 上下文卡片）必须严格通过 `createPortal(..., document.body)` 逃逸至顶层并按触发按钮 rect 执行 fixed 定位，严禁就地 absolute/fixed 渲染导致浮层被裁成 0 高度。
- **文件树与上下文浮层菜单防遮挡与锚定规范（强制）**：无论向上翻转还是向下展开，右键菜单等上下文浮层任何时候都严禁遮挡触发目标所在行（`rect.top` ~ `rect.bottom`）：向下展开时顶部锚定在目标行底边下方（`top = rect.bottom + GAP`），向上翻转时底部锚定在目标行顶边上方（`bottom = vh - rect.top + GAP`），两向均留 $4\text{px}$ 呼吸间隙，目标行完整高亮暴露；下方可用高度不足（$< 430\text{px}$）且上方空间更充裕时必须自动向上翻转（Flip-Up），并结合 `maxHeight` 约束与 `overflow-y-auto overscroll-contain scroll-quiet` 确保不溢出视口。
- **桌面萌宠与伴随气泡进离场与视口边界守卫**：萌宠（PetWindow）与伴随气泡（PetBubbleWindow）全链路严禁瞬间显隐硬切；萌宠出现必配果冻冒泡弹入（`pet-spawn`），离场（恢复主窗、失焦复原、点击萌宠）必须经主进程状态机下发 `pet:leaving` 播完 200ms 潜水钻回动画后再调用 `win.hide()`（支持重入打断自愈）；气泡全量隐藏（超时、鼠标离开、任务切换）必须走 160ms `bubble-out` 柔和渐隐收拢后再隐藏窗口；伴随气泡指示箭头必须按目标中心与气泡视口的绝对几何差动态 clamp 锚定在安全圆角内（`[33, BUBBLE_W-33]`），严禁硬编码固定百分比导致边缘脱节；紧凑独立小窗（如 100×96 萌宠）内部件旋转必须结合透视形变（scaleY+translateY）严格收在物理包围盒内（如拉杆旋转约束在 $\le 10^\circ$ 并伴随透视缩短），严禁大幅甩出窗口透明边界导致光栅化硬切；伴随气泡展示（`showBubble`）必须通过 `showInactive()` 无焦展现，严禁因缺省显式展现调用导致窗口滞留隐藏态或抢占前台焦点；萌宠就绪时必须调用 `bubble.warmup()` 静默预载并结合 `did-finish-load` 补发数据，杜绝首次冷启动延迟与 IPC 丢帧；多任务活跃采集必须覆盖 `isDispatching` 并排除已归档会话。

## 行内混排对齐规范（强制）

单行内混排「图标/刻度/spinner + 不同字号、不同字体（sans/mono）的文字」时（工具行、状态行、卡片头、队列行等），一律按此配方，已全量实测（基线 delta = 0，图标/文本中心差 ≤1px）：

1. 行容器用 `items-baseline`；**非文本项**（图标、刻度条、BrandSpinner、徽章 chip、按钮）一律加 `self-center`。
2. 当行内最高项不是文字（图标按钮 19/20px、或定高行）时，**主文本 span 的行高必须设为行内容高**（如 20px 行用 `leading-[20px]`，GoalBar 用 `leading-[19px]`）让文本盒填满行——否则 baseline 文本组顶格打包、图标却居中，二者错位（竖线与 Ran 错位、loading 与 Exploring 错位都是这个病）。
3. 文本天然是最高项的行（`text-ui` 13/20、卡片标题行）直接 `items-baseline` 即可，无需改行高。
4. **禁止用 `leading-none` 修混字号对齐**——em 盒居中 ≠ 基线对齐，sans/mono ascent 比例不同，实测反而更糟（-1.5px → -1.75px）。
5. svg 直子的图标按钮一律 `flex items-center justify-center`（inline 按钮里 svg 按基线排版会偏高 ~2px）。
6. 输入框胶囊（`.oc-file-chip`）：外对齐 `vertical-align: text-top`（不能用 baseline——首 flex 项有无基线三种胶囊各不相同）；内部小字（`</>`、行号）`line-height: 1`。
7. 聊天正文行内代码胶囊（`.md-body :not(pre) > code`）：居中校准 = `inline-block + line-height:1` 收行盒 + 上下对称 padding（0.3em；旧版上薄下厚 0.2em/0.4em 实测过度补偿，墨迹心偏高 ~1–1.2px）+ `vertical-align: 0.10em` 上抬至 CJK/拉丁视心中点（0.2em 时 CJK 偏高 1.9px、拉丁偏高 0.6~0.9px；0.10em 后 CJK 收敛 ≈0、拉丁偏低 ≤1.3px——CJK 为用户主感知路径，优先收敛）+ 回退栈插 DengXian（等线墨迹心天然低 ~0.5px，拉丁/CJK 同收敛 ±0.5px 内；非 Windows 无等线落回 monospace 原行为）。**禁止加 `overflow:hidden`/`text-overflow`**——overflow 非 visible 的 inline-block 基线退化为盒底边，胶囊整体飞天 ~11px；超长胶囊用 `max-width:100%` 盒内换行兜底。完整实测推理见 index.css 该规则上方注释。
8. BrandSpinner 全实例相位已由 `animationstart` 监听把 `startTime` 钉零全局同步——不要在实例上用 `Date.now()` 之类重算 `animation-delay`（重渲染会重定时导致漂移）。
9. **行内胶囊与正文语种混排的纵向对齐（强制）**：胶囊（`.md-body code` / `.file-chip` / `.oc-file-chip` / 任何新增行内胶囊）插入正文中与 CJK/拉丁文字混排时，胶囊墨迹质心相对邻居文字的纵向偏差收敛到 ±1px 内是**设计契约**——任何「魔法贴里文字偏高/偏低」的反馈都属本契约被打破，需以「按语种微调 vertical-align / transform」收口而非修邻居文字：① 行内代码胶囊 `.md-body code` 走 `rehypeCodeContext` 注入 `code-latin-ctx` 区分上下文 = CJK 邻居保持 `vertical-align: 0.10em`，**纯拉丁上下文降至 0.06em**（实测 0.10em 英文偏差 −1.2px、0.06em 收敛 −0.2px——详见 index.css ⑤ 号注释与 2026-08-13 复测）；② FileChip（AI 正文可点文件 chip，`align-baseline` 锚定 = 图标 border box 底边）：15px/1.7 真实正文实测锚定几何居中（混合字形 ≈+0.1px、纯小写路径串 −0.03px），但人眼对「纯小写拉丁串 x-height 带 vs CJK 中间带」仍有亚像素级偏高感知（用户实拍裁决「还要再低一点」）——最终定案 **`.file-chip` 基础下移 1px + `.md-body button.code-latin-ctx` 同值 1px 覆盖**（latin 场景**勿叠加成 2px**：latin 只需补拉丁视心天然低 ~1px 的差额，实测 −0.21px 收敛）；实现用 `position: relative; top: 1px` 而非 translateY——2026-08-20 文字模糊排查定案：1px 整数档二者视觉位移相同，但常驻 transform 会让胶囊进合成层、文字丢 LCD 亚像素抗锯齿变灰阶 AA 发虚，relative 不产合成层保 ClearType；**dpr=1 下无稳定 0.5px 中间档**（transform 0.5px 被光栅化吸附成整 1px、relative top 0.5px 按各行 y 坐标小数部分随机吸附 0/1px 行级混沌）——0/1px 二选一，0px 已被实拍判偏高，取 1px（纯小写路径质心 +0.93~0.99 贴契约上限、混合字形 +0.49~+1.10）；此前曾因 13px 孤立测试页失真误判「偏高 −0.8/−1.9px」加过「基础 1px + latin 2px + 组件内文字 span translate-y-px」共三层下移，真实环境叠加偏低 +2.1px（用户实拍「明显偏低」），已撤除——组件内文字 span **禁止 translate-y-px**（同属 13px 失真校正）；③ `.oc-file-chip`（输入框 + 用户气泡共用，`text-top` 盒几何对齐）实测无明显语种偏差，**不要画蛇添足加 transform 上移补偿**——曾误判偏下加 `translateY(-2px)` 导致真实输入框里偏高，已回滚；其**内部**小字（`</>` 图标 / 行数徽标）则是另一回事——10px Consolas 字形墨迹心天然高于 12.5px 纯小写文件名（app-ui/main.ts）~1.2~1.9px（2026-08-14 用户实拍「app-ui 偏低」复测确认，em 盒同心 ≠ 墨迹同心），已统一下移 1px（relative top，同上不产合成层）向文件名收敛（两两差 ≤0.9px，整簇相对盒心仅低 ~0.6px）——该 1px 是内部重平衡、不碰外部 text-top 对齐，勿回退；实测基建 `scripts/oc-chip-probe.cjs` + `oc-chip-test.html`（双墨迹检测：浅色文字 + accent 金徽标分通道识别）；④ 新增行内胶囊**必须在真实环境实测**（墨迹质心差 ≤1px）才能认为对齐合格：真实编译产物 CSS（`npm run build` 后 `out/renderer/assets/*.css`）+ 完整复刻组件真实 DOM/类名 + 真实字号上下文（`.md-body` = 15px/1.7，`text-ui` = 13px/20px）——**孤立手写测试页两次失真**（13px 页面测 oc-file-chip 误判偏下、测 FileChip 误判偏高，方向均与真实环境相反），实测基建 `scripts/chip15-probe.cjs` + `chip15-test.html`（Electron 离屏截屏按 probe rect 分离墨迹算质心，ToolLine 另有 `scripts/_align-probe.cjs`）；⑤ 改动任何胶囊对齐值前先看 `index.css` 注释链（已含实测推导），不要凭直觉调 padding/margin；⑥ 工具明细行与活动窗行（`ToolLine` / `ToolRow` / `CompactRow` / `ThinkRow`，统一定高 20px）：行容器统一用 **`items-center gap-2`**，文本 span 挂 **`leading-none`**（em 盒与 20px 容器同心）；左侧刻度条高度统一为 **`h-[9px] w-[3px]`**（精准匹配 12px 字体大写 Cap-height ~8.5px，严禁 11px/12px 过高导致顶端耸出悬空），在 14px `<RowIconSlot>` 中依靠自然居中，**严禁添加 `translate-y` 手动补丁**；整行刻度条中心、动词中心与命令行 mono 文本中心在 $y=10.0\text{px}$ 一线贯穿（垂直中心残差 $0.00\text{px}$，彻底根除竖条浮空错位感）。总控台定时任务行（CronRow，MissionControl.tsx）同法实测收口：行 `items-baseline` + 全部文本 `leading-[19px]`（行内容高 = 19px 图标按钮）+ cron chip / 按钮组 `self-center`；chip 挂 `relative top-px` 补齐 self-center 盒中心与 baseline 文本墨迹低 ~1px 差额；一次性任务（`task.onceAt != null`）自然语言标签用 `font-sans` 避免 monospace 中文字形回退上浮失真（修复后一次性/普通/多 cron 残差均在 ±0.59px 内）；mono 的 `*` 字形天然上浮 2.7px（相对 eta 文字质心），拆成 `inline-block translate-y-[1.5px]` 后与同行数字质心残差 0.1px；定时任务行终止/暂停与会话卡片统一收归 OctagonX 八角停标，上下左右严格对称天然居中（旧版 Power 图标已弃用；Search/Play/OctagonX 图标在 baseline 配方下本就 ≤0.31px，不要套 ToolLine 的图标统一下移）；实测脚本 `scripts/_cron-align.cjs` + `_cron-once-probe.cjs`。
10. 上文 6/7/9 条背后的共性原则——**box 几何 / baseline / vertical-align 数值三种对齐方式会因中英文墨迹视心高度不同产生不同方向的偏差**：盒几何对齐（text-top）对齐到 em 盒顶，与语种无关；baseline 锚定胶囊位置固定、视觉偏差全由邻居文字视心差异承担（胶囊内 mono 文字自身视心低 + 基线衰退会偏移）；vertical-align 数值（N em）相对基线抬高 N em 同样受基线位置影响。**选哪种对齐 + 需不需要数学校准 = 取决于胶囊是否与外语种混排**——纯中文环境三类等价；中英混排必须按第 9 条实测校准。
11. **单行左侧图标/刻度与展开时间线中心对齐（强制）**：工具行（`ToolLine` / `ToolRow`）、思考行（`ThinkingBlock` / `ThinkRow`）、摘要行（`ToolSummary`）左侧一律使用 14px 定宽定高居中插槽 `<RowIconSlot>`，使 13px 图标、12px/14px spinner 与 3px 竖刻度在同一垂线上绝对中心对齐（残差 0.0px）；其下级展开手风琴容器的左边框统一为 `border-l-2` + `ml-[6px] pl-3.5`，使 2px 边框中心（x=7px）与上方 14px 插槽中心线（x=7px）精确贯通。**卡内分段块（任务书 / 结果摘要等）的 markdown 左缘强调条同用该口径**，且段在**已自带 padding 的容器**内必须走 `bare` 档（段不再自带 `px-3`），否则比同卡过程流多缩进一格、三轴（卡头图标 / 强调条 / 过程流行图标）对不齐。**强调条只包正文本体**：段标签留在 0px 左缘、只有正文进 `ml-[6px] border-l-2 …`，使竖条与上方图标轴贯通；**段内正文一律直接全文渲染**，严禁再加段级「展开长正文 / 收起正文」折叠钮（2026-11-28 双端整体移除 —— 进子代理就是来读正文，高度交端内 `max-h-60` 内滚，过程折叠只留 `Worked for`），也严禁把外层正文壳套进强调条（会把段标签挤离 0px 左缘）。**严禁「分隔线 + 底缘扫描线」同位叠线**：卡头挂 `card-sweep` 时，其正下方紧邻的行（在途进度行等）不得再挂 `border-t`，分段改由底衬色承担；同理「容器已有 `border-t`」时其内嵌段不得再叠一条。
12. **编辑卡片行数统计与 DiffStat 双列网格规范**：文件编辑卡片（`EditCard`）与输入框上方变更卡（`ChangesBar`）共享 `DiffStat` 双列网格（`gridTemplateColumns: ${colCh.addsCh}ch ${colCh.delsCh}ch`，保底 `4ch 4ch` + `gap-x-2` 8px 恒定间距）；严禁倒退为平铺的 `min-w-[3ch]` 伪对齐（会产生单数字 13.2px 幽灵空格及三位数挤推错位）；`EditCard` 不渲染任何独立展开折叠箭头/按钮 —— 这类卡默认即支持展开折叠，整卡（卡头行）就是开关（有明细时点击卡面任意位置展开/折叠卡内 diff，无明细但可定位时回退跳变更面板；右侧在变更面板中打开的独立冗余按钮与 32px 动作槽位已按用户裁决移除）；卡面采用纯净整卡交互与 `px-3` 对称内边距；单边增删时缺失列采用 `invisible` 占位保列位不塌缩；减号一律使用数学真减号 `−`（U+2212）；双端增删两列均依靠 items-baseline 与 leading-none 锁定同一自然文本基线，严禁在加减列挂载 relative top-px 等多余偏移打破物理字形基线。
13. **句子内按键胶囊与文字混排规范（`<kbd>`）**：在自然语言句子中混排 `<kbd>` 按键小胶囊时，胶囊必须使用定高 `inline-flex h-4 items-center justify-center leading-none px-1.5`（严格定高 16px，严禁依赖字体默认 line-height 导致 21px 盒体外凸下垂）+ `relative -top-px`（补偿汉字字形墨迹天然偏上的视心差额，使字母基线与汉字基线、质心绝对横向贯通），提示文本严格按分段 i18n key（如 `pressKey`/`toStartOr`）拼接，杜绝硬编码。
14. **桌面侧栏状态指示与操作槽位 17px 定宽贯通及二段确认规范（强制）**：侧栏会话行（`SessionRow`）右侧状态指示器（`RowIndicator`）为所有状态图标与圆点（未读金点 `bg-accent`、被打断琥珀点 `bg-warn`、BrandSpinner loading、CircleHelp 问号、CircleAlert 叹号等）统一采用 `w-[17px] h-[17px] flex items-center justify-center` 定宽居中插槽，与悬浮归档按钮（13px 图标 + `p-0.5` 2px 内边距 = 17px）中线绝对重合（距行右内边缘恒定 8.5px，残差 0.0px），彻底消除未读金点裸放贴右（4.0px）导致的 4.5px 横向锯齿参差；悬浮归档与取消置顶按钮显式声明 `h-[17px] w-[17px]`，归档二段确认按钮显示类名严格采用条件分支 `${confirming ? 'flex' : 'hidden group-hover:flex'}` 消除 Tailwind 静态 `hidden` 与 `flex` 同级权重覆盖冲突，并在确认态互斥隐藏 `RowIndicator`；空闲已读相对时间保持自然文本排版。
15. **检索弹窗同轴对齐、同心圆角与右上角 X 关闭规范（强制）**：全局检索弹窗（`GlobalSearchDialog`）宽度必须与下方会话输入框（Composer）及正文列严格保持同宽同轴（`w-[768px] max-w-[calc(100vw-32px)]`），杜绝因定宽过窄导致居中视线错位与长文本截断；输入框右侧**严禁再提供一键清空控件**（无论裸 X 还是圆圈叉 `CircleX`）——检索词清空一律由用户自行全选删除，关闭控件必须且只能是右上角清晰直观的 `X` 图标按钮（`Tip`「退出 (Esc)」），严禁改回 `<kbd>Esc</kbd>` 键帽文字形态，也严禁在输入框内挂第二个 X 造成清空/关闭视觉隐喻冲突与误触；弹窗打开期间 Escape 由 `DialogFrame` 在 document 捕获阶段统一接管为**直接关闭**（严禁保留「先清空再关闭」的渐进退出链路，该分支在捕获阶段永不可达、属死代码）；搜索高亮项严禁使用边缘描边（`ring-*`）与左侧竖向黄条（消除多余视觉干扰），一律采用温润的 `bg-bg-hover` 纯背景色指示；外层遮罩必须支持点击外部（`closeOnBackdrop: true`）自然关闭退出；主进程全文搜索必须基于文件修改时间戳（`mtimeMs`）建立 `searchIndexCache` 纯内存纯文本索引，严禁每次打字同步读盘与 JSON.parse 阻塞主线程事件循环；空状态标题行必须与下方卡片保持相同内边距（桌面 `px-3.5` / 移动 `px-3`）及相同图标定宽插槽与间距（`gap-2.5`），使图标垂线与标题首字绝对贯通，严禁右侧堆叠冗余说明小字；列表项右侧元信息（项目名胶囊、相对时间、操作指示）必须解耦独立于左侧弹性容器，相对时间严格定宽右对齐（桌面 `w-[62px]` / 移动 `w-[58px]` + `text-right tabular-nums`），回车图标定宽居中，杜绝因字符长短导致项目名锯齿漂移与列错位；列表项一律使用现代饱满大圆角 `rounded-2xl`，内部命中条目升阶为 `rounded-xl`，保持 `外框 24px → 卡片 16px → 条目 12px` 递进同心圆角韵律。
16. **完成态工具摘要（`ToolSummary`）全文字号统一与状态词契约（强制）**：完成态工具折叠摘要行（`Explored N files · M searches` / `Ran N commands`）中，紧随其后的失败统计文本（`N failed`）与前置摘要文本构成连续单行阅读短语，必须统一继承整行标准字号（桌面端 `text-ui` 13px / 移动端 `text-[13px]`），严禁在此类无底衬裸文字混排中降级为 11.5px/10.5px 等小号角标字号导致整行字号断层与基线塌陷；失败警示级别完全由红色（`text-err` / `var(--err)`）承担，杜绝过度弱化。
17. **待办清单图标定宽插槽与文字左侧绝对贯通对齐（强制）**：双端待办清单卡片（`TodoCard`，移动端与桌面端同构）条目行状态图标一律使用 14px 定宽定高居中插槽 `<RowIconSlot>`（`h-3.5 w-3.5` + `items-center justify-center self-center`），严禁将图标裸放于 flex 容器中；待处理空心圆（`CircleIcon` / `Circle`）尺寸收敛为 13px，与已完成状态 `CircleCheck` 外圆同构（相同的圆心与 10px 半径）；确保已完成、进行中与待处理三类条目的图标中心线（$x=7.00\text{px}$）与右侧文字起始位置（$x=22.00\text{px}$，`gap-2` 8px 恒定间距）绝对贯通对齐，根除待办圆圈缺少 2px 物理宽度导致的文字左侧内缩参差。
18. **嵌套矢量图（SVG）flex 容器与普通文本混排防基线塌陷规范（强制）**：当行内容器首项为包含 `<svg>` 图标的嵌套 flex 容器（如总控台 `SessionCard` 的 `FileDiff` 11px 图标 + 文件数），而后续项为普通 inline 纯文本（如 `+N / −N`）时，**外层容器必须使用 `items-center` 垂直居中对齐，严禁滥用 `items-baseline`**（Flexbox 规范下嵌套无基线 SVG 的 flex 容器基线定格于底边，与后方文字基线强行对齐会导致文字下沉整整 2.00px 出现严重视觉台阶，整行行高亦被虚高撑大）；仅当行内所有文本项均具备有效字体基线且非文本项严格挂载 `self-center` 时方可使用 `items-baseline`。
19. **桌面账号配额卡片数据列定宽成列与全行基线贯通规范（强制）**：桌面用量统计/配额卡片（如 `OmpAccountsGrid`）展示时间窗、剩余百分比与重置倒计时多行并列时，严禁使用未定宽内联容器加 `justify-between` 粗暴推向右侧（会导致因百分比与倒计时字符数动态浮动产生明显的水平锯齿错位，且行内字号字重不同破坏垂直基线）；剩余百分比必须定宽右对齐并开启等宽数字（`w-[34px] shrink-0 text-right font-mono font-semibold tabular-nums`），倒计时定宽右对齐（`w-[48px] shrink-0 text-right text-[10px] tabular-nums`），并以账号级 `hasCd` 保位防止无倒计时行百分比右跳；容器与文本统一采用 `items-baseline`，时间窗图标挂载 `self-center`，实现全行文本基线水平绝对贯通（残差 $\le 0.5\text{px}$）。

## 契约

3. **操作按钮**：取消/辅助类使用无边框浅色底钮（`bg-bg-panel text-ink`），强调类使用实色危险/品牌大钮，按压统一 `active:scale-[0.98]`。

6. **操作菜单图标对称与纯净单行**：移动端 Popover 菜单项（如会话操作弹窗）严禁裸放 emoji 与文本混排，必须使用定宽居中图标插槽（`w-5 flex items-center justify-center`）配合对称内边距与间距（`px-2.5` + `gap-2.5`），确保图标距边框与距文本左右对称等距且文本起始列严格左对齐；禁止在右侧堆叠次级小字或冗余箭头，保持单行纯左对齐，防止窄屏下主文本被挤压折行。

7. **消息流与输入框呼吸间距**：移动端会话流底部（`session-scroll`）与输入框外层容器保持 12px 标准呼吸留白（`pb-3` + `pt-1`），消除输出过程与回合统计栏贴紧输入卡片的局促感，兼顾视觉舒展与小屏空间利用。

9. **极简轻量通透滚动条（强制）**：桌面端与移动端统一采用 4px 极细纯视觉位置指示尺寸与低不透明度半透明滑块（`color-mix(in srgb, var(--ink) 12%~14%, transparent)`）+ 胶囊全圆角（`border-radius: 9999px`）；严禁在需自绘样式的容器上挂载 `scrollbar-width: thin` 或 `scrollbar-color`（Chromium/Blink 在 Windows 等平台会因此抑制 `::-webkit-scrollbar` 并退化为 12~17px 原生粗边、直角矩形与带箭头小三角控件，导致自绘圆角全盘失效），必须坚决采用 WebKit 伪元素自绘闭环并显式隐藏上下箭头按钮（`::-webkit-scrollbar-button { display: none; width: 0; height: 0; }`），彻底消除系统原生粗实线对界面的视觉分割与压迫感。

10. **折叠列表展开箭头与项手柄同轴对齐**：移动端折叠/展开行条卡（如等待发送队列）头部展开箭头（ChevronRight）与列表项首位手柄/图标（GripVertical）必须使用统一尺寸的定宽居中插槽（`h-5 w-5 flex items-center justify-center`）并保持同款间距（`gap-1.5`），严禁头部裸放小图标而列表项带 button 内边距导致纵向中心轴横向错位。

12. **多语言均衡排版与状态栏/启动屏消线**：移动端分段 Tab 栏等分宽度时，英文标签须采用字符长度均衡的精炼词汇（如 Sessions / Approvals / Crons / Usage，4 Tab 黄金等分）；PWA manifest 与 index.html 预载脚本须在首帧前将 theme-color 与 html 背景同步染为当前主题色，彻底消除 Android Chromium 状态栏 1dp 对比 Hairline；部分 Android 系统（如小米澎湃 OS/MIUI）在浅色状态栏下由 SystemUI 强制绘制 2~3px 灰色对比度分割线（`statusBarContrastEnforced` 机制，采样均匀 `#e6e6e6`），虽两侧均为纯白但该线由系统在 WebView 外层绘制、Web 端无权关闭，严禁盲目篡改 theme-color 或在页面顶端追加负边距试图修线导致更大色带割裂。

43. **圆角同心与药丸（rounded-full）准入契约（强制）**：嵌套容器内外圆角必须满足几何同心 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$（外层 `rounded-2xl` 必配内层 `rounded-xl`，外层 `rounded-xl` 必配内层 `rounded-lg`）；三级尺度阶梯：大容器/底槽 `rounded-2xl`、交互项/分段选项/过滤标签 `rounded-xl`、微角标 `rounded-md`；`rounded-full` 仅限 1:1 正圆（图标圆钮/状态点）与独立悬浮岛（如 FAB 坞），严禁在 `flex-wrap` 折行容器、`grid` 网格或矩形底槽选项卡内使用，多选/分段一律使用 `rounded-xl` 软圆角矩形并优先复用 `Segmented` 组件；`Segmented` 嵌套圆角严格几何平行：sm 档外层 `rounded-xl p-0.5`（12px 外角、2px 边距）内层滑块与按钮严格锁定 `rounded-[10px]`（$12 - 2 = 10\text{px}$，严禁误配 8px `rounded-lg` 导致滑块偏方与拐角留白断层），md 档外层 `rounded-2xl p-1` 内层锁定 `rounded-xl`（$16 - 4 = 12\text{px}$）。

48. **双端 Markdown 技术排版与版面灰度平衡规范（强制）**：移动端正文行高恒定 1.78 + 93% 中性墨色，次级嵌套列表缩进紧凑收紧至 1.15em 防窄屏技术长句碎折行；桌面端段间距 0.7em（~10.5px）+ li 项间距 0.45em，表格去除封闭竖网格，仅保留极淡行横线 + 桌面端专属 tr:hover td 鼠标悬停行追踪防宽屏多列串行；双端字体栈统一首项为系统 `"Noto Sans CJK SC"`（Linux 走 Fontconfig `hintslight` 纵向像素网格对齐，1x 屏汉字横画收敛为单像素实线），次项为本地打包的 `"Noto Sans SC"` WOFF2 分片（未装该系统字体的 Windows / macOS 无缝回退，两字体实测行高与字宽零偏移），并全局灰阶抗锯齿（antialiased）彻底消除 Windows ClearType 在暗色模式与半透明合成层上的红蓝伪彩毛刺与阶梯折角；禁止在正文使用产合成层的常驻 transform。

51. **卡片进行态动效去边缘重叠与品牌星芒脉冲规范（强制）**：小卡片（如 `EditCard`）执行态严禁在外层已具边框时在内层边缘叠加相同色系 1px 扫描线（如 `card-sweep`），防止线条同位重影与圆角生硬切割；统一采用轻柔微金描边（`border-accent/25`）+ 柔焦底衬光晕（`shadow-[0_2px_12px_rgba(212,168,83,0.06)]`），进行态指示由 12px `BrandSpinner` 搭配中性墨流光（`.activity-text`）行内承载。

58. **双端输入框底栏首位等距与控制流去文字纯图标契约（强制）**：会话输入框底栏首位引擎图标与次位加号按钮的物理间距必须严格以引擎距输入框左内边缘间距为基准保持绝对等宽（桌面端 $12\text{px}$ `px-3 + ml-1.5` / 移动端 $8\text{px}$ `px-2 + ml-1`）；模式修饰开关（如 PlanToggle）在未激活与激活态下均保持纯图标呈现（严禁开合时冒出文字标签），彻底根除开合时的尺寸突变与推挤邻居按钮抖动；权限选择器在模式切换期间保持恒定常驻（严禁按 `isPlan` 生硬隐藏造成布局跳动 Layout Shift）；右侧多功能控制组（思考深度、上下文环、语音、发送按钮）必须由同一级 flex 容器统一持有相同的 gap 间距（$6\text{px}$），消除子容器嵌套导致的间隙失衡。

59. **多层嵌套弹层系统返回键自包含入栈与独立栈帧契约（强制）**：任何具备独立全屏或遮罩层级的二级/子级弹层（如目录浏览器 `FolderBrowser`、日期时间选择器、灯箱、确认框），必须在**组件内部自包含声明 `useBackIntercept(open, onClose)`** 挂载独立返回键栈帧，严禁依赖外层父组件拼凑拦截逻辑；父级弹层**严禁使用单 entry 复合判断**（如 `if (childOpen) setChildOpen(false); else onClose();`，这会导致关闭子级时父级唯一 history 栈帧被提前消费，二次返回直接击穿退出整个应用）；父子弹层各自持有独立生命周期 entry，返回键严格遵循先进后出（LIFO）逐级回退。

64. **双端代码块折叠阈值与剩余行数对账契约（强制）**：AI 回答围栏代码块折叠（`MdCodeBlock.MdPre`）必须以用户配置的行数阈值（`codeCollapseThreshold`，默认 20）作为展示基线：折叠态必须完整展示阈值内的前 $N$ 行代码、第 $N+1$ 行零露头，**高度公式唯一真源 = `@shared/mdFence` 的 `codeCollapseMaxHeight(threshold)` → `calc(N × 1lh + 13px)`**（双端共用同一实现，严禁任一端内联第二份公式）。`1lh` 由浏览器按 **pre 自身行盒**解析（桌面 pre 不带 font-size、继承 `.md-body` → 15 × 1.7 = 25.5px；手机 `.md-body pre` 自带 `font-size: 12px` → 12 × 1.78 ≈ 21.36px，**不是**外层 `.md-body` 的 14.5px）；常量 `CODE_COLLAPSE_EXTRA_PX = 13` 为双端探针实测窗口的交集中心（桌面 C∈[9,17] / 手机 C∈[11,15]，`scripts/_code-fold-probe.cjs` / `scripts/_code-fold-probe-mobile.cjs` 可复跑，改 C 前必须重跑双端）。**严禁**写死 px 行高公式（旧 `threshold × 1.55 × 12.5 + 10` 把行盒当成 code 自身行高，实测阈值 20 时桌面只露 15~16 整行、手机 17 整行，按钮却按 20 行报「剩余 2 行」而实际藏了 5~7 行，2026-10-01 用户报障）；**严禁结构切片**（折叠态 DOM 必须保留全部行、仅靠 `maxHeight + overflowY:hidden` 裁剪 —— 切片会让 Ctrl+A / 框选只能拿到前 N 行，实测旧实现 23 行可选 → 切片后仅 20 行，2026-10-01 对抗评审 M2）。底部展开按钮文案必须精准对账超出阈值的真实剩余行数（`lines.length - threshold`）；复制按钮取 `pre.textContent`（DOM 全量保留 ⇒ 即全文，diff 路径同样成立），严禁从可见文本取值。

65. **双端 Markdown 表格容器防溢出与单元格元素列宽契约（强制）**：所有 Markdown 表格（`.md-body table`）必须声明 `display: block; width: max-content; max-width: 100%; overflow-x: auto;`，严格死守父级包含块（桌面 `max-w-3xl` / 移动全宽）边界，小表格紧凑自适应、超宽表格内部平滑横向滚动，严禁无界撑破外层布局；表格内可交互胶囊（如 `.file-chip`）必须声明独立最大宽度约束（桌面定标 `max-width: 18rem`、移动端窄屏收敛为 `max-width: 20ch` 字符级封顶，由 `mdTableFileChipGuard.test.ts` 双端静态守卫），严禁依靠 `max-w-full` 在 auto-layout 表格计算中凭单行长路径独占列宽挤压邻列导致正文列折行上千行或移出视口；表头单元格一律声明 `white-space: nowrap` 搭配轻量背景衬托，杜绝表头汉字被挤碎为单字竖排。

68. **双端 Mermaid 语法容错自愈与沙盒校验契约（强制）**：双端 Markdown 中的 Mermaid 图表渲染（`MdMermaid`，流程图 / 甘特图等）必须接入 `mermaidRepair` 统一容错管线，坚持「原始源码优先」原则（原图合法绝不篡改）；初次 `mermaid.parse` 失败后由管线按序生成修复候选（方括号节点文本安全补引号并放行嵌套中括号与特殊形状、带空格/冒号/括号的 `subgraph` 标题分配安全显式 ID 并同步改写后续边引用、`gantt` 甘特图的任务名与 `:日期, 时长` 分行合并 + 全角逗号 / `dateFormat` 空格归一（仅 `gantt` 图生效、其它图恒等）、规则叠加）；所有修复候选必须在沙盒中再次经 `mermaid.parse` 校验通过方可送入渲染引擎，严禁向 `mermaid.render` 灌入未经校验的源码；全量候选校验失败后安全回退展示 `<pre><code>` 源码并保留一键复制，严禁在渲染组件内部散落硬编码正则临时补丁。

81. **双端工具与任务卡片失败态去红框与中性边框收敛契约（强制）**：文件编辑卡（`EditCard`）、子代理任务卡（`TaskCard`）与工作流卡（`WorkflowCard`）等卡片容器在终态失败时（`status === 'failed'`）外层一律使用中性纤细边框（`border-line`），严禁使用带色的红色边框（`border-err` / `border-err/30`）造成刺眼视觉重心与版面割裂；失败语义完全由右侧显式标红的 `Failed` 状态文字（`text-err`）承担，卡片外框双端恒定保持纯净克制。

102. **桌面端模型选择器统一与单体算力卡归口契约（强制）**：全引擎（codex / omp / claude / kimi / dsh / opencode）必须统一复用 `ModelPicker` 复合算力仪表盘，严禁针对单个引擎另起专属选择器组件造成架构与交互割裂；多 Provider 分组、悬浮能力详情卡、快捷键循环切模型（`Ctrl+M`）与思考深度星尘能量轨必须在统一组件内就地内嵌收口；主输入框与 Sidechat 严禁添加引擎特定选择器条件分支。**触发胶囊只承载「模型名 ｜ 思考深度」，严禁再挂子代理等二级配置的数量角标**（`👥N` 已移除）：底栏是最宽度敏感位，二级明细一律留在下拉仪表盘内部（子代理数量仍由菜单内「子代理模型 (N/M)」行如实呈现，入口与门禁不变）。**二级模型列表（models）与多 Provider 视觉规范（强制）**：进入二级模型列表视图时必须采用固顶吸顶导航栏（返回按钮与搜索框 `shrink-0` 锁定顶部，严禁塞入滚动容器内随内容滚出视口导致失联）；浮层宽度扩展为 `w-[320px]` 舒展排版；列表容器与各模型项严格满足契约 259 同心圆角几何（`rounded-xl px-2.5 py-1.5`，严禁通栏贴边直角削平外框圆角）；当前选中模型必须采用淡金底衬（`bg-accent-soft text-accent font-medium`）并在右侧显式展示 Accent 勾号标记（`<Check size={13} strokeWidth={2.5} />`）对齐手机端体验；多 Provider（opencode / omp）分组之间必须具备轻柔分割微细线（非首组 `pt-2 mt-1.5 border-t border-line/30`），组头左右呈现 Provider 友好名与模型计数；**彻底移除 opencode 列表底部「连接更多 provider」终端引导小字**，保持列表纯净整洁。**双端单一真源（2026-10-27 收口）**：该列表的渲染已下沉 `src/shared-ui/components/ModelList.tsx`，短名 / provider 分组键与友好名 / 分组归并 / 搜索匹配与 `> 8` 阈值 / 当前值兜底 / 隐藏黑名单过滤收口到 `@shared/modelCatalog`；双端所有模型选择面（引擎设置默认模型、子代理、赛马角色、定时任务、视觉白名单、模型展示管理）必须复用同一实现，端内只保留数据源适配与弹层容器，严禁再自写 `modelDisplayLabel`、分组归并、当前值 unshift 或「引擎 → 黑名单字段」判断（契约 455）。模型目录的 wire 形态只允许加法字段（`provider` / `providerLabel` / `providerNames`）：`label` 语义恒为预拼长名以兼容旧 PWA bundle，短名一律由消费侧 `stripProviderPrefix` 派生。

110. **双端代码编辑卡片真实数据呈现、去伪 M 与 Hunk 折叠契约（强制）**：文件编辑卡片（`EditCard`）展现的行数与状态必须忠实反映事实；主进程适配层（omp / kimi / claude）在持有 `diff.oldText/newText` 但缺失行数时统一通过 `editCounts` 计算 `additions/deletions` 补齐；状态字母仅在引擎显式上报 `changeKind` 时展示（`add → A` / `modify → M` / `delete → D`），未上报时必须以 `invisible` 占位保三槽列位对齐，严禁使用兜底 'M' 伪造修改事实；卡内展开 diff 统一采用与变更面板同构的 LCS 行级 diff + hunk 折叠（`diffRows.ts`），未改动行折叠为「N 行未改动」，严禁无折叠全文平铺。变更性质字母必须作为行尾统计簇的首列（`DiffStat` 的 `letterSlot`，`1ch` 网格轨道）与 `+N/−N` 同网格右对齐，未上报时同列 `invisible` 占位；严禁把字母渲染成文件名的兄弟节点（位置随文件名长度漂移），统计簇缺席时也不得单独展示字母。

111. **双端现代几何层级与输入框同心贯穿对齐契约（强制）**：宏观内容容器（输入框外框、会话卡片、模态大窗）统一规范为 20px~24px 饱满大超椭圆，悬浮交互与辅助状态控件严格收敛为 rounded-full 纯药丸胶囊，彻底消除 8px/12px 小方块中间态；输入卡片内嵌右下角正圆动作按钮与外角圆心必须严格同心（R_outer - R_btn = Padding，桌面端 pr-2 pb-2 恒定 8px 环带）；桌面端输入框外框采用 `rounded-modal`（$R = 24\text{px}$）时，去掉圆角过渡段后的上部水平直线视觉切点恒为 $[cardLeft + 16\text{px},\; cardRight - 16\text{px}]$（在 $x = 16\text{px}$ 处圆弧距顶边平直落差仅 $1.3\text{px}$，视觉上已完全落平进入平直段）；输入框内部文本/placeholder 左右边界（`px-4` = $16\text{px}$）及底栏首位引擎图标左缘（`pl-[9px]` + 按钮内留白 $7\text{px}$ = $16\text{px}$）必须严格与视觉切点对齐在 $X = 16\text{px}$（移动端 $X = 16.25\text{px}$，残差 0px），且主对话内容区（`ChatView`）、吸顶提问胶囊（`QuestionPin`）、模型提问/审批浮层（`PermissionSheet`）与顶部叠层行条（`TopRails`）必须统一消费单一真源列壳（`chatColumnLayout.ts`，`CHAT_CONTENT_COLUMN = max-w-3xl px-4` 净宽 $736\text{px}$，主滚动区以 `pl-6 pr-5 [scrollbar-gutter:stable]` 对齐右侧 4px 细滚动条槽位与外层 `px-6`），在任意列宽与有无纵向滚动条状态下均与视觉切点零残差共线，严禁手拼盒模型；移动端输入底栏左侧三段墨迹间距（边框到引擎、引擎到加号、加号到扩展槽位）严格等距恒定为 16px（加号及后续扩展槽位统一设置 -ml-1，杜绝多重 gap 挤歪加号）；通栏贴底抽屉顶部圆角收敛为 rounded-t-[20px] 黄金尺度，杜绝 28px 挤压 Header 标题与关闭按钮；移动端未安装引擎全量过滤并固化 font-medium，根除点击加粗导致的 2 行暴增为 3 行跳行。

112. **双端全局搜索视窗交互与直达高亮闭环契约（强制）**：桌面端全局搜索彻底解耦侧栏子视图，升维为 700px 居中 Spotlight 模态视窗（`GlobalSearchDialog`），侧栏导航保持常驻；结果列表必须按会话（Session）智能聚合，严禁同一会话重复平铺多个标题头；子项清晰标注提问/回复角色胶囊并前后截取 45 字宽幅上下文；移动端（`SearchSheet`）直连 `session.search` RPC（受 `isRemoteVisible` 守卫），点击正文命中项必须精准透传 `(sessionId, messageId)`；进入会话后必须即刻解除 500ms 切会话强制钉底守卫（`stickToBottomRef.current = false; userInterruptRef.current = true;`），自动调用 `scrollIntoView({ block: 'center', behavior: 'smooth' })` 平滑居中定位并执行 2 秒 `@keyframes search-flash-pulse` 柔和脉冲闪烁，历史缺口自动触发 `loadOlder()` 回填。

125. **悬浮提示动态内容重定位与全等防抖契约（强制）**：悬浮提示（`Tip`）组件在内容（`content`）动态更新（如二段确认文案切换）时，必须通过 `useLayoutEffect` 在浏览器绘制前（Paint 之前）按宿主与浮层最新尺寸同步重算锚定坐标；坐标未变时必须保留既有对象引用以阻断「新 pos $\to$ 重渲染 $\to$ 再触发」死循环，严禁因内容动态变化残留旧坐标导致浮层与箭头错位悬空。

132. **安全敏感凭据交互反馈与空态显式化契约（强制）**：桌面端与移动端涉及系统级安全敏感凭据（如远程控制 Host Secret、系统安全存储密钥、API Token）的展示与交互时，读取或轮换失败必须在界面提供明确可见的就地错误反馈，严禁仅打印控制台/日志导致用户点击静默无响应；当凭据未配置或不存在时，必须明确展示空态占位（如「未配置」），严禁使用掩码圆点（••••）伪造已有密钥假象；凭据未展开查看时必须前置提供重新生成或自愈入口，确保在读取故障时仍具备凭据重置与恢复通路；地址与敏感凭据输入框严禁使用具有实际指向性的示例占位符（placeholder），防止用户与真实配置产生认知混淆。

136. **轻量详情卡锁定常驻与外部点击关闭契约（强制）**：会话顶栏用量等轻量详情卡（SessionUsageChip）在 hover 或自动弹出展开态下点击触发器，必须升级为锁定常驻（`pinned = true`），处于锁定态时移出鼠标严禁调度自动关闭定时器；光标移入悬停定时器（如 180ms）抢跑与随后点击发生时序竞态时，点击必须统一收敛为升级常驻而非反向翻转关闭，根除先弹后关闪退缺陷；外部点击关闭优先采用 document 捕获阶段 pointerdown 坐标命中测试，避免使用全屏阻断遮罩影响底层正文或控件交互；Esc 键、切会话或再次点击触发器原子释放锁定并关闭。

138. **输入框文件与目录胶囊多处引用与去重拦截放开契约（强制）**：输入框（`ChipInput`）在插入文件/文件夹魔法贴胶囊（`insertFileChip`）与粘贴还原（`restoreChip`）时，严禁施加「同路径已存在即阻断」或「重复粘贴降级纯文本」的人为单路径去重限制；用户正文中多处引用同一文件或文件夹属合法多段引用场景，气泡渲染（`splitChipMarkers`）与还原序列（`setSegments`）按 DOM 标记与下标一一映射；图片附件去重策略保持独立，严禁将图片缩略图防重逻辑误泛化至行内富文本胶囊。

139. **全端动效平滑缓动曲线与 DockReveal 轨道右对齐锁死契约（强制）**：右侧面板开合过渡容器（`DockReveal`）外层 Grid 容器必须声明 `justify-end`（`justify-content: flex-end`）且内层挂载 `overflow-clip`，杜绝外层缺省导致轨道在 `0fr↔1fr` 插值期间因默认 `start` 发生二次分数缩放引发右边缘向左抽搐与双向收拢假象；全端所有结构性位移、面板进退、高度伸缩与导航交互（`DockReveal` / `.group-collapse` / `.panel-in` / `.sheet-in` / `Segmented` 胶囊）一律统一为平滑减速贝塞尔曲线（`cubic-bezier(0.32, 0.72, 0, 1)` 或移动端 Decelerate `cubic-bezier(0.22, 1, 0.36, 1)`），严禁使用末端缺乏阻尼刹车的裸 `ease-out` 或线性动画。

140. **屏幕边缘发光指示（ControlGlow）控制源分流与安全兜底契约（强制）**：屏幕四周自动化脉冲指示光晕（`ControlGlow`）必须受 `settings.controlGlow`（`computer`（默认）/ `browser` / `both` / `off`）门控，仅在对应控制源处于 `acting` 激活态时点亮全屏覆盖层；启动首帧配置尚未回流（`settings === null`）时必须通过 `?? 'computer'` 兜底（与 settings 默认档一致），杜绝组件崩溃或异常闪烁；`off` 档位下严禁透出任何发光图层；全屏图层恒定挂载 `pointer-events-none` 确保绝不阻断用户鼠标穿透交互。**四个档位都是合法用户值**：消毒器必须显式放行 `both`（默认档迁移到 `computer` 后，`both` 不再是「非法值回退默认」的落点，漏放行会把用户显式选的 `both` 静默压成 `computer`）。

147. **HTML 代码块沙箱预览与双端同策契约（强制）**：聊天 ```` ```html ```` 围栏的实时预览必须走 `src/shared/htmlPreview.ts` 单一真源（三态分类 + CSP 生成 + 片段脚手架），桌面经 `cs-preview://` 自定义协议以**响应头 CSP** 承载、手机经 `iframe srcdoc` + 文档内 meta CSP 承载，两端策略串逐字一致；iframe 恒 `sandbox="allow-scripts"`，永不加 `allow-same-origin`（亦不放 popups/forms/modals/downloads/top-navigation），不向预览帧注入任何主进程桥，量高消息必须双闸校验（`event.source === iframe.contentWindow` + `data.source === 'cs-preview'`）；流式期 `script-src` 恒 `'nonce-…'` 只放行量高 runtime、作者脚本一律不执行，收尾才切 `'unsafe-inline'` 且该分支绝不带 nonce；外部资源默认全禁、放开也只追加 `https:`，`eval` 恒 false 并由主进程强制裁决。

149. **列表选择态指示单一真源与去彩色行底契约（强制）**：全应用所有列表式单选/多选交互（含归档管理 `ArchivedView`/`ArchivePage`、文件目录选择 `FolderBrowserModal` 列表模式、会话选择器 `SessionPickerModal` 及后续新增列表选择）必须将左侧 Checkbox/Radio 控件（金色圆片打勾/实心金圆点）作为选中状态的单一权威真源（SSOT）；行卡片本体恒定保持中性底板与 `border-transparent`（仅 hover 触发轻微浅灰 `hover:bg-bg-hover` / `hover:bg-bg-panel/70` 反馈），严禁在选中时对行容器叠加彩色边框（如 `border-accent`）或大面积高亮底色（如 `bg-accent/10`）——彻底杜绝多选时整屏金黄的视觉过载，彻底消除紧凑 0 间距相邻行上下边框重叠造成的 2px 粗边及圆角拼接凹槽缺陷；仅四周带有独立间隙（`gap >= 8px`）的网格大卡片（Grid Tiles）允许采用独立外框微弱高亮。

157. **桌面端树形导轨线几何与双端祖先穿透防断线契约（强制）**：桌面侧栏会话树层级关系采用 `24px` 步长等比缩进（`CARD_LEFT = depth * RAIL_STEP`，`RAIL_STEP = 24`，`RAIL_BASE_X = 15`，`RAIL_LEAD_W = 9`），干线坐标（`15 + (L - 1) * 24px`）与上一层级折叠小箭头中心绝对同轴贯穿；树线采用 `1px` 纤细线宽与 `color-mix(in srgb, var(--ink) 12%, transparent)` 极淡微墨色（保证低调优雅不喧宾夺主），拐弯处以 `rounded-bl-[9px]` 饱满流线大圆角（高 9px × 宽 9px，Quarter Circle）与 9px 平直引线在行中心（$y=16\text{px}$）水平延伸并平齐对接缩进后卡片的左边缘圆角；无子级的叶子分支行（`isBranch && !hasChildren`）彻底省略内部 15px 空白占位槽，使 EngineIcon 紧贴卡片左侧（内边距 8px），彻底消除原 31px 虚空空洞，达成导轨引线末端与引擎图标的视觉紧密咬合；**轨道槽与交互卡片彻底解耦**（外层透明行架承载导轨线，内层卡片随 `depth` 真实向右缩进），hover 与 active 高亮底色严格局限在卡片自身范围内，严禁高亮色块向左覆盖轨道槽吃进导轨线；双端树形列表（桌面 `computeTreeRailLines` 与移动端 `computeMobileRailProps`）必须统一维护祖先穿透状态（`pass` / `hasAncestorSibling`）：当深层分支（`depth >= 2`）后续仍存活有更浅层级的兄弟节点时，浅层干线轴（如移动端 `left: 1px`、桌面端 `left: 15px`）必须自顶至底无缝贯穿整行，严禁因当前节点升阶导致上级主干线悬空断裂。

162. **输入框占位符（placeholder）对比度与全端 ink-faint 规范契约（强制）**：全应用所有原生 input、textarea 及受管组件占位符颜色必须严格收敛为 `var(--ink-faint)`，严禁使用 `placeholder:text-ink-soft`（暗色下 `--ink-soft`（`#b0aca2`）与正文 `--ink`（`#cecdc3`）对比度仍达 7.8:1，极易被误认为已输入真实文本且比副标题说明词更亮）；`src/renderer/src/styles/index.css` 的 `::placeholder` 规则必须加挂 `!important`，确保无论组件写何种原子类均强制生效；移动端全局同步默认规则，保证暗色下占位符对比度稳定在 5.24:1（满足 WCAG AA ≥4.5:1 要求），达成正文、副标题说明与占位符的三级视觉分层。**覆盖面包含独立注入样式表**：内置浏览器批注层（`src/main/webbrowser/annotationLayer.ts` 的 `textarea::placeholder` 必须取 `var(--cs-faint)` 而非 `var(--cs-soft)`）、独立弹窗（`popup.html` / `notify-popup.html`）与侧车页同受此契约约束 —— 主包 `index.css` 的 `!important` 规则管不到注入世界与独立文档，新增任何占位符消费面前必须逐面同源对齐。

168. **桌面萌宠伴随气泡无焦展现与静默预载及多任务生命周期契约（强制）**：伴随气泡（PetBubbleWindow）更新坐标及下发 IPC 载荷后，必须通过 `showInactive()` 无焦展现，严禁因缺省显式展现调用导致窗口滞留隐藏态或夺取前台焦点；萌宠露头就绪（`PetWindow.show()`）时必须调用 `bubble.warmup()` 静默预载窗口页面，且在气泡 WebContents 发生 `did-finish-load` 时若处于展示态必须立即补发最新载荷，彻底消除首次悬浮冷启动延迟与 IPC 消息在页面加载完成前派发丢失；多任务抽屉活跃任务采集（`getActiveTasks`）必须纳入 `isDispatching` 在途派发任务并严格排除已归档会话（`archivedAt`），杜绝活跃任务漏单或归档会话干扰。

170. **桌面端输入框有序草稿快照与批量胶囊补插事务化对账契约（强制）**：桌面端输入框（Composer / ChipInput）未发送草稿在跨会话切换（A ↔ B）往返还原时，必须通过有序草稿快照（`ChipDraftSnapshot`：`{ text, segments }`，由 `chatStore.draftSegments` 独立持久化持有）严格保真文本与行内胶囊（文件/目录/选区/批注）的穿插拓扑顺序与原始空格，严禁以无序附件列表平铺回插打乱正文位置；选区批量补插到输入框时必须挂载事务标志（`restoringDraft.current = true`），屏蔽单颗插入中间 emit 事件触发的 DOM 剪枝对账，待整批节点挂载后按最终 DOM 做单次闭环对账，杜绝并发/连续插入时后续选区被中间态误删。

172. **双端长文输入框光标落点继承与末尾兜底契约（强制）**：桌面端（`ExpandDialog`）与移动端（`ExpandedInputSheet`）展开长文大输入框时，必须精准继承原输入框当前实时选区或最后记忆的用户主动落点，无可用落点（未聚焦且未产生过用户落点记录的草稿）统一落到文本末尾，严禁沿用原生 `<textarea autoFocus>` 导致光标恒落开头（0）破坏编辑连续性；移动端必须解耦真实用户交互与程序化聚焦，杜绝 `el.focus()` 将光标重置为 0 误记为用户意图，长文框 textarea 必须使用稳定 callback ref 在挂载同一提交阶段执行 clamp 与 `setSelectionRange`，并在长文框内改动时双向回写确保收起重开落点保真；桌面端 `ChipInput` 必须提供只读命令式方法 `caretTextOffset()`，在排除胶囊文本的纯文本坐标系（与父级 `value` 严格同构）下提取光标偏移，`ExpandDialog` 在挂载 layout 阶段精准应用。

192. **总控台卡片状态徽章配色解耦与已完成统一收敛契约（强制）**：总控台（MissionControl / SessionCard）卡片状态徽章呈现必须严格解耦用户可见业务状态与底层引擎生命周期；已完成状态（`idle` 与 `closed`）徽章文字与圆点必须一律统归为绿色（`text-ok` + `bg-ok`），严禁因适配器关闭回收或恢复历史会话等底层 `closed` 状态导致同为「已完成」文案却呈现灰白异色；未读状态恒定由独立金色圆点（`bg-accent`）正交表达，任务计划完成率由 TODO 进度条（PlanBar）独立承载，三者语义正交互不连带。

195. **桌面萌宠任务态势与总控台展示集同源及伴随气泡内容自适应度量契约（强制）**：桌面萌宠任务收集（`getActiveTasks`）必须复用 `@shared/boardSessions` 的 `selectBoardSessions` 与 `boardSessionLane`，严格排除赛马内部角色（`raceId`）、临时分支（`sidechat`）、已归档会话及切引擎被接管祖先（`chained`），冷启动（`starting`）无在途投递严禁误判为运行中；伴随气泡多任务抽屉展开高度严禁使用硬编码公式猜测，必须由前端基于真实卡片内容高度（`card.offsetHeight + 16`）向主进程动态上报窗口尺寸并在 `[80, 320]` 内自适应夹紧，卡片内边距必须保持上下左右对称呼吸感（左右与底部留白同构为 11px），收起时原子复位 80px 基础高度，杜绝任务卡贴紧卡片外框或被挤压变形。

201. **「提交后迟滞布局」视口锚定与超长提问限高首帧定态契约（强制）**：消息列表的滚动锚定有**两个时刻**——提交期（显式前插补偿 `capturePrependAnchor` + `messages` layoutEffect）与**提交之后**（effect/异步/量测驱动的布局定稿）。二者都必须被防护，否则内容高度回缩会把 `scrollTop` 顶过新的 `maxScroll`，被浏览器**钳到内容末尾**（用户实拍：移动端点吸顶提问胶囊回跳后数秒，视口自己滑到本轮回答末尾）。
   - **① 量测驱动的折叠/限高必须首帧即终态**：任何「先按全文排版、等 `useEffect` 量完再收口」的写法（超长提问限高是最典型的一处）都**禁止**——初值必须就是收敛态，量测改在 `useLayoutEffect`（paint 前）完成，且「未实测 → 实测」的状态切换必须**零高度变化**（超长提问的展开钮那一行必须算进限高预算：手机端 `USER_TEXT_CLAMP_PX 220 = 正文 194 + 按钮行 26`，桌面端 `255 = 229 + 26`，按钮行显式 `h-[22px]` 对齐常量；**前提 root 字号 16px**，仓库未覆写 Tailwind 默认；两端口径同构，桌面端同款写法同样必须改）。
   - **② 离底兜底锚定**：移动端 `SessionPage` 必须持有「视口顶部附近若干渲染项 + 各自视口坐标」锚点（`VIEW_ANCHOR_MAX = 4` 个备选，滚动 rAF 节流采样，二分定位最上方可见项以把 rect 读取压到 O(log n)），并在 `ResizeObserver` 里于**离底且非触摸/非手势**时把视口钉回锚点（`holdViewAnchor`）。三条硬口径：
     (a) **必须用视口坐标**（天然幂等：显式前插补偿已归位时 `delta≈0` 不会叠加）；**严禁**退回 `scrollHeight` 差估算 —— 那是位移量口径，会与显式补偿叠成双补偿；
     (b) **锚点项消失退备选**（折叠/合并会把首选并进 `worked-*` 组、key 变化），全部消失才放弃；贴底跟随态不进这条分支（贴底是 RO 钉底分支的职责）；
     (c) **运动中只修大位移**（`VIEW_ANCHOR_QUIET_MS = 160` 内有 scroll 事件视为视口在运动，`|delta| < 24px` 不修）：compositor 滚动可能先于 scroll 事件到达主线程，小 delta 里混着用户尚未上报的位移，写回去会抵消用户滚动并打断惯性；程序化写入后必须回写 `lastScrollTopRef` 基线，避免被 `onListScroll` 误判为「用户向历史方向滚动」而置粘性打断；切会话必须复位锚点与在途 rAF（`worked/tools` 组 key 由 turnId 派生，跨会话必然撞名）。
     新增任何「提交后改列表高度」的渲染（图片回包、折叠动画、异步渲染卡片）都不得绕过这条兜底。

219. **桌面端消除系统原生控件与原生对话框契约（强制）**：桌面渲染层严禁使用原生 `<select>` 与原生日期/时间控件（弹层由 Chromium/OS 自绘、不在渲染树里，`appearance:none` 只管收起态本体、`::part()` 伸不进弹层，可定制的 `appearance: base-select` 需 Chromium 135+ 而本仓库 Electron 33 = Chromium 130），下拉一律用 `src/renderer/src/components/Select.tsx`、时分用 `cron/TimePicker.tsx` 的 `TimePanel`（触发钮在容器顶部时传 `panelClassName` 改向下展开）；严禁 `window.confirm` / `alert` / `prompt`（系统自绘 + **同步阻塞渲染进程**），一律走 `store/confirmStore.ts` 的 `confirmAction` / `chooseAction` / `notifyAction`（配 App 根部 `ConfirmActionDialog`）——**「两条正当出路」场景必须用 `chooseAction` 三态**（如链接打开方式：内置 vs 系统浏览器，用 boolean 会把其中一条误标成「取消」），所有关闭途径（Esc / 遮罩 / 被新请求顶替）一律兑现取消且**旧请求必须被兑现**（否则调用方 `await` 永不 settle），焦点默认落取消键。例外：`<input type="file">` 与主进程 `dialog.showMessageBox`（无渲染树可用）。两条规则由 `scripts/ui-guard.mjs` 的 U2 / U3 硬零容忍门禁看守（含 `--selftest` 反例自检），挂 `npm run typecheck:web` 链路。

220. **滚动位置记忆与「程序化回贴 vs 用户滚动」判据契约（强制）**：凡需跨重挂载恢复滚动位置的面（设置页分类分桶、归档列表、会话列表、首页 tab 等），位置必须**在 `onScroll` 里实时记账**，严禁在 effect 里读存 —— effect 执行时 DOM 可能已卸载或已换内容，读到的是垃圾值；重挂载恢复必须走**两段式**：layout effect 与 DOM 重挂**同拍**写目标（否则先闪一帧顶部），再以 `MutationObserver`（内容插入）+ `ResizeObserver`（容器尺寸）在待定窗口内持续重贴，直到目标被完整接受（`scrollTop >= target`）或用户主动滚动。**恢复期严禁自行钳制**（手写 `Math.min(target, scrollHeight - clientHeight)` 引入「高度不可测」这一额外依赖：jsdom 恒 0、真实浏览器布局前也可能为 0 → 把位置钳成 0），钳是浏览器的事。区分「我们的回贴」与「用户真滚了」必须**值对账**而非事件对账：记 `lastWrittenRef`（上次写入后的**实际**落点），`onScroll` 见等值即跳过记账；重贴前先校验 `scrollTop !== lastWrittenRef.current` → 判定用户动过、立即放弃待定。**只靠 onScroll 事件判定是错的**：scroll 事件是异步任务，可能晚于 observer 回调（MutationObserver 是微任务、ResizeObserver 在渲染步前），那样会把用户拽回旧位置，且随后的 scroll 事件读到的正是被拽回的值、恰等于 `lastWritten` 而被误当作程序化回贴 → 该次滚动连账都不记。深链跳转（带目的进入某页）必须作废该页旧记忆位置并从头看，且深链判断要提到 `useState` **初值**（等 effect 再改会先画出旧页再切走，可见地闪一下）。

221. **流式贴底跟随的输入层打断与位置归属契约（强制）**：列表流自动贴底（对话区 / 侧分支 / 赛马泳道 / 子代理过程流 / 手机端共享阅读区）只允许有**一份实现**（`src/renderer/src/hooks/useStickToBottom.ts`），严禁各面手写第二份（历史上有 5 份副本，同一竞争在每份里独立复发）。跟随判定严禁只依赖 `onScroll` 的「距底 < 80px」读数 —— 滚轮/触控板滚动先在**合成器线程**生效、`scroll` 事件后到主线程，而 `ResizeObserver` 内容追高回调先到，二者叠加会「钉底抹掉用户位置 → 随后到达的 scroll 事件读到贴底 → 跟随被确认」，表现为流式期上滑无效。必须落三道闸：①**输入层立即打断**（`wheel`/触摸在滚动生效前置粘性打断，方向只看输入设备位移、绝不看会被钉底篡改的 `scrollTop`）；②**位置归属校验**（写底前比对 `lastWritten`，视口已不在我们上次留下的位置就一律不写 —— 纯位置事实、与事件时序无关）；③**复挂门禁**（打断后 `near=true` 不得单凭读数恢复，须明确向下回滚 + 真实到缘或点击回到底部）。**清粘性打断必须用 `near` 口径而非 `atEdge`（12px）**：滚轮一格约 100px，下滚停在 12~80px 是常态，用严格到缘口径会卡进「静默不跟随、按钮也不显示」且**不产生 scroll 事件故无法自愈**的死区；程序化跳转（刻度条 / 吸顶提问胶囊）前必须先打断，且外部 `interrupt()` 严禁置 `upwardGesture`（那是「手势进行中」语义、无手势来复位它）。`resetKey` 必须取数据层稳定 id（取渲染项 key 会在回合 fold 改名时突变并强制钉底），`items` 必须稳定引用（每次新数组会让 items effect 每渲染都跑）。

227. **搜索结果分组折叠契约（强制）**：凡按会话聚合的搜索面（桌面 `GlobalSearchDialog` / 归档页 `ArchivedView` 搜索态 / 移动端 `SearchSheet` 与其 `archivedOnly` 归档模式）只有在**当前过滤模式下该会话确有正文命中行**时才允许折叠（`foldable = mode !== 'titles' && contentHits.length > 0`），折叠态必须保留「N 处匹配」角标；仅标题命中的分组一律不做折叠 —— 分组头部回归入口语义（点标题/回车 = 打开对话），严禁出现「只有一条命中却要先展开再点」的空折叠。**`Titles only` 过滤下结果必须退化为单层直达行**：每会话一行、点击即打开，严禁再渲染 `标题匹配` 重复子行、`N 处匹配` 角标与折叠箭头（同一标题只允许出现一次）。**分组头右侧严禁渲染 `↵ 展开此会话的匹配 / ↵ 打开对话` 之类文字**（用 `opacity-0` 占位亦禁止，它会给每行永久空出百 px 宽空白列），展开/收起语义只由左侧 `Chevron` 与 `aria-expanded` / `aria-label`（可加 `<Tip>`）承载；直接打开会话改由悬停动作区的图标钮或命中子行承担。折叠态按 sessionId 组件内持有、只在**搜索词（trim 后）变化与面板关闭**时清空（过滤模式切换不清，非 foldable 组的残留 id 天然不生效），严禁落盘或跨会话共享；折叠只影响可见性，命中行直达（含标题匹配行）与归档行的打开/还原/删除/批量选择一律不得改变（批量多选态下整行点击仍优先勾选/取消）。桌面键盘序列必须同步剔除折叠组内子项（游标严禁落在不可见行；`titles` 下每会话只产出一项），且「输入 → 回车」必须仍直达首条命中（默认落点取首个非分组项，用户主动移动后不得再抢游标）。

234. **全工程弹窗关闭按钮 1:1 正圆与顶栏去硬线契约（强制）**：所有模态弹窗、全屏放大视窗与贴底抽屉（桌面 `ScheduledView`/`ArchivedView`/`FolderBrowserModal`/`WorkspaceDialog`/`SessionWorkspaceDialog`/`SubagentTranscriptModal`/`LaneZoom`/`ArtifactZoom`/`WorktreeMergePanel`/`FileTree` 删除确认/`SelectionViewerModal`/`DataDirMigrateDialog`/`HtmlPreviewZoom`/`WebExternalAnnotateDialog`/`WebPermissionDialog`/`WebPasswordSaveDialog`/`WebAcceptCompareDialog` 与移动端 `CronSheet`/`ServerSelectSheet`/`DatePickerSheet`/`TimePickerSheet` 等）右上角关闭/取消按钮必须严格遵循 1:1 正圆图标圆钮规范（`flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95` 并配齐 Tip / aria-label），严禁使用 `rounded-md / rounded-lg / rounded` 搭配内边距导致鼠标悬浮或触碰时呈现生硬突兀的方块背景；弹窗顶栏若与下方卡片或表单输入框紧邻，优先去硬线（移除 `border-b`，由自然留白 `pb-2 pt-4` 与内容区 `pt-2 pb-5` 承载），杜绝多重实线边框密集堆叠产生视觉割裂。

237. **气泡文本折叠羽化平直矩形遮罩与禁内部圆角契约（强制）**：长文本折叠（如 `UserMessageBubble` 超过 220px 限高）底部的渐隐遮罩必须为平直直角矩形（`inset-x-0 bottom-0`，严禁挂载 `rounded-b-*` 圆角）；严禁在距离外框圆角仍有安全留白的内层文本容器遮罩上套用气泡外框圆角，杜绝因圆角在左右下边缘挖出透明空洞导致被截断文字顶端像素泄露形成刺眼黑角；主对话与子代理/赛马泳道（全量复用 `StreamItems` 管线）同构收口。

239. **提问气泡内实体卡片边距对称与纯卡片等宽环带契约（强制）**：提问气泡外层内边距与实体块下边缘呼吸间距**必须**统一经 `@shared/userBubbleLayout` 的 `resolveUserBubbleLayout` 推导（R1 在册，双端调用点严禁内联重写判据，契约 202）：含实体块（图片缩略图/骨架、调试数据卡 `WebDebugMagicCard`、浏览器批注卡 `AnnotationSelectionCard`）统一 `p-2.5`（10px 四向等宽环带，移动端 22 − 10 = 12px 与气泡大圆角同心），纯文本统一 `px-3 py-2.5`（12px/10px，消除原 `px-4` 16px 偏心）；图片缩略图容器必须直接消费 `imageMarginBottomClass`（后置有卡片或正文 `mb-2`、纯图片归零），末位卡片/纯图片严禁残留 `mb-2`，`UserAttachments` 首项严禁挂载 `mt-1.5`。

240. **右侧快捷 Rail 展开按钮四向等距与分割线底边像素级齐平契约（强制）**：右侧快捷图标栏（Rail）外层容器定宽升阶为 `w-12`（$48\text{px}$）；顶部面板展开控制按钮（32px × 32px）必须置于独立 `h-12`（$48\text{px}$）槽位（`relative flex h-12 w-full shrink-0 items-center justify-center`），使其上、下、左、右四个方向的呼吸留白严格恒定为 $8\text{px}$（消除原 `py-2.5` 导致的 10/8/6/6 偏心失衡）；展开按钮下方的居中短分割线必须绝对定位锚定在底边缘（`absolute bottom-0 inset-x-0 mx-auto h-px w-5 bg-line`），占据垂直像素区间 $[47\text{px}, 48\text{px}]$，与左侧 RightDock Tab 栏 `h-12 border-b` 在同一像素行上 100% 绝对水平贯通对齐（0px 残差）；下方快捷功能列表由 `py-2` 开辟 $8\text{px}$ 呼吸间隙，实现全链路间隙韵律一致。

245. **模型正文的围栏修复与噪声过滤必须共用 `@shared/mdFence` 真源并逐站点接线（强制）**：模型产出的 markdown 围栏结构会在两种形态上写坏，两者都**必须**在渲染前经 `repairStrayFence` 救正，且各自判据只能来自 `@shared/mdFence`，严禁在渲染层另写启发式：① **漏写开栏**（紧贴上文 + 尾部有正文结构）；② **文首围栏的 info 不是语言标识**（合法开栏 info 只能是语言名 `tsx`/`bash`/空，判据 `LANG_TAG_RE`）—— 后者曾因 `openIdx <= 0` 硬护栏被直接放行，实测 12 个反引号粘着小标题致其后 2183 字正文整篇解析成单个 code 节点（**该护栏是「文首没有上一行可比」的合理判据缺失，不是冗余检查，修的是判据不是护栏**）。同理 `isFenceOnlyText`（含 1–2 字符纯刻度残片 `TICK_RUN_LINE_RE`，**刻意不放宽成前缀匹配**）与 `isEngineBookkeepingText`（omp 自动压缩的 `<analysis>/<summary>` 摘要器信封，判据不要求 `</summary>` 闭合 —— 真事故正是截断形态）两个噪声判据必须在**每一处消费模型正文的站点**接线，漏接即「引擎内部记账/裸刻度被当助手正文渲染」或「赛马角色产物交接把记账当方案读」。新增任何渲染模型正文的入口（对话流、计划文档、子代理转录、赛马产物、文件预览、双端复制回答、`transcript()` 交接、实时摘要回退）时必须同步接入，并补一条**渲染层**回归锚点（走真实组件路径断言正文归位为标题/段落，而非仅测纯函数）。

254. **内容型悬浮浮层可交互接管与视口自适应内部滚动契约（强制）**：全应用通用悬浮提示（`Tip.tsx`）默认保持只读 `pointer-events: none`，严禁干扰底层点击；当浮层承载长列表、目录结构等可交互或可滚动内容时（如工作区多目录悬浮面板 `WorkspaceFoldersTip`），必须显式开启 `interactive: true`：① 展开态接管指针（`pointerEvents: leaving ? 'none' : 'auto'`，离场动画期间放行防阻断操作）；② 指针离开触发元素移向浮层时挂载 180ms 穿越宽限（`PANEL_GRACE`），移入浮层（`panelHoveredRef`）撤销收起保持展开，离开浮层方执行真正收起；③ 浮层内部滚轮滚动（`tip.contains(e.target)`）严禁误判为页面滚动而收起或重锚，外部页面滚动保持重锚；④ 浮层必须经 `calcPosition` 主轴二次视口夹紧防止超高探出视口外，并经 `--tip-avail-h` CSS 变量下发可用空间，内部滚动区必须采用 `maxHeight: min(设计上限, calc(var(--tip-avail-h) - 留白))` 开启自适应静默滚动（`overflow-y-auto overscroll-contain scroll-quiet`），杜绝内容超限被视口截断且滚不到。

256. **输入框上方行条（TopRails）内部次级说明与正文列垂直基准对齐契约（强制）**：TopRails 各类展开行条（`QueuePanel` 队列提示条、`ShadowGitRail` 判拒说明、`CronRail` 任务项等）内部的次级说明、状态反馈或提示文本，左缘必须与所属列表项正文列（即该行条标题首字）严格同列垂直贯通，严禁仅继承外层容器内边距导致文字顶到行首图标列向左探出越界。**几何口径已全量收敛到契约 542**：桌面端唯一网格 = 12px 行壳内边距 + ① 16px 行首类别图标槽 + 8px 间距 → 正文恒起于 **36px**；右侧统一贴 **R-12**（与左侧 12px 对称）—— 指标列、行内动作簇、展开行末元素落在同一条右缘线上，可展开行条的方向箭头紧跟标题/角标内联（行右端不再有独立箭头列，也不再为隐藏钮留 32px 空槽）；提示列一律用 `railRow.tsx` 的 `<RailHint>`（`pl-9 pr-3` = 36px / 12px），严禁再出现 `pl-[19px]` / `pl-[34px]` / `pl-[52px]` / `pl-[56px]` 这类逐行条自定义缩进（历史上它们分别对应 31 / 34 / 52 / 56 四套口径，是「同类数据逐行锯齿」的直接来源）。移动端同口径：行壳 `mobile/src/components/RailRow.tsx`，正文列 = `px-3`(12) + 20px 图标槽 + 6px 间距 = **38px**，展开行末尾必须留 `RailTrailSpacer`（20px）与主行的 `RailChevron` 槽同宽。几何断言见 `RailAlignment.test.tsx`，源码同源判据见 `test/conformance/rails.conformance.test.ts`；新增行条必须登记。

258. **桌面萌宠报错态高频抽搐消除与有界报警震颤及持续动效地板契约（强制）**：桌面萌宠（`resources/slotbot/pet.html`）处于报错（`mood-error` / `status-error`）状态时属于由会话异常挂起驱动的持续态，机身（`#body`）严禁挂载无休止的高频循环抖动动效（全页所有持续性 `infinite` 动效周期必须满足安全地板 $\ge 0.8\text{s}$）；报错震颤仅允许作为入态时的一次性有界报警（`error-alarm`，$\le 1.0\text{s}$ 阻尼衰减后播完即停，JS 摘类时限必须与 CSS 动画时长严格成对）；持续性的报错异常信号必须交由面屏 LED 红叉眼、顶部皇冠指示灯（`#beacon-led`，随心境换色的光晕）、头顶气泡红徽章与低幅慢摇（`pet-error-sway`，2.4s 窗内横向穿越 $\le 4$ 次）共同承担；报警规则必须声明在持续态规则之后依靠源序生效，`setMood()` 必须包含同值短路守卫防止持续信号反复重播震颤。

259. **弹出菜单内边距与同心圆角匹配契约（强制）**：全应用下拉浮层与弹出菜单（如 `DotMenu` / `OpenInRail` 等）容器必须包含内边距（如 `p-1.5`），严禁横向 `px-0` 导致子项 hover 高亮底色通栏贴边削平外框圆角；内部所有菜单项、按钮与卡片必须严格遵循几何同心公式 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$（外框 `rounded-[18px]` 必配内层 `rounded-xl` 12px），保持平滑均匀的呼吸留白与完美同心圆角；内嵌外部程序打开等横向操作栏时，宽度上限适度放宽（`max-w-72` 288px+），防止项目名过早被截断；多目录外部打开以项目为主体单行呈现，右侧聚合高辨识度官方品牌彩色图标（VS Code 蓝领结、文件资源管理器黄蓝文件夹、Git Bash 四色菱形（Git for Windows 官方图标：红顶/蓝左/绿右/黄底 + 白色分支镂空；通用 Git 红色标并非 Git Bash 图标），彻底移除冻结的 Antigravity 打开入口与冗余 Active 标；外部打开的目标清单与品牌图标必须收敛到单一真源模块（`src/renderer/src/components/openTargetIcons.tsx` 的 `OPEN_TARGETS` / 图标组件 / `needsDetect`），rail 侧栏菜单与文件预览菜单共用同一份，**严禁两处各写一份**（入口集合与图标必然漂移）；第四项「终端」走主进程 `openIn('wt')`（`wt -d <dir>`，命令缺失回退经典 PowerShell），`explorer` 与 `wt` 属系统自带不做安装探测恒显。

270. **文本截断与行高下伸部（Descender）安全契约（强制）**：西文字符的下伸部（descender：`g, j, p, q, y` 等）天然伸出基线下方，任何**纵向裁剪矩形**（`overflow: hidden` 的贴底裁切）都会把字母尾巴生硬切平；中文字符无 descender，纯中文环境容易产生无害假象，到真实英文与模型名时必然暴雷。**单行截断的根治在机制层、不在行高**：双端 `src/renderer/src/styles/index.css` 与 `mobile/src/styles/index.css` 必须在 `@tailwind utilities` **之后**把 `.truncate` 覆写为 `{ min-width: 0; overflow-x: clip; overflow-y: visible; }`（CSS Overflow 3 轴向解耦：横向照常裁切出省略号，纵向不建立裁剪矩形），因此单行 `truncate` **不再**要求抬高行高 —— 强行 `leading-normal` 会顶开已校准的行节奏（见契约 381 / 467），且 `leading-[1.2]`／`leading-tight` 本身并不构成违规。**多行 `line-clamp-*` 仍会裁剪**（`-webkit-box` + `overflow: hidden`，CSS 覆写管不到），必须保持行高比 $\ge 1.5$（`leading-normal`）或自带 `py-*` / `pb-*` 底部内边距（其会把裁剪矩形一并下移）。**严禁**同一元素混用 `truncate` 与显式 `overflow-*`（二者争同一组属性，裁剪意图被静默改写）；需要裁剪子内容时给**外层**加 `overflow-hidden`。限高 `grid` 必须显式 `auto-rows-max`（契约 377），否则隐式行轨道被压到恰好塞进容器、吃光内边距后同样切平降部。门禁：`scripts/ui-guard.mjs` 的 U4（`line-clamp` 行高/缓冲）、U5（`.truncate` 轴向解耦在双端样式入口在位 —— 该机制丢失会让全仓 600+ 处 `truncate` 同时回归）、U6（`truncate` + `overflow-*` 冲突）、U7（限高 grid 行轨道），全部挂在 `typecheck:web` 链上并带 `--selftest` 反例自检。

275. **contenteditable 大段文本落盘通道与保真契约（强制）**：往 contenteditable 落**多行**文本严禁用 `document.execCommand('insertText')` —— Chromium 对每个 `\n` 新建块级元素并重排，耗时随**行数**超线性（实测 1.0k 行 1.6s → 13.6k 行 317s，每翻倍约 ×4），且**不忠实**（行首空格被改写成 nbsp、末尾凭空多一个换行）。统一走 `insertHTML`：先按 `\r\n?` 归一 LF、逐行转义 `& < >`、按行拼 `<br>`（宿主须 `white-space: pre-wrap`），并满足三条硬约束 —— ① **空串必须短路**（`insertHTML('')` 会多插一个换行）；② 无 `\n` 的短文本仍走原生 `insertText`（行为与历史一致）；③ 命令返回 false 时兜底回退 `insertText`，宁可慢不丢内容。**换行哨兵不得走该通道**：逐次插入单个 `<br>` 在已有内容后不产生换行（会把两行粘连），故 `pasteHtmlFragment` 一类 walk 必须按「哨兵（留 `insertText`）vs 真实文本节点（走 `insertHTML`）」拆成两个函数 —— 真实文本节点可能携带**整段正文**（`escapeHtml` 不转义 `\n`），只改主粘贴入口会让「复制长回答→粘回」仍然卡死。jsdom 无 `execCommand`，真实行为必须用真实 Chromium 探针坐实，且**接线须单独锚点**（只测函数本体时改回 `insertText` 仍全绿）。

277. **模型正文 Markdown 渲染唯一壳收敛与内容检验归一及 prose 兜底契约（强制）**：全应用模型正文渲染必须经过统一渲染壳（桌面 `MdRender` / 手机 `MdBody.MdShell`），严禁在业务站点编写裸 `<ReactMarkdown>` 或手写 `pre:` 覆写（由 `check-reuse` R4 规则在 AST 层面硬性守卫，仅允许带理由注释的数据白名单）；壳内按严格顺序执行：① `normalizeMarkdownForRender` 归一（`analyzeFences` 全扫描解耦未闭合前置，内容结构特征 `looksLikeProseBlock` 与开栏 info 非法或紧贴上文的错位签名双重合取，仅摘除围栏行本身，$\le 3$ 轮迭代自证 $\text{post} \subseteq \text{pre}$ 生效，真代码块 0 误改，保留未闭合保守处理）；② `MdFenceScope` 必须消费归一后文本；③ `pre` 固定挂载 `MdPre`；双端 `MdCodeBlock` 内建块级自检兜底，非豁免语言（非 markdown/diff/mermaid/html 等）若被判为正文则降级为细边框文本段落（`data-md-prose-fallback`，只改外观不改内容）；归一只作用于渲染输入，严禁污染复制原话、导出及赛马 transcript 交接。

290. **工具调用命令卡三段式视觉隔离与独立标头及复制收口契约（强制）**：工具执行卡（`ShellCard`，桌面端与移动端同构）展开区必须建立明确的三段式（Header / Command / Output）信息架构与视觉层次：① 卡头、输入命令与输出结果之间必须通过 `border-t` 微细线物理隔离，严禁因同时存在命令而条件移除分割线导致命令代码与输出日志黏连；② Command 与 Output 必须分别配备独立的微标头（大写小字 `text-[10px]`）及专属快捷复制按钮（带 1.5s 成功态反馈），复制按钮恒为 `6×6` 纯图标钮（`Copy`/`Check` 12px），文案只由 `aria-label`（手机）/ `Tip`（桌面）承载，严禁在钮内写「复制代码」等文字；非零退出码或执行失败必须在 Output 标头旁显式挂载 `Exit {code}` / `Failed` 红标标签；③ Command 源码必须与控制台开放式纯文本流输出形成材质区分，但一律走**无框浅底圆角**（桌面 `rounded-lg bg-bg/85`、手机 `bg-bg` 圆角），严禁再叠内层实线边框（`border-line/50` 已废，杜绝 Box-in-Box）；④ 后台任务形态（`background` 进行中或 `receipt` 派发回执）必须切换为**双行卡头**：24px 圆槽图标（进行态内挂 `AgentOrbitRing` 星芒环绕，右下角严禁再叠 `BrandSpinner`）+ 标题独占首行 + 次行 i18n 微标（「后台」淡金 `bg-accent/10`+`ring-inset` / 「已派发」中性）与 `#短任务号`、右端耗时；展开区必须剥除引擎回执样板（`Created At:` / 长 UUID 任务 id / `Task Description:` 命令复读），改单行状态摘要 + 一行日志路径，纯回执态不渲染 Output 段（回执清洗与状态归约真源：`@shared/shellBackground`）。

291. **桌面侧栏首列图标 15px 定宽居中插槽与垂直贯通对齐契约（强制）**：桌面侧栏所有行首图标（工作区组头、项目组头、会话行占位槽与折叠小箭头按钮）必须统一采用 `w-[15px] h-[18px]` 定宽居中插槽（`SidebarLeadSlot` 单一真源组件或 `LEAD_SLOT_CLS` 常量），严禁为了包裹天体星轨（PlanetOrbit）动效擅自将实体容器放大至 18px 造成 1.5px 几何向右外凸断层；图标轴心绝对锁定在 $X = 23.5\text{px}$ 垂线上（nav 8px + 卡片 8px + 7.5px 半宽），与会话树形导轨干线（`RAIL_BASE_X = 15`，中心线 15.5px）保持 0.0px 残差同轴贯通；文字首字锁定在 39.0px 纵轴；`SessionRow` 内部严禁声明局部影子常量导致样式分叉；无子分支的叶子分支行（`isBranch && !hasChildren`）按契约 157 严格省略占位槽保持紧贴导轨。

292. **总控台双区工作台与三类在途任务行级物理分流契约（强制）**：桌面总控台（`MissionControl`）彻底废除均分三列静态看板，升级为双区工作台（左区 `flex-[68]` 活跃工作台 + 右区 `flex-[32]` 成果流水线）；左区活跃工作台必须对在途任务实施三层独立物理排布（待审批/待回答 `data-mc-inbox-grid`、被打断待恢复 `data-mc-interrupted-grid`、正在运行 `data-mc-running-grid`），每层均为独立的响应式子网格（`grid-cols-1 xl:grid-cols-2`），单卡恒定保持标准半宽（~500px，严禁横向拉皮），三层各自另起新行、绝不跨状态混排在同一行；赛马裁决完全收归顶部专属泳道（`RaceStrip`），废除下方看板重复卡片；赛马条带对被打断赛马提供单行就地恢复按钮（`[ ▶ 继续 ]`）与头部批量恢复按钮（`[ ▶ 继续未完成赛马 ({n}) ]`，Promise.all 并发唤醒且不弹窗打断视线）；会话批量续跑文案精准收敛为「继续执行未完成 ({n})」消除歧义；顶栏移除零频使用的局部搜索框，统一检索心智至全局 Spotlight。

296. **双端输入框一键清空显隐与防失焦及触觉反馈契约（强制）**：全应用单行文本输入框（如 Worktree 合流提交标题）内嵌一键清空按钮（X）时，必须严格区分平台交互特征：① 桌面端仅在有内容且处于 Hover 悬停或 Focus 聚焦时浮现（无内容或无交互时保持纯净），点击必须挂载 `onMouseDown={(e) => e.preventDefault()}` 阻止输入框失焦，清空内容后主动聚焦输入框（`focus()`）且配备 `<Tip>` 提示；② 移动端触屏无真实 hover 且避免 Sticky Hover 粘滞，严格遵循 While-Editing 规范 —— 仅在有内容且处于 Focus 聚焦态时浮现，未聚焦浏览态绝对隐藏（不遮挡长文本），清空按钮必须挂载 `onPointerDown={(e) => e.preventDefault()}` 阻止输入框默认失焦导致软键盘收起或点击事件被吞噬，外层包裹 $\ge 28\text{px}$ 舒适触控热区并触发 `haptics.impact('light')` 轻触感，清空后保持焦点；③ 输入框右侧必须按按钮尺寸预留足够内边距（如 `pr-7` 或 `pr-8`）防止长文本挤压重叠。

297. **投递期「未送达」如实回报与乐观气泡收敛契约（强制）**：引擎投递在 `await runtime`（冷启）之后才落库，投递期被中止时消息**可能从未入库** —— 任何「收下请求但静默成功」的投递路径（`prompt` / `setGoal` / `steer`）一律禁止：中止分支必须回滚已落库条目、广播收敛事件（`session.dispatchAborted`）并让调用方拿到 `delivered: false`，程序化来源（cron / 赛马）据此**绝不假报成功**（假成功会让阶段链悬挂、计时窗不关）；渲染层乐观气泡（`turnId === -1`）的唯一收敛信号是主进程事件，**严禁**只靠 `mergeHydratedMessages` 重水合（它刻意保留 `-1` 本地消息，对本类幽灵恒为 no-op）。配套：可点元素判据必须抽成纯函数同源（`canUndoMessage`，`turnId < 0` 即「库中必无」→ 不可点），乐观写入必须打可判定标记而非依赖 id 形态猜测。

312. **自动任务运行详情「取消剩余」三阶段演进式状态机契约（强制）**：自动任务运行详情（桌面端 `RunDetailModal` 与移动端 `RunDetailSheet`）针对温和取消（Gentle Cancel，不杀在途回合只停后续派发）场景，右侧操作控件必须实现三阶段状态机与无跳跃排版：① **可操作态（`run.status === 'running' && pendingCount > 0`）**：展示可点击线框胶囊 `[ 取消剩余 ]`（点击在途呈现 11px `BrandSpinner` 并禁用防重）；② **已生效只读态（`run.status === 'running' && pendingCount === 0 && canceledCount > 0`）**：原地无缝切换为不可点击中性弱墨徽标 `已取消剩余`（保持同宽同高无边框底衬，严禁仍显示可点按钮误导用户，亦严禁突兀消失造成视口坍塌；向用户如实提供取消成功的正反馈并解释下方条目的已取消状态）；③ **终态与边界隐退**：运行终态（`run.status !== 'running'`）取消相关控件全部隐退不占位（如有失败项由底部通栏按钮 `[ 重试失败项 (N) ]` 接管）；初始全并发且无排队项（`pending === 0 && canceled === 0`）直接不渲染任何取消控件，杜绝误导用户可强杀在途会话。

313. **错误卡恢复入口双态分流契约（强制）**：会话错误恢复入口严禁把「回合失败（提问未得到应答）」与「引擎运行时失败（启动/握手超时等，提问早已结案）」混为一个出口 —— 旧实现无条件 `retryLast` 重发最后一条 `user` 消息，会在引擎握手超时后把用户上一条已获回答的提问原样再发一遍（重复提问事故）。判据必须走尾扫纯函数（`SessionCard.tsx` 的 `hasUnansweredUserTurn`：最后一条 `user` 之前存在 `turn_end`（含 error 收尾）即已应答）：未应答 → 渲染「重试」（重发该提问）；已应答/纯启动失败 → 渲染「重连引擎」（`sessionWarmUp` → 主进程 `warmUp` → `ensureRuntime` 重新 spawn+握手，**绝不往对话流发任何消息**）；错误消息尚未入库的竞态天然倾向「重连」侧（安全）。

314. **总控台无条带幽灵占位消除与看板泳道水平贯通契约（强制）**：桌面总控台（`MissionControl.tsx`）顶部全局条带（包含赛马泳道 `RaceStrip`、中断任务恢复卡 `InterruptedCronCard` 与临近定时任务 `CronStrip`）外层容器必须收敛至 `GlobalStrips` 单一容器：仅当至少存在一项真实条带内容时方可渲染外层容器（`flex shrink-0 flex-col gap-2 px-6 pb-2.5`）；无活跃赛马且无中断/临近定时任务时彻底返回 `null`，严禁在 DOM 中生成带有 `pb-3`（12px）的空节点产生幽灵占位导致看板区域意外下沉与空旷；无全局条带时三列看板卡片外框顶边缘自然承接 Header 底边（$Y = 88\text{px}$），与左侧侧栏「+ 新会话」按钮底边（$Y = 87\text{px}$）自然平齐（仅 1px 误差），卡片内部泳道标题“⚡ 执行中”文字中线（$Y \approx 110\text{px}$）与左侧 SESSIONS 行标题文字及搜索/筛选图标中线（$Y \approx 108\text{px}$）达成全屏水平基准线绝对贯通对齐。

316. **搜索面板开关单一写入者与「取反入口」防重开契约（强制）**：`chatStore.sidebarSearchOpen` 只能经唯一写入者 `setSearchPanelOpen(open, cause)` 变更（同值幂等 return，`cause` 仅作日志归因、不参与业务判断），严禁任何 UI 入口直接 `setState`；`cause` 每次真实翻转记一条 `scope=ui.search` 归因日志。取反语义的快捷键与按钮（如全局 `Ctrl+F`、侧栏搜索按钮）必须在处理器入口丢弃 `e.repeat` 自动重复事件，否则长按会以 OS 重复率逐次翻转、松手落点取决于重复次数奇偶（用户观感即「刚关掉又自己弹出来」）。`DialogFrame` 归还焦点前必须校验目标 `isConnected`（导航类关闭会卸掉整棵子树，对死节点 `focus()` 是静默 no-op）；离场期间 `ColumnOverlay` portal 宿主被摘除时严禁改挂 `fixed` 重挂 —— 子树重建会让离场动画从 0% 重播，须按「本次开启周期内宿主是否出现过」直接收摊（该记录在 `open` false→true 边沿重新起算，关闭后刻意不重置）。

329. **三端检索回车提交制与主进程异步检索让位双闸缓存契约（强制）**：全应用所有跨会话搜索视窗（桌面 `GlobalSearchDialog`、归档对话 `ArchivedView` 与移动端 `SearchSheet`）必须严格遵守「打字零请求，回车提交制」规范，彻底消灭输入防抖（debounce）在长历史库中引发的高频并发全库扫描风暴；输入框视觉值 `query` 与唯一驱动下游检索的 `committedQuery` 严格解耦，判定真源统一收拢至 `@shared/searchIntent`（`searchEnterIntent` / `isStaleSearch`）；未提交新词时结果区必须渲染微暗脏态（`opacity-55`）并挂载 `searchPressEnter` 提示，输入清空必须原子复位已提交词并清空结果（不需回车）；高亮与命中截取（`searchHighlight.query`）恒定以已提交词为准，严禁受未提交打字干扰；主进程检索（`SessionManager.search`）必须为 `async`，每扫描 `SEARCH_YIELD_EVERY = 8` 个会话必须 `await setImmediate` 让出事件循环，杜绝冻结主进程导致窗口拖拽脱节与动画卡死；索引缓存必须采用双闸（会话数上限 512 + 字节硬闸 64MB），淘汰采用 JavaScript Map 插入序 O(1) LRU 淘汰，严禁使用全量数组 `.sort()` 产生 O(n² log n) 抖动开销，运行期字节总数 `_searchIndexBytesTotal` 必须增量实时对账。

330. **极小控件翻转动效纯 2D 正射投影与图层退阶闪烁根除契约（强制）**：全应用 $\le 48\text{px}$ 的极小交互控件（如发送/中止按钮、图标切换等）翻转动效，严禁在 `@keyframes` 中直接声明 `perspective(...)` 与 `rotateY(...)` 等 3D 变换函数，防止 Blink/Chromium 建立 3D GPU 合成层并在动画结束或 class 移除瞬间发生图层退阶（Layer De-promotion）导致抗锯齿与清晰度猛烈跳变闪烁（实测边缘产生 540 字节光栅化剧变）；一律采用纯 2D 正射投影变换（`scaleX(0.2) scale(0.85)` 到 `scaleX(1) scale(1)`）进行拟真翻转，终态与 `transform: none` 逐像素 100% 相同（零差异），并必须显式声明 `both` 填充模式锁定首尾时序消除 1 帧时钟断崖；手势翻面必须复用同一 DOM 节点，严禁在手势进行中卸载节点破坏触摸目标链。

331. **报错卡分层诊断与原文出口脱敏契约（强制）**：`error` 事件的 `source`（`client`/`engine`/`provider`）/ `code` / `status` / `raw` 四字段必须在 `messageFold` 的 `error` 分支**原样透传**（全空则不产出 `detail`），严禁在折叠处只取 `message` 丢弃诊断信息；形状归一、脱敏与展示判据的**单一真源**是 `@shared/errorDetail`（`errorCardView(detail)` 供双端共用），严禁任一端再写一遍判据。`raw` 会落盘并经 RPC 下发手机端，故脱敏**必须在适配层出口完成**（不得依赖投影层）：Bearer / 键值 / JSON 字段 / 裸 JWT / 已知凭据前缀打码，任何 `scheme://` URL 剥 userinfo/query/fragment 且 **path 内凭据**另行打码，`ERROR_RAW_HARD_MAX` 硬上限；**结构化 `raw` 分支同样过脱敏与上限**（纵深防御不得只靠上游自律）；日志与 `compatAudit` 通道永不携带 `raw`。**红线：脱敏与截断的顺序不可颠倒**（先截断会把敏感值切成两半逃过正则），且 URL 匹配正则的 scheme 段必须有长度上界（`{0,31}`）—— 无上界触发 O(n²) 回溯，而脱敏跑在截断之前、调用点在主进程同步 SSE 路径，一个长错误体即可冻结整个 Electron 主进程。

341. **`-webkit-app-region` 继承化后的拖拽区可点性契约（强制）**：Chromium 152（Electron 44）起 `window-drag` / `-webkit-app-region` 是**可继承**属性，`.drag` 子树内**一切**元素默认继承 `drag`，故 `.drag` 内的交互控件豁免名单就是**可点性的唯一闸门**（漏一类即「看着能点、点了变拖窗口」）：名单必须覆盖全部原生可交互元素（`button` / `input` / `select` / `textarea` / `a[href]` / `label` / `[contenteditable]` / `[role='button']` / `[tabindex]`），新增非 `button` 控件进标题条前先确认其在名单内。`.drag` 子树内**内联渲染**（非 `createPortal` 到 body）的定位浮层必须逐个显式声明 `no-drag` —— 契约 228 的 `body > :not(#root):not([data-layer-root])` 对它们**完全无效**（既不在 body 直属、又会被继承）；`position: absolute` 与 `fixed` **同类**（实测 `.drag` 内 `absolute; inset:0` 同样产出整窗命中区），只查 `fixed` 会漏。**显式**写在 `.drag` 子树**外**的全屏层（如启动蒙层）不属继承范畴但同样产出整窗命中区，须按生命周期分支配 `drag`/`no-drag`。**body 直属的常驻容器**（如契约 445 的持久层栈 root `[data-layer-root]`）**不是浮层本体**，须以属性锚点排除在契约 228 的挖区规则外，且只在真挂了 surface 时才开闸（详见契约 228）。此类守卫**严禁写成文本扫描式假守卫**：按正则抽取待检清单必须先断言清单非空（`for (const x of []) { expect(...) }` 恒真、零断言空转），断言必须绑定**具体分支/具体元素**（`expect(src).toMatch(/no-drag/)` 在把三元两支对调的真回归下照样通过）；判据可失败性按契约 203 用变异测试自证。

356. **卡片状态表达「图形信号充足即去同义文字 · 方向指示符即交互」契约（强制）**：卡片（子代理任务卡 / Workflow 卡 / 赛马卡等同族）的进行态已由动画或图形信号表达时（金色引力星轨 `engine-orbit-ring` + 卡框描边 + 底缘 `card-sweep` 扫描线，契约 29/300），**严禁**再叠「运行中 / Running」等同义文字占用标题空间；终态无动画信号，文字是该状态**唯一**出口必须保留（判据：文字只在 `!active` 求值渲染）。同族红线：任何**方向性折叠指示符**（`ChevronRight` 等）若出现在行首，该行**必须**是可点击的折叠开关且箭头指向与真实开合态一致 —— 纯装饰性箭头（恒指向右却默认展开、且无 `onClick` / 无 `aria-expanded`）是把「可折叠」的假象写给用户，严禁。锚点：`MessageItem.workflowCard.test.tsx` / `TurnParts.workflowCard.test.tsx`（断言状态词**一律**不得出现 —— 只查「运行中」会在词条删除后恒真即假绿 —— 且同时钉星轨必须存在）。

357. **内嵌滚动容器必须显式选边「静默 / 无滚动条」契约（强制）**：全局滚动条规则给的是**桌面语义**（滑块常驻半透明、`:hover` 时加深，契约 9），而**触屏没有 hover** —— 移动端任何未挂 `.scroll-quiet` 的内嵌滚动容器都会让滑块**常驻显形**（卡片内嵌滚动区尤其刺眼）。故卡片内容区 / 预览块 / 转录容器等**内嵌滚动容器一律必须显式选边**：`.scroll-quiet`（默认全透明、交互才淡显，触屏口径）或 `.no-scrollbar`（彻底隐藏、保留手势），**严禁依赖全局默认**。新增任何内嵌滚动容器时须同步补该 class 并在锚点测试中断言其存在（jsdom 无布局，钉 className token 而非像素）。

374. **卡片聚合计数必须按生命周期分流「运行态出进度 / 终态出结局分解」契约（强制）**：卡片头的成员计数（Workflow 卡等）**严禁**在两种语义间共用同一个分数 —— 运行态分子是「已落地数」（`done | failed | cancelled` 都算），一旦 run 结束，该分数恒等于分母（除非丢帧）而**不再承载信息**，与卡头「已完成」并排读出来就是「全部成功」，把失败成员藏进折叠之下。故：**运行态** → 进度 `{done}/{total}`（进度语义成立，**刻意不改成「只数成功」** —— 否则失败时进度永远到不了满分、整体取消时显示 `0/N`，比原样更糟；分母已含子代理总数，胶囊内严禁再追加「N 个子代理」导致同数字重复拼接）；**终态** → 结局分解（`成功 N · 失败 M`，**只出非零段**）；**终态零成员** → 中性计数兜底（胶囊不得空）。分解必须含**「未完成 / pending」段**：卡终态与成员终态是**两条独立通道**（前台回合崩溃把卡收敛 `canceled` 时成员可仍停在 `running`；只有 DSH 的 run-end 会按 run 终态收口丢帧成员，Claude 侧 `task_notification` 收尾**不做**成员 sweep），缺这段会让分解之和小于总数而看不出原因。`done` 是「引擎未报告失败」口径、**不是强成功证据**（丢帧成员会被收尾修复收成 `done`），文案不得超出该口径宣称。**判据与分桶必须是跨端单一真源**（`@shared/workflowOutcome`：`workflowSummaryRender` 唯一分流 + 分桶/段序 + 四桶键名表编译期穷举），两端只做「计划 → 字典键 → 拼接」，**端内严禁再写一份 `active ? a : b`**，并须把符号收进 `scripts/check-reuse.mjs` 的 R1 名单击穿回抄。**同卡内的阶段行必须与卡头同口径**（终态阶段行同样不得留恒等 `N/N`）。**阶段行（Phase Row）状态机同理**：只有阶段内所有子代理全部真正成功（`totalAgents > 0 && doneAgents === totalAgents`）时才判定为 `isPhaseDone` 并渲染绿色对勾（`CircleCheck`）；凡包含 `cancelled` 成员的阶段绝不得误判为完成或渲染绿色对号，端内一律以中性弱墨色呈现结局分解（如「已取消 N」）。锚点：`src/shared/workflowOutcome.test.ts`、双端 `*.workflowCard.test.tsx`（断言已取消阶段绝不含 CircleCheck；可失败性自检：卡头换回裸分数或阶段行将取消计入完成必须精准转红）。

377. **限高网格必须显式声明行轨道 `auto-rows-max` 契约（强制）**：`display:grid` 容器同时带**受限高度**（`max-h-*` / `maxHeight`）与**纵向溢出**（`overflow-y-auto` / `overflow-hidden`）时，Chromium 会把**隐式行轨道**（`grid-auto-rows: auto`）压缩到恰好塞进容器而不产生滚动 —— 实测 4 列 19 项胶囊网格在 `max-height:148px` 下把 32px 行压成 24.8px，`py-1.5` 上下各 6px 内边距被吃光、`truncate` 裁剪矩形把 g/j/p/q/y 降部削平（与契约 270 同族症状，但成因是**行被压矮**而非行高设置过紧）；该压缩只在网格作为 **flex 子项**且祖先有确定高度时触发，块级父容器下不复现。故凡「网格 + 限高 + 溢出」组合**必须**显式声明 `auto-rows-max`（`grid-auto-rows: max-content`），让行保持内容高度、溢出交给容器内部滚动；锚点测试须断言该 class 与 `overflow-y-auto`、限高三者同时在场（jsdom 无排版引擎，几何判据一律以真实 Chromium 实测为准）。

378. **卡片模型漂移对账徽标去警示色与去报警符契约（强制）**：子代理任务卡模型徽标的「配置值 → 实际值」对账（`content.subagent.drift === true`，如 `sonnet → qwen3.8-flash`）是**网关映射 / 角色改写的正常对账信息，不是执行错误**，严禁使用警示色（`text-warn`）与报警符（`⚠`）—— 红/琥珀色 + 感叹号会让用户把「模型被改写」误读为「任务报错了」（2026-10-08 用户实拍反馈「sonnet -> qwen 也不用红色吧，看着像报错了似的」）。一律中性呈现：墨色 `text-ink-soft` + 既有 `bg-bg-hover` 底衬，文案保留 `配置 → 实际` 纯文本格式，诊断说明（`subagentModelDriftTip`，含「配置被引擎或网关改写」解释与审计指引）继续由桌面 `Tip` / 手机端 `title` 悬浮承载。**双端同口径**（`MessageItem.tsx` TaskCard 与 `TurnParts.tsx` TaskCard），且**只在真漂移时**改色 —— 推断值 `≈` 的弱化色（`text-ink-faint`）与引擎自报值的中性渲染不受影响（契约 218 来源诚实标记不变）。锚点：`MessageItem.subagentBadge.test.tsx` / `TurnParts.taskCard.test.tsx` 漂移用例断言 `not.toContain('⚠')` 且徽标 `className` 不含 `text-warn`。

382. **卡片跳跑重放状态与用量缓存命中语义隔离契约（强制）**：子代理/工作流等卡片内表达「本次未重新执行、直接复用先前保存结果（耗时与 token 为空/零）」的微标或状态词，**严禁使用「缓存命中」**——该词在全应用已专属于 Token/用量与计费口径（服务商 prompt/KV 前缀缓存：请求已发出且计费折扣）；同词异义会导致用户误将「没跑」读为「跑了但便宜」。必须统一使用**结局语义**（如「复用结果」/ en `reused`）；在支持鼠标悬停的桌面端配挂解释 Tip 说明「不消耗 token」，手机端等无 hover 触控端保持简洁自解释短词面，杜绝语义碰撞。

385. **多级折叠的方向指示符必须反映「生效可见性」且单次点击只兑现一个意图契约（强制）**：同一内容的可见性被**多层**开关共同约束时（如工作流卡的「卡级折叠 ∧ 阶段折叠」），箭头与 `aria-expanded` 一律取**生效可见性**（各层相与的结果），**严禁**只反映最内层的开合偏好 —— 否则外层折叠时内层一律显示折叠态，用户看不出上一击展开了哪一项、也无从预判下一击（契约 356「方向指示符即交互」在多级场景下的必然推论）。外层折叠态下点击内层标题必须**一次点击兑现一个意图**：开外层 + 展开该内层；**严禁**把首击只用于「开外层」而把内层的展开留给第二击（用户 2026-10-09 报障「点击展开一个 step 要点两下」的根因）。该状态迁移必须下沉为跨端唯一实现（`@shared/workflowCardState` 的 `toggleWorkflowPhase` / `isWorkflowPhaseVisible`），端内严禁各写一份 `open ? 翻转 : 开卡`。锚点：`src/shared/workflowCardState.test.ts` 与双端 `*.workflowCard.test.tsx`（可失败性自检：换回 `open ? 翻转 : 开卡` 必须精准转红）。

387. **卡片说明性元数据按需揭示契约（强制）**：卡片携带的说明性元数据（如 Workflow description = 脚本 `meta.description` / 调用入参）**严禁常驻卡面**（用户 2026-10-09 裁定「不适合显示」），必须由显式触发器（ⓘ）点按就地揭示、再点收起；揭示态是「看一眼就关」的瞬态 UI，**必须用组件本地态**，严禁进跨卸载持久化的展开偏好 store（契约 306 精神）；揭示条必须渲染在限高滚动容器**之外**（`max-h-*` 滚动区内会被裁掉）；双端同构（触屏无 hover，契约 346），触发器带 `aria-expanded` / `aria-controls`，说明空白串按缺席处理（`trim()` 判空与显示共用同一结果），无说明时触发器整块不渲染（不空占位）。

389. **条件 hook 静态守卫必须覆盖表达式级短路/三元契约（强制）**：`scripts/hooks-guard.mjs` 除「return 之后」与「条件块内」两式外，**必须覆盖表达式级条件求值** —— `||` / `&&` / `??` 的**右操作数**、三元两个分支、`?.()` 可选调用一律拦；左操作数恒求值、hook 结果上的 `?.`、嵌套函数内的 hook 均**不得**误报（各自归属自己的函数）。此类写法前后两次渲染 hook 数量不等，会抛 React #310/#311（2026-10-07 TowerRail 实测：点「汇报」→ 会话转 `running` → 左操作数由假变真 → 第二个 `useChatStore` 被短路跳过 → 行条被错误边界隔离成报错卡）；门禁须带 `--selftest` 正/反例自检并接进 `ci-static`。

390. **行内等宽与无衬线混排必须基线对齐契约（强制）**：同一行内混排**等宽**（id / 数字 / 进度）与**无衬线**（标题 / 状态）两种字体时，行容器一律用 `items-baseline`，**严禁** `items-center` —— 二者 ascent/descent 比例不同，固定 `leading-*` 下 `items-center` 只把**行盒**居中、基线仍差约 2px（2026-10-10 逐像素实测：`M1` 基线 y=17 而状态基线 y=19，用户报障「M1、0/6 没和其他的水平对齐」）。无基线语义的槽位（表情 / 图标）保留 `self-center` 做光学居中，不参与基线对齐。⚠ **大尺寸自绘图形徽章（如 ≥20px 圆片）作为行首主视觉锚点的独立卡片行除外**（如赛马角色行）：此类行由徽章高度定义，必须统一走 `items-center` 并配合 `leading-none`，严禁使用 `items-baseline` 导致徽章在中文字体度量下严重下沉错位。

405. **双端长文编辑弹层必须就地呈现图片附件草稿契约（强制）**：桌面 `ExpandDialog` 与手机端 `ExpandedInputSheet` 的编辑区一律为「卡片壳 + 顶端图片草稿行」（与主输入卡同款几何：桌面 `ImageThumb` 56px 自适应换行 / 手机 44px 横向滚动 + 角标正向锚定），`textarea` 铺满卡片剩余高度并按「有图 `pt-1.5`、无图 `pt-3` / `pt-3.5`」切换呼吸间距；点缩略图开灯箱、删除与主输入卡**共用同一份草稿 state**（严禁弹层内另存一份副本）。弹层遮住主输入卡后必须自带加图通道（桌面：Ctrl+V + 整窗拖放 + 仅图片的文件选择器），发送门禁**严禁只看文本**（纯图片可发 —— 契约 123 的放行面必须含长文弹层）。

409. **双端 Mermaid 图放大查看复用灯箱与透明底注入契约（强制）**：双端 `MdMermaid` 图表就绪后的「放大查看」必须复用既有图片灯箱（桌面 `attachments.tsx` Lightbox / 移动 `Lightbox.tsx`），缩放、平移、关闭与返回键体系零重写，严禁另造缩放弹窗；透明底 SVG 进灯箱前必须经 `@shared/mermaidSvg.mermaidLightboxDataUrl` 注入当前主题 `--bg-panel` 底色矩形再作 data URL（否则移动端黑色遮罩下浅色主题文字不可读），独立尺寸归一化（`standaloneSvg`）与 PNG/SVG 导出、灯箱共用该唯一真源，严禁两端各抄。

414. **非主程序浮窗「不占任务栏/Dock」必须走平台分流单一真源契约（强制）**：桌面萌宠、伴随气泡与失焦通知浮窗一律经 `src/main/windowHints.ts` 的 `nonTaskbarWindowOptions()` 构造，**严禁**在调用点裸写 `skipTaskbar` —— 该开关三平台都不可靠：Linux 是 no-op（2026-10-11 真机实测 `_NET_WM_STATE` 无 SKIP_TASKBAR、libwnck `is_skip_tasklist()=False`）、Windows 走 `ITaskbarList::DeleteTab` 对「创建即隐藏 + 反复 show/hide」的浮窗不持久（任务栏按钮会随窗口再次显示回来）、macOS 是空实现；故 Linux/Windows 走窗口类型 `type:'toolbar'`（`_NET_WM_WINDOW_TYPE_TOOLBAR` / `WS_EX_TOOLWINDOW`），macOS 走 `hiddenInMissionControl`（Dock 本就按 App 单图标，逐窗可排除的只剩 Mission Control）。内置浏览器「弹出到独立窗口」是用户显式弹出的正式窗口，任务栏条目属其应有行为，**不得**套用该 helper；接线由 `windowHints.test.ts` 的静态源守卫钉住（三处创建点必须出现 `...nonTaskbarWindowOptions()` 且不得残留裸 `skipTaskbar:`）。

420. **动态活动行前缀彩色 Emoji 与双层流光遮罩解耦契约（强制）**：全应用「正在做什么 / 进行到哪一步」等动态活动文本（如总控台 `SessionCard` 与移动端 `SessionCard` 的 `activity`）若包含前缀彩色 Emoji（如 `✅`、`❌`、`⚠️`、`🎯`、`🚀` 等），**严禁**将 Emoji 包含在 `.activity-text` 遮罩内 —— Chromium/WebKit 的 `-webkit-background-clip: text` 提取的是 Emoji 的 Alpha 通道，彩色方块 Emoji 的 Alpha 通道为整块实心矩形，高光扫过会使方框瞬间闪黑遮蔽勾选；必须统一使用 `@shared/format` 的 `splitPrefixEmoji` 将前缀 Emoji 剥离至独立 `<span>` 渲染，仅对后续正文挂载 `.activity-text` 与 `data-text` 流光，确保彩色 Emoji 恒定保真、正文平滑流光且截断正常。

421. **总控台定时任务条带双列自适应排布与两行封顶折叠契约（强制）**：桌面总控台（`MissionControl.tsx`）临近定时任务条带（`CronStrip`）为防止横向留白荒废及垂直侵占核心工作台，条带任务容器必须使用响应式双列网格（`grid grid-cols-1 md:grid-cols-2 gap-x-4 gap-y-0.5`）；行容器内边距紧缩为 `px-1.5 py-0.5`；当临近任务多于 4 项时触发两行封顶折叠保护（默认仅呈现前 4 项），顶栏提供展开/收起切换开关，严禁因多任务纵向堆叠推挤下方活跃工作台。

430. **变更行中性标注 chip 单一真源契约（强制）**：变更面板与变更条对 `externalModified` / `formatting` 的标注必须共用 `ChangesBar` 导出的 `ChangeEntryChips`（唯一渲染真源），显示「外部已改 / 纯格式 / 含格式」中性 chip；严禁把 `verified` 做成主列表徽标。chip 必须可换行且不与 accepted/多会话/评论徽标抢位，说明文本走 `Tip`/`sr-only`，不用原生 title。

431. **工具结果归属分层契约（强制）**：工具结果的呈现形态由其**生命周期**决定，严禁混用：**卡** = 有生命周期的产物（子代理任务、workflow、产物与审阅等，跨帧推进且终态有意义）；**行** = 一次性查询（读文件、搜索、命令、`ListAgents` 花名册等，答完即止）；**面板** = 会话级持续状态（用量、后台任务台账、变更清单等）。工具结果**不得作为正文的兄弟块**塞进消息流。连续工具活动必须进**活动组**并按类别计数；同签名快照以 `×N` 折叠且必须支持逐条展开；后台跨回合工具**不入组**。**带图工具（`read_image` / `generate_image` / MCP 截图）照常入组**，其缩略图必须挂在**工具行的行级折叠**内（桌面 `ToolLine` 的 `ToolImages` 只在该行展开时渲染），严禁在折叠态以正文兄弟块常驻露出；桌面带图行折叠态必须有常驻图片标识，组摘要按**图片张数**单独计数（`N image(s)`，不计成 file）。活动组尚未收口期间缩略图可就地可见（挂活动窗下方），组一收口即随折叠收起。

441. **输入框上方行条（TopRails）右侧对称贴边与悬停滑出隐藏契约（强制）**：全应用输入框上方行条（`ChangesBar` / `PlanWidget` / `TowerRail` / `ContextOverflowRail` / `ShadowGitRail` / `BackgroundRail` 等）必须遵循统一右缘范式：外层声明 `group`，主行与展开子项右侧统一 `pr-3`（12px，与左侧 `pl-3` 完全对称），**严禁再为隐藏按钮常驻预留 32px 槽位** —— 支持隐藏与不支持隐藏的行条右缘必须同为 R-12，否则同类行条外凸 20px。隐藏按钮由 `railRow.tsx` 的 `dismiss` 插槽统一渲染：常态 `-ml-2 w-0 opacity-0 pointer-events-none` 净占 0px，`group-hover` / `focus-within` 时滑出 20px 并淡入，配 `<Tip>` 说明；展开子项不另留隐藏槽。**具体几何与槽序以契约 542 为准**：方向箭头紧跟标题/角标并位于主行按钮内，指标与动作常态贴 R-12。**旧口径「`pr-8` 常驻 32px 隐藏槽 + `absolute right-1 top-1/2` 右上角按钮」已废止**，严禁按旧式回退。

444. **固定锚点下拉 / 浮层滚动关闭判据契约（强制）**：所有监听全局 `scroll` 的下拉与浮层，只有滚动目标为触发元素祖先容器 / 文档，或触发元素已卸载时才允许关闭；弹层内部滚动与无关容器滚动（如聊天正文流式自动滚动）必须忽略，避免已打开的下拉被页面其它独立滚动区打断。共享实现统一走 `src/renderer/src/hooks/useDismissOnAncestorScroll.ts`，禁止各组件另写「见 scroll 即关」判据。

445. **桌面浮层 airspace 统一契约（强制）**：桌面端一切模态、灯箱、全屏视图与会伸进右侧 dock「网页」原生 `WebContentsView` 区域的下拉菜单，必须复用统一浮层件 —— 会话列内浮层/对话框走 `ColumnOverlay` / `DialogFrame` / `OverlaySurface mode="column"`（`DialogFrame` 与 `ColumnOverlay` 均委托 `OverlaySurface`），全屏模态走 `OverlaySurface mode="window"`，锚定菜单走 `PopoverSurface`；**不存在 `auto` 模式**，列内/全屏由调用点显式声明，禁止按 dock 是否出现动态切换挂载目标（会重挂整棵子树、丢表单状态并重播动画）。严禁再写裸 `fixed inset-0` 或 `createPortal(..., document.body)`（守卫例外仅限 `scripts/airspace-allowlist.json` 的浮层原语 owner 文件，或元素显式声明 `data-airspace-safe="<理由>"`）。airspace 登记必须自动：`airspaceStore.register({kind,source})` 为引用计数（overlay / popover / view 三类），`useAirspaceLayer` 用于视图级与面板内层登记，`OverlaySurface` window 模式自动登记 overlay reason 并渲染右下角「网页已暂时隐藏 · 关闭后恢复」提示（仅 `useNativeDockPresent()` 为真时），column 模式不登记、不隐藏网页；`PopoverSurface` 仅在自身矩形与 `[data-web-dock-placeholder]`（左缘内缩 4px）真实相交时登记 popover reason，小菜单不得无脑隐藏网页。**侧栏收展与 dock focus 是 300ms 纯位移动画，ResizeObserver 接不住**：`useAirspaceIntersection` 的 `watchLayout` 默认开启（250ms 轮询），并订阅 `sidebarCollapsed` / `rightPanels`（面板开合）/ `dockFocus` 作为即时唤起源；`PopoverSurface` 的位置与相交判定必须随同一 tick、`transitionend`/`animationend` 与轮询同步，禁止出现「菜单被原生 view 盖住却仍可点击」的陈旧态。**离场动效与隐藏原因同寿**：调用方把自己的 `useMenuAnimation().leaving` 传入 `PopoverSurface`，动画类（`overlay-in/out`、`pop-in/out`）由原语统一施加，不得因迁移静默删掉动效；Esc 关闭仍由调用方既有 handler 负责（原语不抢键盘）。各调用点必须显式透传既有 `z` / `backdropZ`，迁移不得改变层叠。**严禁**用 `WebViewState.visible` 做 airspace 判据（隐藏 view 会把 `visible` 置 false，形成「隐藏→判无 dock→改 window→再隐藏」反馈环）；`useNativeDockPresent()` 只读 `activeSessionId` / `rightPanels` / `activeTab` / `webViews.status` / `popped`。`WebBrowserPanel` 的隐藏链只允许 `useAirspaceHidden() || blocking`，新增浮层**严禁**改 `WebBrowserPanel` 的逐信号接线；弹出窗权限确认模态由主进程在 `permPending` 期间置 `popupOverlayOpen` 隐藏 popup 内页面 view、settle 后恢复（`popIn` 必须先了结挂起请求；恢复时 `fitPopup` 重放 viewport 预设），渲染层不得另开 IPC。静态守卫 `scripts/airspace-guard.mjs` 已挂 `typecheck:web` 与 CI static lane（`airspace:selftest` + `airspace:allowlist`），扫描面为 `src/renderer/src/**/*.tsx`（排除 `*.test.tsx` / `*.spec.tsx` 与 `popup/` 独立窗口页面），`--selftest` 必须覆盖根级 `App.tsx` 反例与棘轮模式；基线 `scripts/airspace-baseline.json` 只减不增，新增必须 `--allow-add --reason` 并写带日期的历史记录，allowlist 条目失效必须报「该删了」。**已知盲区**：className 完全来自运行期变量时静态分析看不见，必须改用 `data-airspace-safe="<理由>"` 或改成可静态求值的形态；运行期拼出的 fixed 层由 DEV 审计兜底。基线是**限时债务**：每条必须带 `reason` 与复核日期，新增业务代码严禁落入基线，触碰相关文件时优先偿还本文件条目（避免与契约 202「禁止半迁移」长期冲突）。DEV 现场审计 `useAirspaceAudit`（仅 `import.meta.env.DEV`，MutationObserver + 300ms trailing throttle + 文档隐藏跳过）对运行期拼出的 fixed 层兜底 `rlog.warn('airspace', ...)`；生产构建零成本，只记 tag/className/rect，不记页面正文。`airspaceHiddenHint` 为桌面专有面，移动端无此键（契约 206 的登记例外）。锚点：`airspaceStore.test.tsx` / `useAirspaceIntersection.test.tsx` / `OverlaySurface.test.tsx` / `PopoverSurface.test.tsx` / `WebBrowserPanel.airspace.test.tsx` / `useAppAirspaceViewReasons.test.tsx` / `popupOverlay.test.ts` / `useAirspaceAudit.test.tsx` / `scripts/airspace-guard.test.ts`。

460. **渲染期粘尾开栏拆分契约（强制）**：模型把开栏粘在正文行尾（`正文:```cmd`）时，CommonMark 会把紧随的裸闭栏误当新开栏，导致其后整篇正文被吞进代码块；`normalizeMarkdownForRender` 必须先经 `splitGluedFenceOpeners`（`@shared/mdFence` 唯一实现）把「非空白正文 + 3+ 反引号/波浪线 + 合法语言标识」拆成「正文行 + 开栏行」——只插入换行、不改字符，逐处拆分并重扫配对，且仅在确实多配平一对且未制造新未闭合围栏时生效。行内提及（标记前有空白）、空 info、代码块内部字面量一律不动；严禁在渲染层另写第二份粘尾判据。

453. **工具卡主体保真与活动组文件计数契约（强制）**：工具卡主体（命令原文 / 搜索 pattern / 文件路径 + 行区间）在 `called` 帧确定后，终态帧不得用裸工具名覆盖；搜索与命令行对象取主体原文，不按路径分隔符截断。当 `title` 退化为裸工具名或与动词同义（如 `Globbed glob`、`Grepped grep`、`Read read`、`Edited edit`、`Ran bash`）时，`toolLabel` 先尝试从 JSON 参数 / `command` 抢救真实目标，仍冗余则省略 `object` 仅显动词；双端工具行与活动窗行的命中数 `matches` 统一以 `· N` 紧邻目标（或动词）排布，严禁对尾随徽章挂 `ml-auto` 推至视口右缘悬空。活动组摘要的 `files` 按**唯一文件**计数（同文件全文 + 区间读多次只算 1），read 行显示行区间；压缩标题启发式只对 `toolKind` 缺省 / `other` 生效，已知类型以 `toolKind` 为权威。

466. **子代理执行过程放大入口图标同构契约（强制）**：全应用所有子代理与工作流（`TaskCard` 卡头、`WorkflowCard` 成员行、移动端 `TurnParts`）的「放大查看执行过程」入口，必须统一使用 `Maximize2`（对角双向展开箭头 `⤢`）图标，严禁混用 `FileSearch` 等文件类图标破坏视觉同构；展开卡片内的次级入口亦保持统一使用 `Maximize2`，不得在图标之外额外堆叠文字 `⤢` 符号（契约 356「图形信号充足即去同义文字」）。

470. **看板切引擎链折叠的代表成员判据契约（强制）**：总控台与桌面萌宠共用的会话展示集（`@shared/boardSessions` 的 `collapseChainedAncestors` / `selectBoardSessions`）折叠 `chained` 切引擎分支时，严禁沿用「存在子分支即隐藏祖先 / 只留最新叶子」的静态规则：家族内存在 `running` / `awaiting` 成员时，必须按终态谱系（无 chained 子分支的末端）各保留一名活动中成员（并行活动分支各出一卡、同链父子去重），全部结束时才收敛为最近活动的一名（`updatedAt` → `createdAt` → 深度）；`error` / `interrupted` 不参与「活动中优先」。折叠只沿 `chained` 边回溯，遇普通 fork 立即停止，严禁跨 fork 边界吞掉父卡。

476. **浅色暖黄主题单一明度阶梯与输入/终端全场景禁纯白契约（强制）**：桌面浅色模式遵循单一色相暖黄米调（$H \approx 45^\circ \sim 48^\circ$），严禁混入纯冷白（`#ffffff` / `#fffef8`）破坏色温统一；`--bg-input` 必须严格收敛在温润象牙暖纸阶梯（`#fcf8ec`，明度 $L \approx 95.7\%$，居于主底 `--bg: #fffcf0` 与面板 `--bg-panel: #f9f6ea` 之间），全应用对话输入框（`Composer`）、全屏长文放大框、终端（`TerminalPanel` xterm 引擎与容器）、新建会话选择框（`NewSessionView`）、所有 `<Select>` 组件触发框与其弹出选项菜单（`role="listbox"`）、用量与上下文小窗等一律统一消费 `--bg-input`；处于画布层（`--bg-canvas: #f0ecdf`）的设置页侧栏搜索框等控件禁止使用 `--bg-input` 制造突兀白块，必须使用 `--bg-panel`（`#f9f6ea`）平滑融入侧栏底色。（米色阶具体数值已于 2026-11-19 由契约 625 重塑为「暖白宣纸 × 暖云石」，一律以 `index.css` `:root` 现行值为准；本条「层级消费关系」与「禁纯冷白 `#ffffff`」口径不变。）

480. **消息内容平面层叠隔离与视口控件不可穿透契约（强制）**：桌面消息内容根必须建立独立层叠上下文（`contentRef` 挂 `isolate`），内容内部任何 `z-index` 只在本平面内比较，严禁越过滚动区抢占贴底按钮、QuestionPin、TurnRail 等视口控件；严禁用抬高视口控件 `z-index` 的方式与内容层比大小。全局模态/灯箱仍由 `LayerRoot` / `LayerSurface` 的语义优先级与打开序列统一管理，业务组件不得自建全屏层。**反向同理（2026-11-05 补齐）**：视口级顶部通知（Toast / 回退进度卡 / 设置生效 / 网页通知）必须挂在视口层（App 根或 `document.body` portal），严禁在消息内容平面内就地渲染 —— `isolate` 会把它们的 `z-index` 锁死在本平面，被同列 `QuestionPin` 与右侧面板按 DOM 顺序覆盖（回归锚点 `UndoConfirmDialog.test.tsx`）。

491. **弹窗顶栏与操作栏去实体硬线契约（强制）**：桌面模态弹窗的顶栏（标题行）与操作栏（按钮行）**一律不得**挂载 `border-b` / `border-t` 实体分割线 —— 弹窗边界只由卡片自身的 `border border-line` + `shadow-2xl` 表达，顶栏与正文、操作栏与正文之间的分隔一律靠留白节奏（`px-4 pt-3.5 pb-2` / `px-4 py-2` / `px-4 pb-3.5 pt-2`）承担；弹窗右上角关闭/取消钮必须为 1:1 正圆圆钮（契约 234），不得出现方块悬浮底。

492. **双端输入框上方行条栈单一注册表与行条壳单一真源契约（强制）**：输入框上方「行条栈」（合流 / 定时任务去向 / 发送队列 / 待办 / 赛马 / Workflow / 后台任务 / Goal / 画面观测 / 塔 / 影子 git 判拒 / 上下文超窗 / 变更）的**顺序**、**可见性**、**分隔线**必须全部由**同一份注册表**推导，严禁平行枚举：① 注册表 = 容器内一个 `const railSlots: RailSlot[] = [...]` 数组（`@shared-ui/components/RailStack` 的 `RailSlot`：`id` / `active` / `render(separator)`），**数组下标即渲染顺序**（契约 80 的相对序从此是数据，不是注释与调用顺序）；② 可见性判据与容器空壳守卫共用 `anyRailSlotActive(railSlots)`，严禁在容器里另列一遍布尔 OR；③ 分隔线由 `RailStack` 按「可见序号 > 0」推导后以 `render(separator)` 下发，调用点**严禁**再写 `separator={!!a || !!b || ...}` 前缀 OR 链（O(n²) 漏改面，插一条行条要改 n 处）；④ 行条行壳（`min-h-[34px] px-3 py-1.5 text-[11.5px]` + 20px 图标槽 + 右侧 12px 微箭头 + 单向顶线）的**唯一实现**是 `mobile/src/components/RailRow.tsx`（`RailShell` / `RailRow` / `RailRowButton` / `RailIconSlot` / `RailChevron` / `RAIL_TOP_LINE`），行条文件严禁手抄这串壳或内联顶线字面量；⑤ 行条按压反馈只许中性 `active:opacity-70`，**严禁** `active:bg-*` / `hover:bg-*`（触屏 tap 的 `:hover` 会粘滞成灰底，2026-10 用户裁决「没必要出背景色」；契约 357 同源）。全部判据由 `test/conformance/rails.conformance.test.ts` 机器守（含反例自检），`RailStack` 在 `scripts/shared-ui-registry.json` 登记、两端仅为薄 re-export 包装器（契约 455）。

495. **组件内部局部层叠上下文隔离与去穿透契约（强制）**：凡组件内部包含 relative/absolute 且设置了局部 `z-index` 的子元素（如 `Segmented` 分段选择器按钮为浮于滑动背景块之上设置的 `relative z-10`），其根容器必须声明 `isolate`（CSS `isolation: isolate`），强制建立局部层叠上下文；严禁组件内部局部 `z-index` 逃逸污染父层，避免其与外层同级或上层遮罩发生同级别后序覆盖（后渲染覆盖先渲染）等不可控的重叠穿透缺陷。

498. **全屏覆盖层视图返回行与主标题顶部轴线同轴贯通契约（强制）**：全屏覆盖层视图（桌面端 `SettingsView`、`UsageView` 及后续新增全屏覆盖层）必须遵循统一的顶部轴线规整公理：左侧「返回」操作行容器上沿为 `pt-2.5` / `top-2.5`（10px），内部按钮带 `py-1.5`（文字墨迹顶端位于 Y=20px）；右侧/主内容区大标题（$h1$）无内边距，其容器必须通过精确光学校正收敛为 `pt-[17px]`（文字墨迹顶端绝对对齐于 Y=20px，残差 0px；彻底根除因忽略按钮内边距导致标题比返回按钮高出 5px~7px 的上浮错位），标题显式声明 `leading-7`（28px）；严禁右侧内容区包裹层盲目加套 `py-8` 或将返回按钮单独做成独占行向下顶推内容导致标题出现 20px~40px 下沉阶梯错位；单栏居中卡片视图（如 `UsageView`）返回按钮浮于左上角不占垂直文档流，顶栏容器配备响应式防重叠边距（`pl-24 xl:pl-0`），保证小屏安全避让、大屏内容区与主卡片左对齐。
507. **双端输入框原地上浮与收起高度过渡与软键盘瞬移同频契约（强制）**：输入框原地上浮（`expanded`）与收起一律采用单实例原地高度插值（`ComposerExpandShell`），严禁挂载第二个弹窗编辑器导致光标、选区与行内胶囊断层；展开与收起使用契约 139 阻尼减速曲线（`cubic-bezier(0.32, 0.72, 0, 1)` / 240~360ms），外层 `bottom: 0` 锁定底栏、经 `void slotEl.offsetHeight` 强制重排与首帧提交后再挂过渡插值像素高度与独立毛玻璃背景 `opacity`，支持半途反向打断与 Windows 硬件加速防跳帧；周边内容（TopRails 等）原位不动、严禁上浮期间卸载导致入场动画重播与折叠态丢失，纯靠层叠（桌面遮罩 `z-20` / 卡片 `z-30`，移动端遮罩 `z-10` / 卡片 `z-20`，严禁使用非标准类名致遮罩反骑卡片）覆盖与自然显露；卡片恒定保持常态微阴影（移动端 `shadow-[0_2px_12px_rgba(0,0,0,0.04)]` / 桌面 `shadow-sm`），严禁擅自切换大弹窗重投影（`shadow-xl`）制造悬浮浮岛感；排版层彻底废除全局 `pr-11`，整篇正文右边缘全程垂直齐平，双端卡片内部（含右上角）彻底不渲染任何浮动展开/缩小图标或折角弧线（杜绝遮挡正文与窄框弧线方向反置），全部收敛至底栏工具区；展开落定态切换为自适应宿主高度（移动端 `height: 100%`，桌面端 `height: calc(100% - 28px)`），使移动端软键盘收起/弹起与桌面端窗口纵向缩放原生 0ms 瞬时贴合全屏，绝不卡死在半屏像素定高，且收起点击瞬间不坍塌；收起落定瞬间（`transitionend`）严禁在 React 提交 `phase='collapsed'`（卸载 `data-composer-floating`）前抢先将 `style.height` 清空为 `''`（否则多行文本瞬态暴涨或短文本瞬态塌缩造成 1 帧跳变闪烁），高度必须维持目标像素值直到 `phase === 'collapsed'` 的 `useLayoutEffect` 中同帧原子清空；卡片外框与槽位外框必须恒定保持 `flex flex-col`（收缩态同样不得退回 `block`：原生 `textarea` 会按行内基线排版多出约 5px 降部留白，落底瞬间向上回弹）避免收起落定时切换为 block 触发 Blink 重建布局树；等高占位盒高度必须扣除浮动槽位自身顶部内边距（外层恒带 `pt-1`），严禁与容器内边距叠算致卸载占位盒瞬间高度跳变；半途反向打断优先采用测量前的 DOM 实时高度防 auto 污染；严禁对软键盘开合叠加 CSS 缓动导致输入法脱节。

511. **单行活动项左轴 22px 同轴与流尾指示器 RowIconSlot 居中契约（强制）**：全应用单行活动项（工具折叠摘要 `ToolSummary`、思考行 `ThinkingBlock`、单条工具行 `ToolLine`、流尾 `Working` 指示器）图标必须统一包裹在 $14\text{px}$ 定宽居中插槽 `<RowIconSlot>` 内，行容器间距恒为 `gap-2`（$8\text{px}$）；使图标几何中心恒定锁定在 $x = 7\text{px}$ 轴线，文字首字母左缘恒定锚定在 $x = 14 + 8 = 22\text{px}$ 纵轴绝对垂直平齐，严禁裸放图标或缩小 gap 造成移动端文字错位。

514. **桌面端 TopRails 与正文全列 16px 视觉切点绝对同轴对齐契约（强制）**：桌面输入框上方行条外框（`TopRails`）严格遵循正文 16px 视觉切点（`COMPOSER_TOP_RAILS_MX = 'mx-4'`、`COMPOSER_TOP_RAILS_EXTRA_INSET_PX = 0`），与正文（`CHAT_CONTENT_COLUMN`）、提问/审批列、过程折叠分隔线（`WorkedRow` 下方的 `border-t`）以及输入框排版完全同轴 0 偏差平齐；严禁 TopRails 单独额外内缩（如 18px），避免导致正文边缘、工具卡与横向分隔线在视觉上向外悬空突出 1~2px。回归锚点 `ChatColumnAlign.test.tsx` 必须同时断言正文内容基准与 rail 外框绝对 0px 偏差。

515. **流尾活动组驻留与永久后继单次收拢契约（强制）**：活动窗展开条件必须是「组内存在在途条目 || `holdOpen`」，`holdOpen` 只由 `@shared/turnFold.applyTailHold` 在「宿主 `turnActive === true` 且 `hasTailOpenActivityGroup(messages)`」双重门控下写给最末 `tools` 项；宿主状态只以布尔注入，shared 严禁读 store / `session.status`。未答 permission、空白流式正文、todo 行、thinking 为透明项不封口；正文首字 / planDoc / 独立产物卡 / `ask_user` / user / system / error / `turn_end` 到达即封口且只自动收拢一次，已封口组不得二次自动展开。驻留期间流尾 `Working` / 派发 / 排队指示器必须静默（同一 `turnActive` + 尾组判据），`streamItemEqual` 必须比较 `holdOpen`，保证封口翻转不被 memo 吞掉。

520. **思考行单行锁高与同行实时预览契约（强制）**：双端思考行（桌面 `ThinkingBlock` / 活动窗 `CompactRow`，移动 `ThinkingBlock` / `ThinkRow`）默认单行展示（含流式）：流式不自动展开正文、结束不自动折叠，活动窗行高恒 20px，思考开始 / 结束不得产生高度差；折叠态仅在流式中展示 `@shared/thinkingPreview.thinkingPreview` 的同行步进预览（最新已完成段落首行 / 在写短句），思考结束后行外预览收拢不外露（返回空串，防思考碎片噪声泄漏，折叠箭头紧挨状态文案，用户按需点开查看全文）；流式预览使用干净单行 `truncate` 省略，彻底移除右缘渐隐遮罩（短句完整不擦半截，超宽句右边界干脆省略），外层与按钮强制 `w-full min-w-0`（防 button 默认 fit-content 撑破容器），展开思考视窗恒定 3 行不回挂旧行，严禁端内另写提取逻辑（`check-reuse.mjs` REPEAT_DENYLIST 登记）。只有用户点击才展开 `ThinkingRevealWindow` 全文，且展开后不得随流式结束自动合拢；`data-thinking-preview` / `data-thinking-body` 为回归锚点。

524. **侧栏会话定位落点与折叠容器滚动隔离契约（强制）**：侧栏定位请求（总控台 / 通知 / 全局搜索等）只允许写侧栏列表自身 `scrollTop`，目标行居中并上下保留上下文，严禁用 `scrollIntoView`（`nearest` 会贴边，且会连带滚动折叠组的隐藏滚动容器）。折叠容器必须用 `overflow: clip`（`overflow: hidden` 会成为可编程滚动容器）；定位需等行坐标与 `scrollHeight` 稳定后再滚，滚动后短窗校正布局漂移，用户滚轮 / 点按 / 键盘介入即放弃校正；分页组定位放大必须为目标下方多留上下文行。回归锚点：`Sidebar.reveal.test.tsx` / `revealScroll.test.ts`。
526. **悬浮子菜单两侧同一事件族契约（强制）**：由「触发行 + 飞出浮层」组成的悬浮菜单（侧栏快捷新建的 dsh 模式浮层、齿轮语言/主题二级菜单等），触发行与浮层的进入/离开必须统一使用 pointer 事件（`onPointerEnter` / `onPointerLeave`），严禁一侧 mouse、一侧 pointer —— 同一物理移动浏览器**先**派发 pointer 事件（浮层 `pointerenter` 置 hover）、**后**派发兼容 mouse 事件（触发行 `mouseleave` 清 hover），「一步跨进浮层」的落定态反而变成「已离开」，宽限计时器一到浮层自收（用户观感 = 鼠标刚移入就没了）。回归锚点 `Sidebar.enginePickDshPreset.test.tsx` 的「指针一步跨入模式子菜单后必须保持展开」用例：按真实派发顺序（pointer 先、mouse 后）断言跨入后仍展开、离开后仍收起。
542. **桌面输入框上方行条（TopRails）对称网格与行壳具名插槽契约（强制）**：桌面所有行条（`ChangesBar` / `PlanWidget` / `ShadowGitRail` / `BackgroundRail` / `TowerRail` / `ContextOverflowRail` / `CronRail` / 发送队列 / Goal / 赛马 / 工作流 / 合流条）的横向几何**只允许**来自唯一网格 —— `|--12--|--16--|-8-|<标题/角标 [›/⌄]><--- 弹性摘要/留白 --->|--[actions]--|--③指标列--|--12--|`（`pl-3` → ① 类别图标槽 16px → gap 8 → ② 标题首字恒定 X=36 → 方向箭头紧跟标题/角标 → 弹性摘要 → 行内动作簇 → ③ 指标列 → `pr-3`）。**数值与完整类名字面量单一真源在 `src/renderer/src/components/railLayout.ts`**（`RAIL_PAD_X_PX` / `RAIL_RIGHT_SLOT_PX` / `RAIL_METRICS_RIGHT_PX` = 12，`RAIL_DISMISS_SLOT_PX` = 20）；**DOM 结构与点击绑定唯一实现是 `src/renderer/src/components/railRow.tsx` 的 `RailHeaderRow` —— 它只收具名插槽**（必填 `icon` / `title`，选填 `badge` / `summary` / `actions` / `metrics` / `onClick` / `expanded` / `trail` / `dismiss`），内部固定 `icon → title → badge → chevron? → summary|spacer → (dismiss) → actions → metrics → (dismiss)` 唯一顺序；业务行条**严禁**自拼 `children`、严禁手写 `pl-3 pr-3` / `pl-9 pr-3` / `pl-3 pr-8` / `pl-9 pr-8` / `absolute right-1 top-1/2` / `h-4 w-4 …` 等几何字面量，亦**严禁**自行 import `ChevronRight` / `ChevronDown` / `RailChevron` 造折叠箭头（豁免仅 `WorkflowRail` 大窗分页与 `Composer` 的非行条下拉）。硬口径：①**方向箭头 `RailChevron` 紧跟标题/角标、位于主行可点 `<button>` 内**（展开 `rotate-90`），行右端不再有独立箭头列 —— `data-rail-trail` / `data-rail-trail-toggle` 与 16px 尾标槽已整体废止；②**`actions` / `metrics` 是主行可点 `<button>` 的平级兄弟**，严禁塞进主行按钮内部（否则 `<button>` 嵌套 `<button>` 非法、内层点击冒泡触发同一个 `setOpen(v => !v)` 两次正负抵消，实测「处理」按钮永远展不开），动作簇恒在指标列左侧；③**隐藏钮滑出不得让可交互按钮位移**：无 `actions` 时滑出在最右缘（仅纯展示指标左让 24px），有 `actions` 时固定插在动作簇左侧 `[dismiss][actions][metrics]`，交互按钮常态与 hover 位置恒定；④**常态零右侧空槽**：无 `dismiss` 与有 `dismiss` 的行条右缘同为 R-12，展开行与主行同一网格（正文恒 36px、指标恒 R-12）；⑤次级说明一律走 `<RailHint>`（`pl-9 pr-3`）。回归锚点：`src/renderer/src/components/RailAlignment.test.tsx`（原语几何 +「箭头在标题后且在主行按钮内」+「actions 在指标列左侧且与主行平级」+「dismiss 常态 0px / hover 滑出 20px 且不推挤 actions」+ 真实行条贯通）、`test/conformance/rails.conformance.test.ts`（源码字面量禁令 / 登记表逐字段消费 / `railSlots` 挂载集合反查 / 桌面星轨）、`BackgroundRail.test.tsx`、`Composer.queueAlign.test.tsx`、`RaceStatusPill.render.test.tsx`、`ChangesBar.chips.test.tsx`。

547. **内嵌终端尺寸自适应与垂直滚动条安全避让契约（强制）**：内嵌终端（`TerminalPanel`）的列数与行数计算必须基于宿主容器净可用内容区（`availW = clientWidth - paddingLeft - paddingRight`），严禁使用第三方自适应库未扣除父容器 padding 的原始值；且必须恒定预留垂直滚动条安全间隙（`TERMINAL_SCROLLBAR_GUTTER = 14px`），确保文字最右列（尤其是全角双宽字符）与浮动在右边缘的滚动条之间恒有清晰呼吸间隔，绝对杜绝像素级重叠遮挡。回归锚点：`TerminalPanel.test.ts`。

548. **侧栏极窄响应式宽度与 Grid 折叠容器 min-width 零撑宽契约（强制）**：侧栏（最小宽度 224px）中的会话列表折叠容器（`.group-collapse` 与 `.group-collapse > .group-collapse-inner`）必须显式声明 `min-width: 0`；禁止缺省留空为 Grid 规范默认的 `min-width: auto`，防止内部包含单行 `truncate` 文本（`white-space: nowrap`）时按 `min-content` 无限撑宽外层容器、导致行尾 loading 状态指示器与项目操作按钮（DotMenu / EnginePick）横向溢出出侧栏视口。侧栏 `<nav>` 滚动容器必须补充 `overflow-x-hidden` 双重阻断横向溢出；会话行根节点与项目组头部必须声明 `min-w-0`，行尾操作按钮必须声明 `shrink-0`。回归锚点：`src/renderer/src/components/Sidebar.narrow.test.tsx`。

549. **总控台卡片各行图标同轴中线对齐与 22px 纵轴契约（强制）**：总控台会话卡片（`SessionCard`）各行行首图标（头行引擎图标、指标行上下文圆环 `ContextRing`、Goal 预算条 `Target` 图标）几何中心必须严格统一锁定在 $x = 7\text{px}$ 纵垂线上（包裹在 $14\text{px}$ 定宽居中插槽 `<RowIconSlot>` 内或保持 $14\text{px} \times 14\text{px}$ 居中结构），行容器间距恒为 `gap-2`（$8\text{px}$）；正文与次级进度条（如 Token 预算水位条 `pl-[22px]`）必须严格锚定在 $x = 14 + 8 = 22\text{px}$ 纵轴绝对垂直平齐；严禁对 Goal 预算条等单行信息盲目套用内嵌背景框（如 `bg-bg-hover/60 px-2`）或裸放 emoji 字符导致图标向右偏心产生梯级错位。回归锚点：`src/renderer/src/components/mission/SessionCard.goal.test.tsx`。

560. **工具活动窗顶栏四态与等待期停扫停表契约（强制）**：活动窗顶栏状态必须由 `@shared/toolPresentation.resolveActivityWindowHeader` 单一真源按「真实在途条目 ⊕ 会话审批 ⊕ 后台活跃」推导，严禁端内按组历史累计类别（`activityLeadKind(counts)`）直出动词：审批阻塞优先 → 静态琥珀点 + 无流光 `Waiting for approval`；在途阻塞等待工具（`wait` / `wait_agent` / `WaitFor*` / `TaskOutput` / `bgWait`，命令类除外）或工具全完而 `bgPending` / 后台台账仍活跃 → `Waiting`；仅 `holdOpen` 驻留的纯模型间隙 → `Working`；`Running` / `Exploring` 只按当前仍在跑的非等待工具判定（无流式思考时才可判等待）。仅真实进行中允许 `.tool-scan` 扫描线与 `N steps · Xs` 走表，其余三态必须退为静态 1px 线（`data-tool-divider`）并冻结计时只留 `N steps`；顶栏 22px 与 3 行视窗高度不变（ΔH = 0）。回归锚点：`src/shared/toolPresentation.test.ts`、`src/renderer/src/components/MessageList.thinkingFold.test.tsx`、`mobile/src/components/TurnParts.thinkingFold.test.tsx`（`data-activity-mode` / `data-activity-awaiting-dot` / `data-tool-divider`）。

562. **总控台等高网格卡片底部动作贴底对齐契约（强制）**：总控台会话卡片（`SessionCard`）根容器必须恒定 `flex min-w-0 flex-col`（`min-w-0` 不可省，防 `truncate` 标题撑宽 flex 子项），卡内底部动作区（如 `column === 'interrupted'` 的「继续处理」按钮）必须包在 `mt-auto pt-2` 容器里贴底，严禁作为流式子节点（`mt-1.5`）跟在内容后——`data-mc-*-grid` 是 `xl:grid-cols-2` 的等高网格（默认 `items-stretch` 拉平同排），内容高度不一时（归属行有无 / 摘要折行 / 进度与 Goal 条差异）富余高度会全部积在按钮**下方**，同排两张卡的按钮落不到同一水平线。回归锚点：`src/renderer/src/components/mission/SessionCard.status.test.tsx`。
566. **额度剩余可视化：去进度条 + 通道木桶水位图 + 右对齐同轴契约（强制）**：多账号 × 多通道 × 多窗口的额度展示（用量页 Antigravity / Oh My Pi 账号行、账号池设置卡）**一律不得**为每个时间窗画占满整行的横杠进度条（每屏十余条横线淹没真正要关注的 `0%`）；剩余量以**百分比数字**为主体，并按剩余比例三档着色（`>30%` 健康绿 / `11–30%` 警示琥珀 / `≤10%` 耗尽红），色阶判据必须由**共享层单一真源**给出（`@shared/antigravity.antigravityQuotaTone`），双端不得各写一份阈值。若为通道引入图形水位指示，**水位高度必须取该通道所有窗口的最小剩余比例 `min(5h, 7d)`**（单窗口通道自然等于自身），与后端「任一窗口归零即通道耗尽」的木桶判定同口径 —— 严禁按单一窗口取水位（`5h` 满而 `7d` 为 `0%` 不得显示成满格绿）。额度行右对齐必须与同页套餐余量卡共用 `grid-cols-[1fr_auto_auto]` 基准（左列 `1fr` 承通道名/水位图，右列贴卡片右边缘，百分比右对齐、倒计时左对齐），严禁把数值整体内联左挤。回归锚点：`mobile/src/components/UsageStatsTab.antigravity.test.tsx`、`src/shared/antigravity.test.ts`。

567. **赛马状态行条可隐藏与 Toast 撤销按钮防折行契约（强制）**：输入框上方的**赛马状态行条**（桌面 `RaceStatusPill` / 手机 `MobileRaceStatusPill`）必须与同族行条（待办 / 变更 / 工作流 / 后台任务 / 塔）**同构接入隐藏记忆** —— 隐藏签名一律走 `@shared/raceNotice` 的 `raceNoticeSignature`（阶段 + 状态 + `updatedAt`），签名变化即自动复活（隐藏不得变成永久静音）；桌面槽位空壳守卫与行条渲染必须**同源消费可见性判定**（隐藏后不留空壳边框），手机端隐藏落库前**复核签名**，离场动画窗口内状态有进展则不落库、不弹「已隐藏」Toast（严禁谎报）。**Toast 的操作按钮（撤销等）严禁换行或被压缩**：必须 `inline-flex shrink-0 items-center justify-center whitespace-nowrap`（固定单行），文案列 `min-w-0` 吸收折行，容器与左侧文案垂直居中对齐；长文案 + 按钮共处时容器改大圆角矩形（`rounded-[20px]`），**严禁用 `rounded-full` 药丸把按钮挤成竖排多行**。回归锚点：`src/renderer/src/components/race/RaceStatusPill.render.test.tsx`、`mobile/src/components/RaceStatusPill.render.test.tsx`、`mobile/src/App.toast.test.tsx`。

570. **悬浮提示外部关闭出口与存活兜底契约（强制）**：通用悬浮提示（`src/renderer/src/components/Tip.tsx`）**严禁只依赖触发元素的 `pointerleave` 收起** —— 浏览器在切窗、拖拽区吞事件、行重排换走节点时会漏派发该事件，提示将永久滞留。必须：① 待触发 / 可见态的 Tip 经**同一同步路径**（`show()` 与锁定升格）登记进全局活跃注册表，由注册表统一挂载捕获 `pointerdown` / `pointermove`、`blur`、`visibilitychange` 与待触发期 `scroll` 监听，无活跃 Tip 时零监听；② 外部 `pointerdown` 立即收起且**不得** `stopPropagation` / `preventDefault`（外部按钮点击与其它浮窗照常生效），落在 `interactive` 浮层内部或 `pinOnClick` 触发元素本体的点击不收起；③ 指针既不在触发元素也不在 `interactive` 浮层内时兜底收起，处于 180ms 跨越间隙宽限内者保留宽限不抢先瞬关；④ 待触发期须校验触发器仍连接且可见，不得弹出幽灵提示。回归锚点：`src/renderer/src/components/Tip.test.tsx`。

590. **引擎兼容性 / CLI 未认证告警禁止侵入对话视图契约（强制）**：`compatAudit` 降级与 CLI 未认证的提醒**只允许**出现在全局不打断通道 —— 侧栏齿轮黄点、设置 › 引擎诊断卡（`CompatAuditCard` / `EngineCliVersionSection`）、按指纹去重的一次性 warning Toast；`ChatView`（及移动端会话页）**严禁**挂常驻告警横幅 / 条带，因为它会持续挤占对话正文列的纵向空间，且同一告警在每个会话重复出现（2026-11-17 用户反馈「不要挂到每个对话里」）。新增告警面必须复用上述三通道，回归锚点 `src/renderer/src/components/ChatView.compatBanner.test.tsx`。

599. **今日用量悬浮小窗余量行三列同轴契约（强制）**：小窗内所有余量行（`Kimi` / `MiniMax` 时间窗、`Antigravity` 通道、`DeepSeek` 余额）必须共用同一纵轴基准 —— 供应商列定宽 `w-[70px]`，行内一律 `grid grid-cols-[1fr_48px_62px] gap-x-2 items-center`（左列 `1fr` 名称左齐 / 中列 `48px` 百分比右齐且 `%` 逐行同轴 / 尾列 `62px` 的倒计时或可用号比 `justify-end` 贴齐卡片右缘，与顶部今日用量数字同一条右基准线，列间 `gap-x-2`），余额行 `flex-1 justify-between` 让金额贴右缘；严禁各供应商自行内联定宽导致右缘参差留白（2026-11-18 用户报「右侧空了一块」）。**尾列宽度必须按最长倒计时文案取值、严禁照短文案估算**：`countdown()` 会产出 `18h16m`（两位小时，≈55px）与 `2d3h`，`justify-end` 下装不下就向左压撞中列 `%`（2026-11-18 Kimi 周窗 `95%` 被 `⏱18h16m` 压住，故 `54px → 62px`、中列 `50px → 48px`、小窗容器 `292px`）。**Antigravity 通道行口径必须走共享真源** `@shared/antigravity.antigravityPoolQuotaSummary`（单号木桶 `min(5h,7d)`、多账号按拥有该通道的已配置账号集合取均值、该通道冷却或受限槽记 0 且不误伤同号其他通道、可用号 > 0 时保底 1%、通道名恒为 `Claude` / `Gemini`），端内严禁再写一份聚合或阈值；单账号无倒计时且上方无兄弟时间窗行时收拢为 `grid-cols-[1fr_auto] gap-x-2`，不硬留空列；共享网格类必须是**导出常量** `FLYOUT_QUOTA_GRID_CLS`，测试与实现同源断言、禁止在测试里另抄类名。回归锚点：`src/renderer/src/components/UsageQuota.antigravity.test.tsx`。
611. **双端深色墨色护眼区间与标题/粗体提亮分层及附属面同源契约（强制）**：深色模式墨色必须同时满足「护眼有上限 + 阶梯等距 + 标题分层」—— `--ink` 对 `--bg` 对比度收敛在 **10.5~12:1** 护眼区间（取暖灰白 `#cecdc3` ≈11.0:1，对齐 VS Code Dark Modern `#cccccc`；严禁回到 14.6:1 近白 `#eceae3` 造成长文刺眼），三阶 CIELAB 相邻差 ≥10 且两段差值互差 ≤2（现 `82.23 / 70.42 / 60.35`，ΔL* 11.81 与 10.07），`--ink-faint` 在最亮深色底 `--bg-active`（`#363330`）上 ≥4.0:1（现 4.01:1；该面为大块底色、非文字承载面）、`--bg-input` 上守在 5.0–6.0:1 占位符区间（现 5.24:1）；Markdown 标题（`h1~h4`）与重点加粗（`strong`）在深色下必须**微提亮一档**至 `#e4e2da`（≈13.53:1，较正文 ΔL* ≥6），且 `[data-mode='dark'] .md-body a strong` 显式 `color: inherit` 保住加粗链接的品牌色。色值改动必须**双端与附属面一次性同源**（`mobile/src/styles/index.css`、`src/main/windowTheme.ts` 原生标题栏 `symbol`、`src/main/webbrowser/annotationLayer.ts` 的 `PALETTE.dark`、`src/renderer/popup.html` 的 `--bar-fg` / `--input-fg`、`resources/notify-popup/notify-popup.html` 的 `[data-mode='dark']`、`src/shared/appScrollbar.ts` 的暗底探测墨色与 `SCROLLBAR_INK_ON_DARK_BACKGROUND`），漏任一附属面都会出现「主窗已降亮、浮窗仍纯白」。同源断言必须**按各文件的 dark 块分块解析后比对**（严禁整文件 `toContain`：其他分支或注释里出现同值会假通过），并对独立注入样式表单独断言占位符变量绑定、对深色标题/粗体单独断言提亮值，锚点 `test/typography.test.ts` 与 `src/shared/appScrollbar.test.ts`。

623. **定宽网格列承载 i18n 文案与操作控件契约（强制）**：凡用固定像素列宽（如 `grid-cols-[20px_minmax(0,1fr)_124px_64px_156px]`）做多行严格对齐的台账/列表，列宽必须按**该列最长中英文案**取值，严禁只按中文长度校验就认为塞得下 —— 同一列内**只允许一个**宽控件（状态胶囊与主按钮不得并排），超长标签一律 `max-w-full truncate` + `<Tip>` / `title` 兜底，严禁 `shrink-0` 无界撑开（`justify-end` / `justify-center` 下溢出会穿透相邻列，中文版不触发、只在英文界面暴露）。语义补充优先收进既有控件的 `Tip`（如「由更新器判断」挂在「检查并更新」按钮上），不新开列、不新塞胶囊。回归锚点：`src/renderer/src/components/EngineCliVersionSection.test.tsx`。

625. **暖色浅肤「暖白宣纸 × 暖云石」色彩学约束与附属窗口同源契约（强制）**：桌面浅色（`ThemeMode = 'light'`）八档表面 token（`--bg-input` / `--bg` / `--bg-panel` / `--bg-canvas` / `--bg-hover` / `--seg-track-bg` / `--line` / `--bg-active`）必须同时满足：明度严格单调递减、主阅读纸张 ↔ 侧栏画布 ≥ `1.09:1`、**三通道对称等差 `R - G === G - B` 且 `R - B ∈ [2, 6]`** —— 只许「压黄度 / 收敛色度」，严禁靠整体加黄压暗来做「护眼暖调」（`G - B > R - G` 会让 CIELAB `a*` 转负、色相滑入 `h > 90°` 绿黄，`R - B ≥ 7` 则大面积呈「黄屏滤镜」且与纯白肤的温差被误读成全主题发黄）。改色必须**一次性同源**到全部附属面：`src/main/windowTheme.ts` `THEME_CHROME.light.bg`、`src/main/notify/NotifyPopupWindow.ts` `POPUP_BG.light`、`src/main/webbrowser/annotationLayer.ts` `PALETTE.light`、`src/renderer/popup.html` 浅色工具条、`resources/notify-popup/notify-popup.html`、`resources/slotbot/bubble.html`，漏任一附属面即出现「主窗已换、浮窗仍旧黄底」。回归锚点：`src/renderer/src/styles/themeTokens.test.ts`（阶梯单调 / 对比度 / 三通道等差与暖度上限 / 六处附属面同值同源）。

640. **双端共有行条（TopRails）规格单一真源（强制）**：桌面与手机共有的行条，其类别图标与文案口径一律登记在 `src/shared/topRailsRegistry.ts` 的 `TOP_RAIL_SPECS`（图标按 `TopRailId` 唯一锁定，平台确需不同必须带 `divergenceNote`），行条文案优先走 `src/shared/i18n/` 共享基座；移动端主行必须用 `mobile/src/components/RailRow.tsx` 的 `RailHeaderRow` 具名插槽（`icon` 必填，禁止自由 children 拼装、禁止把折叠箭头或 loading spinner 放进图标槽）。行条隐藏统一走 `mobile/src/hooks/useRailDismiss.ts` / `useAsyncRailDismiss`：210ms 离场期内必须复核最新签名与 `disabled`，异步版 Toast 只在真正落库成功后弹、撤销锁在落库后才更新。回归锚点：`test/conformance/rails.conformance.test.ts`、`mobile/src/hooks/useRailDismiss.test.tsx`。

648. **设置搜索命中锚点与白色肤高亮去黄契约（强制）**：`settingsRowScore` 里 `data-settings-section` 只作上溯边界、评分恒 0，且文本命中与 `data-settings-hint` 隐藏说明命中都必须在收集阶段显式跳过 —— 没有行包装的提示文本只能落到最近的卡片 / 段落，严禁把整节 `<section>` 染成高亮框；`[data-settings-section-title]` 命中必须补呼吸内边距且 `box-shadow: none`，`[data-settings-group]` 内首 / 末行按外层 `rounded-xl` 同心。白色肤 `[data-mode='white']` 必须为 `.settings-search-hit` / `.search-flash` 显式覆盖为 `--info` 冷色高光，严禁继承米色肤 `--accent` / `--accent-soft` 在白底渲染黄框（品牌金仍只用于主操作按钮与选中态）。回归锚点：`src/renderer/src/components/SettingRow.test.tsx`、`src/renderer/src/styles/themeTokens.test.ts`。

649. **行条（TopRails）只报态势、不放任务级破坏性动作契约（强制）**：后台任务行条（桌面 `src/renderer/src/components/BackgroundRail.tsx` / 手机 `mobile/src/components/BackgroundRailPill.tsx`）的展开行只保留任务信息、正文定位与「回传结果」入口，**严禁渲染逐任务中止 / 暂停 / 删除按钮**（`[data-xagent-cancel]` 一类别再出现）；任务取消统一走正文内联 `TaskCard` 停止按钮或子代理过程抽屉，宿主取消通道 `registerSubagentCancelHandler('xagent:', …)` 与 `BackgroundTaskView.cancellable` 语义保持不变。回归锚点：`src/renderer/src/components/BackgroundRail.xagent.test.tsx`、`mobile/src/components/BackgroundRailPill.test.tsx` 必须断言展开行无中止钮且失败任务 error 摘要仍可展开。

655. **行条展开区人读列与内部键契约（强制）**：行条展开区（如 Swarm 计划区 `threads` / `tasks`）左侧只渲染人读标题或成员名，`threads[].id` 一类内部稳定键（`t-platform-engines`）只许作 React `key` 与 `data-*` 锚点，严禁当文本列上屏；确有信息量的成员名必须用 `min-w-0 max-w-[<N>px] shrink-0 truncate` 吸收溢出（桌面配 `<Tip onlyOverflow>`），严禁写死 `w-7` / `w-8` 定宽列 —— 真实长 slug 会按连字符折行，在 `items-baseline` 下悬成多行把整块撑高三倍。回归锚点：`mobile/src/components/SwarmPill.test.tsx`、`src/renderer/src/components/SwarmRail.test.tsx`。
659. **Composer 动作位置、排序与宽度退避单一真源契约（强制）**：双端输入框动作的位置偏好与排列顺序必须由 `src/shared/composerLayout.ts` 按**设备维度**（`desktop` / `mobile` 各自一份 `{ placements, order }`，不再按引擎拆开配置）驱动，在设置「通用」页「输入框功能区设置」统一编辑并按共享能力表标注非通用动作（`resolveComposerActionEngineSupport` / `formatComposerActionEngineNote`），并在设置页以「所见即所得」编辑：常驻展开的 `+` 菜单面板与模拟输入卡互为拖放目标（`resolveComposerWysiwygZones` / `resolveComposerWysiwygDropIndex` / `buildComposerWysiwygDropPatch` / `buildComposerZoneTogglePatch` 单一真源），附典型宽度预览（`DESKTOP_PREVIEW_CARD_WIDTH` / `MOBILE_PREVIEW_CARD_WIDTH`，`MOBILE_COMPOSER_BAR_METRICS` 由 `platform` 自动选用）与超限软提醒；动作位置只允许 `inline` / `menu` / `auto`（`auto` 仅放大输入框），**手机端 Option B：常规动作只允许 `menu`**；浏览器控制、电脑控制与账号入口只存在于真实 `+` 菜单（固定入口、不进可配置动作集，设置页预览不得把固定入口画成可拖拽行），端内不得另写 placement、顺序、能力名单或像素阈值。设置页的模拟输入框必须与真机同构：底栏只画纯图标按钮（名称 / 引擎限制 / 窄宽折叠说明走悬停提示，不得写按钮文字或常驻 `←` / `→` / `×` 微按钮），预览行不得比真机多出装饰控件。排序同时驱动底栏左到右顺序、加号菜单顺序与窄屏退避优先级；宽度不足时按共享求解结果（活跃态优先保留 + 靠前排序先留）逐项退入加号并保留菜单可达（手机端内联语音按钮锚定发送钮左侧，但语音**不是可配置动作**：`hasVoice` 仅按 `settings.stt.enabled` 预留槽位），模型与发送死守，收起/展开保留 ±6px 迟滞；Swarm 入口走 `composerSwarmKind`（Kimi KAP 为会话级 RPC 开关，Antigravity 为发送时 `/swarm` 前缀开关，不伪造能力位）。远端 `settings.update` 只放行手机档案（含 `mobile: null` 整端重置）与 `mobileActiveShortcuts`，仅含桌面或全非法手机项的补丁不得落盘空 `{}`；**跨端复制已下线**（两端不同构，不得再引入）；旧版 v1 `composerLayout` 经 `SCHEMA_VERSION` `1 → 2` 迁移无损折叠。设置页与输入框 `+` 菜单的每一行**必须整行可点**（内层状态胶囊 `stopPropagation` 后复用同一回调，严禁只把小胶囊当唯一入口），行文案 `whitespace-nowrap` + 图标与微标 `shrink-0`、弹层按 `max-w-[calc(100vw-16px)]` 限宽，长条目单行不折行；动作下发一律带当前输入框的 `sessionId`，不得回落全局 `activeSessionId`。加号菜单活跃指示只允许**整钮着色**（桌面 `text-accent` / 手机 `var(--accent)`），**严禁**在 `+` 右上角挂金点或角标；活跃判定必须排除「已经内联显示的动作」（如 `expand` 为 `auto` 且已展开时不得点亮 `+`，只在它真的被收进菜单时才计入）；输入框展开态的折叠图标（双端底栏与各自 `+` 菜单内）一律品牌金（`text-accent` / `var(--accent)`），与激活模式图标同一套语言；权限活跃判据统一走 `isComposerPermissionActive(engine, current, defaultPermissionMode)` —— 按引擎值域收敛后比较，**偏离用户全局默认档才算激活**（单档引擎恒不激活，设置未就绪前不得先点亮）。手机端「激活模式显示快捷图标」开关必须与它所控制的模拟输入框同处一张卡（`divide-y` 一体，说明用常驻副标不用折叠 hint），预览舞台不得为对齐而窄于所属设置卡。回归锚点：`src/shared/composerLayout.test.ts`、`src/renderer/src/components/Composer.layout.test.tsx`、`mobile/src/pages/session/SessionComposerFooter.layout.test.tsx`。

661. **会话级长耗时操作在途态保活与就地进度契约（强制）**：切号等耗时数秒的会话级异步操作，在途状态（目标值 + 单飞锁）**必须**上提到 store 并按 `sessionId` 索引（桌面 `chatStore.antigravityAccountSwitching` / 手机 `remoteStore` 同名），在入口行、子菜单/抽屉目标行与 `+` 按钮上以 `BrandSpinner` + `.activity-text` 就地呈现；目标行必须 `aria-busy` + 保持满透明度（`bg-accent/[0.06] cursor-wait`），**严禁**对在途目标行套 `opacity-45` 置灰（那是「不可点」语义）。浮层卸载不得丢失反馈：收起菜单后入口行与 `loading` Toast 继续显示（`loading` 类型 Toast 缺省 `duration: 0` 不自动消失、完成后被结果 Toast 原地替换），同一会话在途期间禁止重复发起。

665. **跨节点装饰线端点必须对齐图标簇真实圆心契约（强制）**：容器内用绝对定位画跨节点装饰连线 / 弧线（如 `src/renderer/src/components/race/RaceCircuit.tsx` 的修复回环支线）时，横向锚点必须取**图标簇真实圆心** —— 节点行前几格是 `flex-1`、簇靠左 `w-16`（64px），故圆心 = `i × S + 32px`（`S` = 一格宽），**严禁**用槽位等分 `(i + 0.5) × S` 或「两节点正中间」一类比例近似（估错即整体偏移半格，2026-11-24 实测 720px 宽右偏 33px）。线条带 `border` 描边时左右各按 `borderWidth / 2` 内缩，使**描边中线**落在圆心；只有真等宽网格（手机端 `grid-cols-6`）才能用格中心公式。回归锚点：`src/renderer/src/components/race/RaceCircuit.test.tsx`（按 480 / 720 / 960 三档容器宽断言描边中线 = `i × S + 32`，jsdom `calc` 规范化两序皆认）。
667. **定宽节点簇内阶段标签必须单行契约（强制）**：容器宽度被几何锁死时（如 `src/renderer/src/components/race/RaceCircuit.tsx` 的节点簇 `w-16` —— 该宽度同时决定圆圈中心 `i × S + 32px` 与修复回环弧 `LOOP_LEFT` / `LOOP_WIDTH`），节点标签必须 `whitespace-nowrap` 按簇中心单行呈现，**严禁改簇宽去迁就英文文案**（改宽会连带推翻连线与弧线几何，见契约 665）。中文 2–4 字与英文 `Dual / Triple planning`、`Cross-rebuttal` 一律单行，长英文向簇两侧留白溢出。回归锚点：`src/renderer/src/components/race/RaceCircuit.test.tsx`（遍历六节点断言标签 `className` 含 `whitespace-nowrap`）。

668. **行条展开区主标题与说明分块契约（强制）**：行条展开区（如 Swarm 计划区 `plan.goalTitle` / `plan.goalLine`，来源 `plan.json` 的 `goal.title` 4–8 词 / `goal.line` ≤12 词）的标题与说明是两级文案，必须各自成块级元素（`<div>` + `space-y-*`，容器挂 `data-swarm-plan-goal="1"` 一类锚点），**严禁**用 ` · ` 等分隔符拼成同一行 —— 同行串写会让副标题与标题同权重、窄屏折行位置随文案长度漂移。标题用主墨色 + `font-medium`、说明用次级墨色，长文案一律 `break-words`。回归锚点：`src/renderer/src/components/SwarmRail.test.tsx`、`mobile/src/components/SwarmPill.test.tsx`（断言容器不含 `·` 且恰两个块级子节点）。

670. **子代理转录活动窗只展开流尾驻留组契约（强制）**：子代理执行过程（卡片内 / 大窗 / 手机抽屉）复用对话流 `ActivityGroup` 时**必须**以「仅流尾组 `holdOpen` 可展开」为准（移动端经 `StreamRenderContext.activityWindowTailOnly` 注入、`SubagentTranscriptBody` 置 `true`），与桌面 `TranscriptPane` 只把末项标 `live` 同口径；**严禁**按「组内存在未收口条目」逐组展开 —— 历史组会因一条残留 `in_progress`（引擎重复下发 / 迟到帧）永久停在 `Exploring` 并持续走表。主对话 / 赛马泳道不受该开关影响，历史组一律折为 `Used N tools` 一类摘要。回归锚点：`mobile/src/components/SubagentTranscript.test.tsx`（历史组折为摘要、仅尾组保持活动窗）。

671. **设置「关于」页元数据单一真源契约（强制）**：产品元数据一律取真源 —— 版本 / 构建时间 / 作者 / 协议 / 仓库地址由 `electron.vite.config.ts` 从 `package.json` 读入并注入 `__APP_VERSION__` / `__BUILD_AT__` / `__APP_AUTHOR__` / `__APP_LICENSE__` / `__APP_REPO_URL__`，运行环境与平台取 IPC `appInfoGet`（`app.getVersion()` + `process.versions` + `process.platform` / `arch`）；**严禁**在界面写死 `v0.1.0` 一类版本号，也严禁手写引擎清单（一律由 `useEngineOrder()` 派生）。构建时间展示统一走 `@shared/dates.formatBuildTime`（契约 52）。回归锚点：`src/renderer/src/components/SettingsAboutPane.test.tsx`（动态版本 / `appInfoGet` 不可用时回退编译期常量 / 全量引擎矩阵）。

675. **等宽居中网格的选中态只许单一视觉通道契约（强制）**：引擎选择网格（移动端 `EnginePicker` 多选档、桌面 `XAgentPopover`）的选中态只能由抬升白底块表达（`bg-bg` + 阴影 + `text-ink`，可访问性走 `aria-pressed`），**严禁**在格内尾部追加对号 / 勾号等第二枚标记 —— 网格是等权均分的定宽格（契约 265），额外标记不参与均分，会把已选格的「图标 + 文字」整体推离列轴；列表行式的「当前值」勾号（如契约 102 的模型列表）不属此列。回归锚点：`mobile/src/components/EnginePicker.test.tsx`、`src/renderer/src/components/composer/XAgentUi.test.tsx`。

678. **动画星轨与静态内容必须分层契约（强制）**：天体星轨动效（`PlanetOrbit` / `.engine-orbit-ring` + `.brand-sparkle` 的常驻 SVG 动画）必须与承载静态内容（圆片底色、节点编号、状态文字）的容器拆为**兄弟节点**，外层另给 `isolate` 与显式 z 阶梯（底线 `z-0` / 静态内容 `z-10` / 星轨 `z-20`）；**严禁**把动画 SVG 嵌在带 `scale-*` 缩放、`transition-all` 或 `box-shadow` 的容器内部 —— 移动端 Chromium 会把动画子层独立合成，静态圆片与编号可能整层丢失、只剩星轨绕中线转（2026-11-24 手机端赛马步骤条第 3 步实测）。静态容器的过渡一律 `transition-colors`，不用 `transition-all`。回归锚点：`mobile/src/pages/RacePage.test.tsx`（圆片内无 `svg`、星轨为兄弟节点且带 `circle[r="15"]`）。

685. **对话流里程碑节点卡轻底衬与去横线契约（强制）**：对话流里不属于正文的里程碑节点（如赛马完成结果 `RaceResultDivider`）必须渲染为**通栏成块的轻卡片** —— `rounded-2xl` + `border-line/40` 极淡描边 + `bg-bg-hover/65` 底（与用户提问气泡同一 `--bg-hover` token 再压一档），**严禁**加 `shadow-*` / 语义色底 / 整卡品牌金，也**严禁**只用「左右 1px 横线 + 居中一行小字」表达节点（长文流里与正文分隔线同形，窄屏折行时两侧横线被压成 0 宽只剩裸文字）。节点内容一律 `w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1` 居中折行，**禁止**内层 `shrink-0` + 两侧 `flex-1` 的横线结构；双端同构并挂 `data-race-result-card` 锚点。回归锚点：`src/renderer/src/components/MessageItem.raceResult.test.tsx`、`mobile/src/components/RaceResultCard.test.tsx`。

695. **Antigravity 账号身份标识单一真源契约（强制）**：槽位号对用户一律显示为 `#N` —— 双端 i18n `antigravityAccountN` 是唯一文案真源（`#{n}`，中英同形），列表 / 菜单 / 预热 / 用量页均从它派生，**严禁**再散写 `账号 N` / `Account N` 字面量；账号行首行必须前置 `shrink-0` 的 `#N` 微角标再接**保留完整后缀**的邮箱（长邮箱只许截自己，不得吞掉槽位号）。主进程一切用户可见的账号公告与提示（自动切号、预切、迁槽、熔断、登录引导、前置校验错误）**必须**经 `formatAntigravityAccountLabel(slot, slotEmail?.(slot))` 输出 `#N (email)`（无邮箱退化为 `#N`），严禁只报裸槽位号让用户自行对表。回归锚点：`src/shared/antigravity.test.ts`、`src/main/engine/antigravity/antigravityRecovery.test.ts`、`src/main/engine/SessionManager.antigravity.test.ts`。

697. **用户提问气泡下标记行单行不折行契约（强制）**：气泡下方的 `sentAsGoal` / 跨引擎委派标记行（`@shared-ui` 的 `UserMessageFlagBadgeView`）必须挂在与气泡宽度约束**并列**的位置（桌面气泡 `max-w-[80%]`、手机 `max-w-[85%]` 之外），行容器 `flex-nowrap max-w-full min-w-0`：Goal 项 `shrink-0 whitespace-nowrap`、委派文案 `min-w-0 truncate whitespace-nowrap` —— 长目标文案（`已请求跨引擎委派 · Antigravity (gemini-4-hydrogen · xhigh)` 及多目标）只许单行末尾省略，**严禁** `flex-wrap` 折成多行，也严禁徽标反过来把短气泡撑宽。截断兜底只在端内注入（共享件经 `wrapXAgentLabel` 插槽保持纯净）：桌面 `Tip onlyOverflow` 悬停出全文，手机保持单行省略。回归锚点：`src/shared-ui/components/XAgentViews.test.tsx`、`src/renderer/src/components/composer/XAgentUi.test.tsx`、`mobile/src/components/XAgentMobileUi.test.tsx`。

698. **锚定菜单项图标与文案防挤压契约（强制）**：菜单项（如桌面 `DotMenu`）的图标槽必须包 `<span className="flex shrink-0 items-center justify-center">`（二次确认态勾号同槽），文案必须 `min-w-0 flex-1 truncate`；**严禁**让图标与 `whitespace-nowrap` 长文案并列争抢宽度 —— 图标（13px）是 flex 里唯一可收缩项，会被压到 3~4px 并经 `preserveAspectRatio="xMidYMid meet"` 等比缩放成一枚灰点，用户看到的是「图标消失」。菜单外框宽度上限只许取视口夹紧值（`max-w-[min(18rem,calc(100vw-16px))]`）、高度取 `max-h-[min(70vh,var(--popover-avail-h,70vh))]`，并按契约 445 走 `PopoverSurface` + `fitViewport`（左右两侧都夹进视口、下发可用高），严禁自写 `createPortal` + `dropStyle`。回归锚点：`src/renderer/src/components/DotMenu.test.tsx`、`src/renderer/src/components/PopoverSurface.test.tsx`。

699. **纤细可点元素命中区独立虚扩契约（强制）**：以 2~3px 细线 / 小色块表达的装饰或状态元素一旦承担点击职责（如文件预览右侧 `DiffOverview` 变更概览条标记、代码区滚动条滑块），命中区必须**独立虚扩到 ≥16px × ≥16px**，视觉尺寸与位置一寸不动 —— 色条仍保 3px 宽并按 `innerTop = barTop - hitTop` 居中回原比例位、内层置 `z-10`，外层按钮**不得建立 stacking context**（禁挂 `opacity` / `transform`），否则相邻标记的透明热区会盖住可见色条的点按。虚扩后的底缘必须钳在容器内（`Math.min(…, height - hitH)`），**不得侵占** `--code-scrollbar-hit` 让出的横向滚动条命中区；顶部可留 ≤6px 外扩让首行标记可点。回归锚点：`src/renderer/src/components/workspace/FilePreview.toolbarAndDiffOverview.test.tsx`。

700. **对话内账号视图契约：看额度与切号解耦 · 槽位升序 + 打开自动居中 · 全窗报恢复时间 · 双窗入口胶囊（强制）**：对话内 Antigravity 账号列表（桌面 `AntigravityAccountSubmenu` / 手机 `MobileAntigravitySessionSwitch`）**恒按槽位升序**（`antigravitySessionSwitchOptions` 只 `a.slot - b.slot`）—— 参考读数、禁选项、当前槽一律**不得**按可用性/Pro 重排分组，当前账号靠「打开瞬间一次性居中定位」进入视窗：只改列表容器 `scrollTop`（`@shared/scrollReveal.computeCenteredScrollTop`），**严禁** `scrollIntoView()`；每次打开只定位一次，用户滑动、搜索或额度推送刷新后不得抢回滚动（手机 `SelectSheet` 主体必须挂在 `<Sheet>` 内部，否则 `open: false → true` 的延迟挂载会让首帧定位落空）。**「看 / 刷额度」与「切号」必须解耦**：回合进行中只禁其他槽的切号点击，抽屉与子菜单照常可开，全量刷新与单槽刷新全程可用（不得整段 `disabled` 封住入口），单账号平台出只读「当前账号」入口而非整行消失。**可读性与可切性必须分开表达**：降透明度只属于「此槽不可用」语义 —— 手机 `SelectSheet.keepOpacityWhenDisabled = opt.selectable`、桌面子菜单只在 `!opt.selectable` 时挂 `opacity-45`，回合进行中 / 切号在途的可用槽保持满透明度、仅禁点击。**额度明细必须逐窗口报恢复时间**：`antigravityQuotaSummaryChannels` 的逐窗口 `resetsText` 只看「有未来 `resetsAt`」，**不限百分比**（`ANTIGRAVITY_QUOTA_COUNTDOWN_MAX_PERCENT = 30` 只留给通道级回退 `pickLowQuotaResetsAt`），无倒计时的行留占位列保对齐；`+` 菜单入口胶囊同屏直显当前模型通道的 `5h/7d` 双窗（`antigravityChannelBadgeWindows`，如 `#12 · 84%/65%`，429 冷却仍回落单值 `0%`），展开后的账号行再给通道级 4 列明细。回归锚点：`src/shared/antigravity.test.ts`、`src/renderer/src/components/Composer.addMenuAccount.test.tsx`、`mobile/src/components/SelectSheet.test.tsx`、`mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx`。

701. **行条标题栏只报主体与态势契约（强制）**：行条（TopRails）主行只承载主体名与态势（如 `Swarm` + `N 在跑 / K 已停止 / done/total 完成` 或「待命」），**严禁**把展开区已单独计数、且随推送频繁跳动的量（如 Swarm 消息板 `postCount` → 「N 条消息」）再拼进主行；主体名中英同词（`Swarm` 不写「Swarm 协作」），不得让中文多出一层同义后缀。标题徽标宽度只受行尾态势占宽约束（`min-w-0 truncate`），**严禁**写死百分比上限（如 `max-w-[38%]`）—— 主行宽被固定比例切走后，窄屏长标题只会被压成 `Complete ...`，而态势旁仍留空档。展示裁剪不得动摇隐藏语义：snooze / 自动重现签名继续依赖 `headSeq` / `postCount`。回归锚点：`src/renderer/src/components/SwarmRail.test.tsx`、`mobile/src/components/SwarmPill.test.tsx`（断言标题恰为 `Swarm`、汇总不含「条消息」、零业务成员回落「待命」、手机徽标无 `max-w-[38%]`）。

706. **桌面流式热路径渲染成本契约（强制）**：`text.delta` / `thinking.delta` 驱动的桌面组件必须同时满足三条 —— ① selector 只许返回稳定引用或原始值：**严禁**在 selector 里 `.filter` / `.map` / `|| []` 造新引用，需要派生列表时走「结构等价则复用旧数组」的稳定化 selector（`SessionUsageChip` / `PermissionSheet` / `WorkflowRail` / `BackgroundRail` 为范式），纯正文增量不得让消费者重算；② 传给 `memo` 子树的 props 必须身份稳定（内联渲染器按 `sessionId` 缓存、回调走 `useRef` + `useCallback`，如 `ChatView.onBeforeJump`），否则 memo 形同虚设；③ 全文重解析只许按序列号节流，且节流必须挂在**真正承重的子树**上（`MdRender`：64 ms 窗口 + `components` 与 `<ReactMarkdown>` 子树一并 `useMemo`，只节流入参而不 memo 子树等于没节流），DOM 测量 / `ResizeObserver` 一律 ≥200 ms 节流，图表类流式收尾不得清空已有渲染结果（禁闪白、禁强关用户已打开的灯箱）。回归锚点：`src/renderer/src/components/streamingPerf.test.tsx`、`src/renderer/src/components/MdMermaid.test.tsx`。

713. **就地展开的增量面板必须自己滚入视窗契约（强制）**：列表 / 设置卡内由点击就地展开的块（二次确认、行内表单、登录面板等）必须在挂载后的 `requestAnimationFrame` 里把自己滚进可滚祖先的安全可视区 —— 桌面逐层抵扣（`scrollElementIntoScrollableAncestors`），手机只滚最近一个可滚祖先并跳过 `overflow: hidden` 页面壳；一律只改容器 `scrollTop` / `scrollTo`，**严禁** `scrollIntoView()`（它连锁滚所有可滚祖先）。目标已在安全区内时不得产生多余滚动（位移 < 1px 直接跳过），回调执行前先校验 `el.isConnected`。回归锚点：`src/renderer/src/components/AntigravityAccountsCard.test.tsx`、`mobile/src/components/settings/AntigravityAccounts.test.tsx`。

718. **行条展开态主行不复读展开区单条明细契约（强制）**：可原地展开的 TopRails 行条（后台任务 `BackgroundRail` / `BackgroundRailPill`、等待发送队列 `QueuePanel` / `QueueRailPill` 等）在「可展开 ∧ 已展开」时，主行只承载主体名与数量态势（如 `后台任务 (N)`）以及行内动作（如 `回传结果 (N)`），**严禁**再拼展开列表里某一条的标题（`summary`）与其单条指标（事件数 / 耗时，`metrics` / `trailing`）—— 展开区已完整展示该字段，复读既与列表项视觉重复，那枚耗时又只是单条任务的时长、脱离列表会被误读成总耗时；收起后立即恢复。不可展开态（计数兜底 counts-only、仅有待回传动作）不受此约束，指标列置空时右缘仍由行壳 `pr-3` 守住 `R-12` 线，动作簇与隐藏钮滑出槽不位移。回归锚点：`src/renderer/src/components/BackgroundRail.test.tsx`、`mobile/src/components/BackgroundRailPill.test.tsx`。

721. **应用级全局控制态只上标题栏、不进单会话 dock（强制）**：browser use / computer use 是主进程全局单例（跨会话共享写占用、锁屏与手机实时观测），其状态与启停只允许落在标题栏右侧的按需胶囊（`ControlStatusBadges`）—— `off` 且无有效占用 / 观测时整组零占位，非 `off` / 有占用 / 有观测时按项独立出现；**严禁**再往右侧 rail / `RightDock` 恢复 `browser` / `computer` tab 或按会话记忆的独立控制面板。图标语义固定分工：浏览器控制 `AppWindow`、电脑控制 `Monitor`，`Bot` 只留给 XAgent / 子代理、`Globe` 只留给内置浏览器；胶囊与弹层走 `PopoverSurface` + `no-drag`，状态转 `off` 时必须等 160ms 离场播完再卸载。回归锚点：`src/renderer/src/components/ControlStatusBadges.test.tsx`、`src/renderer/src/styles/titlebarDragRegion.test.ts`。

724. **共享行内路径标签截断优先级与操作槽位不收缩契约（强制）**：共享 `FileLabel`（文件预览顶栏 / 变更对照 `DiffView` / 变更列表 / `ChangesBar`）的截断次序固定为「弱化目录前缀先收缩截断（可收至 0）→ 文件名仅在自身超出可用宽度时才以 `max-w-full` + `truncate` 就地省略」（走全局 `.truncate` 轴向解耦，契约 270），**严禁**让文件名以裸 `shrink-0` 向外溢出盖住同行操作。同行右侧操作（`IconBtn`、`OpenInMenu` 外层、`+/-` 统计、布局切换与发送 / 清除按钮）一律 `shrink-0` 恒定保槽位，顶栏行必须挂 `min-w-0` 让收缩压力只由路径文本吸收。回归锚点：`src/renderer/src/components/workspace/FilePreview.toolbarAndDiffOverview.test.tsx`。

725. **折叠组内条目定位必须先展开再落位契约（强制）**：定位目标落在 `Worked for` / 工具组 / 快照组 / 活动窗等折叠容器内时，必须先声明式展开所在组、等精确子节点真实挂载后再滚动落位，**严禁**用反复点击 toggle 猜展开态（收起过渡期的副本会抢占末位匹配并让高亮随卸载消失）；桌面一律经 `chatStore.searchHighlight` 一次性信号由 `ChatView` 在**本会话**滚动容器内消费（精确匹配排除组容器、消费即清、每节点独立 2s 闪烁定时器、落位后 `stick.interrupt()` 打断自动贴底；后台任务 Rail 只写信号不自己滚，未挂载 `ChatView` 时才允许同步 DOM 兜底）；移动端经 `jumpTarget` 外部订阅信号（`nonce` 驱动重复点击重新展开、无定位时零重渲染）由折叠行 / 工具摘要自动展开并对超出尾部窗口的目标前放，`findJumpNode` 取最内层命中节点、高亮从外层容器平滑移交内层。回归锚点：`src/renderer/src/components/ChatView.workedLocate.test.tsx` / `src/renderer/src/components/BackgroundRail.test.tsx` / `mobile/src/pages/SessionPage.searchHighlight.test.tsx`。

726. **子代理转录编辑类工具复用主对话编辑卡契约（强制）**：子代理过程流（卡内、`Worked for` 展开行、`⤢` 详情弹窗、手机抽屉）中的编辑类工具条目必须由共享 `toolPresentationOf` 判据派发到主对话同款 `EditCard`（`toolKind === 'edit'` 或带结构化 `diff` / `patch` 均算），**严禁**退化为单行 `ToolLine`。`changeKind` 与增删统计只认引擎显式上报（契约 110），`diff` / `patch` / `locations` 一律由 `@shared/subagentEditExtract` 从显式字段或引擎入参 JSON 还原：只有路径时降为 `locations`、不得用空 `diff` 遮住正文，多文件 `locations` 不得被单文件 `diff.path` 缩窄。只读命令（如 `str_replace_editor` 的 `command: 'view'`）必须归 `read`，不得进编辑卡；回归锚点：`src/renderer/src/components/SubagentTranscript.editCard.test.tsx` / `test/transcriptCrossEnd.parity.test.tsx` / `mobile/src/components/SubagentTranscript.test.tsx`。

730. **抽屉 / 面板工具条两行制与浮层锚点跟钮契约（强制）**：工具条按职责分两行 —— 第一行只放面板级主控（tab 切换 / 清空 / 关键词过滤 / 主 CTA），第二行左侧放当前 tab 专属筛选与动作（同维度多选用无边框胶囊并附带全量计数）、右侧放跨 tab 布尔开关（与当前 tab 无关的项按 tab 隐藏）；窄态把布尔开关收进「更多」浮层并保留过滤生效黄点，主 CTA 收紧为数字 + 图标。任何浮层的锚点必须由触发钮实时 `getBoundingClientRect()` 推导并夹在宿主矩形内，**严禁**在触发钮搬位后继续沿用写死的 `right-*` 方向；同一开关组在平铺态与浮层内必须共用同一自绘 checkbox 组件（`forwardRef` 供 `<Tip>` 挂接触发器，契约 219）。回归锚点：`src/renderer/src/components/WebDebugDrawer.test.tsx`。

735. **可逆修复入口按钮中性微钮契约（强制）**：台账 / 版本列表里的回退、撤销、修复等**可逆操作入口**常规态一律用中性次级微钮（`text-ink-soft` + `border-line` 轻度底衬，尺寸跟随同行状态徽标，如行内 `h-5 w-5` / 图标 ≤11px），**严禁**套 `warn` / `err` 警示配色、放大到压过状态文字 —— 警示语义只由独立的状态点与诊断卡承担，可逆动作按钮染警示色会被误读为「该对象已出错」（2026-12-01 用户实拍：「还红色的，以为出错了」）。确认弹窗内的破坏性主按钮不受此约束。回归锚点：`src/renderer/src/components/EngineCliVersionSection.test.tsx`（断言 `[data-rollback-btn]` 为 `h-5 w-5` / `text-ink-soft` 且不含 `text-warn` / `text-err`）。

740. **contenteditable 全选判定必须按同一序列化口径（强制）**：判定「Ctrl+A 是否覆盖整个输入框」只许比较**同一个序列化函数**对输入框与 `range.cloneContents()` 克隆片段的输出（`<br>` / `<div>` 计换行、`[data-chip]` 计 `名(路径)`、nbsp 折叠成空格后 `trim`，容忍 Chromium 末尾哨兵 `<br>` / 空 `<div>`），并先校验选区非折叠、`rangeCount > 0` 且落在输入框内；**严禁**直接比较 `el.textContent` 与 `Selection.toString()` —— 后者对 `<br>` / `<div>` 产出 `\n`，且跳过 `user-select: none` 的胶囊文字，多行或带胶囊时全选必被误判成部分选择（图片附件在 editable 之外，随之不进剪贴板；2026-12-01 用户实报「多行正文 + 图片，Ctrl+A/C 跨会话粘贴图片全丢」）。回归锚点：`src/renderer/src/components/ChipInput.copyCut.test.tsx`、`test/composerMultilineCopyPaste.chromium.test.ts`。
744. **会话级布局态按 sessionId 隔离与对账契约（强制）**：会话内可调布局态（如右侧 dock 面板宽度）必须落在独立叶子 store 并按 `sessionId` 持久化，**严禁**把会话内拖拽写穿到全局 `settings.*` —— 全局设置只提供「未覆盖会话」的默认值，双击把手清除本会话覆盖回到默认。覆盖必须随会话删除与权威列表对账清理、跨会话派生（切引擎换新 id / 采纳分支）时显式继承；拖拽帧只改组件本地视觉宽度，取消 / 失焦 / 右键 / 多指一律不落盘，窗口临时变窄的显示钳制不得覆写原宽屏设定。回归锚点：`src/renderer/src/store/rightDockLayoutStore.test.ts`、`src/renderer/src/components/RightDock.widthIsolation.test.tsx`。

746. **详细过程（CLI 风格）折叠档位单一真源与「默认值 + 用户覆盖」契约（强制）**：`Worked for` / 工具组摘要 / 活动窗行数 / 思考块 / 命令卡·编辑卡的默认开合与限高一律由 `@shared/transcriptFold` 的 `foldDefaults(profile, platform)` 给出，端内**严禁**各写一份默认值或按档位分叉判据（契约 202）；每层只许写成 `open = userOpen ?? defaults.x`，用户显式开合与搜索定位命中恒优先，标准档取值必须与改造前逐项一致。子代理转录（卡内 / 大窗 / 手机抽屉）**固定标准档**，必须在 `SubagentTranscriptBody` 显式重置 Provider，不得继承主对话档位（契约 670 延伸）；详细档思考正文限高走 `ThinkingRevealWindow.maxLines`（`calc(N × 1lh)`，桌面 20 行 / 手机 10 行），不传时既有 120px / 288px 一字不动。回归锚点：`src/shared/transcriptFold.test.ts` / `src/renderer/src/components/MessageList.thinkingFold.test.tsx` / `mobile/src/components/TurnParts.thinkingFold.test.tsx`。

747. **浏览器活动中心按会话投影与入口零计数契约（强制）**：多会话浏览器活动一律由主进程按 `sessionId` 投影进 `BrowserPanelState.sessions`（只收「有活页 / 有在途执行 / 有挂起审批」的会话，空 `PageRef` 桶剔除、builtin 休眠页签按 `(epoch, tabId)` 判身份），渲染层只消费该投影，**严禁**另建第二份状态推断。标题栏浏览器入口保持**纯图标 + 单槽位最高优先级信号**（服务异常 > 待确认 > 会话异常 > 启动或执行中 > 就绪 > 关闭），**严禁**在触发钮上渲染会话数 / 操作数文本（手机观测人数除外），统计只进 `Tip` / `aria-label` 与弹层摘要；列表按「待确认 > 出错 > 操作中 > 空闲」分桶且桶内按首次入桶序稳定排序（新工具调用不得让行跳动），总数 > 6 且空闲 ≥ 2 时折收空闲。「查看页面」只在本端列表存在该会话、宿主为内置浏览器且 `canReveal` 为真时出现，只读激活 `(epoch, tabId)` 目标页并只调 `agentActivateTab`，**绝不**调用 `setBuiltinActionPage` / `runShowPage` 或改写 `ref.page`；目标已关或换代一律提示失效，不得静默打开另一页。回归锚点：`src/main/browser/browserActivityProjection.test.ts`、`src/renderer/src/components/control/browserActivityModel.test.ts`、`src/renderer/src/components/ControlStatusBadges.test.tsx`。

751. **工作区分栏窄宽响应式与保活契约（强制）**：右侧工作区详情 + 列表的分栏宽度只许由 `src/renderer/src/components/workspace/panelPaneWidths.ts` 的 `derivePaneLayout()` 给出（`files` 384px / `changes` 404px 为单栏阈值，输入宽 ≤0 兜底双栏），分栏 `<aside>` 一律 `min-w-0` + `overflow-clip`，**严禁**用 `overflow-hidden` 建立可编程滚动容器；窄态只许「单栏 + 保活挂载」—— 让位栏 `width: 0` + `aria-hidden` + `pointer-events-none`，**严禁**卸载或 `display: none`，切换只落组件局部 state，绝不写回 settings / rightDockLayoutStore。顶栏实测宽 `< 280px` 时次级操作收进 `···` 菜单（`PopoverSurface` portal + `fitViewport` + `useEscClose`，`z-20` / 遮罩 `z-10`），首帧用 `useLayoutEffect` 读宽且 `width > 0` 才启用收纳。回归锚点：`src/renderer/src/components/workspace/panelPaneWidths.test.ts` / `WorkspacePanel.committed.test.tsx` / `FilePreview.toolbarAndDiffOverview.test.tsx`。
