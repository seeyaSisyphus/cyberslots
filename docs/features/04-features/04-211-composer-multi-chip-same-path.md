# 4.211 输入框文件与目录魔法贴同路径多胶囊支持 · 消除人为去重限制 · 粘贴结构化还原与发送标记对齐

## 1. 概述与设计背景

在桌面端会话输入框（`ChipInput` / `Composer`）中，用户经常在一段较长或结构化的 Prompt 中多次引用同一个文件或工作区目录（例如：“请对比 `src/utils` 前后的变更逻辑，并重点检查 `src/utils` 下的导出项是否有破坏性改动”）。此前，当用户在输入框中已插入某个文件或目录魔法贴胶囊（`.oc-file-chip`）后，再次通过文件树拖拽、右键“添加到对话”或粘贴相同路径时，输入框会直接静默丢弃后续插入，或在粘贴时将胶囊退化为 `name(path)` 纯文本。

用户反馈直指该体验阻断：「文件树里的一个文件夹拖到输入框里只能拖一次吗 比如说一段话，前面应用的这个魔法帖，后边又用的同一个魔法贴 现在后边的拖不进来了，应该不需要加这种去重的校验吧」。

经排查与链路审计确认：该限制属于早期开发时对附件概念人为施加的单路径去重限制，属于**功能设计遗漏与全链路交互一致性收口**。本模块彻底移除了输入框对文件与目录胶囊的人为去重门禁，实现了单条消息内同路径多胶囊的自由插入、粘贴结构化还原、气泡分词解析与历史回填原位还原的闭环。

---

## 2. 根因分析与黄金判据

### 2.1 判据结论：功能设计遗漏与交互一致性收口

本问题非纯代码 bug，而是**多入口与上下游契约设计不一致的典型设计遗漏**：
1. **插入口人为设限**：`ChipInput.tsx` 的 `insertFileChip` 中原硬编码了 `if (Array.from(el.querySelectorAll('[data-filepath]')).some((n) => n.dataset.path === path)) return;`，注释称「附件列表按路径去重，避免发送重复引用」；`restoreChip` 粘贴还原逻辑中同样有检测到同路径已有胶囊则降级为 `name(path)` 纯文本的限制；
2. **@ 补全入口无此限制**：输入框的 `@` 文件补全通道（`completeAtMentionFile`）原生从未设置去重逻辑，同一路径可以补全多次，导致“拖拽/右键不能重复、打字 @ 却能重复”的交互割裂；
3. **底层同步与发送链路原生天然支持多条重复路径**：
   - 附件列表同步（`syncFileChips`）是严格按 DOM 中出现的胶囊节点全量映射为 `attachments` 数组，从不按路径去重；
   - 发送时 `attachments.map(a => a.path)` 将重复路径原样透传，各引擎适配器（Codex、Claude、OMP、Kimi、OpenCode 等）逐项装配，多个相同路径代表模型上下文多处显式引用，完全合法且符合用户意图；
4. **气泡渲染与回填状态机天然兼容**：
   - 渲染层 UserBubble 的 `splitChipMarkers` 采用贪心扫描逐处匹配标记，`chipMarkers.test.ts` 原生已有重复标记测试覆盖；
   - 提问级回退（`composerDrafts`）与队列编辑回填（`setSegments`）完全根据正文切片位置还原，重复胶囊各自在原始位置精准恢复；
5. **图片附件去重策略独立**：图片附件独立展示在输入框上方缩略图区（`ImageThumb`），同图显示两次确属视觉冗余，其去重逻辑与正文行内富文本胶囊完全解耦。

因此，移除 `insertFileChip` 与 `restoreChip` 中的单路径去重拦截，是消除人为过度限制、对齐全链路行为的必要收口。

---

## 3. 关键实现细节

### 3.1 放开 `insertFileChip` 插入去重（`src/renderer/src/components/ChipInput.tsx`）

彻底移除同路径重复检测，改为明确的契约注释：
```typescript
insertFileChip: (name, path, dir, silent) => {
  const el = elRef.current;
  if (!el || disabled) return;
  // 同路径允许多次插入：一条消息里可在不同位置引用同一文件/文件夹
  // （行内胶囊按 DOM 全量同步，序列化/切分按标记逐个命中，重复无副作用）。
  insertChipNode(createFileChipElement(name, path, dir), silent);
},
```
此时文件树拖拽、右键“添加到对话”、「＋」号附件菜单选择等入口均放行同路径多胶囊插入。

### 3.2 放开 `restoreChip` 粘贴降级（`src/renderer/src/components/ChipInput.tsx`）

在剪贴板 `text/html` 富文本胶囊还原通道中，废除降级为纯文本的分支，使复制带胶囊的内容后再次粘贴时同样完整恢复为结构化胶囊：
```typescript
// 与 insertFileChip 同规则：同路径文件胶囊可重复（一条消息多处引用同一文件）。
const chip = document.createElement('span');
chip.dataset.chip = '1';
chip.dataset.name = name;
chip.dataset.path = path;
chip.contentEditable = 'false';
chip.title = src.title || path;
```

### 3.3 图片附件与行内胶囊防重策略彻底解耦

输入框图片缩略图防重（同图无需多张缩略图）保持原有 `draftAttachments` 与 `images` 过滤策略不变，严禁将图片缩略图防重逻辑误泛化至正文行内胶囊。

---

## 4. 研发与设计规范沉淀

在根目录 `AGENTS.md` 沉淀第 138 条规范：
> **输入框文件与目录胶囊多处引用与去重拦截放开契约（强制）**：输入框（`ChipInput`）在插入文件/文件夹魔法贴胶囊（`insertFileChip`）与粘贴还原（`restoreChip`）时，严禁施加「同路径已存在即阻断」或「重复粘贴降级纯文本」的人为单路径去重限制；用户正文中多处引用同一文件或文件夹属合法多段引用场景，气泡渲染（`splitChipMarkers`）与还原序列（`setSegments`）按 DOM 标记与下标一一映射；图片附件去重策略保持独立，严禁将图片缩略图防重逻辑误泛化至行内富文本胶囊。

---

## 5. 验证与回归测试

### 5.1 单元测试保障

在 `src/renderer/src/components/ChipInput.restore.test.tsx` 新增回归测试用例：
```typescript
it('同路径文件胶囊可重复插入：一条消息多处引用同一文件', async () => {
  const h = mount();
  await act(async () => {});

  act(() => {
    h.ref.current?.insertFileChip('demo.ts', '/repo/demo.ts');
  });
  act(() => {
    h.ref.current?.insertFileChip('demo.ts', '/repo/demo.ts');
  });

  const chips = h.container.querySelectorAll('[data-filepath]');
  expect(chips).toHaveLength(2);

  const lastFiles = h.files[h.files.length - 1];
  expect(lastFiles).toEqual([
    { name: 'demo.ts', path: '/repo/demo.ts', dir: undefined },
    { name: 'demo.ts', path: '/repo/demo.ts', dir: undefined }
  ]);

  const serialized = h.ref.current?.getSerializedText();
  expect(serialized).toBe('demo.ts(/repo/demo.ts)\u00A0demo.ts(/repo/demo.ts)\u00A0');
});
```
测试结果：
- `ChipInput.restore.test.tsx`：3/3 测试全部绿灯通过（PASS）。

### 5.2 全量类型检查

运行 `npm run typecheck`：
- Node 配置（tsconfig.node.json）与 Web 配置（tsconfig.web.json）双配置通过；
- `hooks-guard` 静态守卫检查 214 个文件零违规；
- 全量构建与类型检查通过。
