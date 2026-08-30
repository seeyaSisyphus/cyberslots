# 4.103 手机端 PWA 桌面图标去渐变锐化 · 启动屏上下消线 · Android/iOS 启动图尺寸超清收口 · 纯净无色块苹果风品牌视觉重塑

## 1. 概述与背景

用户实操手机端（Android / iOS PWA）截图反馈了多处桌面图标与启动画面的视觉瑕疵：
1. **安卓启动屏 Logo 偏大且发虚**：「pwa启动时这个logo太大了而且不够清晰」——在安卓手机（Android Chromium / WebAPK）冷启动 PWA 时，全屏深色背景中央出现一个占满屏幕宽度近 70% 的巨大黑金圆角方块，且老虎机线条在 1080P/2K 屏幕上被拉伸发虚；
2. **桌面 PWA 图标有渐变色且顶部模糊**：「桌面pwa图标有渐变色？怎么顶部还模糊了呢？」——添加 PWA 到手机桌面后，图标呈现为白色背景框内带有黄色渐变发光脏色块，且老虎机顶部拉杆与边框发虚模糊；
3. **打开页（启动闪屏）上下出现水平细线**：「打开页，上下怎么都有条线，要去掉。」——冷启动 PWA 时，启动屏顶部状态栏与底部手势条边界各出现一条浅灰色 1dp 分割线；
4. **欢迎页与启动图标做成无背景色块的苹果风**：「欢迎页的图标做成无背景色块的？要做成苹果风设计感」——启动画面中央不要突兀的黑色圆角大方块，希望呈现纯净无底板色块、精致优雅的苹果风金色品牌图形；未配对欢迎页（`PairPage`）同步升级为原生苹果风极简排版。

## 2. 根因分析（功能设计遗漏与配置收口）

### ① 桌面 PWA 图标漫射渐变与顶部模糊（配置遗漏与光晕溢出）
- **Maskable 指向错误（功能设计遗漏）**：`mobile/public/manifest.json` 中 `"purpose": "maskable"` 此前被错误配置为透明底的 `"icon-512.png"`（而非实底的 `icon-maskable-512.png`）；
- **Android 自适应裁切与漫射发光冲突**：`renderPwaAnyIcon` 此前包含了向外漫射 3.0 单位的半透明金色环境光（`glowAlpha`）。当 Android Launcher 将透明 PNG 强行当做 Maskable 自适应图标并在底层铺设白底时，半透明发光在白底上合成了从金黄向纯白渐变的黄色污渍色块；且老虎机顶部的极细拉杆球和机身顶线在漫射光冲淡下对比度下降，造成人眼感知的「顶部发虚模糊」。

### ② 启动闪屏上下 1dp Hairline 分割线（桌面端覆盖层冲突）
- `manifest.json` 此前声明了 `"display_override": ["window-controls-overlay", "standalone"]`；
- `window-controls-overlay` 属于桌面端（Windows/macOS）标题栏覆盖规范；移动端 Android Chromium 在解析到该指令时，会在启动窗口的 WindowContentFrame 顶部和底部绘制系统级 1dp Titlebar & Navigation Divider 细线。

### ③ 安卓与 iOS 启动屏尺寸过大与分辨率不足（Chromium 启动机制与全套 Startup Images）
- **Android Chromium 启动机制**：Android Chromium 在根据 `manifest.json` 生成 Splash Screen（启动画面）时，会读取 `background_color`（`#1b1814`）并将 `icons` 中的 `any` 图标（`icon-512.png`）居中绘制；
- **大黑卡片与低清位图根因**：此前图标沿用桌面端 256×256 资源，且包含了占满画布 95% 面积的圆角黑色大卡片底板与粗金框；当 Chromium 将其绘制在深色背景中央时，便形成了一个“深色背景中套巨大黑金方块”的视觉缺陷，且 256px 位图在高分屏上插值放大导致严重发虚；
- **iOS 启动图机制**：iOS PWA 缺失 `apple-touch-startup-image` 时同样会抓取 `apple-touch-icon` 粗暴拉大；
- **苹果风极简与黄金比例**：苹果官方设计规范（Apple HIG - Launch Screens）要求启动体验极致纯净，背景与应用自然衔接，中央仅展示比例适中（占屏宽约 22%~25%）的品牌线稿 Logo，无任何生硬的底板方块；未配对欢迎页（`PairPage.tsx`）同步引入居中极简 BrandMark。

## 3. 落地细节与关键实现

### ① 消除漫射光晕 · 纯透明亚像素级 SDF AA 抗锯齿（`mobile/scripts/gen-icons.mjs`）
- **`renderPwaAnyIcon` 纯透明底 + 62% 舒适视觉比例**：彻底移除 `glowAlpha` 漫射光晕，透明度严格收敛于 SDF 几何边缘（`glyphAlpha = clamp01(0.5 - gd / aa)`），当 `glyphAlpha <= 0` 时像素 100% 透明，杜绝任何外溢漫射；老虎机图形内缩至画布 62%（预留 19% 呼吸边距），当 Android Chromium 把它居中绘制在启动屏时，在屏幕中央呈现为约 22%~25% 屏宽的精致金标，彻底消除笨重的大黑卡片；
- **金属微高光**：采用香槟金（`goldColor(x, y)`）微渐变搭配 45° 掠光与高光星芒（`GOLD_SHEEN`），原生 512×512 分辨率输出，线条扎实锐利，在纯白或深色背景上均呈现晶莹清澈的苹果风质感。
### ② 规范桌面自适应图标与 Manifest 映射（`gen-icons.mjs` / `manifest.json`）
- **`renderAppIcon` 实底图标**：`icon-maskable-512.png` 采用深邃 Onyx 质感底（`#1b1814`）+ 双层精致金框 keyline + 80% 安全区严格内缩（`scale = 0.74`，预留 13% 裁切安全边距）；
- **`manifest.json` 精准分工**：
  ```json
  "display": "standalone",
  "background_color": "#ffffff",
  "theme_color": "#ffffff",
  "icons": [
    { "src": "icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" },
    { "src": "icon.png", "sizes": "512x512", "type": "image/png", "purpose": "any" }
  ]
  ```
  - `purpose: "any"` 专属提供给启动闪屏（纯透明底、无色块、无漫射）；
  - `purpose: "maskable"` 专属提供给桌面自适应图标（满铺实底、安全区裁切无损）；
  - 移除多余的 `display_override`，彻底消除启动屏上下 1dp Hairline 分割线。

### ③ 全套 iOS 高清启动图与 HTML 声明（`gen-icons.mjs` / `mobile/index.html`）
- 重新生成覆盖全系主流 iPhone 竖屏分辨率的 `splash-*.png`（1290×2796、1179×2556、1284×2778、1170×2532、1242×2688、828×1792、1125×2436、750×1334 以及通用 `splash.png`）；
- 在 `mobile/index.html` 中通过媒体查询精确声明 `<link rel="apple-touch-startup-image" ...>`，iOS 打开 PWA 时秒开原生全屏高清启动帧。

### ④ 欢迎页（`PairPage.tsx`）苹果风极简视觉升级
- **顶部无色块品牌 Logo**：居中引入 `<BrandMark size={56} className="text-accent drop-shadow-xs" />`，下方呼应 CyberSlots 大标题与副标题；
- **通透卡片排版**：扫码主按钮采用 `rounded-2xl` 大圆角与柔和微阴影，分界线采用轻柔 `bg-line/80`，手动输入与配对表单收纳于通透卡片内（`rounded-2xl border-line/60 bg-bg`），整体极具 Apple Onboarding 原生美感。
---

## 4. 规范沉淀（`AGENTS.md`）

在「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 13 条规范：
- **PWA 图标与启动屏苹果风分工规范**：`manifest.json` 中 `any` 图标必须采用纯透明底 + 精致金属微高光 + 亚像素 SDF AA（严禁外溢半透明 glow 漫射光晕导致浅色底泛黄发虚与顶部模糊；启动屏中央严禁黑色圆角大色块）；`maskable` 图标必须指向专属满铺实底资源并严格内缩至 80% 安全区；移动端 PWA 禁止声明桌面端 `window-controls-overlay`，杜绝系统冷启动 1dp 分割线。

---

## 5. 验证与交付

1. **资源生成**：运行 `node mobile/scripts/gen-icons.mjs` 重新生成全套 `icon-*.png`、`apple-touch-icon.png` 与 `splash-*.png`，全部无报错产出。
2. **移动端生产构建**：`npm run build --prefix mobile` 执行 `tsc` 类型检查与 Vite 打包，零错误通过。
3. **全项目类型检查**：`npm run typecheck`（node + web 双配置）零错误通过。
4. **全量单元测试**：`npm run test` 全量 133 个测试套件（1262 个用例）全部 PASS。
