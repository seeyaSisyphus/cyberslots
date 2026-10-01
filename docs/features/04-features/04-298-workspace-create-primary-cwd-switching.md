# 4.298 新建工作区多目录主 CWD 切换与极简交互（双端去常驻按钮列 · 移动端整行点选直接切换主目录置顶 + 触感反馈 · 桌面端整行点选及悬停快捷设为默认 · 自动命名联动与删除事件隔离 · 契约 288）

## 1. 用户诉求与设计根因

用户在手机端附截图提问：
> 「双端选择完文件夹后可以切换主cwd吗？怎么设计页面与交互」

在助理初步提出「在每一行放置操作按钮」后，用户立即给出了敏锐且一针见血的反驳：
> 「常驻一个按钮“设置为主目录”，如果项目多那就是一竖排，好难看啊？」

在助理进一步通过数组调序尝试实现置顶后，用户再次指出关键的人机交互痛点：
> 「设为默认后改了文件夹顺序，我以为没变化呢。改顺序合理吗？」
> 「上面那个“首个 = 主目录”那段小字不需要，用本软件的都是专业开发者，根本不需要这些基础提示」

### ① 根因与人机交互缺陷（变化盲视 Change Blindness）
- **空间记忆被打破与视觉反馈错位**：用户在多目录列表中的视觉焦点停留在正在操作的目标行上。若切换主目录伴随物理列表顺序颠倒（洗牌式置顶），而第一行永远挂着金色的主目录徽标，在瞬间重绘中用户的目光焦点处依然没有金标，而最顶部依然有金标，极易诱发心理学上的「变化盲视（Change Blindness）」，误以为点击无效。
- **底层实现与用户心智倒错**：底层工程需要 `folders[0]` 作为初始 CWD，是底层的存储与协议细节；用户在界面上的心智诉求是「指定其中某项为主目录」（单选打标打勾），绝非「对整个文件夹清单洗牌重排序」。
- **专业开发者纯净留白**：用 CyberSlots 的都是专业开发者，卡片底部的「首个 = 主目录」基础教学小字纯属视觉噪声，应彻底清除。


## 2. 设计选型与方案决策

确立**「列表顺序绝对不动、金标就地跟随、提交时组装首位、彻底移除基础提示」**的终极极简规范：

| 交互维度 | 移动端（`WorkspaceCreateSheet.tsx`） | 桌面端（`WorkspaceDialog.tsx`） |
| :--- | :--- | :--- |
| **常态视觉** | 仅当前选中的主目录行挂金色微标 `主目录`；其余所有行**零额外文字、零额外按钮** | 仅当前选中的默认目录行展示 `默认目录` 胶囊；其余所有行**零额外按钮** |
| **主操作行为** | 点击非主目录行任意空白区域，金标直接落在被点行，**列表顺序 100% 保持不动** | 点击非默认目录行，默认胶囊直接移到该行，**列表顺序 100% 保持不动** |
| **桌面专属微操作** | 触屏无 hover，不设次级显隐控件 | 鼠标光标悬停（Hover）在非首行时，在 `✕` 按钮左邻平滑淡入轻量文字按钮 `设为默认`（移出即隐藏） |
| **数据层衔接** | 内部 `folders` 保持用户添加顺序，`orderedFolders` 在提交时自动把主项目前置到首位 | 同左 |
| **触感与反馈** | 触发轻触感振动 `haptics.selection()`，金标就地亮起，自动名按主项目优先推导 | 按钮即时响应，自动名实时推导 |
| **防误触隔离** | 右侧 `✕` 移除按钮挂载 `e.stopPropagation()`，点击移除绝不串扰切换 | 右侧 `✕` 移除按钮挂载 `e.stopPropagation()`，点击移除绝不串扰切换 |
| **基础提示去噪** | 彻底移除底部「首个目录 = 新会话默认工作目录」小字 | 彻底移除标题旁「首个 = 新会话默认目录」小字 |

## 3. 落地细节

### ① 状态解耦与就地跟随（`mobile/src/components/WorkspaceCreateSheet.tsx`）
- **状态与衍生数据**：
  ```tsx
  const [folders, setFolders] = useState<string[]>([]);
  const [primaryFolder, setPrimaryFolder] = useState<string>('');

  // 当前有效主目录：优先取用户指定的 primaryFolder；未指定或被删除时回退首项
  const activePrimary = (primaryFolder && folders.includes(primaryFolder)) ? primaryFolder : (folders[0] ?? '');

  // 提交与命名时的有序目录：主目录保证在 folders[0]，但列表视觉排布保持用户添加顺序不动
  const orderedFolders = useMemo(() => {
    if (!folders.length) return [];
    const prime = (primaryFolder && folders.includes(primaryFolder)) ? primaryFolder : folders[0]!;
    return [prime, ...folders.filter((f) => f !== prime)];
  }, [folders, primaryFolder]);
  ```
- **行容器交互语义**：
  - 非主目录行挂载 `role="button"`、`tabIndex={0}`、`aria-label` 与 `cursor-pointer active:bg-bg-panel/70`；
  - 点击非主目录行直接调用 `setPrimary(dir)`（更新 `primaryFolder`），触感轻震，**DOM 顺序 100% 维持不变，金标原地亮起**；
  - 移除按钮 `removeFolder` 严格前置 `e.stopPropagation()`，主目录被移除时自愈回退至剩余第一项；
  - 彻底移除原底部「首个目录 = 新会话默认工作目录」提示文案，面向专业开发者死守纯净留白。

### ② 桌面端悬停快捷按钮与整行点击（`src/renderer/src/components/WorkspaceDialog.tsx`）
- 采用相同的数据状态解耦架构（`primaryFolder` + `orderedFolders`）；
- 彻底移除标题行旁的 `{t('workspaceFolderHint')}` 基础提示小字；
- 非默认目录行在 `group-hover` 时，通过 `opacity-0 transition group-hover:opacity-100` 淡入 `<Tip content={t('setAsDefaultFolder')}>` 包裹的 `设为默认` 按钮；
- 同样支持整行直接点击，行顺序保持绝对恒定，彻底消灭视觉洗牌与变化盲视。
---

## 4. 研发契约沉淀

在根目录 `AGENTS.md` 沉淀第 288 条契约：
> **288. 新建工作区主目录切换与双端去常驻按钮极简交互契约（强制）**：新建多目录工作区（桌面 `WorkspaceDialog` 与移动端 `WorkspaceCreateSheet`）默认以 `folders[0]` 为新会话主工作目录（主 CWD）；界面严禁在非主目录行上常驻「设为主目录」等冗余文本按钮（杜绝多项目时形成垂直按钮列挤压长路径与视觉割裂）；点选切换采用「**列表顺序绝对不动、金标就地跟随、提交时组装首位**」心智，杜绝元素上下跳位导致视觉洗牌与变化盲视（Change Blindness）；移动端非主目录行必须支持整行直接点选（`cursor-pointer active:bg-bg-panel/70` + `haptics.selection()`），金标原地转移至被点项目，并驱动输入框下方自动命名预览（`autoName`）实时更新；右侧移除按钮挂载 `e.stopPropagation()` 阻断串扰；桌面端支持整行点选以及鼠标悬停（Hover）在移除按钮左侧平滑淡入轻量快捷操作「设为默认」（`group-hover:opacity-100` 并带 `<Tip>` 提示），光标移出即刻收拢；提交时由前端自动将选中的主目录组装至 `folders[0]` 下发；双端彻底移除「首个 = 新会话默认目录」等冗余基础提示文案，面向专业开发者死守纯净留白。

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
