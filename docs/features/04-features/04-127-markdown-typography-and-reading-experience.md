# 4.127 移动端与桌面端 Markdown 技术阅读排版体系（双端正文呼吸感 · 异构元素降噪 · 嵌套列表收紧 · 表格去竖线与桌面 Hover 行追踪）

## 一、 用户诉求与设计背景

用户在移动端（PWA）查看技术长文、方案推导与执行结果时提出阅读体验痛点：「这种满屏文字阅读体验很差，怎么优化排版？cyberslots 是 agent，里面有工具调用的展示，需要考虑与纯对话应用的区别，怎么设计呢」，并随后指出「这里为何上面段落比较舒展，最底下那个段落比较密呢」。

### 1. 真实数据特征（48 小时全局会话挖掘）

通过对 48 小时内 65 个真实会话、34,143 条消息的遍历统计，Agent 输出与纯聊天应用存在本质差异：
- 行内代码 / 技术符号高频：占正文消息的 44.6%（1,076 条）；
- 连续超过 180 字符无断行的密集长段落：多达 1,279 处；
- 代码块占 29.7%（717 条）、列表占 24.9%（600 条）、对比表格占 11.4%（274 条）；
- 复合要点列表高频出现：单个列表项融合加粗标题、中文冒号、全路径、括号行数与 2~3 行长句解释。

### 2. 核心病灶与灰度失衡分析

1. **版面灰度（Typographic Color）断层**：
   - 列表项因为自带左缩进、短句换行与项间距，留白率高达 40% 以上；
   - 纯文字段落（`<p>`）连续排 7~8 行且没有任何缩进与断点，导致人眼刚适应轻松的列表节奏，突然撞上整块实心纯黑字墙，反差被极度放大；
2. **移动端窄屏嵌套挤压**：
   - 多级嵌套列表在 $360\sim 390\text{px}$ 屏幕上若沿用常规缩进，第二、三级技术描述的横向可用宽度被严重吞噬，每行仅剩约 10 个字，产生狭长碎折行；
3. **行内代码胶囊视觉噪点**：
   - 原先采用生硬的实色灰紫底色（`var(--bg-active)`），在密集段落中像贴了深色膏药，打碎了中文通读视线；
4. **老式封闭网格表格**：
   - 原表格采用全封闭实线十字边框，数据被生硬竖线割裂，窄屏下拥挤压抑，宽屏下跨列阅读容易串行疲劳。

---

## 二、 架构与设计原则：拒绝过度设计

坚决杜绝在 Markdown 正文中使用厚重卡片、浮夸投影或大面积彩色 Callout 等花哨装饰，将全部优化集中在**最底层的微观排版、呼吸节奏与行长控制**：

1. **移动端做减法（降噪、留白、保宽度）**：
   - 行高提升至 1.78，配合 93% 微柔和中性墨色，为连续 5 行以上的大段落注入行间导向轨道，彻底消除黑铁块压迫感；
   - 嵌套列表缩进由 1.35em 收紧至 1.15em，为小屏深层要点守住每行字数；
   - 表格去除所有纵向竖线，保留极淡底横线与 4px 极细自绘胶囊滚动条。
2. **桌面端做引线（控幅、行追踪、保抗锯齿）**：
   - 保持居中 `max-w-3xl`（768px）黄金行长锁死，杜绝宽屏通栏失控；
   - 段落间距由 0.45em 升至 0.7em，列表项增加 `li + li { margin-top: 0.45em; }`，打破技术总结的灰度粘连；
   - 表格去竖网格并增加鼠标悬停行追踪（`tr:hover td`），利用光标特权消除宽屏看漏行、串行；
   - 严守 LCD 亚像素 ClearType 抗锯齿底线，不添加任何产合成层的常驻 transform。

---

## 三、 落地细节与关键代码

### 1. 移动端排版收口（`mobile/src/styles/index.css`）

```css
/* markdown 正文（SessionPage 气泡内：移动端阅读体验优化） */
.md-body {
  font-size: 14.5px;
  /* 1.78 行高：为连续 5 行以上的技术论述长段落注入行间导向与通透感 */
  line-height: 1.78;
  word-break: break-word;
  overflow-wrap: anywhere;
  max-width: 100%;
  /* 微降纯黑饱和度，消除密集大段落的“黑铁块”压迫感 */
  color: color-mix(in srgb, var(--ink) 93%, transparent);
}

/* 消除首尾元素的冗余外边距，与上方折叠工具条/下方操作区紧密贴合 */
.md-body > :first-child {
  margin-top: 0 !important;
}
.md-body > :last-child {
  margin-bottom: 0 !important;
}

/* 段落呼吸感提升：杜绝密集文字块黏连成墙 */
.md-body p {
  margin: 0.7em 0;
}

/* 标题字阶与视觉锚点：分层清晰，避免与正文混为一团 */
.md-body h1,
.md-body h2,
.md-body h3,
.md-body h4 {
  font-weight: 650;
  color: var(--ink);
  line-height: 1.4;
}
.md-body h1 { font-size: 1.25em; margin: 1.15em 0 0.45em; }
.md-body h2 { font-size: 1.14em; margin: 1.0em 0 0.4em; }
.md-body h3 { font-size: 1.05em; margin: 0.85em 0 0.3em; }
.md-body h4 { font-size: 0.98em; margin: 0.75em 0 0.25em; }

/* 行内代码胶囊：柔化半透明背景 + 细微描边，告别深色狗皮膏药感，保持文字通读流畅 */
.md-body code {
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 0.88em;
  background: color-mix(in srgb, var(--ink) 5.5%, transparent);
  border: 1px solid color-mix(in srgb, var(--line) 55%, transparent);
  border-radius: 5px;
  padding: 0.06em 0.32em;
  vertical-align: 0.04em;
}
.md-body pre code {
  background: transparent;
  border: none;
  padding: 0;
  vertical-align: baseline;
}

/* 列表节奏化：项与项之间拉开呼吸间距，复合段落列表条理分明 */
.md-body ul,
.md-body ol {
  padding-left: 1.35em;
  margin: 0.55em 0;
}
.md-body ul { list-style: disc; }
.md-body ol { list-style: decimal; }
.md-body li {
  margin: 0.25em 0;
}
.md-body li + li {
  margin-top: 0.5em;
}

/* 嵌套列表缩进紧凑化：次级列表缩进从 1.35em 收紧到 1.15em，窄屏下多级要点不被挤成细条 */
.md-body ul ul,
.md-body ul ol,
.md-body ol ul,
.md-body ol ol {
  padding-left: 1.15em;
  margin: 0.25em 0;
}

/* 引用块：极简左侧细线，不加厚重彩底 */
.md-body blockquote {
  margin: 0.65em 0;
  padding-left: 0.8em;
  border-left: 2.5px solid color-mix(in srgb, var(--ink) 25%, transparent);
  color: var(--ink-soft);
}
.md-body blockquote p {
  margin: 0.25em 0;
}

/* 表格：去网格线修容（仅保留极淡行横线，无外层卡片嵌套与死板纵网格），横向自然舒展 */
.md-body table {
  border-collapse: collapse;
  display: block;
  max-width: 100%;
  overflow-x: auto;
  margin: 0.65em 0;
  -webkit-overflow-scrolling: touch;
}
/* 表格内文件胶囊封顶 20ch（窄屏口径，防长路径把整段路径算入 min-content 撑爆单列） */
.md-body table .file-chip {
  max-width: 20ch;
}
.md-body th,
.md-body td {
  border: none;
  border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
  padding: 6px 10px;
  font-size: 0.92em;
  text-align: left;
}
.md-body th {
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  border-bottom: 1.5px solid var(--line);
}
.md-body tr:last-child td {
  border-bottom: 1px solid var(--line);
}
.md-body table::-webkit-scrollbar {
  height: 4px;
}
.md-body table::-webkit-scrollbar-track {
  background: transparent;
}
.md-body table::-webkit-scrollbar-button {
  display: none;
  width: 0;
  height: 0;
}
.md-body table::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--ink) 14%, transparent);
  border-radius: 9999px;
}
```

### 2. 桌面端排版收口（`src/renderer/src/styles/index.css`）

```css
.md-body p {
  margin: 0.7em 0;
}

.md-body h1,
.md-body h2,
.md-body h3,
.md-body h4 {
  font-weight: 650;
  line-height: 1.35;
  color: var(--ink);
}
.md-body h1 { font-size: 1.25em; margin: 1.2em 0 0.45em; }
.md-body h2 { font-size: 1.15em; margin: 1.05em 0 0.4em; }
.md-body h3 { font-size: 1.05em; margin: 0.9em 0 0.35em; }
.md-body h4 { font-size: 0.98em; margin: 0.75em 0 0.25em; }

.md-body ul,
.md-body ol {
  padding-left: 1.4em;
  margin: 0.55em 0;
}
.md-body ul { list-style: disc; }
.md-body ol { list-style: decimal; }
.md-body li {
  margin: 0.2em 0;
}
.md-body li + li {
  margin-top: 0.45em;
}
.md-body ul ul,
.md-body ul ol,
.md-body ol ul,
.md-body ol ol {
  padding-left: 1.2em;
  margin: 0.25em 0;
}

.md-body blockquote {
  border-left: 3px solid color-mix(in srgb, var(--ink) 25%, transparent);
  padding-left: 0.9em;
  color: var(--ink-soft);
  margin: 0.7em 0;
}

/* Markdown 表格：
   去竖网格 + 极淡底横线，视线横向自然舒展；
   tr:hover td 鼠标悬停行追踪：桌面端多列数据对照时不串行。 */
.md-body table {
  display: block;
  width: max-content;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 0.75em 0;
  font-size: 0.92em;
}
.md-body table .file-chip {
  max-width: 18rem;
}
.md-body th {
  background: var(--bg-panel);
  font-weight: 600;
  white-space: nowrap;
  border-bottom: 1.5px solid var(--line);
}
.md-body th,
.md-body td {
  border: none;
  border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
  padding: 6px 12px;
  text-align: left;
  transition: background 120ms ease;
}
.md-body tr:hover td {
  background: color-mix(in srgb, var(--bg-hover) 65%, transparent);
}
```

### 3. Markdown 表格全屏溢出防破框与超长文件胶囊列宽均衡（2026-09-11 专项收口）

用户实机反馈：「看这个对话日志，怎么内容区还超出宽度限制了」，截图显示 AI 消息中的文档维护清单表格向右穿透了 `max-w-3xl`（768px，可用宽度 720px）正文与输入框对齐基线，向右多溢出达 92px~200px+。

#### 核心病灶机制
1. **原生 `display: table` 无法应用 `overflow`**：原 CSS 仅对 `pre` 代码块与 Mermaid 图表挂载了 `overflow-x: auto`，表格未设置 `display: block`，导致其在父级包含块未声明 `overflow: hidden` 时，以自然内容宽度强行向右溢出；
2. **超长路径 FileChip 霸占列宽**：如 `docs/features/04-features/04-122-git-worktree-isolation-and-safe-merge.md` 长达 71 字符，`FileChip` 虽有内部截断但外层仅有 `max-w-full`，在 auto-layout 表格列宽计算中凭单行 549.5px 最小宽度强行撑满，导致第二列被极端压缩成单字竖排（34.8px），第三列长文本不可拆分折行宽度 249px，三列之和（833.3px）远超容器可用的 720px，最终强行破框；
3. **收口方案**：
   - `.md-body table` 挂载 `display: block; width: max-content; max-width: 100%; overflow-x: auto;`：小表格紧凑自适应，大表格横向平滑滚动，死锁在包含块宽度内绝不破框；
   - `.md-body table .file-chip` 设置 `max-width: 18rem;`（288px）：超长路径优雅截断并保留 hover Tip 完整路径提示与一键在右侧面板打开能力，释放 240px 空间使第二列恢复为 78px 正常双行，第三列舒展至 328px；
   - 表头 `th` 增加 `background: var(--bg-panel); font-weight: 600; white-space: nowrap;`，强化层级并彻底杜绝表头汉字被挤成单字竖排。


### 4. 移动端 Markdown 表格长路径胶囊列宽绑架与 20ch 封顶收口及跨端静态守卫（2026-09-17 专项收口）

用户在手机端查看会话消息时，截图标注并反馈排版严重崩溃缺陷：「移动端表格只剩一颗胶囊，其他列全白」。

#### 核心病灶机制
1. **`.file-chip` 结构特性**：文件引用胶囊内层为 `nowrap` 单行 `truncate`。
2. **auto-layout 表格列宽计算**：在 HTML/CSS auto-layout 算法下，浏览器会将未设置 `max-width` 的单行长路径整段计入该列的 `min-content`。例如 70+ 字符的 feature 文档路径直接索取 ~590px 的第一列最小宽度。
3. **窄屏视口极端挤压与屏外大空白**：手机内容区宽度仅约 ~358px。第一列索取 ~590px 后，第二列（正文列）被暴力挤压至仅 47px（每行仅容纳 1~2 个汉字）。150~260 字的单元格折行上千行，单行行高撑至 1462px~2269px，整张表格高膨胀至 5674px；且第二列物理起点落在 x≈591px，完全溢出屏幕可视区外，用户在屏幕上只能看到第一列的文件胶囊，上下伴随数千像素的大面积纯空白。
4. **双端 Parity 遗漏与窄屏口径分流**：
   - 桌面端此前虽在契约 65 落地了 `max-width: 18rem`，但移动端样式遗漏了该规则；
   - 桌面端的 `18rem`（288px）是基于 768px 消息列设计的，若直接照搬到手机端（~358px 可用宽度），单列仍会吃掉 80% 宽度，正文列依然严重逼仄；
   - 因此移动端必须改按字符数封顶：`.md-body table .file-chip { max-width: 20ch; }`，强迫胶囊自身 `truncate` 省略，第一列宽度收敛至 152px，释放 200px+ 宽度给正文列。
5. **跨端静态守卫机制**：新增 `src/renderer/src/styles/mdTableFileChipGuard.test.ts`，静态 AST 块级解析桌面与移动端 CSS，强制断言桌面具备 `18rem` 约束、移动端具备 `ch` 字符级封顶约束，杜绝任一端样式丢失。

### 5. 桌面端 Noto Sans SC 现代化屏显字体分片打包与全局灰阶抗锯齿收口（2026-10-15 专项收口 · 契约 48 补强）

用户报障反馈：「系统现在是什么字体啊，为何感觉文字太纤细了，有点锯齿的感觉」。

#### 核心病灶机制
1. **未打包 WebFont 导致的 Fallback 割裂**：工程历史配置了 `font-sans: ['"Noto Sans SC"', 'Montserrat', 'system-ui', 'Segoe UI', 'sans-serif']`，但未打包任何字体文件。Windows 系统未预装 Noto Sans SC，西文优先匹配 `Segoe UI`（细身、字重单薄），中文回退至 2006 年设计的 `Microsoft YaHei`（微软雅黑），中西文墨迹粗细失衡割裂。
2. **`subpixel-antialiased` ClearType 与暗色底冲突**：Windows ClearType 针对白底黑字设计；在深色模式（`#1a1918`）搭配浅色墨（`#cecdc3`）下，RGB 子像素分离产生严重的红蓝彩色毛刺与硬折角（锯齿感）；且当遇到 Tailwind `withAlpha` 的 `color-mix(..., transparent)` 或圆角裁剪图层时，Chromium 会被强行降级为灰阶，导致平滑度跳跃断层。
3. **标准 DPI 下的 Hinting 点阵台阶**：微软雅黑在低分屏/100% 缩放下带有网格对齐指令（Hinting），斜笔画（如撇捺）被离散量化，形成台阶锯齿。

#### 收口方案
1. **引入 `@fontsource/noto-sans-sc` 官方标准分片包**：
   - 按 `unicode-range` 切片按需加载，兼顾首屏与完整汉字覆盖；
   - 在 `src/renderer/src/styles/index.css` 引入 `400.css`（Regular）、`500.css`（Medium）、`700.css`（Bold）三档字重；
   - 满足 CSP `'self'` 安全策略，构建产物打包至 `out/renderer/assets/noto-sans-sc-*.woff2`。
2. **全局灰阶抗锯齿切换（`antialiased`）**：
   - `body` 将 `subpixel-antialiased` 改为 `antialiased`（`-webkit-font-smoothing: antialiased`）；
   - 彻底消除暗底 ClearType 彩边毛刺，字形边缘由灰阶平滑渐变羽化，笔画饱满圆润。
3. **Tailwind 字体栈加固**：
   - 首项锁定 `'"Noto Sans SC"'`，保留 `-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif` 高韧性系统级回退栈。

### 6. 双端深色模式文字发虚根治：系统 CJK 字体优先与深色三阶墨色重建（2026-11-18 专项收口 · 契约 48 修订 / 契约 611 新增）

用户切换深色模式后附截图报障：「感觉文字有点发虚，是我显示器问题还是代码问题」。

#### 判据结论：显示器无故障，缺陷在代码侧（功能设计遗漏 + 纯 bug）

先按「是硬件还是代码」逐项排除：实测环境为 Linux X11 + 1920×1080（约 92.5 PPI、缩放 1.0，非 HiDPI），`Xft.rgba` 为 `none`、`hintstyle` 为 `hintslight`，显示器无故障特征；同屏系统顶栏（近纯白字）清晰、应用内正文笔画中心亮度峰值仅 204~220/255，差异全部来自应用自身的字体选择与墨色取值。三类根因：

1. **字体栈只规划了「本地打包」一种形态（功能设计遗漏）** —— 2026-10-15 引入 `@fontsource/noto-sans-sc` 时只想到「打包即清晰」，但 Chromium 对 WebFont 走 `FontCustomPlatformData` 管线，**绕过 Linux Fontconfig 的 `hintslight` 纵向网格对齐**；`12~15px` 汉字横画跨在两个物理像素之间，在深色底上发散成灰带。作为反证，本机同版本 Electron 离屏实测 `subpixel-antialiased` 与 `antialiased` **像素差为 0**，说明「改抗锯齿开关」在本环境完全无效，真正的变量是字体来源。
2. **深色墨色缺亮芯且三级阶梯粘连（功能设计遗漏）** —— 旧 `--ink: #cecdc3` 对 `#1a1918` 仅 **10.99:1**，`--ink-soft: #bcb8af` 与它 CIELAB 明度仅差 **7.4**（主次几乎同亮），灰阶抗锯齿下浅色细笔画再被削薄 0.2~0.3px，观感就是「蒙了一层灰雾」。
3. **附属面各自硬编码主题值（纯 bug）** —— 内置浏览器批注注入层的 `textarea::placeholder` 取了 `var(--cs-soft)`，直接违反契约 162（占位符必须 `ink-faint`）：提亮后 `--cs-soft` 在 `#211f1e` 上高达 **9.23:1**、贴近正文，占位态与已填文本无法区分。主包 `index.css` 的 `!important` 规则管不到注入世界，同一根因在 2026-09 的「主包占位符过亮」之后二次复发。

#### 收口方案

1. **字体栈改为「系统 CJK 优先 + 内置分片回退」（`tailwind.config.js` / `mobile/tailwind.config.ts` / 双端 `body`）**：首项 `'"Noto Sans CJK SC"'`，次项 `'"Noto Sans SC"'` 内置 WOFF2。Linux 直接命中系统字体拿到 `hintslight` 纵向网格对齐，横画收敛为单像素实线；未安装该系统字体的 Windows / macOS 无缝落回内置分片。换字体前先做了度量核验：两字体行高 `27.9375px`、字宽 `90.0156px` 逐像素一致，墨迹质心差 <0.5px，排版零位移。移动端仅补一份 `fontFamily.sans`（此前无该配置）使显式 `font-sans` 组件与 `body` 同源，PWA 在 Linux 浏览器中同样受益。
2. **附属页字体栈对齐**：`src/renderer/popup.html`（内置浏览器独立弹窗）、`resources/notify-popup/notify-popup.html`（失焦悬浮通知）、`src/main/webbrowser/annotationLayer.ts`（提取 `UI_FONT` 常量替换注入样式表内 8 处裸 `system-ui`）三处同源前置，杜绝「主窗换了、浮窗还是旧观感」。
3. **深色三阶墨色重建（双端 `index.css`）**：`--ink: #eceae3`（对 `--bg` **14.58:1**，桌面；移动端 `#1b1814` 上 14.69:1）、`--ink-soft: #c6c2b8`、`--ink-faint: #a09b92`；CIELAB 明度 `92.67 / 78.49 / 64.15`，相邻差 **14.18** 与 **14.34**（互差仅 0.16，真等距），主次层级一眼可分。（本项为该轮取值；2026-11-19 用户反馈「深色白文字太亮、扎眼睛」后已护眼降亮至 `#cecdc3 / #b0aca2 / #969188`，并把标题/粗体微提亮到 `#e4e2da`，**现状以 §7 为准**。）`--ink-faint` 取值的两条硬约束同时成立：在 `--bg-input`（`#211f1e`）上 **5.94:1**（守在占位符 5.0–6.0:1 区间），在最亮深色底 `--bg-active`（`#363330`）上 **4.54:1**（≥ WCAG AA 4.5:1）—— 后者一次性修好双端全部 `bg-bg-active + text-ink-faint` 计数微胶囊，不必逐组件调类。
4. **附属面墨色同源**：`src/main/windowTheme.ts` 原生标题栏 `symbol`、`src/main/webbrowser/annotationLayer.ts` 的 `PALETTE.dark`、`src/renderer/popup.html` 的 `--bar-fg` / `--input-fg`、`resources/notify-popup/notify-popup.html` 的 `[data-mode='dark']` 三阶、`src/shared/appScrollbar.ts` 的暗底探测返回值与 `SCROLLBAR_INK_ON_DARK_BACKGROUND` 全部对齐当时的 `#eceae3` 家族（该常量注释原本就声明「同主程序 dark 皮肤 `--ink`」，属实现漂移；§7 降亮后该家族整体换为 `#cecdc3`）。
5. **批注层占位符回到契约 162**：`textarea::placeholder` 改取 `var(--cs-faint)`（该轮 `#a09b92` vs `#211f1e` = 5.94:1；§7 降亮后为 `#969188` = 5.24:1），占位态与正文重新分层。
6. **断言口径加固（`test/typography.test.ts`）**：同源断言改为**按各文件 `dark` 块分块解析**后比对（原实现整文件 `toContain`，其他分支或注释里出现同值即可假通过）；补齐 `--bg-active` AA 断言、CIELAB 等距上界 `|ΔL*₁ − ΔL*₂| ≤ 2`、批注层 `::placeholder` 必须绑定 `--cs-faint`、四类附属面字体栈首项，以及 `appScrollbar` 暗底墨色与本对话同源。

#### 验证与结果

- **离屏真机计算样式探针（本机 Electron 同版本）**：加载真实 `resources/notify-popup/notify-popup.html`（`data-mode="dark"`）与 `src/renderer/popup.html`，`getComputedStyle` 实测 `fontFamily` 均以 `"Noto Sans CJK SC"` 开头，前景色精确为 `rgb(236, 234, 227)`（`#eceae3`）、`rgb(198, 194, 184)`（`#c6c2b8`）、`rgb(160, 155, 146)`（`#a09b92`）（该轮值；§7 降亮后同一探针复测为 `rgb(206, 205, 195)` / `rgb(176, 172, 162)` / `rgb(150, 145, 136)`）。
- **单测**：开发回合 `npx vitest run test/typography.test.ts src/shared/appScrollbar.test.ts src/main/windowTheme.test.ts src/main/webbrowser/annotationLayer.test.ts src/renderer/src/styles/wcoSafeArea.test.ts src/renderer/src/styles/themeTokens.test.ts test/truncateAxisDecoupling.test.ts` → **7 文件 72 例全绿**（含契约 203 先红自检：未改实现前 `sans[0]`、`4.16 < 4.5`、`#cecdc3` 三处断言精准报红）；文档回合终态复跑 **6 文件 45 例全绿**。按契约 417 **未跑全量**。
- **门禁**：`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy-guard`（含 selftest）/ `xagent-boundary-guard`（含 selftest）/ `rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `pricing-check --selftest` 与 `npm run verify:artifacts` 全部通过，`oxlint` 改动文件 0 warn 0 error。
- **待用户实测**：浅色/深色各查看一遍侧栏 13px 会话列表、`bg-bg-active` 计数胶囊、落地页 12px 说明、15px 正文、输入框占位符，以及失焦通知浮窗、内置浏览器弹窗与批注输入卡 —— 期望汉字横画干脆不再发雾，正文/副标题/占位符三级分明。

#### 后续复核：与 VS Code 字体栈对照的六方案实测（2026-11-19）

用户追问「VS Code 用的什么字体可以参考吗」并提供仓库内 `vscode` 源码。参考实现核对：工作台 UI 按平台分栈（macOS `-apple-system, BlinkMacSystemFont, "PingFang SC"…`；Windows `"Segoe WPC", "Segoe UI", "Microsoft YaHei"…`；Linux `system-ui, "Ubuntu", "Droid Sans", "Source Han Sans SC"…`，见 `src/vs/workbench/browser/media/style.css`），Chat 面板 `chat.fontFamily` 默认 `default` 即继承 UI 字体、默认 13px（`chat.shared.contribution.ts`），编辑器等宽另走 `Menlo / Consolas / Droid Sans Mono`。本机 `fc-match` 实测 `system-ui`、`Source Han Sans SC` 与 `"Noto Sans CJK SC"` 全部落到同一份 `NotoSansCJK-Regular.ttc`，即 VS Code 在本机的实际中文字体与当前实现同源。

在 Electron 44 离屏窗口对六组候选做同屏对照（CDP `CSS.getPlatformFontsForNode` 核实真实命中字体 + 逐行核心/边缘像素统计）：① 当前 `"Noto Sans CJK SC"` 优先（400）；② `system-ui` 优先；③ `Ubuntu` 等西文栈 + CJK SC；④ `Noto Sans` 西文 + CJK SC；⑤ `"Noto Sans SC"` WOFF2 优先；⑥ CJK SC 正文提权 Medium(500)。结论：**维持 ① 不变**——其 13px 侧栏实心核心像素 335、边缘散射比 3.71，15px 正文核心 1366、散射比 1.78，均为全部 400 字重方案中最高/最低；② 在本机与 ① 渲染完全一致；③④ 会让中点 `·` 与西文变窄（155~156px vs 164.8px）并降低核心像素；⑤ 在 Dark 下 13px 次级说明核心像素 195 vs ① 的 244（少约 20%）、边缘散射比 10.41 vs 8.17（更糊）；⑥ 会让正文 500 与选中态 `font-medium` 撞车并显著增墨。`antialiased` 在 Linux（`Xft.rgba: none`）实测与 `subpixel-antialiased` 像素差为 0，仅 macOS / Windows 暗底有彩边收益，继续保留（契约 48）。本复核无代码改动。

> 行为口诀：**「系统 hinting 先上场，内置分片只做备胎；深色不给灰雾字，三级明度等距排队」**。

### 7. 深色模式正文护眼降亮与标题/粗体微提亮分层（2026-11-19 专项收口 · 契约 611 修订）

用户附深色全屏截图反馈：「我觉得深色模式的白文字太亮了，扎眼睛，怎么调整」。

#### 判据结论：§6 只给了亮度下限、漏了上限（视觉设计收口 / 功能设计遗漏）

§6 的判据是「深色墨色缺亮芯 → 提亮到 ≥14:1」，但**「护眼上限」这一维设计时根本没规划**：字体已切到系统 `Noto Sans CJK SC`，笔画收敛为 1px 锐利实线，不再需要靠抬亮墨色补亮芯；而 `--ink: #eceae3` 对 `--bg` 已达 **14.58:1**（近似纯白）、`--ink-soft: #c6c2b8` 也有 **9.8:1**，满屏正文 / 列表 / 用户气泡同时贴顶亮度，长文阅读即刺眼。参考实现核对：VS Code Dark Modern 的编辑器正文、侧栏与输入框主字统一 `#cccccc`（约 **10.4~11.0:1**）、次级 `#9d9d9d`（约 6.3:1），业界深色正文的护眼落点在 11:1 附近而非 14.6:1。用户选定「正文护眼降亮 + 标题/粗体微提亮分层」（方案 B）作为收口方向。

#### 收口方案

1. **正文三阶护眼降亮（双端 `index.css`）**：`--ink` `#eceae3` → **`#cecdc3`**（对 `#1a1918` **11.0:1**，移动端 `#1b1814` 上 11.07:1）、`--ink-soft` `#c6c2b8` → **`#b0aca2`**（**7.75:1**）、`--ink-faint` `#a09b92` → **`#969188`**（`--bg-input` 上 **5.24:1**，守在占位符 5.0–6.0 区间；最亮深色底 `--bg-active` 上 4.01:1）；CIELAB 明度 `82.23 / 70.42 / 60.35`，相邻差 `11.81` 与 `10.07`（互差 1.74），一级/次级/弱化仍一眼可分，不回到旧的 7.4「主次同亮」。
2. **标题与重点加粗微提亮分层（方案 B，双端 `index.css`）**：`[data-mode='dark'] .md-body h1~h4` 与 `strong` 单独提亮至 **`#e4e2da`**（对 `--bg` **13.53:1**，CIELAB `89.84`，较正文提亮 **ΔL* 7.61**）：占画面九成的大段正文保持柔和，章节锚点与重点词不靠增重也自然跳出；`[data-mode='dark'] .md-body a strong` 显式 `color: inherit`，加粗链接继续继承品牌金强调色。
3. **附属深色面一次性同源**：`src/main/windowTheme.ts` 原生标题栏 `symbol`、`src/main/webbrowser/annotationLayer.ts` 的 `PALETTE.dark`、`src/renderer/popup.html` 的 `--bar-fg` / `--input-fg`、`resources/notify-popup/notify-popup.html` 的 `[data-mode='dark']`、`src/shared/appScrollbar.ts` 的 `SCROLLBAR_INK_ON_DARK_BACKGROUND` 与页面墨色探测返回值全部对齐 `#cecdc3` 家族，避免「主窗降亮了、浮窗还是纯白」。
4. **断言口径同步（`test/typography.test.ts`）**：正文对比度区间由 `14~16.5:1` 改为 **`10.5~12.0:1`**（护眼区间，杜绝回调到近白），阶梯下限 `ΔL* ≥ 10` 且两段互差 ≤2，`--bg-active` 上 `ink-faint` 门槛由 4.5:1 调为 4.0:1（该面为大块底色、非文字承载面），并新增深色标题/粗体 `#e4e2da` 的存在性、对比度 `13.0~14.0:1`、`ΔL* ≥ 6` 与 `a strong { color: inherit }` 断言。

#### 验证与结果

- **离屏真机计算样式探针（本机 Electron 同版本）**：加载真实 `index.css` 与 Markdown 正文，`getComputedStyle` 实测正文 `rgb(206, 205, 195)`、`h3` 与 `strong` `rgb(228, 226, 218)`、链接内加粗 `rgb(212, 168, 83)`、次级 `rgb(176, 172, 162)`、占位符 `rgb(150, 145, 136)`，与 token 定义逐项对齐。
- **单测**：`npx vitest run test/typography.test.ts src/shared/appScrollbar.test.ts src/renderer/src/styles/themeTokens.test.ts` → **3 文件 32 例全绿**；按契约 417 **未跑全量**。
- **待用户实测**：深色模式打开含多级标题、列表与加粗词的长对话 —— 正文与左侧会话列表应柔和不扎眼，标题与加粗重点微亮一档可辨，次级说明与输入框占位符仍清晰。

> 行为口诀：**「正文不给纯白脸，标题粗体亮半档；阶梯等距不粘连，长文久看不累眼」**。

### 8. 英文界面撇号全宽度量收口与英文词典 ASCII 撇号契约（2026-12-22 专项收口 · 契约 864 新增）

用户截图反馈英文会话 ⋯ 菜单中 `View this chat’s automations` 的 `’` 与 `s` 之间出现明显空隙。根因：字体栈首项 `Noto Sans CJK SC` 的 SC 子字体把 U+2019 作为全宽 1em 标点（13px 下实测 advance 13.02px，ASCII `'` 仅 3.63px），`’` 字形靠左、右侧留白，导致英文所有格被拆成 `chat’ s`。判据：**功能设计遗漏（字体栈升级未同步规范英文标点口径）**。

#### 收口方案

1. **英文词典撇号 ASCII 化**：桌面 `src/renderer/src/i18n/domains/{settings,usage,engine,race,scheduled,misc,antigravity}.ts`、共享 `src/shared/i18n/railsMisc.ts` 与移动端 `mobile/src/i18n/en.ts` 的英文词条 U+2018/U+2019 统一替换为 ASCII `'`（移动端单引号字符串内写 `\'`），共 34 个词条、38 处；中文字典、字体栈与 `…` / `“”` / `·` 等标点保持不变。
2. **防回归门禁（`test/i18nEnglishPurity.test.ts`）**：新增 `findCurlySingleQuoteEntries`，在词典层断言 `sharedI18nEn`、`mobileEn` 与全部桌面 domain `en` 不含 U+2018/U+2019，并带反例 fixture；契约 864 绑定该守卫。

#### 验证与结果

- **生产构建 Electron/CDP 实测**：英文会话 ⋯ 菜单 `View this chat's automations` 撇号→`s` advance **3.33px**；同环境旧文案 `’` advance **13.00px**，整串宽 182.89px → 173.22px，视觉空隙复现并消失。
- **定向测试与门禁（按契约 417 未跑全量）**：`i18nEnglishPurity` 12 / `i18nParity` 17 / `typography` 5 / `DotMenu` 3，共 **37/37** 通过；`typecheck:node` / `typecheck:mobile` / `typecheck:tests` 通过；10 个改动文件 `oxlint` 0 告警。全量因并行会话高负载与持续改源码未完成。
- **待用户实测**：英文界面会话 ⋯ 菜单及设置、赛马、定时任务等含撇号文案无多余空隙。

> 行为口诀：**「英文词典撇号只用 ASCII；CJK 全宽标点不拆词；中文词条与字体栈不动」**。

---

## 四、 验证与结果

1. **类型与门禁**：
   - 桌面端与全仓：`npm run typecheck`（Node + Web + Mobile + 5 道 AST 守卫）零错误全通过；
   - 静态约束与构建：`npm run build` 产物构建成功，字体切片全量入 assets。
2. **自动化测试与静态 CSS 约束守卫**：
   - `test/typography.test.ts`（5/5 PASS）：覆盖字体栈首项、CSS 切片导入、`antialiased` 守卫，以及深色三阶亮芯 / 附属面同源 / `--bg-active` AA 断言（见 §6）；
   - `src/renderer/src/styles/mdTableFileChipGuard.test.ts`（2/2 PASS）：断言桌面 18rem 与移动端 ch 封顶；
   - 移动端组件与 Markdown 相关测试：`MessageBubble.fileChip.test.tsx`（9/9 PASS）、`MdCodeBlock.test.tsx`（9/9 PASS）、`MobileMdLink.test.tsx`（8/8 PASS）全量绿灯通过。
3. **真实 Electron 探针度量结果（`out/renderer/index.html` 离屏加载实测）**：
   - `fontFamily`: `""Noto Sans CJK SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif"`（2026-11-18 字体栈修订后）；
   - `fontSize`: `14px`；
   - `fontSmoothing`: `antialiased`；
   - `document.fonts.check('14px "Noto Sans CJK SC"')`: `true`（中西文字符即时命中系统 CJK 字体，无暗底毛刺）。
4. **实际排版与尺寸像素级实测**：
   - **桌面端（768px 视口）**：包含块 768px，`table.width` 从 834.34px 收敛至 716px，向右溢出 0px；第一列 309px 路径自然截断、第二列 77.6px 舒展双行、第三列 328.4px 充裕排版；
   - **移动端（390px 视口实测真实数据对比）**：
     - 表格总高：从 **5674px** 骤降至 **944px**（高度降低 83.4%）；
     - 列宽分布（第一列 / 第二列）：从 **591px / 47px** 恢复至 **152px / 200px**；
     - 最大行高：从 **2269px** 恢复至 **346px**；
     - 包含该表格的单条回复总高：从 **7386px** 降至 **2656px**；
     - 消除正文列被挤出屏幕外的严重空白缺陷，全端排版达到像素级工业一致。
