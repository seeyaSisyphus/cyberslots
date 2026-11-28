# 4.84 手机端 PWA 状态栏与启动屏配色一体化 · 最新版 Chrome 状态栏锁死 Bug 应对与固定纯白收敛 · 会话标题栏边框与 Chromium Hairline 消线收口

## 1. 概述与背景

用户实操手机端截图反馈视觉割裂与多余边框问题：
1. **状态栏颜色割裂**：「手机端pwa，手机状态栏的颜色可以控制吗？能做成和pwa一体的颜色吗？不然有割裂感」——手机端 PWA 在 Android standalone 模式下状态栏呈现醒目的亮金色横条，与深色页面背景形成严重视觉色差。
2. **会话标题栏上下分割线**：「标题header上和下的分割线不要」——会话详情页顶部标题栏带有上下两条分割线，视觉冗余且破坏整体沉浸感。
3. **多主题切换与多页面状态栏横线接缝（历史迭代）**：「图一黑色主题本来顶部没有那个横线，和手机顶部融合的，改成浅色主题，顶部出现分隔线，再改回深色主题，分隔线依然存在」「对话里操作操作，分隔线又没了。怎么彻底消除呢」——在设置页由深色切换到浅色模式后，状态栏与页面顶端交界处出现明显横线；切回深色后依然留有细痕；而在会话页中操作时该横线又自动消失。
4. **最新版 Chrome Android PWA 状态栏锁死与变色失效（2026-09-12 追加）**：「chrome最新版有bug，pwa里手机状态栏不跟着pwa设置变色，就是固定颜色。你做成固定白色的，我主要用白色主题」——最新版 Android Chromium / WebAPK 在 standalone 模式下存在忽略后续 DOM 中 `<meta name="theme-color">` 动态变更的宿主 bug，锁死由 `manifest.json` 与首屏 HTML 初始指定的静态固定色。此前实现依赖按路由/主题动态切换 `--bg-canvas` 与 `--bg`，且 `manifest.json` 初始值与预加载脚本写死为深色 `#1b1814`，导致用户在浅色（白色）主题下运行时状态栏被强行锁定为黑色，产生视觉断层。
### 根因分析（功能设计遗漏与 Chromium 特性收口）

1. **PWA 状态栏与 Manifest 启动屏配色脱节（功能设计遗漏）**：
   - 早期 PWA 规划时，`mobile/index.html` 的 `<meta name="theme-color">` 与 `mobile/public/manifest.json` 中的 `theme_color` 被硬编码为品牌金色 `#d4a853`，`background_color` 被设置为 `#14161a`；
   - 手机端全面升级为深色 Onyx 主题规范（`--bg` = `#1b1814`）后，入口元配置未同步收口，导致 Android Chromium 在 standalone PWA 模式下直接使用 `#d4a853` 染色系统状态栏，产生断层式亮金条；且应用冷启动加载时启动屏背景色也与主界面存在色差。
2. **会话页标题栏下边框冗余**：
   - `mobile/src/pages/SessionPage.tsx` 的头部容器直接内联了 `borderBottom: '1px solid var(--line)'`，在深色背景下构成一条显眼的灰色下分割线。
3. **Chromium 深色状态栏对比 Hairline（系统层启发式渲染）**：
   - 针对标题上方的细线，经提取用户实测截图进行像素级坐标与色彩采样（分析状态栏与视口交界处 y≈168 像素带）：在金色状态栏旧截图中该处为深色过渡，而在状态栏变深后该处呈现一条约为 1dp（~4px 物理像素）的浅灰对比亮线。
   - 根因分析：Chromium 在 Android standalone 模式下存在对比度保护机制——若页面根元素 `html` 未显式设置背景色（仅由 `body` 继承并在 canvas 上传播），Chromium 内部比对状态栏与页面根背景时可能误判根背景为透明/非一致色，从而在系统状态栏与 Web 内容边界处自动合成一条 1dp 对比 hairline 以防内容与状态栏融混。
4. **多页面顶色差异与状态栏色彩单一固定（功能设计遗漏）**：
   - 引入浅色/深色主题后，应用内不同页面顶部的底色并不相同：首页与会话页顶部为毛玻璃，透出底色为 `--bg`（浅色 `#ffffff` / 深色 `#1b1814`）；而设置页与配对页顶部底色为 `--bg-canvas`（浅色 `#f6f7f9` / 深色 `#110f0b`）。
   - 状态栏 `<meta name="theme-color">` 此前仅在 `applyThemeToDOM` 中被一次性写死为 `--bg` 色值；在设置/配对页时，状态栏色（`#ffffff`）与页面顶部实际底色（`#f6f7f9`）不一致，在交界处产生显眼的分隔横线；深色下因两者色差较小平时不易察觉，但在浅色对比下尤为明显，且进入会话后因会话页顶部恰为 `--bg` 而恢复融合，造成时有时无的割裂现象。
---

## 2. 详细设计与实现

### ① PWA 状态栏与 Manifest 启动屏配色深色一体化（`mobile/index.html` / `mobile/public/manifest.json`）

- **`mobile/index.html`**：
  - 更新 `theme-color` meta 标签：
    ```html
    <meta name="theme-color" content="#1b1814" />
    ```
  - 使 Android Chromium standalone 模式及移动端浏览器顶栏直接采用页面基色 `#1b1814`，与主内容区无缝融合。
- **`mobile/public/manifest.json`**：
  - 同步更新 `theme_color` 与 `background_color`：
    ```json
    {
      "name": "CyberSlots Remote",
      "short_name": "CyberSlots",
      "description": "CyberSlots 远程控制 — 手机查看会话、回答审批",
      "start_url": "./#home",
      "display": "standalone",
      "background_color": "#1b1814",
      "theme_color": "#1b1814",
      "icons": [...]
    }
    ```
  - 消除 PWA 从桌面图标冷启动进入时的背景色跳闪。

### ② 会话页标题栏下边框移除（`mobile/src/pages/SessionPage.tsx`）

- 移除 `SessionPage` 顶部固定 header 容器上的 `borderBottom: '1px solid var(--line)'`：
  ```tsx
  {/* 头部（shrink-0 固定：滚动只发生在下方内容区） */}
  <div className="flex shrink-0 items-center gap-2 px-4 py-2.5">
    <button onClick={() => (location.hash = '#home')} className="flex h-8 w-8 items-center justify-center rounded-lg active:scale-95">
      <ChevronLeft size={20} />
    </button>
    ...
  </div>
  ```
- 标题栏与下方滚动消息流完全融为一体，消除多余线条干扰。

### ③ Chromium 根背景铺设与状态栏 Hairline 消线（`mobile/src/styles/index.css`）

- 针对 Chromium standalone PWA 自动生成的 1dp 对比分隔线，在样式入口为 `html` 根元素显式铺满 `--bg` 主题底色：
  ```css
  /* html 根元素显式铺页面底色（与 theme-color 同值）：Chrome standalone 会拿
     页面根背景与状态栏色比对，只靠 body 背景向 canvas 传播时根背景可能被读成
     透明 → 判定「深状态栏 + 浅页面」而在状态栏下画一条 1dp 对比分隔线。 */
  html {
    background: var(--bg);
  }
  ```
- 显式声明后，Chromium 判定状态栏色与页面根背景严格同色一致，消除误判生成的系统对比分割线。

### ④ 路由级状态栏动态色彩同步与多主题消线（`mobile/src/theme/index.ts` / `mobile/src/App.tsx`）

- **公共状态栏染色函数提取**（`mobile/src/theme/index.ts`）：
  - 抽取 `setStatusBarThemeColor(color: string)` 函数，统一遍历并更新 DOM 中所有 `<meta name="theme-color">` 标签（不存在时自动创建），供初始主题加载与后续页面路由切换共享调用。
- **按路由动态对齐页面顶部实际底色**（`mobile/src/App.tsx`）：
  - 新增响应式 effect，监听当前路由 `route.page` 与生效主题 `effectiveTheme`；
  - 根据当前页面顶部容器实际底色规则进行取色：设置页（`settings`）与配对页（`pair`）顶部为 `--bg-canvas`，首页（`home`）与会话页（`session`）顶部为 `--bg`；
  - 通过 `getComputedStyle(document.documentElement).getPropertyValue(...)` 动态提取当前主题对应的实时 CSS 变量值（带静态色值兜底），并写入 `theme-color` meta：
    ```tsx
    useEffect(() => {
      const canvasTop = route.page === 'settings' || route.page === 'pair';
      const cssColor = getComputedStyle(document.documentElement)
        .getPropertyValue(canvasTop ? '--bg-canvas' : '--bg')
        .trim();
      setStatusBarThemeColor(
        cssColor ||
          (canvasTop
            ? effectiveTheme === 'light'
              ? '#f6f7f9'
              : '#110f0b'
            : effectiveTheme === 'light'
              ? '#ffffff'
              : '#1b1814'),
      );
    }, [route.page, effectiveTheme]);
    ```
  - 无论在深色还是浅色模式下，用户切换至设置页、配对页、首页或会话页时，系统状态栏均毫秒级同步为该页顶部的真实底色，彻底消除交界横线接缝。

### ⑤ 最新版 Chrome PWA 状态栏锁死 Bug 应对 · 状态栏固定纯白收敛（2026-09-12 追加）

- **Manifest 与首屏 HTML 固定纯白（`mobile/public/manifest.json` / `mobile/index.html`）**：
  - `manifest.json` 的 `theme_color` 与 `background_color` 统一更新为 `#ffffff`，确保 Android Chromium 在安装 WebAPK 与冷启动时，原生系统窗口框架与状态栏固定锚定为纯白色，彻底规避深色底色在白色主题下的黑条断层；
  - `index.html` 移除 `(prefers-color-scheme: dark)` 媒体查询选择器，收敛为单条静态 `<meta name="theme-color" content="#ffffff" />`，`<meta name="apple-mobile-web-app-status-bar-style">` 置为 `default`（白底黑字）；
  - `index.html` 首屏 pre-paint 脚本中默认 theme 调整为 `'light'`，且 meta 标签染色固定写入 `#ffffff`。
- **状态栏染色函数固定纯白防锁死（`mobile/src/theme/index.ts`）**：
  - 导出 `FIXED_STATUS_BAR_COLOR = '#ffffff'`；
  - `setStatusBarThemeColor` 无论入参为何，均无条件将 DOM 所有 `meta[name="theme-color"]` 写为 `#ffffff`，彻底规避动态变色被 Chromium 误判或忽略；
  - `getInitialTheme()` 默认后备主题调整为 `'light'`，`applyThemeToDOM` 统一调用白色状态栏染色。
- **路由联动 Effect 收敛（`mobile/src/App.tsx`）**：
  - 移除原先路由切换时提取 `--bg-canvas` / `--bg` 的动态计算逻辑，统一收敛为调用 `setStatusBarThemeColor('#ffffff')`。
- **自动化测试断言更新（`mobile/src/theme/index.test.ts`）**：
  - 更新测试用例，覆盖深/浅色模式与 standalone 模式下状态栏始终锁定 `#ffffff` 的行为。
- **启动屏状态栏下沿系统阴影定性分析**：
  - 用户反馈白底启动屏刘海区域下方出现浅灰横条；经像素级采样分析，y≈108~130 区域为 RGB 213~255 的柔和过渡灰度，系 Android/MIUI SystemUI 原生渲染器为白底系统状态栏绘制的投射阴影（在旧版深色启动屏下隐形），非网页边框或分割线；启动屏由系统及 Chromium 外壳托管，网页层无字段可干预，待后续 Chromium 全量启用 edge-to-edge 边到边沉浸模式（状态栏全透明透明化）后该系统条带将自愈消失。
### ⑥ 顶部 UI 取色跟随主题（浅白/深黑）与独立窗口 WebAPK 纯白兜底演进（2026-09-12 追加）

- **背景与根因（黄金判据：体验收口与环境分流）**：
  此前一刀切将 `setStatusBarThemeColor` 强制写死为 `#ffffff` 虽规避了 WebAPK 安装期锁死导致浅色下变黑的问题，但导致用户在普通浏览器标签页模式下使用深色模式时，Chrome / Safari 顶部工具栏依然被强制染白，产生刺眼的白条断层。属环境分流设计不完善引发的体验收口；
- **环境探测与单点映射（`mobile/src/theme/index.ts`）**：
  - 提炼 `statusBarColorFor(effective)`：`light` 返回 `#ffffff`，`dark` 返回 `#1b1814`（与 `applyThemeToDOM` 根背景色严格同源）；
  - 提炼 `isStandaloneDisplay()`：检查 `window.matchMedia('(display-mode: standalone)').matches` 或 `window.navigator.standalone === true`；
  - `setStatusBarThemeColor` 分流策略：普通浏览器标签页模式下，严格跟随传入的 `themeColor`（深浅模式无缝同步）；独立窗口模式下，因 Chromium 锁死缺陷自动安全降级为纯白兜底；
- **App 与首帧预载同步（`mobile/src/App.tsx` / `mobile/index.html`）**：
  - `App.tsx` 动态监听 `effectiveTheme` 并调用 `setStatusBarThemeColor(statusBarColorFor(effectiveTheme))`；
  - `index.html` 首帧预载脚本同步增加 `standalone` 检测，标签页模式首帧即铺设对应主题色，独立窗口首帧铺设 `#ffffff`；
- **测试覆盖（`mobile/src/theme/index.test.ts`）**：
  - 增加 `stubMatchMedia` 模拟测试，断言普通标签页模式下深色生效 `#1b1814`，独立窗口下纯白 `#ffffff` 兜底（7/7 PASS）。


### ⑦ 独立窗口 WebAPK 状态栏 manifest 烘焙深色对齐与高对比度图标收口（2026-09-13 追加，详见 [§4.196 独立文档](04-196-mobile-webapk-statusbar-theme-fallback-and-contrast.md)）

> **2026-11-28 后续演进**：本节「`resolveStatusBarColor` 在独立窗口未进边到边时恒定降级写 `#1b1814`」**已不再是现行行为** —— 运行期 `<meta name="theme-color">` 现无条件跟随主题（浅色 `#ffffff` / 深色 `#1b1814`），`index.html` 首帧也不再分叉；回退基准与真机验证口径见 [04-196 §6](04-196-mobile-webapk-statusbar-theme-fallback-and-contrast.md#6-2026-11-28-追加放开独立窗口锁色兜底--运行期-theme-color-无条件跟随主题待真机复核)。

- **演进背景与机制澄清**：
  Chromium WebAPK 在独立窗口模式下，系统状态栏底色会被锁死在安装期 `manifest.json` 的 `theme_color` 烘焙值（现与深色启动闪屏同源设为 `#1b1814`）。运行时无论通过 JavaScript 怎样修改 meta 标签，真实状态栏底色均不改变，meta 变动仅会反转系统图标文字对比度（亮色写深色图标、暗色写浅色图标）。若误写纯白 `#ffffff`，系统会误判为浅底而强行启用黑色图标，导致「深底配黑字」不可读；
- **双底色同源对齐与分流**：
  - `mobile/public/manifest.json` 中 `theme_color` 与 `background_color` 统一固定为 `#1b1814`；
  - `mobile/src/theme/index.ts` 导出 `FALLBACK_STATUS_BAR_COLOR = '#1b1814'`；
  - `resolveStatusBarColor` 分流：独立窗口且未进边到边时，恒定降级写入 `#1b1814`，确保 Android 选用白色图标；普通标签页或已进边到边模式严格跟随当前主题色（`#ffffff` / `#1b1814`）；
  - `mobile/index.html` 首帧预载脚本保持同口径：`var bar = (standalone && !edgeToEdge) ? '#1b1814' : bg;`；
- **单测保障**：
  - `mobile/src/theme/index.test.ts` 9/9 单元测试全量通过。
---

## 3. 部署与交付验证

1. **前端构建与单元测试**：
   - 运行 `npm run build:mobile`，构建输出 `mobile/dist` 正常且产物 manifest 与 HTML 均含 `#ffffff`；
   - 运行 `npx vitest run mobile/src/theme/index.test.ts`，5 套单测用例 100% PASS（覆盖深浅色主题模式及 standalone 模式下状态栏锁定白色断言）。
2. **VPS 生产环境部署**：
   - 打包 `dist` 产物并通过 SSH 部署至中继服务器 `/opt/relay/mobile/`，由 Caddy 提供 HTTPS 静态托管。
3. **线上验证**：
   - `curl -s https://<VPS_IP>.sslip.io/manifest.json | grep -E "theme_color|background_color"` → 返回 `"theme_color": "#ffffff"`, `"background_color": "#ffffff"`。
   - `curl -s https://<VPS_IP>.sslip.io/ | grep theme-color` → 返回 `<meta name="theme-color" content="#ffffff" />`。
   - 移动端 PWA 完整卸载重装后，状态栏与刘海区域固定呈现无缝纯白，浅色主题下电量与时间图标对比清晰，彻底消除黑条与遮挡问题。


## 4. 关键改动文件清单

- `mobile/index.html` — `theme-color` meta 标签固定纯白 `#ffffff`，默认模式 light
- `mobile/public/manifest.json` — `theme_color` 与 `background_color` 统一更新为 `#ffffff`
- `mobile/src/theme/index.ts` — 导出 `FIXED_STATUS_BAR_COLOR`，`setStatusBarThemeColor` 全局强制纯白，默认主题 light
- `mobile/src/theme/index.test.ts` — 状态栏单测断言固定纯白行为
- `mobile/src/App.tsx` — 路由与主题状态栏 effect 收敛为固定调用纯白
- `mobile/src/pages/SessionPage.tsx` — 移除 header 顶栏 `borderBottom` 下边框
- `mobile/src/styles/index.css` — `html` 显式设置 `background: var(--bg)` 消除 Chromium 状态栏 hairline
- `AGENTS.md` — 更新移动端一体化规范第 5 条为「状态栏固定纯白防锁死规范」
---

> [← 返回总览](../index.md)
