# 4.231 双端长文输入框光标落点继承与末尾兜底状态机（2026-09-17）

## 1. 需求与用户反馈

用户在 CyberSlots 双端（桌面端 `Composer.tsx` 与手机端 `SessionPage.tsx`）编辑长提问、多行代码片段或长文本提示词时，随着字数和行数增加，常点击「展开为大输入框 / 放大输入框」切换至大面积沉浸编辑视图（桌面端为居中全屏大弹窗 `ExpandDialog`，移动端为 82vh 贴底全屏大抽屉 `ExpandedInputSheet`）。用户反馈并截图指出一项严重的交互体验断层：
1. **展开后光标恒落开头**：用户此前在主输入框中间某一行（如第 4 行某关键字后）正打着字，因内容过长点击放大输入框后，光标被死板地甩到了整篇长文的最开始（字符偏移 `0`）；用户必须手动重新划动滚动条、眯眼寻找刚才打字的位置并重新点选光标，打断连续思考与键入心智流；
2. **草稿恢复无落点时同样落开头**：用户切换会话回到之前存有草稿的对话、直接点击放大输入框时，原输入框从未被点选聚焦过（无用户主动落点记录），弹窗依然将光标置于 `0`，而用户此时的期望是「直接接着末尾继续输入」。

经排查，该问题属于**双端长文输入框在调用展开时遗漏了光标上下文跨容器继承设计，直接暴露了原生 `<textarea autoFocus>` 将光标默认重置在开头（0）引发的功能设计遗漏与体验收口**。

---

## 2. 根因分析与黄金判据

- **黄金判据**：属于**功能设计遗漏与交互体验收口**。
  - 原输入框展开设计只规划了挂载时声明 `autoFocus` 自动获取焦点，遗漏了「读取当前/最后活跃光标位置并在大弹窗挂载期精准恢复」的上下文传递机制，导致原生浏览器默认将焦点落在索引 0 处；
  - 手机端 `SessionPage` 虽然曾试图记录选区，但未区分「用户主动交互事件（click/keyup/select/input）」与「系统程序化调用 `el.focus()`」——后者在无选区状态下会触发选择事件并将 `selectionStart` 报为 0，程序化聚焦的 0 意外冲掉了用户真实的落点意图；
  - 桌面端 `ChipInput`（`contenteditable` 架构）虽具备插入点记忆，但未对外部暴露在「排除胶囊文本的纯文本坐标系」下的只读偏移量查询接口，父级 `Composer` 在打开弹窗时无从得知应当将光标搬运至何处。

---

## 3. 核心设计与实现细节

### 3.1 手机端用户主动落点解耦与挂载批次注入（`SessionPage.tsx`）

1. **解耦用户主动落点与程序化聚焦**：
   - 建立 `inputCaretRef: useRef<CaretHint | null>(null)`，仅在真实的 `onSelect`、`onClick`、`onKeyUp` 与文本变更时记录 `{ start, end }`；
   - 彻底杜绝程序化 `el.focus()` 将光标强制变为 0 误写为用户意图的缺陷。
2. **两级落点解析（`openExpandedInput`）**：
   - 打开长文放大框时，统一调用 `openExpandedInput()` 提取快照：
     $$\text{caret} = \text{isFocused}(el) \ ? \ \text{getLiveSelection}(el) : \text{inputCaretRef.current}$$
   - 若原输入框当前处于前台聚焦态，优先提取其最新实时选区；
   - 若未聚焦（如点击了功能菜单项），退化取最后一次记忆的用户主动落点；
   - 两者皆无（如直接载入未碰过的历史草稿），落点快照记为 `null`，明确告知弹窗使用「末尾兜底」。
3. **长文框挂载期选区注入与身份稳定 Callback Ref**：
   - `ExpandedInputSheet` 内部 `textarea` 绑定身份稳定的 `setExpandedTextareaEl`，在节点挂载的提交阶段（Commit Phase）立即执行 `applyExpandCaret()`：
     - 若持有落点快照，将其双向夹紧至合法文本区间：
       $$\text{pos} = \max(0, \min(\text{val.length}, \text{caret.start}))$$
       调用 `el.setSelectionRange(pos, pos)`；
     - 若落点快照为 `null`，直接定位到文本最后：`el.setSelectionRange(val.length, val.length)`；
   - 消除内联 ref 函数在每次打字重新渲染时反复触发 `setSelectionRange` 导致的「用户打字光标被强制拉回原点」的致命缺陷。
4. **双向落点回写保真**：
   - 用户在长文弹框内打字或移动光标，通过事件继续实时回写 `inputCaretRef`；
   - 用户收起长文框（或在主输入框继续编辑），再次打开大框时光标位置毫厘不差无缝衔接。

### 3.2 桌面端 ChipInput 纯文本坐标系偏移读取与 Composer 挂载落点（`ChipInput.tsx` & `Composer.tsx`）

1. **纯文本坐标系只读偏移接口（`caretTextOffset`）**：
   - 在 `ChipInputHandle` 中新增 `caretTextOffset(): number | null` 导出方法：
     - **优先级解析**：优先取当前 `window.getSelection()` 在输入框节点树内的活跃 Range；若焦点已被移走（如用户鼠标点向了「+」菜单），退化读取 `lastRangeRef.current`；若两处皆空则返回 `null`；
     - **坐标系一致性保证**：克隆以输入框根节点开头到光标位置的子 Range，其文本序列化规则必须与父级 `serialize(el, false)` 绝对同构 —— 胶囊内部文本（如 `</> main.ts`）完全剥离，`<br>` 与 `<div>` 换行统一折算为单个 `\n` 字符，确保返回的偏移量数字与父级 `Composer` 的 `value` 字符串下标 1:1 吻合；
     - **纯读取红线**：计算过程仅进行 DOM 范围遍历克隆，绝不触碰或修改用户既有的选区高亮状态。
2. **展开入口抓取与状态隔离**：
   - `Composer.tsx` 在点击展开按钮或从加号菜单触发「展开为大输入框」前，先调用 `chipInputRef.current?.caretTextOffset()` 暂存为 `expandCaret` 状态，随后开启模态窗。
3. **`ExpandDialog` 挂载 LayoutEffect 阶段精准落位**：
   - 大输入框组件在 `useLayoutEffect`（Paint 之前、与 `autoFocus` 同一提交）内获取 textarea DOM 句柄：
     ```ts
     useLayoutEffect(() => {
       const ta = taRef.current;
       if (!ta) return;
       ta.focus();
       const len = ta.value.length;
       const c = caretAtMount.current;
       const pos = c !== null && c >= 0 && c <= len ? c : len;
       ta.setSelectionRange(pos, pos);
     }, []);
     ```
   - 幂等兜底 `ta.focus()`，光标优先采用传入的有效偏移，越界或缺省（`null`）统一落到 `len`（末尾），保留 `autoFocus` 属性的同时彻底覆写浏览器将光标置 0 的历史缺陷。

---

## 4. 涉及改动文件

* `mobile/src/pages/SessionPage.tsx`：引入 `inputCaretRef` 与 `expandCaretRef`，重构 `openExpandedInput`，`ExpandedInputSheet` 改挂稳定 callback ref 并在挂载期精准应用落点。
* `src/renderer/src/components/ChipInput.tsx`：`ChipInputHandle` 导出 `caretTextOffset()`，同构计算排除胶囊的纯文本偏移，支持 `lastRange` 降级。
* `src/renderer/src/components/Composer.tsx`：展开入口前置抓取光标偏移，`ExpandDialog` 在 layout 阶段执行 `setSelectionRange` 并末尾兜底。
* `mobile/src/pages/SessionPage.expand.test.tsx`：新增「长文输入弹层光标跟随原输入框落点；原输入框无落点则落到末尾」自动化回归用例（含关掉 setSelectionRange 的负向对照）。
* `src/renderer/src/components/ChipInput.caretOffset.test.tsx`：新增桌面端坐标系提取与纯读取 4 项单元测试。
* `src/renderer/src/components/Composer.expandCaret.test.tsx`：新增桌面端大弹窗挂载落点跟随与失焦/末尾 3 项单元测试。
* `AGENTS.md`：沉淀第 172 条强制契约「双端长文输入框光标落点继承与末尾兜底契约（强制）」，并同步修订规范 36。

---

## 5. 质量保证与测试验证

1. **单元测试全量覆盖**：
   * `mobile/src/pages/SessionPage.expand.test.tsx`（6/6 PASS）：
     - 验证未聚焦草稿恢复（无落点）打开大输入框，光标自动聚焦在末尾；
     - 验证主输入框内用户光标落点在 4 时，打开大框光标精准定位到 4；
     - 验证长文框内将落点改到 9 后收起再打开，落点继续记忆在 9；
     - **负向对照测试**：临时关闭 `setSelectionRange` 逻辑后，测试立即红灯（`AssertionError: expected +0 to be 17`），精准复现旧版本 bug，证明用例真实有效。
   * `src/renderer/src/components/ChipInput.caretOffset.test.tsx`（4/4 PASS）：
     - 验证排除文件/目录胶囊后的偏移计算；
     - 验证 `<br>` 换行计数；
     - 验证焦点移出后从 `lastRange` 成功恢复偏移；
     - 验证无落点返回 `null` 且调用后用户既有选区不被破坏。
   * `src/renderer/src/components/Composer.expandCaret.test.tsx`（3/3 PASS）：
     - 验证原框有光标打开大弹窗跟随落位；
     - 验证外部点击菜单失焦后打开大弹窗跟随落位；
     - 验证无可用落点自动落到文本末尾。
2. **类型检查与构建守护**：
   * `npm run typecheck:web`（Node + Web 双配置 + 473 个 hooks-guard 检查 + 823 个 check-reuse 符号检查）零错误通过；
   * 手机端 `tsc --noEmit -p mobile/tsconfig.json` 零错误通过。

---

> [← 返回总览](../index.md)
