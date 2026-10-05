# `.agents/notes/` —— 决策记录树

> 门禁：`node scripts/notes-guard.mjs`（已挂在 `npm run typecheck` 链上）。
> 为什么这样设计见 [implemented/process/2026-10-04-agent-notes-tree.md](implemented/process/2026-10-04-agent-notes-tree.md)。

## 何时写一条

只在**决策的取舍过程**值得留存时写。机械改动、局部 UI 调整、纯格式化**不需要**记录 ——
把每笔改动都记一遍，会让这棵树退化成第二份 changelog，真正重要的取舍反而被淹没。

判断标准：**如果后来者会问「为什么不用另一种做法」，就该写。**

## 路径即索引

```
.agents/notes/
  proposed/      提议中：取舍已写清，尚未落地
  implemented/   已落地：最终选择与理由
  archived/      已归档：被后续决策取代，冻结不可改
    {class}/yyyy-mm-dd-topic.md
```

- **生命周期**（第一层，闭集）：`proposed` / `implemented` / `archived`。
  记录沿此方向单向成熟。**没有 `rejected/`** —— 被否掉的方案应当作为
  `implemented/` 记录的 `Alternatives considered` 章节留痕，而不是单独成篇：
  单独成篇会让「否掉的原因」脱离「最终选了什么」而难以理解。
- **类别**（第二层，闭集）：`architecture` / `feature` / `process` /
  `simplification` / `testing` / `bug-fix`。闭集是刻意的，防止类别增殖成标签垃圾场。
- **文件名**：`yyyy-mm-dd-topic.md`，topic 用**小写短横线**。日期让同目录内自然按时间排序。

检索用 glob 即可，不需要索引文件（索引会漂移、会在多人并行时争用）：
`archived/**` 看历史、`proposed/**` 看待议。

## 必备章节

```markdown
# 标题

## 背景

要解决什么问题、约束是什么。

## Alternatives considered

逐一列出考虑过的其它方案，以及**各自为什么被否掉**。
这一节由门禁强制 —— 只写结论不写取舍，正是决策记录退化成变更日志的原因。

## 结论

最终选择，以及它带来的可观察影响。
```

## 归档冻结

`archived/` 下的记录由 `scripts/notes-guard.mjs --seal` 做 sha256 封印，
**改一个字节、删一条都会被门禁拦下**。理由：归档的意义是「当时确实这么想过」，
允许回改等于允许事后美化，记录立刻失去证据价值。

确需纠错（例如修笔误）时，在正文加显式标记，把「纠错」与「美化」在流程上分开：

```markdown
<!-- notes-guard: unfreeze 修正 2026-01-01 记录里的笔误 -->
```

加标记后门禁把「被修改」降级为提示，重新 `--seal` 即可。

## 常用命令

```sh
node scripts/notes-guard.mjs            # 门禁：骨架 + 归档冻结
node scripts/notes-guard.mjs --report   # 列出全部记录与生命周期分布
node scripts/notes-guard.mjs --seal     # 归档一批记录后更新封印清单
node scripts/notes-guard.mjs --selftest # 证明门禁对合成反例真会红
```
