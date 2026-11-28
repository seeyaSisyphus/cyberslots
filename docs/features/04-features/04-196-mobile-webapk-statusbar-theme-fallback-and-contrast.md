# 4.196 移动端 WebAPK 独立窗口状态栏底色降级与图标高对比度收口（Chromium 锁色缺陷收敛 · manifest theme_color 与 background_color 同步为 #1b1814 · 解决深底深字不可读）

> **现状速览（as-built，2026-11-28 起）**：本文件 §1–§5 记录的「独立窗口未进边到边时降级写 `#1b1814`」**已不再生效** —— 运行时 `<meta name="theme-color">` 现在无条件跟随主题色（浅色 `#ffffff` / 深色 `#1b1814`），现行为与验证口径见 [§6](#6-2026-11-28-追加放开独立窗口锁色兜底--运行期-theme-color-无条件跟随主题待真机复核)。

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

### 3.2 独立窗口未进边到边时降级深色兜底（`mobile/src/theme/index.ts`）· **2026-11-28 已被 [§6](#6-2026-11-28-追加放开独立窗口锁色兜底--运行期-theme-color-无条件跟随主题待真机复核) 取代，以下仅存历史**
1. **导出统一兜底常量**：
   ```ts
   export const FIXED_STATUS_BAR_COLOR = '#1b1814';
   ```
2. **三态精准分流（`resolveStatusBarColor`，历史实现）**：
   ```ts
   export function resolveStatusBarColor(
     themeColor: string,
     isStandalone: boolean,
     isEdgeToEdge: boolean,
   ): string {
     // 独立窗口且未进边到边：状态栏底色被 Chromium 锁死在 manifest 烘焙值（#1b1814），
     // 运行时 meta 必须写同色，Android 才会选用白色图标，用户才能清晰阅读。
     if (isStandalone && !isEdgeToEdge) {
       return FIXED_STATUS_BAR_COLOR;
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

> 以下为 2026-09-13 当时的规范原文；2026-11-28 已改写为「独立窗口同样跟随主题 + 保留 `#1b1814` 回退基准」（现行正文在 `docs/agents/mobile.md` 契约 5，根 `AGENTS.md` 只留领域路由）。
- 更新根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范】第 5 条：
  > 顶部 UI 取色跟随主题（独立窗口防锁死兜底）：浏览器标签页模式下 Chrome 顶部工具栏/状态栏必须跟随当前主题实时取色（`theme/index.ts` 的 `statusBarColorFor` 单点派生：浅色 `#ffffff` / 深色 `#1b1814`，`index.html` 首帧预载脚本同口径），禁止固定单一颜色造成深浅主题下的白条/黑条断层；已安装 PWA（WebAPK standalone）存在 Chromium 缺陷（issue 554055703：状态栏锁死安装期 manifest 色、忽略运行时 meta 变更），该模式下 `setStatusBarThemeColor` 必须识别 `display-mode: standalone` 且状态栏未覆盖页面（`statusBarOverlayInset() = 0`）时降级为 manifest 烘焙兜底色 `#1b1814`（manifest `theme_color` 与 `background_color` 保持同色），防止误设纯白导致系统选用深色图标压深底不可读；若该独立窗口已进边到边（状态栏透明、页面铺到状态栏之下，如开启 `chrome://flags/#web-app-short-edges-cutout-mode`），则必须跟随主题色，且应用外壳须以 `env(safe-area-inset-top)` 预留顶部安全区（与底部 `env(safe-area-inset-bottom)` 对称）。

---

## 4. 关键改动文件清单（2026-09-13 当时，已被 §6 取代）

- `mobile/public/manifest.json`：`theme_color` 对齐 `background_color` 设为 `#1b1814`（至今仍是现行值）
- `mobile/src/theme/index.ts`：新增 `FIXED_STATUS_BAR_COLOR = '#1b1814'`，`resolveStatusBarColor` 分流降级措施（2026-11-28 已改为恒等直通，见 §6.3）
- `mobile/index.html`：首帧预载脚本独立窗口非边到边模式写入 `#1b1814`（2026-11-28 已拆掉该分叉）
- `mobile/src/theme/index.test.ts`：同步单测断言（2026-11-28 已改为断言跟随主题）
- 移动端一体化规范第 5 条（现正文在 `docs/agents/mobile.md`，根 `AGENTS.md` 只留路由）：2026-11-28 已改写为「独立窗口同样跟随主题 + 保留回退基准」

---

## 5. 验证结果

1. **专项单元测试（`mobile/src/theme/index.test.ts`）**：
   - 9 套测试用例全部 100% PASS：
     - `statusBarColorFor` 正确派生浅白/深黑；
     - 独立窗口非边到边下，无论当前主题是 light 还是 dark，状态栏 meta 均稳定降级为 `#1b1814`，确保 Android 选用白图标；
     - 边到边或浏览器标签页模式下，准确跟随主题色（`#ffffff` / `#1b1814`）。
2. **生产环境构建**：
   - `npm --prefix mobile run build` 成功通过，PWA 图标生成与 Rollup chunk 打包全部正常。

> 上述 §5 为 2026-09-13 当时的验证口径；2026-11-28 放开锁色兜底后的现行验证见 §6.5。

---

## 6. 2026-11-28 追加：放开独立窗口锁色兜底 —— 运行期 `theme-color` 无条件跟随主题（待真机复核）

### 6.1 业务背景与起因

用户在手机端发现「本 PWA 顶部状态栏不跟主题色变色」，追溯到自己此前为解决该问题改过的一项 Chrome 配置：

- 该配置是 `chrome://flags/#web-app-short-edges-cutout-mode`（*Web App Short Edges Cutout Mode*），它让 WebAPK 独立窗口进入 Android 边到边（edge-to-edge）模式 —— 状态栏变透明、页面铺到状态栏之下，于是「状态栏底色」实际等于页面自身主题底色，看起来就会跟随主题变色；
- 但该 flag **按浏览器全局生效**，无法只对单个站点 / 单个 PWA 开启。开启后同机其它未预留顶部安全区的 PWA（用户截图为 AI Studio）顶栏直接顶进系统状态栏区域，被系统状态占位拦截而**无法点击**；
- 关掉该 flag 后，本 PWA 回到非边到边独立窗口，状态栏底色重新被 Chromium 烘焙色锁死（issue 554055703），叠加本项目当时的「降级写 `#1b1814`」兜底 ⇒ 浅色主题下状态栏也不再变白，用户诉求回到起点。

### 6.2 判据：功能设计遗漏收口（兜底只按当时已知缺陷一刀切，未规划随上游修复的验证与撤销通道）

- 兜底逻辑（`standalone && !edge-to-edge` ⇒ 恒写 `#1b1814`）在写入时就默认「Chromium 永不会修」，**没有留任何跟随上游修复放开 / 回退的通道**：Chrome 升到含修复补丁的版本后，代码仍把 `#ffffff` 拦在门外，用户升浏览器也看不到任何变化；
- 同一个 `<meta name="theme-color">` 出现两套口径：浏览器标签页跟随主题、独立窗口强行锁色，而判断依据（`display-mode: standalone`）与「状态栏是否真被锁色」并不是同一件事；
- 上游进展：Chromium 已合入 *Follow page theme for system bar appearance in installed web apps*（CL 8227486）修复该缺陷；实验 flag `#web-app-short-edges-cutout-mode`（issue 407420295）反而因「大量现网 PWA 未适配 `env(safe-area-inset-top)`」而未默认全量、并在后续里程碑陆续清理。

### 6.3 改法（as-built 现状）

- **`mobile/src/theme/index.ts`**：`resolveStatusBarColor` 收为恒等直通 —— 签名保留 `standalone` / `overlaid` 两个入参（便于按需恢复分流，调用点 `setStatusBarThemeColor` 不改），内部**直接返回传入的主题色**：
  ```ts
  export function resolveStatusBarColor(color: string, _standalone = false, _overlaid = false): string {
    return color;
  }
  ```
  `FIXED_STATUS_BAR_COLOR = '#1b1814'` 常量保留（= `manifest.json` 的 `theme_color` = 启动闪屏底色，作为回退基准），当前取色链路不再引用它；`statusBarOverlayInset()` / `isStandaloneDisplay()` 照旧保留（前者仍被 `useKeyboardInset` 用作边到边接管门禁）。
- **`mobile/index.html`**：首帧预载脚本删掉 `standalone` 分叉，所有 `meta[name="theme-color"]` 一律写当前主题底色（`#ffffff` / `#1b1814`），避免冷启动首帧与 `applyThemeToDOM` 出现两套值。
- **`mobile/public/manifest.json`**：**未改**（仍是 `#1b1814` 烘焙色），已安装的 WebAPK 无需卸载重装，拉取新页面资源即可验证运行期 meta 表现。
- **`mobile/src/theme/index.test.ts`**：原「独立窗口非边到边恒写 `#1b1814`」两条用例改为「任何 display-mode 都忠实跟随主题」。

### 6.4 行为口诀

**「兜底是为了可读，不是为了永久锁死 —— 上游修了就要能放开；`theme-color` 只有一个口径：当前主题是什么色，就写什么色」**。

### 6.5 验证与待实测（含回退口径）

- **静态与定向验证（本对话最后一笔改动后）**：`npx vitest run mobile/src/theme/index.test.ts` **9/9 通过**；`npx vitest run mobile/src/components/KeyboardInsetSpacer.vk.test.tsx` **3/3 通过**（边到边键盘接管不回归）；`npm run typecheck`（node / web 含全链静态守卫 / mobile / tests）四段 exit 0；`npm run build:mobile` 构建成功；改动文件 `oxlint --type-aware` 0 警告 0 错误。按契约 417 **未跑全量**。（收尾复核：当前 HEAD 重跑 `mobile/src/theme/index.test.ts` 仍 9/9 通过。）
- **待用户实测**：部署后在手机「已安装的独立 PWA」中验证 —— ① 浅色主题顶部系统状态栏是否变**白底深色图标**；② 切换深浅主题时状态栏是否实时跟随；③ 若仍是**深底配深色图标（看不清）**，说明该机 Chrome 仍未放开非边到边 WebAPK 的状态栏底色，只需把 `resolveStatusBarColor` 恢复为「`standalone && !overlaid` ⇒ `FIXED_STATUS_BAR_COLOR`」并把 `index.html` 首帧同步回分叉写 `#1b1814` 即可回退，manifest 无需改动。
- **不再推荐**长期开启 `chrome://flags/#web-app-short-edges-cutout-mode`：它对同机所有 PWA 生效，会让未适配 `env(safe-area-inset-top)` 的应用顶栏不可点。

