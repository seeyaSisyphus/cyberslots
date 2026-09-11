# 4.140 手机端工作区文件预览与在线编辑 · git gutter 行级变更色条（跨端同构）

## 1. 概述与背景

手机端（`mobile/` PWA）在会话详情页经「工作区」抽屉可浏览远程工作区文件：白名单小图直接渲染，Markdown 默认渲染预览、可切源码，其他文本走 `CodeViewer`（语法高亮 + 行号 + git gutter）。为让手机端具备与桌面端一致的轻量改码能力，此前已落地「预览态 / 编辑态严格分离」的在线编辑能力（`mobile/src/components/workspace/CodeEditor.tsx` / `FilePreviewView.tsx`：只读预览、显式进入编辑、截断文件强制全量读、未保存草稿快照与磁盘冲突防护）。

本轮补齐的是编辑态的 **git 行级变更可视化（git gutter）**：桌面端 `FilePreview` 的编辑态与预览态早已有行号左缘 A/M/D 三色条（见 [04-07-dock-panels.md](04-07-dock-panels.md)），但手机端只有只读 `CodeViewer` 预览态有色条、进入编辑态后的 `CodeEditor` 没有；用户在手机上直接改码时无法判断哪些行相对 HEAD 有增/改/删。属「跨端编辑态行级变更可视化只规划了桌面端与只读预览、漏掉移动端编辑态」的功能设计遗漏与跨端同构收口（2026-09-09，commit `c290eb6`）。

---

## 2. 详细设计与实现

### ① 编辑态 gutter 复用只读预览同一套色条口径（`CodeEditor.tsx` / `sourcePreview.ts` / `diffRows.ts`）

- `CodeEditor` 新增可选 `lineDiff?: LineDiff`（缺省 `EMPTY_LINE_DIFF`，不传时行为完全不变）；行号列每行通过 `gutterKind(lineDiff, i)` 取 add/mod/del，命中时挂 `pv-diff-gutter-{kind}`。
- 三色条 CSS 直接复用只读 `CodeViewer` 已有的 `.pv-diff-gutter-add/mod/del`（`inset 2px 0 0 color-mix(...)`，绿 add / 琥珀 mod / 红 del），色条不占布局宽度；编辑态与预览态切换时配色不跳变，与桌面端 `cm-diff-gutter-*` 同语义。
- 行级 diff 仍走 `diffRows.ts` 的 `computeLineDiff`（LCS 回溯；add = 纯新增、mod = 相邻 del+add 修改块、del = 纯删除块红条挂块后首个新行 / 文件尾挂末行；`splitLines` 归一化 CRLF/CR/LF）；`sourcePreview.ts` 的 `previewLineDiff(gitBase, current)` 作为预览态与编辑态共用入口，`!status || base == null` 或超 240KB / 3000 行时返回 `EMPTY_LINE_DIFF`（与只读预览同门槛）。

### ② 行号列几何与色条位置收口（`CodeEditor.tsx`）

- 行号行自身挂 `pl-2 pr-2`，`gutterBox` 容器不再带 padding；色条 inset box-shadow 画在行号列最左缘，与只读 `CodeViewer` 的 `.pv-gutter`（`pr-2` + inset 色条）位置一致，编辑/预览切换代码起始 x 不变。
- 行号列宽度仍以真实测量 `offsetWidth` 回灌 textarea `paddingLeft`（数字位数变化才重测），两位 / 五位数行号下代码起始 x 严格一致。

### ③ 性能：草稿逐键重算不重排行号列（`CodeEditor.tsx`）

- `Gutter` 为 `memo` 组件；自定义比较器用 `sameLineDiff` 按 `rows` / `dels` 集合内容相等比较 —— 草稿每次输入都会重算 `computeLineDiff` 产生新对象，但只有变更行集合真正变化时才重排行号列，保住「大文件逐键输入只动 pre/textarea 底层」的性能约定。
- 高亮阈值维持编辑态更保守的 60KB / 3000 行（只读预览为 240KB / 8000 行）。

### ④ 编辑态与预览态 diff 源同步（`FilePreviewView.tsx`）

- `lineDiff` 用 `useMemo` 统一计算：编辑且草稿非空时对未保存草稿 `draft` 实时重算（与桌面端编辑态口径一致），否则对预览文本 `data.text` 计算；`<CodeEditor lineDiff={lineDiff}>` 与只读 `<CodeViewer lineDiff={lineDiff}>` 共用同一份结果。
- 修复恢复未保存草稿快照进入编辑态时跳过 `setGitBase` 的缺陷：现在 `gitBase`（HEAD 基准 + 文件状态）无论干净 / 脏草稿都会落地，否则行号 gutter 与头部 git 状态徽标会一直缺失；恢复后若磁盘已变仍走原有冲突条逻辑，不覆盖草稿。

---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/components/workspace/CodeEditor.tsx` | 修改 | 新增 `lineDiff` 入参；行号列渲染 `pv-diff-gutter-*`；`pl-2` 下沉至行号行；`Gutter` memo + `sameLineDiff` 内容比较 |
| `mobile/src/components/workspace/FilePreviewView.tsx` | 修改 | `lineDiff` 按编辑 / 预览分流（草稿实时重算）；`<CodeEditor>` 传入；恢复快照时补 `setGitBase` |
| `mobile/src/components/workspace/sourcePreview.ts` | 修改 | `previewLineDiff` 注释明确为源码预览与编辑态共用 |
| `mobile/src/components/workspace/CodeEditor.test.tsx` | 新增 | add / mod / del 三色条渲染、草稿更新刷新与无 diff 无色条 |
| `mobile/src/components/workspace/diffRows.ts` | 复用 | 行级 diff 与删除块关联口径（未改） |
| `mobile/src/styles/index.css` | 复用 | `.pv-diff-gutter-add/mod/del` 色条（未改） |

---

## 4. 验证记录

- `npx tsc --noEmit -p tsconfig.json`（mobile）通过。
- `npm run build`（gen-icons + tsc + vite build）通过。
- `npx vitest run`：79 个测试文件、335 个用例全部通过；其中 `CodeEditor.test.tsx` 覆盖 add / mod / del 三色条、草稿更新刷新与无 diff 无色条。