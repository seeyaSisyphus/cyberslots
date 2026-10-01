# 4.298 新建工作区多目录主 CWD 切换与极简交互（双端去常驻按钮列 · 移动端整行点选直接切换主目录置顶 + 触感反馈 · 桌面端整行点选及悬停快捷设为默认 · 自动命名联动与删除事件隔离 · 契约 288）

## 1. 用户诉求与设计根因

用户在手机端附截图提问：
> 「双端选择完文件夹后可以切换主cwd吗？怎么设计页面与交互」

在助理初步提出「在每一行放置操作按钮」后，用户立即给出了敏锐且一针见血的反驳：
> 「常驻一个按钮“设置为主目录”，如果项目多那就是一竖排，好难看啊？」

### ① 根因（功能设计遗漏）
- **底层支持，但创建期交互断层**：工作区实体 `WorkspaceInfo` 内部由 `folders: string[]` 记录路径，约定 `folders[0]` 为新会话默认工作目录（主 CWD）。创建会话运行后，双端均已有成熟的 `session.workspaceUpdate` 切换当前激活 CWD；但在**新建工作区弹窗内（创建前）**，以往直接按添加时间顺序将第一个选定的目录硬编码为 `folders[0]` 并打上「主目录」标，未规划任何切换首选 CWD 的交互手段。若用户想以第二个目录为主，唯一的笨拙办法是删掉第一个目录让第二个补位再重新添回第一个目录。
- **视觉排版与留白危机**：若在每行非主目录后盲目常驻一个文本按钮（如「设为主目录」），在移动端 360–390px 窄屏视口下会严重挤压长文件名与路径，且项目较多时右侧会形成一整列重复的汉字方块，破坏卡片的一体化留白（违背工程既定的【移动端去嵌套框/去冗余复读】契约）。

---

## 2. 设计选型与方案决策

用户裁定采用**方案二：常态 100% 极简留白 + 双端交互分流（移动端整行点选直接切换 / 桌面端整行点选 + 悬停淡入快捷操作）**。

| 交互维度 | 移动端（`WorkspaceCreateSheet.tsx`） | 桌面端（`WorkspaceDialog.tsx`） |
| :--- | :--- | :--- |
| **常态视觉** | 仅首行展示金色微标 `主目录`；其余所有行**零额外文字、零额外按钮** | 仅首行展示 `默认目录` 胶囊；其余所有行**零额外按钮** |
| **主操作行为** | 点击非主目录行任意空白区域，直接将该目录提升置顶（`promoteFolder`） | 点击非默认目录行，直接将该目录提升置顶（`promoteFolder`） |
| **桌面专属微操作** | 触屏无 hover，不设次级显隐控件 | 鼠标光标悬停（Hover）在非首行时，在 `✕` 按钮左邻平滑淡入轻量文字按钮 `设为默认`（移出即隐藏） |
| **触感与反馈** | 触发轻触感振动 `haptics.selection()`，金标瞬时移动，自动命名实时推导 | 按钮即时响应，自动命名与首行标签同拍刷新 |
| **防误触隔离** | 右侧 `✕` 移除按钮挂载 `e.stopPropagation()`，点击移除绝不串扰切换 | 右侧 `✕` 移除按钮挂载 `e.stopPropagation()`，点击移除绝不串扰切换 |
| **引导文案** | 底部提示明确标注：「点击项目可设为主目录」 | 底部/副标题提示明确标注：「点击或悬停可设为默认」 |

---

## 3. 落地细节

### ① 移动端整行点选与置顶算法（`mobile/src/components/WorkspaceCreateSheet.tsx`）
- **置顶算法 `promoteFolder`**：
  ```tsx
  const promoteFolder = (dir: string): void => {
    if (busy || busyRef.current) return;
    setFolders((prev) => {
      if (!prev.includes(dir) || prev[0] === dir) return prev;
      return [dir, ...prev.filter((f) => f !== dir)];
    });
    haptics.selection();
  };
  ```
- **行容器交互语义**：
  - 非主目录行挂载 `role="button"`、`tabIndex={0}`、`aria-label` 与 `cursor-pointer active:bg-bg-panel/70`；
  - 主目录行保持只读，不呈现可点按压反馈；
  - 移除按钮 `removeFolder` 严格前置 `e.stopPropagation()`。

### ② 桌面端悬停快捷按钮与整行点击（`src/renderer/src/components/WorkspaceDialog.tsx`）
- **悬停淡入操作**：
  - 非默认目录行在 `group-hover` 时，通过 `opacity-0 transition group-hover:opacity-100` 淡入 `<Tip content={t('setAsDefaultFolder')}>` 包裹的 `设为默认` 按钮；
  - 未悬停时完全透明，彻底消除一竖排按钮的视觉污染；
  - 同样支持整行直接点击置顶。

### ③ 双端国际化字典更新（`mobile/src/i18n/` 与 `src/renderer/src/i18n/domains/workspace.ts`）
- 按照契约 206 规则，在桌面端与移动端双端四处（桌面 zh/en、手机 zh/en/types）同步补齐 `setAsDefault` 与 `setAsDefaultFolder` 键；
- 底部引导文案升级：
  - 移动端：`首个目录 = 新会话默认工作目录（点击项目可设为主目录）；至少添加 2 个`；
  - 桌面端：`首个 = 新会话默认目录（点击或悬停可设为默认）`。

---

## 4. 研发契约沉淀

在根目录 `AGENTS.md` 沉淀第 288 条契约：
> **288. 新建工作区主目录切换与双端去常驻按钮极简交互契约（强制）**：新建多目录工作区（桌面 `WorkspaceDialog` 与移动端 `WorkspaceCreateSheet`）默认以 `folders[0]` 为新会话主工作目录（主 CWD）；界面严禁在非主目录行上常驻「设为主目录」等冗余文本按钮（杜绝多项目时形成垂直按钮列挤压长路径与视觉割裂）；移动端非主目录行必须支持整行直接点选（`cursor-pointer active:bg-bg-panel/70` + `haptics.selection()`），点击直接置顶（`promoteFolder`）升格为主目录并同步驱动输入框下方自动命名预览（`autoName`），右侧移除按钮挂载 `e.stopPropagation()` 阻断串扰；桌面端支持整行点选以及鼠标悬停（Hover）在移除按钮左侧平滑淡入轻量快捷操作「设为默认」（`group-hover:opacity-100` 并带 `<Tip>` 提示），光标移出即刻收拢；双端底部引导文案（`workspaceFolderHint`）必须同步更新指导点选/悬停切换心智。

---

## 5. 验证结果

1. **针对性单元测试全绿**：
   - `mobile/src/components/WorkspaceCreateSheet.test.tsx`（7/7 PASS）：新增测试覆盖点击非首位项目置顶为新主目录、自动名联动更新为 `beta + alpha`、提交参数校验及点击移除按钮不串扰切换；
   - `src/renderer/src/components/WorkspaceDialog.test.tsx`（6/6 PASS）：新增测试覆盖点击行与悬停「设为默认」按钮切换首位默认目录；
   - `test/i18nParity.test.ts`（6/6 PASS）：核验双端多语言占位符 100% 对齐无漂移；
2. **静态类型与代码质量检查**：
   - `npm run typecheck:web`（Node + Web 双配置 + hooks-guard 696 文件 + check-reuse 1319 文件 + ui-guard 全部四项规则）0 错误通过；
   - `npm run typecheck:mobile` 0 错误通过；
   - `npm run scope:check` 通过。
