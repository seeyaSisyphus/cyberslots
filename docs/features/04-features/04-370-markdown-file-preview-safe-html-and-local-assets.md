# 4.370 双端 Markdown 文件预览安全 HTML 渲染与工作区相对图片/链接解析（README 不再显示源码文本 · 清洗白名单单一真源 · 共享图片加载组件 · 相对路径按文档目录解析）

## 1. 用户诉求与背景

用户在手机端工作区文件抽屉打开本项目根目录 `README.md`，截图反馈「为何预览本项目 readme，顶部是这样的」——预览区顶部原样铺出一大段 `<div align="center"> <img src="resources/icon.png" …/> <h1>CyberSlots</h1> … </div>` 源码文本，而 `---` 与 `## Highlights` 等标准 Markdown 语法照常渲染。

`README.md` 顶部（第 1–18 行）刻意用内嵌 HTML 实现居中排版、`width="80"` 图标与 4 枚 shields.io 徽章横排；`## Screenshots` 之后（第 36–152 行）同样是 `<table>` 图片栅格与 `<details>` 折叠块 —— 这类写法在 GitHub 上按 HTML 渲染，是该仓库 README 的既定排版方式。

## 2. 判据：功能设计遗漏（磁盘文档的内嵌 HTML 渲染面从未规划）

- **渲染面只规划了「模型正文」一种**：双端磁盘 `.md` 预览复用了 `defaultRemarkPlugins` / `defaultRehypePlugins`（`remark-gfm` + `remark-math` + `remarkMathNormalize` + `rehypeCodeContext` + `rehype-katex`）。`react-markdown` 在**没有** `rehype-raw` 时会把 `raw` 节点降级为纯文本节点（`node_modules/react-markdown/lib/index.js` 的 `transform`：`parent.children[index] = { type: 'text', value: node.value }`），于是整块 HTML 被当普通文本铺出；`.md-body` 是普通流容器而非 `pre`，源码里的缩进换行又被空白折叠，看起来就是一大段连排尖括号。
- **相对资源只按「工作区根」或「不解析」规划**：README 的 `resources/icon.png`、`docs/images/*.png` 与 `./README.zh-CN.md` 都需要按**当前文档所在目录**解析。此前的相对链接只在 `readOnly`（工作区外受管产物文档）时才按文档目录改写，工作区内文档的相对图片则完全无通道（PWA 与 Electron 都会向应用 origin 发请求，得到 404 破图）。
- **安全边界不能靠「直接放开 raw」**：模型聊天正文解析用户/模型给的原始 HTML 会带来注入面，是**刻意不开放**的设计；因此修复必须把「磁盘文档」与「模型正文」两条渲染面显式分开，而不是全局打开 `rehype-raw`。

属「磁盘 Markdown 文档预览只按纯 Markdown 语法规划，漏了内嵌 HTML 子集与文档相对资源解析」的功能设计遗漏补齐（并顺带补齐工作区内显式 `./` / `../` 相对链接此前只在只读外置文档生效的口径分叉）。

## 3. 设计与实现

### ① 安全清洗 Schema 单一真源（`src/shared/mdPlugins.ts`）

新增 `buildMdFileSanitizeSchema(base)`：以 `rehype-sanitize` 的 GitHub `defaultSchema` 为底，双端共用同一份扩展（**不原地修改 base 对象**，便于单测断言）：

- `tagNames` 补 `center` / `u`（README 老式居中容器）；
- `strip` 补 `style` / `noscript` / `template` / `textarea`（连同正文一起摘除，杜绝样式注入与隐藏文本）；
- `code` 的 `className` 规则扩为 `[/^language-./, 'math-inline', 'math-display']` —— **必须先清洗再跑 `rehype-katex`**，否则 `remarkMathNormalize` 提升的 display 类会被洗掉、公式退回行内排版；
- `img` 追加 `loading`（`lazy` / `eager` 白名单）；
- `protocols.href` 追加 `tel` / `file` / `vscode` 与 26 个单字母盘符（`D:/a.html` 这类被 `hast-util-sanitize` 当协议头的形态），`protocols.src` 追加 `file` 与盘符，与 `markdownUrlTransform` 的放行口径一致；`javascript:` / `vbscript:` / `data:` 与 `on*` 事件仍由 schema 默认拒绝。

### ② 双端专用插件管线（`src/renderer/src/mdPlugins.ts` / `mobile/src/components/mdPlugins.ts`）

两端各导出 `filePreviewSanitizeSchema` 与 `filePreviewRehypePlugins`，顺序固定为 **`rehypeRaw` → `rehypeSanitize` → `rehypeCodeContext` → `rehype-katex`**，再拼回 `defaultRehypePlugins` 的其余成员。`defaultRehypePlugins` **保持不变**，模型正文站点（`MdRender` 默认 / `MdBody`）继续不解析原始 HTML。

### ③ 桌面唯一渲染壳的显式开关（`src/renderer/src/components/MdRender.tsx`）

`MdRenderProps` 新增 `allowRawHtml?: boolean`（默认 `false`），只在为真时改用 `filePreviewRehypePlugins`；`useMemo` 依赖同步补 `allowRawHtml`。全仓只有磁盘 `.md` 预览站点（`FilePreviewPanels.tsx` 的 `MdSelectionArea`）传 `allowRawHtml`，因此在 `check-reuse` R4「markdown 唯一渲染壳」约束下仍只有一处插件真源，不需要新增豁免。

### ④ 共享图片组件 `MdPreviewImgView`（`src/shared-ui/components/MdPreviewImgView.tsx`，已登记 `scripts/shared-ui-registry.json`）

- `<img>` 覆写统一走共享层：`https?:` / `blob:` 直接透传原生 `<img>`；本地与相对路径先经 `resolveMdImageSource` 归一，再调端内注入的 `loadLocalImage` 取内联 `data:` URL；
- **解析就绪前只渲染占位块**（`role="img"` + 宽度/高度按 `width` / `height` 属性归一），绝不先挂出未解析的相对 `src` 去撞 404；失败落为带 `alt` 的文本胶囊，`blocked`（危险协议 / 空 src）只出 `alt`；
- 模块级 `createBoundedAsyncCache<string | null>(64)` 按 `cacheScope|本地路径` 去重并发与重渲染请求（`null` / reject 不脏缓存，可重试）；
- 双端包装器只注入通道：桌面 `MdPreviewImg` 先过 `isPathAllowedForMdImage` 边界闸再调 `window.cyberslots.attachmentDataUrl`（工作区根取自 `sessionRootsOf`），手机 `MdPreviewImg` 走 `fs.read` RPC 取 `imageUrl`（`cacheScope` 带 `sessionId|refreshKey`）。

### ⑤ 路径解析与边界（`src/shared/localLinks.ts`）

- `joinNormalizedPath`：按文档目录拼接并折叠 `.` / `..`，盘符 / UNC / POSIX 根各守其界（`..` 不越过盘根）；`resolveRelativeSiblingPath` 改走它。
- `resolveMdLinkHref(base, href, readOnly)`：只读外置文档的全部相对链接、工作区内文档的显式 `./` / `../`（含 `.\` / `..\`）一律按文档目录解析，其余原样返回。
- `resolveMdImageSource(base, src)`：返回 `remote` / `local` / `blocked` 三态；`file:` 经 `filePathFromFileUrl` 还原、相对路径拼文档目录、`?query` / `#fragment` 按「原样基名认不出扩展名」才剥离；`javascript:` / `vbscript:` / `data:`（含控制字符混淆）与纯锚点 `#` 判 `blocked`。
- `isPathAllowedForMdImage(localPath, docPath, allowedRoots)`：文档在工作区根或引擎受管产物内时，图片也必须落在同类安全根内；否则只放行文档所在目录子树。
- `createBoundedAsyncCache(maxEntries)`：有界 LRU + 在途单飞，供共享图片组件使用。

### ⑥ 排版样式（双端 `styles/index.css` 的 `.md-body` 段）

补 `img`（`inline-block` + `max-width: 100%` + `height: auto`，徽章因此横排、大图自动缩放）、`center` 与 `[align='center'|'right'|'left']`、`details` / `summary`、`sub` / `sup` 的基线偏移。桌面 `index.html` 的 `img-src 'self' data: blob: file:` CSP 维持不变 —— `https://img.shields.io/...` 徽章属远端资源，桌面端仍会被 CSP 拦下（本次未放开）。

## 4. 关键改动文件清单

| 层 | 文件 |
|---|---|
| 共享纯逻辑 | `src/shared/mdPlugins.ts`（`buildMdFileSanitizeSchema`）、`src/shared/localLinks.ts`（`joinNormalizedPath` / `resolveMdLinkHref` / `resolveMdImageSource` / `isPathAllowedForMdImage` / `createBoundedAsyncCache`） |
| 共享表现层 | `src/shared-ui/components/MdPreviewImgView.tsx` + `scripts/shared-ui-registry.json` |
| 桌面端 | `src/renderer/src/mdPlugins.ts`、`src/renderer/src/components/MdRender.tsx`、`src/renderer/src/components/workspace/FilePreviewPanels.tsx`、`src/renderer/src/components/workspace/MdPreviewImg.tsx`、`src/renderer/src/styles/index.css` |
| 手机端 | `mobile/src/components/mdPlugins.ts`、`mobile/src/components/workspace/FilePreviewView.tsx`、`mobile/src/components/workspace/MdPreviewImg.tsx`、`mobile/src/styles/index.css` |
| 依赖 | 根与 `mobile/` 各加 `rehype-raw@^7.0.0` / `rehype-sanitize@^6.0.0` |

## 5. 验证记录与待实测

- **终态门禁**：`npm run build`（含 `npm run typecheck` 四段 node / web / mobile / tests 与 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `check-deps` / `contract-verify` 等全套静态守卫）通过；`npm run build:mobile` 通过；`npm run lint` 通过（违规 91 / 基线 105，基线外零新增）；`node scripts/check-reuse.mjs --selftest` 通过。
- **定向单测**：`npx vitest run` 覆盖共享解析与双端预览共 16 个文件 / 138 例全绿，其中新增 `src/renderer/src/components/workspace/FilePreviewPanels.mdHtml.test.tsx`（安全 HTML 结构 + 工作区图片内联 + `../../etc/secret.png` 越界不发 IPC + `script` / `onerror` 被剥离 + 模型正文默认壳不解析 HTML）、`mobile/src/components/workspace/FilePreviewView.mdHtml.test.tsx`（居中容器 / 标题 / 表格与 `details`、同一图片两处引用只发一次 `fs.read`、远端徽章透传、`./README.zh-CN.md` 点击解析为 `/repo/README.zh-CN.md`、切 Source 仍展示原文）与 `src/shared/localLinks.test.ts` / `src/shared/mdPlugins.test.ts` / 双端 `mdPlugins.test.ts` 的新增断言。按契约 417 **未跑全量**。
- **改动边界**：`node scripts/scope-guard.mjs` 通过，本任务 23 个改动全部在声明面内。
- **待用户实测**（本会话未在真机 PWA 与 Electron 界面实机点开）：
  1. 手机端（部署/重构建最新 `mobile/dist` 后）：工作区抽屉 → 点根目录 `README.md` → 顶部应渲染居中图标 + `CyberSlots` 标题 + 副标题 + `English · 简体中文` + 徽章行 + 主截图；点「简体中文」切到 `README.zh-CN.md`；下方截图表格与 `<details>` 折叠块正常；切 Source 仍见原始 HTML 源码。
  2. 桌面端：右侧文件树点 `README.md` → 同样渲染居中头部与本地图片（`resources/icon.png`、`docs/images/*.png`）；shields.io 徽章按现有 CSP 仍被拦截；划选正文仍弹「添加到对话」。

## 6. 行为口诀

**「磁盘文档可以吃 HTML，模型正文不行 —— 两条渲染面显式分开，清洗白名单只有一份真源」**；**「相对资源按『文档所在目录』解析，不按应用 origin —— 解析就绪前只给占位，绝不先发一个 404」**。
