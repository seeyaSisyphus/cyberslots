# 4.84 手机端 PWA 状态栏与启动屏配色一体化 · 路由级状态栏动态色彩同步 · 会话标题栏边框与 Chromium Hairline 消线收口

## 1. 概述与背景

用户实操手机端截图反馈视觉割裂与多余边框问题：
1. **状态栏颜色割裂**：「手机端pwa，手机状态栏的颜色可以控制吗？能做成和pwa一体的颜色吗？不然有割裂感」——手机端 PWA 在 Android standalone 模式下状态栏呈现醒目的亮金色横条，与深色页面背景形成严重视觉色差。
2. **会话标题栏上下分割线**：「标题header上和下的分割线不要」——会话详情页顶部标题栏带有上下两条分割线，视觉冗余且破坏整体沉浸感。
3. **多主题切换与多页面状态栏横线接缝（后续追加）**：「图一黑色主题本来顶部没有那个横线，和手机顶部融合的，改成浅色主题，顶部出现分隔线，再改回深色主题，分隔线依然存在」「对话里操作操作，分隔线又没了。怎么彻底消除呢」——在设置页由深色切换到浅色模式后，状态栏与页面顶端交界处出现明显横线；切回深色后依然留有细痕；而在会话页中操作时该横线又自动消失。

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
---

## 3. 部署与交付验证

1. **前端构建**：
   - 运行 `npm run build`（`tsc -p tsconfig.json && vite build`），全模块类型检查通过并产出精简 bundle。
2. **VPS 生产环境部署**：
   - 打包 `dist` 产物并通过 SSH 部署至中继服务器 `/opt/relay/mobile/`，重设权限并由 Caddy 提供 HTTPS 静态托管。
3. **线上验证**：
   - `curl -s https://relay-us.example.com/manifest.json | grep theme_color` → 返回 `"theme_color": "#1b1814"`。
   - `curl -s https://relay-us.example.com/ | grep theme-color` → 返回 `<meta name="theme-color" content="#1b1814" />`。
   - 移动端 PWA 下拉刷新后，状态栏呈现无缝深色一体化，会话页 header 边框干净利落。

---

## 4. 关键改动文件清单

- `mobile/index.html` — `theme-color` meta 标签更新
- `mobile/public/manifest.json` — `theme_color` 与 `background_color` 统一更新为 `#1b1814`
- `mobile/src/theme/index.ts` — 抽出 `setStatusBarThemeColor` 供全应用动态设置状态栏主题色
- `mobile/src/App.tsx` — 新增路由与主题联动的状态栏动态同步 effect（设置/配对页 `--bg-canvas`，首页/会话页 `--bg`）
- `mobile/src/pages/SessionPage.tsx` — 移除 header 顶栏 `borderBottom` 下边框
- `mobile/src/styles/index.css` — `html` 显式设置 `background: var(--bg)` 消除 Chromium 状态栏 hairline
- `AGENTS.md` — 沉淀移动端一体化规范第 5 条「状态栏顶色一体化」
---

> [← 返回总览](../index.md)
