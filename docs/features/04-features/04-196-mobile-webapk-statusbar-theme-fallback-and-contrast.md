# 4.196 移动端 WebAPK 独立窗口状态栏底色降级与图标高对比度收口（Chromium 锁色缺陷收敛 · manifest theme_color 与 background_color 同步为 #1b1814 · 解决深底深字不可读）

## 1. 业务背景与用户诉求

在 Android 移动端生态中，CyberSlots 提供了将 PWA（渐进式 Web 应用）作为原生应用安装至桌面的能力（WebAPK 架构）。在安装为独立桌面应用后，用户可以通过点击手机桌面图标以全屏独立窗口（`display-mode: standalone`）启动应用，获得与原生 App 无异的独立进程体验。

然而，在最新的 Android Chromium 宿主环境中，用户遇到了系统状态栏（顶部展示移动信号、WiFi、剩余电量与系统时间的区域）的严重可读性故障：
- **深色状态栏压黑色图标**：在启动进入应用后，顶部系统状态栏呈现安装期锁定的深暗底色，但系统状态栏文字与图标（WiFi、电量、时间数字）却被系统绘制为黑色/深灰色，导致**深底配黑字**，关键系统信息完全无法看清；
- **动态变色失效**：用户在应用内切换深色/浅色主题时，系统状态栏底色毫无变化，对比度依然混乱。

---

## 2. 根因剖析与功能设计遗漏

深入分析 Android Chromium WebAPK 规范与底层系统机制，确认该问题属于**对 Chromium WebAPK 锁色缺陷认知错位导致的功能设计遗漏与降级策略收口**：

### 2.1 Chromium WebAPK 宿主级锁色缺陷（Chromium Issue 554055703）
- 当 PWA 被打包为 WebAPK 安装到 Android 设备后，系统在安装阶段会解析 `manifest.json`，并将状态栏原生底色**静态固化（Bake）**在安装包配置中；
- 运行时网页内部通过 JavaScript 无论如何动态修改 DOM 中的 `<meta name="theme-color">`，Android 系统的真实状态栏物理背景色都**绝对不会改变**！
- 此时运行时写入 `<meta name="theme-color">` 的唯一作用，是向 Android SystemUI 提示当前环境的「亮度倾向」，以决定状态栏文字与图标的明暗：
  - 若 `<meta name="theme-color">` 写入浅色（如纯白 `#ffffff`）：Android 会假定当前状态栏是白底，从而**强制将系统图标染为深黑色**以追求对比度；
  - 若 `<meta name="theme-color">` 写入深色（如 `#1b1814`）：Android 会假定当前状态栏是黑底，从而**将系统图标染为纯白色**。

### 2.2 此前策略误写纯白导致「黑底配黑字」灾难
- 此前策略误以为独立窗口下无法动态变色，就应当降级为纯白 `#ffffff`（以为能让状态栏变白）；
- 结果事与愿违：状态栏物理底色被 Chromium 锁死在深色 `#1b1814`（与深色启动闪屏同源），而运行时却告诉 Android 状态栏是 `#ffffff`（白）；
- Android 忠实地选用了深黑色图标压在深色底上，直接引发了不可读的严重灾难。

---

## 3. 核心落地细节

针对上述根因，实施了 manifest 烘焙色与运行时兜底取色同源对齐的收口方案：

### 3.1 `manifest.json` 双底色同源对齐（`mobile/public/manifest.json`）
- 将 `manifest.json` 中的 `theme_color` 与 `background_color` 统一固定为 `#1b1814`：
  ```json
  {
    "name": "CyberSlots Remote",
    "short_name": "CyberSlots",
    "start_url": "./#home",
    "display": "standalone",
    "background_color": "#1b1814",
    "theme_color": "#1b1814",
    ...
  }
  ```
- 确保 WebAPK 安装阶段烘焙的状态栏原生底色恒定为优雅深色，且冷启动启动屏无缝衔接。

### 3.2 独立窗口未进边到边时降级深色兜底（`mobile/src/theme/index.ts`）
1. **导出统一兜底常量**：
   ```ts
   export const FALLBACK_STATUS_BAR_COLOR = '#1b1814';
   ```
2. **三态精准分流（`resolveStatusBarColor`）**：
   ```ts
   export function resolveStatusBarColor(
     themeColor: string,
     isStandalone: boolean,
     isEdgeToEdge: boolean,
   ): string {
     // 独立窗口且未进边到边：状态栏底色被 Chromium 锁死在 manifest 烘焙值（#1b1814），
     // 运行时 meta 必须写同色，Android 才会选用白色图标，用户才能清晰阅读。
     if (isStandalone && !isEdgeToEdge) {
       return FALLBACK_STATUS_BAR_COLOR;
     }
     // 浏览器标签页或已进边到边（透明状态栏、页面铺到状态栏下）：严格跟随主题色
     return themeColor;
   }
   ```
3. **首帧预载脚本保持同口径（`mobile/index.html`）**：
   ```js
   var bar = (standalone && !edgeToEdge) ? '#1b1814' : bg;
   meta.setAttribute('content', bar);
   ```

### 3.3 研发与设计规范沉淀（`AGENTS.md`）
- 更新根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范】第 5 条：
  > 顶部 UI 取色跟随主题（独立窗口防锁死兜底）：浏览器标签页模式下 Chrome 顶部工具栏/状态栏必须跟随当前主题实时取色（`theme/index.ts` 的 `statusBarColorFor` 单点派生：浅色 `#ffffff` / 深色 `#1b1814`，`index.html` 首帧预载脚本同口径），禁止固定单一颜色造成深浅主题下的白条/黑条断层；已安装 PWA（WebAPK standalone）存在 Chromium 缺陷（issue 554055703：状态栏锁死安装期 manifest 色、忽略运行时 meta 变更），该模式下 `setStatusBarThemeColor` 必须识别 `display-mode: standalone` 且状态栏未覆盖页面（`statusBarOverlayInset() = 0`）时降级为 manifest 烘焙兜底色 `#1b1814`（manifest `theme_color` 与 `background_color` 保持同色），防止误设纯白导致系统选用深色图标压深底不可读；若该独立窗口已进边到边（状态栏透明、页面铺到状态栏之下，如开启 `chrome://flags/#web-app-short-edges-cutout-mode`），则必须跟随主题色，且应用外壳须以 `env(safe-area-inset-top)` 预留顶部安全区（与底部 `env(safe-area-inset-bottom)` 对称）。

---

## 4. 关键改动文件清单

- `mobile/public/manifest.json`：`theme_color` 对齐 `background_color` 设为 `#1b1814`
- `mobile/src/theme/index.ts`：更新 `FALLBACK_STATUS_BAR_COLOR = '#1b1814'`，完善 `resolveStatusBarColor` 分流策略
- `mobile/index.html`：首帧预载脚本独立窗口非边到边模式写入 `#1b1814`
- `mobile/src/theme/index.test.ts`：更新单测断言兜底色行为为 `#1b1814`
- `AGENTS.md`：同步更新移动端一体化规范第 5 条

---

## 5. 验证结果

1. **专项单元测试（`mobile/src/theme/index.test.ts`）**：
   - 9 套测试用例全部 100% PASS：
     - `statusBarColorFor` 正确派生浅白/深黑；
     - 独立窗口非边到边下，无论当前主题是 light 还是 dark，状态栏 meta 均稳定降级为 `#1b1814`，确保 Android 选用白图标；
     - 边到边或浏览器标签页模式下，准确跟随主题色（`#ffffff` / `#1b1814`）。
2. **生产环境构建**：
   - `npm --prefix mobile run build` 成功通过，PWA 图标生成与 Rollup chunk 打包全部正常。
