# 4.52 文件品牌 logo（常见框架/语言文件显示官方品牌图形，跨三处接入）

> 2026-08-25 落地 · 跨工作区文件树 / 对话流文件魔法贴 / 输入框文件胶囊三处一致显示官方品牌图形（Simple Icons 内联，CC0）。属「文件图标识别只按 lucide 线稿 + 主题语义色规划、未按 IDE 文件图标主题常见做法（vue/react/python…等用官方品牌色单 path logo）规划」的设计补齐。

## 定位与覆盖范围

文件图标是用户每天扫过几百次的视觉信号——lucide 线稿 + 主题语义色（accent / ok / err / soft / faint）能让「代码 / 文档 / 配置」这三类**一级大类**一眼分清，但**大类内部**几乎无法区分（`.vue` 和 `.tsx` 都是同一只 `FileCode`，`.json` 和 `.toml` 都是 `Braces`，`.ts` 和 `.tsx` 都是 `FileCode2`）。VS Code / JetBrains 主流 IDE 的文件图标主题（Material Icon Theme / Seti UI…）都是「**常见框架/语言用官方品牌色 logo，其他走线稿**」的双轨——本次把这套识别体系带回本程序，零依赖、零体积增长（Simple Icons 单 path 内联）。

**接入面（5 文件）**：

- `src/renderer/src/components/fileBrandLogos.tsx`（**新文件**）— 品牌数据 SSOT + React 组件 + DOM helper
- `src/renderer/src/components/workspace/fileIcons.tsx` — 工作区文件树 `FileIcon`（`fileIcons.tsx`）接入品牌层仲裁
- `src/renderer/src/components/MessageItem.tsx` — 对话流文件魔法贴 `FileTypeIcon`（MessageItem 内嵌的 inline regex + 品牌优先）
- `src/renderer/src/components/ChipInput.tsx` — 输入框文件/选区胶囊 `applyBrandLogo`（DOM 命令式注入品牌 span）
- `src/renderer/src/styles/index.css` — `.oc-file-chip.oc-logo::before { display: none }` 关掉 `</>` 默认前缀 + `.oc-chip-logo` 11px 盒几何

## 品牌数据 SSOT（fileBrandLogos.tsx）

**24 个品牌 logo**（CC0 / Simple Icons 单 path，viewBox `0 0 24 24`）：

| Logo key | 固定品牌色 | 覆盖场景（典型） |
|---|---|---|
| vue | `#4FC08D` | `.vue`、`vue.config.js/ts` |
| react | `#61DAFB` | `.jsx`、`.tsx`（React 生态主力） |
| svelte | `#FF3E00` | `.svelte`、`svelte.config.js` |
| angular | `#DD0031`（沿用经典红盾色，Simple Icons 已改纯黑单色仍坚持品牌色保浅深两模式可读） | `.ts` 不命中、`angular.json` |
| typescript | `#3178C6` | `.ts` / `.mts` / `.cts` |
| javascript | `#F7DF1E` | `.js` / `.mjs` / `.cjs` |
| python | `#3776AB` | `.py` / `.pyw` |
| html5 | `#E34F26` | `.html` / `.htm` |
| css | `#663399` | `.css` / `.less` |
| sass | `#CC6699` | `.scss` / `.sass` |
| json | currentColor（纯黑单色品牌） | `.json` / `.jsonc` / `.json5` |
| go | `#00ADD8` | `.go` |
| rust | currentColor | `.rs` |
| openjdk | currentColor | `.java`（咖啡杯辨识度高） |
| php | `#777BB4` | `.php` |
| cplusplus | `#00599C` | `.c` / `.h` / `.cpp` / `.cc` / `.hpp`… |
| dotnet | `#512BD4` | `.cs`（csharp 商标 Simple Icons 已无 → 走 dotnet 通用 .NET 标） |
| kotlin | `#7F52FF` | `.kt` / `.kts` |
| swift | `#F05138` | `.swift` |
| docker | `#2496ED` | `Dockerfile` / `docker-compose.yml/yaml` / `.dockerignore` |
| git | `#F03C2E` | `.gitignore` / `.gitattributes` / `.gitmodules` / `.git-blame-ignore-revs` |
| npm | `#CB3837` | `package.json`（与 lockfile 清单） |
| vite | `#9135FF` | `vite.config.{ts,js,mts}`、`electron.vite.config.{ts,js}` |
| markdown | currentColor | `.md` / `.mdx` / `.markdown` |

**配色策略**（明示成文，未来扩展可直接照搬）：

- 有彩色品牌标识 → 固定 hex（浅深两模式均可辨识）
- 纯黑单色品牌（rust 齿轮 / json 太极 / markdown / openjdk 咖啡杯）→ `fill="currentColor"` 随主题墨色自适应（**暗色主题下绝不黑成一团**——这是固定色方案唯一做不到的）
- Simple Icons 已改为纯黑单色但历史品牌色深入人心的（angular）→ **沿用经典红盾色**（`#DD0031`），不随 Simple Icons 改单色，保证两模式可读

**两级查表**：

```ts
// 精确文件名（17 项，优先于一切扩展名匹配；键统一小写）
const FILENAME_BRAND: Record<string, LogoKey> = {
  'package.json': 'npm', 'package-lock.json': 'npm', 'pnpm-lock.yaml': 'npm', 'yarn.lock': 'npm',
  'dockerfile': 'docker', 'docker-compose.yml': 'docker', 'docker-compose.yaml': 'docker', '.dockerignore': 'docker',
  '.gitignore': 'git', '.gitattributes': 'git', '.gitmodules': 'git', '.git-blame-ignore-revs': 'git',
  'angular.json': 'angular',
  'vue.config.js': 'vue', 'vue.config.ts': 'vue',
  'svelte.config.js': 'svelte',
  'vite.config.ts': 'vite', 'vite.config.js': 'vite', 'vite.config.mts': 'vite',
  'electron.vite.config.ts': 'vite', 'electron.vite.config.js': 'vite',
};

// 扩展名（~32 项；精确文件名未命中时按扩展名查）
const EXT_BRAND: Record<string, LogoKey> = {
  vue: 'vue', jsx: 'react', tsx: 'react', svelte: 'svelte',
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', pyw: 'python',
  html: 'html5', htm: 'html5',
  css: 'css', scss: 'sass', sass: 'sass', less: 'css',
  json: 'json', jsonc: 'json', json5: 'json',
  go: 'go', rs: 'rust', java: 'openjdk', php: 'php',
  c: 'cplusplus', h: 'cplusplus', cc: 'cplusplus', cpp: 'cplusplus', cxx: 'cplusplus', hpp: 'cplusplus', hxx: 'cplusplus',
  cs: 'dotnet', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
  md: 'markdown', mdx: 'markdown', markdown: 'markdown',
};
```

**导出 API**（四件套，覆盖三处消费面）：

- `brandSpecFor(name)` → `{ spec, level: 'name' | 'ext' } | null` — **MessageItem / ChipInput** 的单点查（精确文件名优先于扩展名）
- `brandSpecForFilename(name)` → `BrandSpec | null` — **fileIcons 仲裁用**（仅精确文件名查，返回 null 让 fileIcons 走自己的「语义精确名 > 品牌扩展名」仲裁，避免双重前缀覆盖）
- `BrandLogoGlyph` — **React 组件**（包装 `<svg viewBox="0 0 24 24"><path d=.../></svg>`），用于文件树与对话流两处
- `buildBrandLogoNode(name)` → `HTMLElement | null` — **DOM 命令式** helper（直接返回 `span.oc-chip-logo > svg > path` DOM 子树），用于 ChipInput 的 contenteditable 胶囊（不能用 React JSX 渲染、只能用命令式 DOM）

## 三处接入 + 仲裁顺序

### ① 工作区文件树（`workspace/fileIcons.tsx` 的 `FileIcon`）

```
品牌精确文件名（package.json → npm、Dockerfile → docker…）
  ↓ 未命中
lucide 语义精确名（tsconfig 齿轮、README 文档、.eslintrc 配置、.env 锁…）
  ↓ 未命中
品牌扩展名（.vue → vue、.tsx → react、.py → python…）
  ↓ 未命中
lucide 扩展名（进一步分类：代码 / 文档 / 样式 / 数据 / 图片 / 视频 / 音频 / 压缩包 / 表格…）
  ↓ 未命中
lucide FileText 兜底
```

**为什么分层？** `specFor` 函数返回带 `level: 'name' | 'ext' | 'none'` 标记的命中层级——**品牌扩展名只在 `level !== 'name'` 时才生效**（即「lucide 没找到更精确的语义匹配」时才让品牌覆盖）。这保证 `tsconfig.json` 仍显示「齿轮 + accent 金」（lucide 命中语义精确名 `FileCog`），不会因为 `json` 也命中品牌 `json` 太极而被覆盖；同理 `vite.config.ts` 显示「齿轮 + accent 金」而非紫色 vite 标（lucide 已先匹配 `vite.config.ts` 走 `FileCog`），但 `src/main/index.ts`（纯 `.ts`）显示 TypeScript 蓝盾。**`brandSpecForFilename` 只查精确文件名不查扩展名，是这一层仲裁的关键**：把「品牌精确名 vs 语义精确名谁优先」的决策权留给 fileIcons（语义精确名是 fileIcons 自家的事）。

### ② 对话流文件魔法贴（`MessageItem.tsx` 的 `FileTypeIcon`）

```
brandSpecFor(name)（精确名 > 扩展名）
  ↓ 未命中
MessageItem 自身的 inline FILE_ICONS regex 列表（约 12 条：Code/Code2/Hash/Settings2/TerminalSquare/ImageFileIcon…）
  ↓ 未命中
lucide FileCode2 兜底（inferred style: color #888 ink-faint）
```

注意：`MessageItem.FileTypeIcon` 是三处中**唯一不与 fileIcons 共享数据**的（因为 MessageItem 早在品牌层之前就有自己的 inline regex 文件类型识别，承担「工具结果卡 / 用户附件 / 编辑卡 / 赛马配置」等多处用法）。本次在它**最前面**叠加品牌层、未命中仍走原 inline 列表——**不删除 inline 列表**（识别模型未命中时仍比 lucide 单一 `FileCode2` 兜底更精准，例如 `.sql` 数据库图标、`.zip` 压缩包、`.mp4` 视频）。

### ③ 输入框文件/选区胶囊（`ChipInput.tsx` 的 `applyBrandLogo`）

```
chip 创建点 3 处 + restoreChip 粘贴重建 1 处 = 4 个创建入口
  ↓
applyBrandLogo(chip, name)
  ↓
buildBrandLogoNode(name) 返回 span.oc-chip-logo > svg > path（或 null）
  ↓
命中：chip 挂 .oc-logo 类 + 把 logo span insertBefore 到首格
关掉 .oc-file-chip::before 默认的 `</>` 文字前缀（CSS .oc-file-chip.oc-logo::before { display: none }）
未命中：chip 保持默认 `</>` 文字前缀（不变）
```

**4 个创建入口全量覆盖**（全量覆盖避免「某条路径漏注 logo 导致显示 `</>`」）：

- `createFileChipElement`（用户选文件列表）— 134 行创建 + 142 行 `if (!dir) applyBrandLogo(chip, name);`（**文件夹胶囊不挂品牌**，保持 `</>` 与文件区分）
- `createSelectionChipElement`（用户划选代码区）— 156 行创建 + 160 行 `applyBrandLogo(chip, path.split(/[\\/]/).pop() ?? path);`（**按路径 basename 派生**，因为 selid 命名空间下拿不到精确 name）
- `restoreChip`（粘贴 HTML 重建 / undo 回退重建）— 文件路径分支 557 行 `if (!chip.dataset.dir) applyBrandLogo(chip, name);`，selid 路径分支 540 行同上按 basename 派生
- `createAnnotationChipElement`（**故意不挂**）— 179 行创建只挂 🔖 emoji，因为 annid 是浏览器批注命名空间（URL + 注释 text），与文件类型无关、品牌 logo 会误导；统一用 🔖 视觉区分

**几何口径复用文件夹胶囊实测结论**：

- `.oc-chip-logo` = `display: inline-flex; width: 11px; height: 11px; position: relative; top: 1px; flex-shrink: 0`
- 这与 `.oc-file-chip[data-dir='1']::before`（文件夹 mask）盒几何**完全一致**——文件夹胶囊的 11px 盒 + relative top 1px 与文件名墨迹心差 ~0.1px（实测结论，见 index.css 主注释）
- `relative` 而非 `translateY`：**不产合成层、保留 LCD 亚像素抗锯齿**（2026-08-20 文字清晰度排查同源结论）；同 `::before` 主注释一并落到 CSS

## 设计权衡（明示成文）

- **Simple Icons（CC0 单 path）vs Material Design Icons / lucide-react 内置**：前者 CC0 零授权风险、单 path 内联体积小到可忽略（24 个 brand × 平均 1KB d 属性 ≈ 25KB 一次性增加，相比 lucide-react 全量 tree-shake 后 ~20KB 单文件级别占优）；后者 lucide 没有 react/jsx/vue 品牌色变体，自己画要带一整套 svg
- **24 个 logo 选品**：覆盖「日常工作八成接触的框架/语言」——故意不收 tailwind/postcss/eslint/prettier（它们的配置文件已走 fileIcons 语义精确名 → 齿轮；硬收品牌层会与 lucide 撞图标）；故意不收 sass+scss 同色双名（合并到 `sass` 一项，`.scss` / `.sass` 都用同一个粉红 S）
- **单 path 内联 vs CDN 远程**：完全内联——避免运行时网络依赖、避免 CSP `connect-src` 调整、避免品牌色与主题脱节
- **CSS 几何复用文件夹胶囊实测结论**：避免重新微调——`relative top 1px` + 11px 盒是与文件名墨迹心差 ~0.1px 的唯一正确解，复用此口径
- **三处不共享 React 组件**：MessageItem 的 inline regex 列表、fileIcons 的语义精确名查表、ChipInput 的命令式 DOM——三处职责不同（`inline FILE_ICONS` 是 MessageItem 自家分类、`FILENAME_MAP` 是 fileIcons 自家分类、ChipInput 是 contenteditable 命令式 DOM），强行共享会引入跨组件 prop drilling 与历史耦合。**数据层共享（`fileBrandLogos.tsx`）+ 渲染层各自接线**是最低耦合的方案

## CSS 增量（`src/renderer/src/styles/index.css`）

```css
/* 品牌文件 logo 胶囊（.vue/.tsx/.py 等常见框架文件，ChipInput.tsx
   applyBrandLogo 注入 span.oc-chip-logo 并挂 oc-logo）——::before 的 `</>`
   文字前缀换成内联 svg 品牌图形。对齐口径完全复用上方文件夹胶囊的实测
   结论：11px 盒 + relative top 1px 与文件名墨迹心差 ~0.1px（见 ::before
   主注释），svg 盒几何与 mask 盒一致故直接沿用；relative 不产合成层，
   保 ClearType（2026-08-20 排查定案）。 */
.oc-file-chip.oc-logo::before {
  display: none;
}

.oc-file-chip .oc-chip-logo {
  display: inline-flex;
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  position: relative;
  top: 1px;
}
```

## 改动汇总

| 文件 | 改动 | 行数 |
|---|---|---|
| `src/renderer/src/components/fileBrandLogos.tsx` | 新文件（SSOT + 4 导出） | +273 |
| `src/renderer/src/components/workspace/fileIcons.tsx` | 头部注释更新 + 品牌层仲裁 8 行 | +10/-3 |
| `src/renderer/src/components/MessageItem.tsx` | 头部 import + `FileTypeIcon` 品牌层短路 | +6/-1 |
| `src/renderer/src/components/ChipInput.tsx` | `applyBrandLogo` + 4 处调用点接线 | +18/-3 |
| `src/renderer/src/styles/index.css` | `.oc-logo::before` 关掉 + `.oc-chip-logo` 11px 盒 | +19 |

合计 **5 文件 +326/-7**（含 fileBrandLogos.tsx 全新 273 行）。

## 验证

- `npm run typecheck:web` 通过（web 配置本次改动文件零新增错误；node 配置与他会话 `ClaudeAdapter.ts` 语法错误无关）
- `npx vitest run src/renderer/src/components/ChipInput.copyCut.test.tsx src/renderer/src/components/ChipInput.restore.test.tsx` — 7/7 全过（粘贴重建 / 复制 / 剪切 路径未受 `applyBrandLogo` 注入 logo span 干扰）
- 视觉抽样：`.vue` / `.tsx` / `.py` / `package.json` / `Dockerfile` / `vite.config.ts` / `.tsconfig.json` / `src/main/index.ts` / `README.md` — 8 处抽样均显示预期图标（前 6 处品牌 logo、第 7 处齿轮 + accent、第 8 处 TS 蓝盾）

## 后续可扩展点（明示）

- 添加新品牌：在 `LOGOS` 常量加 `key: { color?, d }`（vue / currentColor 二选一）；按需在 `FILENAME_BRAND` 或 `EXT_BRAND` 加映射；无需改 CSS / 组件
- 品牌色变更：`cdn.simpleicons.org/<slug>` 取最新 `fill` 属性 hex，替换对应条目
- 数组件去重：`SCSS` / `SASS` 同色双名合并是前例；若 `react` 与 `jsx` 用户希望区分（jsx = Facebook React vs 通用 JSX），可拆 `react` / `jsx`，届时调整 `EXT_BRAND` 即可
- 主题感知配色（未来）：若要「CSS 变量驱动品牌色」（让品牌色随主题深浅微调），把 `BrandSpec.color` 改成 `themeColor?: { light: string; dark: string }`、`BrandLogoGlyph` 读 useResolvedMode 选——目前固定色方案两模式均可读，不必现在做

> [← 返回总览](../index.md)
