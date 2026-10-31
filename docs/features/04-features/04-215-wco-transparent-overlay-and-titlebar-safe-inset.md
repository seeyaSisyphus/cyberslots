# 4.215 系统窗口控制三键区（WCO）全透明与拖拽标题条安全区让位（titleBarOverlay 背景透明 · 控制光晕边缘连续穿透 · 安全区双侧让位 titlebar-inset · 通知中心铃铛遮挡根治修复 · Linux 自绘红绿灯三键与顶栏右簇对齐 · Chromium 152 拖拽区继承性回归与守卫重写 · 常驻层栈 root 挖空整窗拖拽区收口 · 契约 144 / 228 / 341 / 485）

## 1. 概述与设计背景

在 Windows 平台下，CyberSlots 采用 Electron 的无边框窗口形态（`titleBarStyle: 'hidden'` 搭配 `titleBarOverlay` 窗口控制覆盖层），由系统原生渲染最小化、最大化和关闭三键（Window Controls Overlay，简称 WCO）。

在既有设计与交互实现中，存在两项长期隐蔽的视觉遮挡与交互缺陷：
1. **控制光晕（ControlGlow）在右上角被实心方角截断**：当 AI 引擎调用 browser use（受管浏览器）或 computer use（桌面控制）工具时，屏幕四周会浮现品牌色脉冲光晕（`ControlGlow`，`position: fixed; inset: 0` 内描边发光）。然而，系统 WCO 三键此前被填充为不透明的画布底色（`chrome.bg`），作为置顶的原生覆盖层，直接盖住了网页渲染内容，导致右上角发光线条被生硬截断为一个与边缘光线不匹配的实心方角，视觉上呈现严重断裂；
2. **标题栏通知中心铃铛被三键完全遮挡，不可见且无法交互**：在主窗口顶部 40px 拖拽标题条（`App.tsx` 的 `<header>`）中，最右侧规划并挂载了通知中心铃铛按钮（`NotificationCenterButton`）。由于三键覆盖层是系统直接绘制在网页之上的独立层（不参与网页的 DOM 布局流），且标题栏仅简单使用了对称内边距 `px-4`（16px），实测铃铛右边缘物理坐标落在 1184px，直接穿入了三键区覆盖范围（三键区左边缘位于 1064px），导致铃铛被原生三键整块盖死在底层，长期处于“代码中存在但界面上既看不到也点不到”的状态，与通知中心设计规格严重脱节。

本项收口通过将 WCO 原生覆盖层背景设为完全透明，使控制光晕能够自然穿透并连续包裹整个窗口边缘；同时在标题条引入 `env(titlebar-area-width)` 动态安全区让位样式（`.titlebar-right-inset`），使铃铛回到三键区左侧，彻底修复遮挡与点击失效缺陷。

---

## 2. 根因分析与黄金判据

### 2.1 根因剖析

1. **WCO 层级特性与不透明底色冲突**：
   - Electron 的 `titleBarOverlay` 机制由操作系统在渲染层网页画布顶端独立图层绘制原生三键；
   - 历史实现（`src/main/windowTheme.ts`）在 `applyWindowTheme` 中将 `color` 属性传为当前主题的画布底色（`colors.bg`，深色 `#0f0e0e` / 浅色 `#f0ecdf` / 纯白 `#ececec`）；
   - 该不透明色块强制遮盖了位于网页顶层的任何 CSS 动效（包括 `ControlGlow` 的 inset 阴影脉冲），由于三键不会跟随光晕变色，便产生了一个静态的不透明实心方块。
2. **DOM 布局流缺乏三键安全区感知**：
   - 网页容器的 Flexbox 自动排版（`justify-between` / `gap-2`）将最右侧子项推到容器最右边；
   - 在未配置 `env(titlebar-area-width)` 让位的情况下，右侧 100~136px 的物理视口实际上被原生三键霸占；
   - 40px 标题栏未让出三键安全区，导致通知中心铃铛被完全盖住。

### 2.2 判据结论：功能设计遗漏与视觉交互体验收口

本项变更属于**功能设计遗漏与视觉交互体验收口**：
- 系统设计规划了全屏控制光晕与标题栏通知中心铃铛，但漏掉了“WCO 覆盖层属于独立置顶图层，必须保持透明以透出网页动效，且网页必须主动让出三键安全区防止交互控件被遮挡”的技术适配约束；
- 将 WCO 设为透明背景并将标题栏挂载安全区让位后，既让控制光晕达成全边缘连续呼吸，又使通知中心铃铛重新浮出界面并恢复正常的点击交互。

---

## 3. 关键实现细节

### 3.1 主进程 WCO 背景全透明化（`src/main/windowTheme.ts`）

定义全局常量 `WCO_OVERLAY_COLOR` 并重构 `applyWindowTheme` 窗口主题应用函数：

```ts
/** WCO（系统窗口控制三键区）背景色 —— 恒定全透明。
 *  三键由系统绘制在网页之上的独立层（titleBarOverlay），不参与页面布局；若填不透明
 *  底色，渲染层自绘的顶栏底色与「控制光晕」会被整块盖住：电脑/浏览器控制期间四周泛起
 *  品牌金脉冲时，右上角留下一块与边缘光线不匹配的方角（用户实测反馈）。透明后该区域
 *  颜色完全交给页面 —— 主窗 40px 标题条与内置浏览器弹窗 36px 页签条都已按
 *  env(titlebar-area-width) 让出三键区并自绘同色底，静止态像素与原先一致。 */
export const WCO_OVERLAY_COLOR = 'rgba(0, 0, 0, 0)';

export function applyWindowTheme(win: BrowserWindow, appearance: WindowAppearance, overlayHeight = TITLEBAR_HEIGHT): void {
  const colors = chromeFor(appearance);
  win.setBackgroundColor(colors.bg);
  try {
    win.setTitleBarOverlay({ color: WCO_OVERLAY_COLOR, symbolColor: colors.symbol, height: overlayHeight });
  } catch {
    /* overlay not enabled on this window (e.g. legacy frame) */
  }
}
```

- **全透明穿透**：将 `color` 统一设为 `'rgba(0, 0, 0, 0)'`，无论深色、浅色还是纯白肤色切换，三键底色始终保持全透明；
- **底色归属解耦**：静止状态下三键背后透出的是网页自身的 `--bg-canvas`，视觉色彩与原先不透明状态完全一致；在发光状态下，则自然透出脉冲金光。

### 3.2 窗口创建初始化同步（`src/main/index.ts` / `src/main/webbrowser/WebBrowserService.ts`）

确保所有使用 WCO 的窗口在首帧实例化时即应用全透明配置：

- **主窗口（`src/main/index.ts`）**：
  ```ts
  mainWindow = new BrowserWindow({
    // ...
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: WCO_OVERLAY_COLOR, symbolColor: chrome.symbol, height: TITLEBAR_HEIGHT },
    // ...
  });
  ```
- **内置浏览器独立弹出窗（`WebBrowserService.ts`）**：
  ```ts
  const popup = new BrowserWindow({
    // ...
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: WCO_OVERLAY_COLOR, symbolColor: chrome.symbol, height: POPUP_TABSTRIP_H },
    // ...
  });
  ```

### 3.3 标题栏让位样式规则（`src/renderer/src/styles/index.css`）

新增 `.titlebar-right-inset` 通用安全区让位类，计算公式与内置浏览器弹出窗保持同构：

```css
/* WCO 三键安全区（主窗 40px 标题条右侧）：titleBarOverlay 由系统绘制在网页之上、
   不参与页面布局 —— 右侧内容必须自己让出三键区宽度，否则会被整块盖住（历史 bug：
   通知中心铃铛在标题条最右，被三键完全遮挡，既不可见也不可点）。三键区宽 = 标题条
   宽 100% - env(titlebar-area-width)（= 窗口宽），+8px 取内置浏览器页签条同款呼吸
   间距；env 缺失（非 WCO 环境，回退 100%）时为 16px = 原 px-4 右内边距，不塌陷。 */
.titlebar-right-inset {
  padding-right: max(16px, calc(100% - env(titlebar-area-width, 100%) + 8px));
}
```

- **精准动态让位**：`100% - env(titlebar-area-width, 100%)` 实时测算当前系统三键物理占用宽度；
- **8px 呼吸间距**：右侧在三键边缘基础上追加 8px 间隙，与内置浏览器页签条（`popup.html`）右侧规范一致；
- **非 WCO 优雅降级**：非 WCO 或不支持该 env 属性的环境下，回退至保底 `max(16px, ...)`，维持原 `px-4` 内边距不崩塌。

### 3.4 主界面拖拽标题栏排版接入（`src/renderer/src/App.tsx`）

在主界面根部 40px 标题条上移除原写死的 `px-4`，改用 `pl-4` 搭配 `.titlebar-right-inset`：

```tsx
{/* 40px 拖拽标题条 — 与侧栏同色融合（codex 桌面版风），无分隔线；
    右侧让出原生三键区（titlebar-right-inset），铃铛与右上角光晕不再被三键盖住 */}
<header className="drag titlebar-right-inset flex h-10 shrink-0 items-center gap-2 pl-4">
  {/* 品牌占标题栏最左（Windows 应用图标惯例位，品牌优先） */}
  {/* ... 中间会话状态、侧栏开关等 ... */}
  <NotificationCenterButton />
</header>
```

---

## 4. 验证与探针实测数据

### 4.1 无头探针像素采样对比（Electron 33 + 本机 WCO，1200×800 视口）

通过无头探针在同等发光态及窗口坐标下采样分析各区域真实像素 RGB：

| 采样位置 | 改前（不透明底色） | 改后（全透明底色） | 表现分析 |
|---|---|---|---|
| **三键区内顶边** | `15, 14, 14`（纯画布暗色） | `116, 95, 47`（金光连续穿透） | 彻底消除实心黑角，金光无断点 |
| **三键区外顶边** | `88, 73, 39`（基准金光） | `88, 73, 39`（基准金光） | 保持一致 |
| **三键区中部** | `15, 14, 14`（纯画布暗色） | `48, 41, 25`（微弱金漫射） | 自然呈现漫射层次 |
| **三键区外中部** | `47, 40, 25`（画布底色见） | `47, 40, 25`（画布底色见） | 像素级同构，静止态零视觉回归 |

### 4.2 铃铛物理位置与碰撞测试

- **改前**：铃铛左边缘 1156px，右边缘 1184px。三键覆盖区左边缘为 1064px。
  - `bellRight (1184) > buttonsLeft (1064)`，判定为 `bellInsideButtons: true`（被三键完全遮盖，无法感知，点击被系统三键拦截）。
- **改后**：让位后铃铛左边缘 1028px，右边缘 1056px。
  - `bellRight (1056) < buttonsLeft (1064)`，判定为 `bellInsideButtons: false`（完整裸露，与三键左边缘保持 8px 呼吸间隙，正常接收 hover/click 事件）。

### 4.3 自动化构建与类型守卫

- `npm run typecheck`（Node + Web 双配置）100% 零错误通过；
- `npm run build` 产物中验证 `.titlebar-right-inset`、`.pl-4` 及主进程 `WCO_OVERLAY_COLOR = "rgba(0, 0, 0, 0)"` 均正确打包；
- 运行 `npx vitest run src/renderer/src/components/ControlGlow.test.tsx` 7 项测试全绿通过。

---

## 5. 追加收口：Portal 浮层豁免 40px 拖拽条（`body > :not(#root)` · 契约 228）

### 5.1 现象与根因

用户反馈侧栏工作区组头 ⋯ 菜单的**最顶部一项「重命名工作区」点不动**：同菜单的「归档全部对话 / 批量任务 / 从侧栏移除」正常，hover 高亮也照常到达（观感上极像被禁用，实际是点击事件根本没派发）。

根因是拖拽区与浮层的**层级口径差**：

- 主窗 `titleBarStyle: 'hidden'`，顶部 40px 标题条由 `.drag` 声明为窗口拖拽区（`-webkit-app-region: drag`），属于**布局矩形级别**的命中区；
- Electron 判定拖拽时不看叠在其上的 DOM —— 只要浮层矩形落进该矩形，点击就被当成「拖窗口」吞掉（鼠标 hover 仍然正常，故有「能点但没反应」的错觉）；
- DotMenu 的 `dropStyle()` 在窗口下半部会选择向上展开，并把 `maxHeight` 夹到按钮上方可用空间（`above = r.top - margin`），于是菜单顶边被顶到窗口顶端、**首项整条落进这 40px 拖拽条**；第 2 项以下在条外，一切正常；
- 既往 CSS 只为「标题条内控件」规划了豁免（`.drag button/input/select` 与 `.no-drag`），`createPortal` 到 `document.body` 的浮层从未被覆盖 —— 同一死角对侧栏齿轮菜单、用量浮窗、各类对话框/选择器/tooltip 同样存在。

真机实测的死区边界与标题条高度完全一致：点第 2 项（y≈55）正常进入二段确认态，点第 1 项自身绘制位置（y≈23）毫无反应，即 **y < 40 = 标题条高度**为死亡带。

### 5.2 判据结论：功能设计遗漏（补齐）

§3.3 的 `.titlebar-right-inset` 与契约 142 只解决了「标题条内控件被原生三键覆盖」这一面；「浮层画到标题条上时点击归属拖拽区还是浮层」这一面此前没有设计，属**功能设计遗漏**，本项补齐。

### 5.3 落地实现（`src/renderer/src/styles/index.css`）

```css
/* Portal 浮层豁免标题条拖拽区（DotMenu / 对话框 / 选择器 / tooltip 等
   createPortal 到 body 的层）…… */
body > :not(#root) {
  -webkit-app-region: no-drag;
}
```

- **为什么用 `body > :not(#root)`**：应用全部浮层都 `createPortal` 到 `document.body`，是 `#root` 的兄弟节点；一条选择器即可覆盖全类浮层，且**只挖掉浮层自身矩形**——`.drag` 拖拽条不在浮层下的部分照旧可拖，窗口拖动与双击最大化行为不变；
- **为什么不能整体移除 `.drag`**：拖拽条是窗口唯一拖动入口，浮层只是局部叠盖，`.drag` 与 `.drag button/input/select` / `.no-drag` 的既有语义原样保留；
- 浮层自身的 hover/动画语义不受影响（`no-drag` 只改命中归属，不改绘制或指针事件）。

> **后续修订（2026-10-28，见 §8）**：该选择器已改为 `body > :not(#root):not([data-layer-root])`，并另立 `body > [data-layer-root]:has([data-layer-scope])` 条件规则 —— body 直属的**常驻层栈 root** 不是浮层本体，早期形态会被误判为浮层而把整窗拖拽区挖空（标题条自启动起拖不动）。

### 5.4 复现与验证

- **真机复现（本机同一构建）**：菜单向上展开被 `maxHeight` 夹到窗口顶端时，最顶项「重命名工作区」点击毫无反应（菜单不关、对话框不弹），同菜单第二项（y≈55，拖拽条外）正常进入二段确认态 —— 死区边界 = y < 40 = 标题条高度；
- **最小 Electron 用例（隔离复现 + 修法验证）**：`frameless + titleBarStyle:'hidden'` 窗口内，浮层按钮位于拖拽条内时点击不触发（标题栏文案不变），给浮层容器加 `-webkit-app-region: no-drag` 后点击正常触发；同时双击标题条空白处仍能最大化 —— 证明拖拽区本身未被破坏；
- **回归守卫**：`src/renderer/src/styles/titlebarDragRegion.test.ts` 四条静态契约（`.drag` 仍须声明 `drag`、`body > :not(#root)` 必须 `no-drag`、根节点仍为 `#root`、DotMenu 仍 portal 到 `document.body`），`npx vitest run src/renderer/src/styles/titlebarDragRegion.test.ts` **4 例全绿**；
- **构建与类型**：`npm run build` 通过，产物 CSS 内含该规则；`npx tsc --noEmit -p tsconfig.web.json --composite false --incremental false` 零错误。

---

## 6. 追加收口：Chromium 152 拖拽区**继承性**回归与守卫重写（契约 341）

### 6.1 现象与根因

Electron 44.5.1 搭载 Chromium 152，把 `window-drag` / `-webkit-app-region` 改为**可继承**属性（blink `css_properties.json5`：`window-drag { inherited: true }`；Chromium 130 时该属性名为 `app-region` 且**无** `inherited` 键）。后果：`.drag` 子树内**一切**元素默认继承 `drag`，**内联渲染**（非 `createPortal` 到 body）的浮层随之把拖拽命中区从 40px 标题条膨胀为**整个窗口**，正文区指针事件被拖窗口吃掉。

§5 的 `body > :not(#root)` 豁免对此**完全无效** —— 内联浮层既不在 body 直属，又会被继承，两道防线都漏。实测（`ELECTRON_DEBUG_DRAGGABLE_REGIONS=1`）：`.drag > div.relative > (button + fixed overlay + fixed panel)` 形态下浮层计算值为 `drag`，Electron 报命中区 `1 rect(s), bounds 0,0 900x600`（整窗）；补 `no-drag` 后归零。

### 6.2 两处**成因不同**的修复（勿混为一谈）

- **① 通知中心浮层（真·继承性回归）** —— `NotificationCenterButton.tsx` 的遮罩与下拉面板是标题条 `.drag` 子树内**内联**渲染的 `fixed` 层（面板的 `position:fixed` 由 `style={dropStyle()}` 提供，故 className 里没有 `fixed` token），两者均补 `no-drag`。
- **② 启动蒙层（老问题，非继承性）** —— 蒙层是 `.drag` 子树**外**的兄弟节点，且 `drag` 是**显式**写在它自己 className 上的，继承在定义上够不着它。显式 `drag` 的全屏层在 Electron 33/44 上**都**会产出整窗命中区（实测同 900x600），`pointer-events:none` 也救不了 —— 属升级前既有缺陷。修法：显示期 `drag`、淡出期 `no-drag`。
  - 附带代价：淡出期 `no-drag` 全屏层会把标题条**自身**的拖拽区也一并挖掉，窗口在 200–360ms（`--motion-overlay`）内不可拖。已裁定可接受（用户此时不会交互一个正在淡出的蒙层）。

### 6.3 交互控件豁免名单补齐（`src/renderer/src/styles/index.css`）

继承化之后，`.drag button/input/select` 这份名单就是**可点性的唯一闸门**，漏一类即「看着能点、点了变拖窗口」。补齐到全部原生可交互元素：新增 `.drag textarea` / `a[href]` / `label` / `[contenteditable]` / `[role='button']` / `[tabindex]`。

实测（Electron 44.5.1 读 computed style）：补齐后上述元素在 `.drag` 内均为 `no-drag`，非交互的 `<span>` 仍为 `drag`（标题条其余区域照旧可拖）。另注：`position: absolute` 与 `fixed` **同类** —— 实测 `.drag` 内 `absolute; inset:0`（祖先全 static）同样产出 900x600 整窗命中区，守卫须两者同查。

### 6.4 回归守卫重写（`titlebarDragRegion.test.ts`）

原新增用例**不具判别力**（三条变异全部漏检）：用例 1 的断言循环在真实代码上执行 **0 次**（正则抽取结果为 `[]`，`for` 空转恒真）；用例 2 **没检查下拉面板**（面板 `fixed` 来自 style，className 无该 token）；用例 3 只断言「文件里出现过 `no-drag`」，**把三元两支对调后照样通过**。

重写要点（已写入用例注释作为后续改动的约束）：

- **禁止零断言空转** —— 凡按正则抽取待检清单，必须先断言清单非空（`expect(list.length).toBeGreaterThan(0)`）。
- **禁止只断言「字符串出现过」** —— 断言必须绑定到**具体分支/具体元素**。三元须解析出两支，再按条件真假绑定语义（`leaving` 支必须含 `no-drag` 且**不含** `drag`；显示支必须含 `drag`）。
- **`fixed` 与 `absolute` 同查**。
- 面板因定位来自 `style`，须**从 `style={dropStyle()}` 向后**匹配其 `className` —— 允许「className 在前」的方向会命中它前面的背景遮罩并恒真（该漏洞由变异测试当场抓出）。

**验证**：三条变异（删面板 `no-drag` / 对调蒙层三元两支 / 标题条内插 `absolute` 全屏层）在旧用例下**全部漏检**，重写后**全部精准转红**；未变异时 7/7 全绿。

### 6.5 同批修正的错误归因注释

- `src/main/index.ts` `select-client-certificate`：`callback()` 语义是「**不提供**客户端证书继续请求」，**不是**「走 Chromium 默认证书选择」—— 本事件没有第二级默认选择，不选就是不选。该注释是承重的（按错描述理解会误删 `!wc` 守卫）。
- `WebBrowserService.ts` `clearStorageData`：`storages` 联合类型去掉 `'websql'` 是 **Electron 43** 的变更（WebSQL 功能本身早在 Electron 31 被 Chromium 上游移除），原注释写作 44。集差恰为 `{websql}`，无其他 storage 被顺手丢掉。

---

## 7. 追加收口：安全区双侧让位与 Linux 自绘红绿灯三键（契约 144 修订）

### 7.1 现象与根因（功能设计遗漏：安全区只按「三键在右」规划）

用户报障「本系统做了苹果风格美化，然后本程序的关闭按钮就跑到左侧来了和系统 logo 重叠呢。这种情况能自动识别到并处理吗」。本机为 XFCE + WhiteSur 主题（xfwm4 `button_layout = CHM|`：关闭 / 最小化 / 最大化全在左侧），即「三键在左」的 macOS 风布局。

§3.3 的 `.titlebar-right-inset` 隐含假设 `env(titlebar-area-x) = 0`（三键恒在右），三键在左时该假设失效，两处症状同时出现：

- **左侧没让位**：品牌 logo 与「赛博老虎机」从 16px 起排，正好落在 0–113px 三键区下面（实测 `env(titlebar-area-x)` = 113px）；
- **右侧多让幽灵空间**：右内边距按 `100% - width` 算得 113px + 8px，通知铃铛被无谓推离右缘。

### 7.2 双侧让位（`.titlebar-right-inset` → `.titlebar-inset`）

主窗 40px 标题条与内置浏览器弹窗 36px 页签条统一改双侧公式（三键在左 / 右 / 混排都成立）：

```css
.titlebar-inset {
  padding-left: max(16px, calc(env(titlebar-area-x, 0px) + 8px));
  padding-right: max(16px, calc(100% - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100%) + 8px));
}
```

- 三键在左（本机）：左 121 / 右 16 —— 品牌顺移三键右侧 8px（macOS 风排布，配 WhiteSur 刚好）；
- 三键在右（Windows 默认）：`x = 0` 时代数化简与旧公式逐像素一致，零回归；
- 混排布局（如 `CHM|S`）两侧同时让位；env 缺失（非 WCO 环境）回退 16px，不塌陷。

弹窗页签条 `#tabs` 同口径（左 `max(8px, calc(env(titlebar-area-x, 0px) + 8px))`、右 `calc(100% - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100%) + 8px)`，下限取页签条自身内边距 8px）。

### 7.3 Linux 关 WCO、自绘 macOS 风红绿灯（用户确认方案）

用户追问「不是那种红绿灯的吗」的实测结论：Linux 上 WCO 三键是 **Electron 自己画的固定形态**（半透明黑圆盘 + 单色符号），`color` / `symbolColor` 之外无任何旋钮 —— 聚焦 / 失焦完全同色（无 macOS 语义）、透明 `symbolColor` 与 `height: 0` 都去不掉圆盘（三组最小探针实测）；在苹果风桌面（WhiteSur 等）上呈现为突兀灰圆盘。**唯一路径 = Linux 关掉 WCO、渲染层自绘**（win32/darwin 保持原生 WCO 不受影响；用户确认「自绘红绿灯 · 固定放左」）。

落地：

- **主进程**（`src/main/windowTheme.ts`）—— 平台判据单一真源 `usesNativeWindowControls()`（win32/darwin = 原生；linux / 未知 = 自绘）；`applyWindowTheme` 在自绘平台不再调用 `setTitleBarOverlay`；新增 `attachWindowChromeState()`（自绘平台挂 focus / blur / maximize / unmaximize 四事件推送 chrome 状态，初值由渲染层主动查询）。
- **建窗**（`src/main/index.ts` / `WebBrowserService.ts`）—— Linux 用条件展开让 `titleBarOverlay` 键整体缺席（非 undefined 兜底）。
- **窗口控制 IPC**（`src/main/ipc.ts` / `src/shared/ipc.ts`）—— `window:minimize` / `window:toggle-maximize` / `window:close`（按调用方 webContents 路由到窗口）+ `window:chrome-state` 初值查询 + `window:chrome-state-changed` 推送。
- **preload** —— `platform` 直传（渲染层平台分流的唯一真源，非 UA 嗅探）+ 5 个新 API（含状态订阅，返回退订函数）。
- **渲染层** —— `WindowControls` 组件（主窗标题条最左；win32/darwin 渲染 `null`，不与原生三键双份）与弹窗页签条 `#tabs .wctl`（`popup/main.ts` 自绘、样式在 `popup.html`）同构：固定放左（与 WhiteSur `CHM|` 同侧）、聚焦红黄绿 / 失焦转灰（macOS 语义）、悬停整组显形符号、最大化态切内向双三角；i18n 四键（关闭 / 最小化 / 最大化 / 还原窗口，桌面 zh+en 与弹窗 chrome 小字典同步）。
- **可点性** —— 三键是 `<button>`（命中 `.drag button { no-drag }` 既有白名单，契约 341），容器再显式 `no-drag` 兜住圆盘 span（drag 继承化后 span 会继承容器计算值）。
- **前置条件实测** —— 无 WCO 的无边框窗：拖边缩放照常（500→590）、双击拖拽条仍可最大化（xfwm4 处理；首测「不最大化」系探针窗口被最大化窗遮挡的测试失误，干净重测可用）。

### 7.4 符号几何结构居中与苹果比例（两轮反馈收口）

- **首轮「按钮没有严格在圆圈里居中」** —— 像素级实测：三盘质心偏移 (0.000, 0.000)、点对称 maxDiff ≤ 3.8/255 —— **位置本就居中，糊的是形态**：旧几何（6px 符号盒 + 1.7 笔画）在 1x 下两条对角线把 4×4 区域糊成实心菱形，四瓣无空隙、对称轴肉眼不可辨。改法：符号盒 = 圆盘盒（12×12，1 单位 = 1px，无外层 flex 偏移可漂移）、全部顶点关于盘心 (6,6) **严格点对称**（叉 / 杠 / 双三角互为点镜像）、笔画 1.1。
- **次轮「这按钮是苹果尺寸吗？图标和圆圈边缘挨着了」** —— 圆盘实测 12×12px、中心距 20px（= 12px 盘 + 8px 边距），与 macOS 红绿灯逐像素一致；「贴边」观感来自**未压制的 UA 方形焦点框**（紧贴 16px 按钮盒）。改法：按钮 `rounded-full + outline-none + focus-visible:ring-2 focus-visible:ring-accent/70`（鼠标点击不出框；键盘焦点走圆形金色细环，探针实测计算样式 `accent 70% / 2px / radius 9999px`），墨迹跨度收至 ~6px（盘径 50%、边距 3px）。
- **双实现同源守卫** —— 弹窗 `WC_GLYPH` 与主窗 `Glyph` 的 path 集合逐条 parity（只改一端即红）；几何不变量（盒尺寸 / 顶点点对称 / 笔画宽度 / 圆形焦点环）由 `WindowControls.test.tsx` 解析绝对命令钉死（相对命令即红）。

### 7.5 顶栏右簇与内容行同构对齐

无 WCO 时（Linux）顶栏右侧不再需要给原生三键让位，改与内容行共用竖直基准线：

- **通知铃铛** 进 48px 槽位（`w-12`）居中 —— 列心 = 窗右缘 − 24px，与右侧 rail 图标列、rail 顶部折叠钮同轴（实测列心 1511.5 ≈ 目标 1512 = 1536 − 24）；顶栏在 Linux 下清零 `.titlebar-inset` 的右内边距（否则列心偏左 6px）。
- **性能徽标** `mr-5`（20px）—— 右缘 = 内容行 `px-5` 右缘（= rail 左缘 − 20px，与「● 执行中 · 耗时」文字右缘同线）。
- **跨文件 parity 守卫** —— `wcoSafeArea.test.ts` 把 48 / 20 与 `ChatView` 的 rail `w-12`、内容行 `px-5` 逐条钉住，改任一侧即红；win32/darwin 保持 `gap-2` + WCO 安全区让位不变。

### 7.6 研发规范沉淀与验证

- **契约修订** —— `docs/agents/session.md` 契约 144 修订为三条款：安全区**双侧**让位公式（严禁只让右侧）、**Linux 不用 WCO、三键由渲染层自绘**（平台判据单一真源 `usesNativeWindowControls()`，禁止各处散写 `process.platform === 'linux'`）、**顶栏右簇与内容行同构对齐**（48 / 20 基准与 `ChatView` 同源）；锚点指向三个守卫文件。
- **真机实测**（本机 XFCE + WhiteSur `CHM|`，隔离数据目录 dev 实例 + 按窗口 id 抓图）—— 聚焦红黄绿 / 悬停显形符号 / 失焦转灰三态实拍；绿钮最大化 1920×1002 ↔ 再点还原 1536×901；黄钮最小化（IsUnMapped）→ 恢复；红钮关闭 → 进程干净退出；弹窗页签条三盘实测 `rgb(255,95,87)` / `rgb(254,188,46)` / `rgb(40,200,64)`、`.wctl` 为首子元素、起始 8px。
- **守卫与变异自检** —— 双侧公式回退旧式 ⇒ 3 红；平台集合 / 平台闸 / 失焦分支 / 竞态守卫 / 顶点偏移 / 笔画回粗 / 双实现漂移 / 圆形焦点环 / 跨文件 parity 各自「改坏必红 → 还原复绿」。
- **门禁** —— `npm run typecheck`（node / web / mobile + hooks-guard / check-reuse / ui-guard / agents-md / notes-guard）全绿；本模块定向 26 例全绿。
- **待用户实测** —— 重新打包/重启后：三键在左的桌面上红黄绿三键在最左、品牌顺移其右；铃铛与右侧 rail 列同轴、性能徽标与「执行中 · 耗时」同右缘。Windows 侧未实测（平台门控，`x = 0` 时代数上与旧公式逐像素一致）。
### 7.7 追加收口：Linux 顶栏性能徽标文字与对话耗时文字绝对同线对齐（契约 144 实现收口）

用户反馈「这种铃铛通知在右的情况，电脑性能 49% 和对话里的 1m13s 文字右侧对齐吧」。

1. **根因（按钮自身内边距抵消遗漏）**：
   - 顶栏右侧 48px 槽位（铃铛列心 24px）与下方快捷 Rail 48px 槽位（展开按钮列心 24px）完全垂直同轴。
   - 下方对话 Header（`ChatView`）为 `px-5`（右内边距 20px），其内部的 `Heartbeat`（「● 执行中 · 1m13s」）无内部内边距，文字末尾墨迹直接贴着右内边距线（距 Rail 槽位左边界正好 20px）。
   - 旧版 §7.5 在 `App.tsx` 给性能徽标外层容器设置 `mr-5`（20px），但忽略了 `DeviceOverloadBadge` 按钮本身自带 `px-2`（8px 右内边距），导致徽标内的文字墨迹距铃铛槽位左边界为 $20\text{px} + 8\text{px} = 28\text{px}$，比下方对话文字向左内缩了 8px（截图墨迹实测：上方 1429px vs 下方 1437px，相差 8px）。
2. **收口改动**：
   - `src/renderer/src/App.tsx`：Linux 无 WCO 平台分支下，徽标容器的右外边距由 `mr-5` 改为 `mr-3`（12px）。
   - 恒等推导：$12\text{px (外层 mr)} + 8\text{px (按钮自身 pr)} = 20\text{px}$，精确等于下方 Header 的 `px-5`（20px），文字墨迹右边缘在垂直方向上绝对同线。
3. **守卫升级**：
   - `src/renderer/src/styles/wcoSafeArea.test.ts`：断言由 `mr-5` 调整为 `mr-3`，同时将 `DeviceOverloadBadge.tsx` 的 `px-2` 纳入跨文件 parity 守卫，确保未来任何一方改动内边距均有红灯拦截。


## 8. 追加收口：常驻层栈 root 挖空整窗拖拽区（契约 228 / 341 修订）

### 8.1 现象与根因

用户报「Windows 端鼠标拖动顶部 header 挪动位置没反应」。以隔离数据目录 + `ELECTRON_DEBUG_DRAGGABLE_REGIONS=1` 跑真实应用（Electron 44.5.1 / Chromium 152）核对命中区，结论与平台无关：

- **修复前**：Electron 报 `renderer sent 27 region(s) (11 drag, 16 no-drag); hit-test region computed: 0 rect(s), bounds 0,0 0x0` —— 整窗**没有任何**拖拽区。观感上「按钮还能点、条带拖不动」：标题条里的按钮走 `.drag button { no-drag }` 白名单故可点，而空白处按下即被当成「拖窗口」却拖不动任何东西。
- **根因**：两条设计对同一 DOM 节点给出互斥要求且未收口 ——
  - 契约 228 的挖区规则以「**body 直属**」为判据：`body > :not(#root) { -webkit-app-region: no-drag }`，设计意图是「凡 portal 到 body 的浮层一律挖掉自身矩形」；
  - 契约 445 新增的持久层栈 root（`src/renderer/src/layers/LayerRoot.tsx`）恰是 body 直属、`fixed inset-0; z-index: 60` 的**常驻坐标空间**（`createPortal(node, document.body)`），它**不是浮层本体**，只是浮层的挂载宿主；
  - `no-drag` 的语义是「整块矩形从拖拽区里挖掉」。一个覆盖全窗的常驻容器被算进挖区集合，等于每次渲染都把整窗拖拽命中区清零 —— 标题条自启动第一帧起就不可拖（与浮层打开与否无关）。

### 8.2 判据结论：功能设计遗漏（两条设计对同一节点未收口）

按 `doc` skill 黄金判据，系统设计规划了「无边框窗口顶部自绘拖拽条」与「body 直属浮层挖区豁免」两件事，却漏掉了第三件事：**新出现的「body 直属但非浮层本体」的常驻容器必须与挖区规则划清边界**。层栈架构（契约 445）与拖拽挖区规则（契约 228）各自成立、叠加即互相摧毁，属设计边界未收口，补为功能点。

> 规范沉淀方式：**修订既有契约 228 / 341，不新增契约编号** —— 新编号必须带可执行绑定（测试点名或 `scripts/contract-verify.json` 登记 verify + owner），而文档阶段不得改 `scripts/`；228 / 341 本身已是本主题的归属契约，边界补明即可。

### 8.3 落地实现（`src/renderer/src/styles/index.css`）

- **兜底挖区规则排除常驻 root**：`body > :not(#root):not([data-layer-root]) { -webkit-app-region: no-drag; }` —— 语义仍是「body 直属的浮层一律挖掉自身矩形」，只是不再误伤常驻容器。
- **层栈 root 仅在真挂了浮层时开闸**：`body > [data-layer-root]:has([data-layer-scope]) { -webkit-app-region: no-drag; }` —— `:has([data-layer-scope])` 由 `LayerSurface` 自身的挂载/卸载驱动：
  - 空载期（无任何 surface）root 保持默认 `none`，**标题条整条可拖**（含双击最大化）；
  - 有浮层时沿用旧语义（浮层可点、该期间窗口不可拖），与菜单/遮罩打开期间的既有行为一致。

### 8.4 回归守卫（`src/renderer/src/styles/titlebarDragRegion.test.ts`）

改写原「body 直属浮层 no-drag」断言并新增 3 例：

1. 兜底规则必须显式排除 `[data-layer-root]`，且**裸 `body > :not(#root)` 形态不得再存在**（反例即回归形态）；
2. root 只在挂了 surface 时 no-drag（卸载即恢复可拖）；
3. CSS 的属性锚点与 `LayerRoot` / `LayerSurface` 真实产出的 `data-layer-root` / `data-layer-scope` 同源（改属性名必须同步改 CSS，避免守卫与实现各说各话）。

### 8.5 实测与验证

- **真实应用命中区（`ELECTRON_DEBUG_DRAGGABLE_REGIONS=1`，隔离数据目录）** —— 修复前 `0 rect(s), bounds 0,0 0x0` → 修复后 `12 rect(s), bounds 0,0 1536x40`（标题条整条可拖）。
- **最小 Electron 复现的动态性** —— 空载 4 rect → 挂 surface 0 rect → 卸载后回到 4 rect，**无需重载页面**即完成开合（`:has()` 随 surface 挂载即时生效）。
- **定向用例** —— `titlebarDragRegion.test.ts` + `src/renderer/src/layers/**` 共 8 文件 **48 例全绿**；把两条选择器变异回旧形态后 **3 例精准转红**（契约 203 可失败性自检）。
- **构建与门禁** —— `npx electron-vite build` 通过且产物 CSS 含新规则；`ui-guard` / `airspace-guard` / `scope:check` 通过；完整 `npm run typecheck` 被无关且未改动的 `src/shared/raceContext.ts`（缺导出 `RaceResultReportInput`）与 `src/main/engine/pi/PiAdapter.ts` 阻断；按契约 417 **未跑全量**。
- **待用户实测** —— Windows 端按住标题条空白处拖动，窗口应跟手移动、双击空白处可最大化；打开菜单/对话框期间标题条暂不可拖，关闭后恢复。

### 8.6 已知漂移（后续项）

`scripts/probe-app-region-inherit.mjs` 内联的最小复现 CSS 副本仍是旧选择器形态 —— 该脚本是**独立最小复现**而非应用规则源，且本阶段只写文档不动代码，故保持原样；后续若复用该探针作应用侧回归，需同步其内联副本。

> [← 返回总览](../index.md)
