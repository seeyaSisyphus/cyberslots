---
name: commit
command: commit
description: 按功能点拆分提交代码。一个功能一个 commit；多功能共同编辑的文件按先来后到顺序整体提交；标题采用 GitHub 通用规范类别（feat/fix 等）+ 面向用户描述功能与解决的问题，不堆砌技术细节名词；全量核查确保不丢代码。
---

# Feature Commit（按功能点拆分提交）

按功能点拆分提交工作区改动，确保提交粒度清晰、类别规范（GitHub 通用 Conventional Commits）、说明面向用户、代码零遗漏。

## 核心规则

1. **一功能一提交**：按独立业务功能/修复点拆分 commit，不搞大杂烩。
2. **GitHub 通用规范类别 + 用户视角描述**：
   - 标题必须带上标准规范类别：`feat(...)`、`fix(...)`、`refactor(...)`、`style(...)`、`docs(...)`。
   - 类别后的描述讲清**做了什么功能**或**修复了什么问题**，避免内部函数名/底层技术名词（如不用 `ANSWER_STYLE_RE`、`toRemoteMessages` 等）。
   - 正文列出 2~4 条用户可感知的改动点。
3. **共编文件整体提交**：若单文件（如 `SessionManager.ts` / `rpcHandler.ts`）涉及多个功能改动，按先来后到顺序归入最先出现的那个功能 commit 整体提交，不人为碎片化，确保代码不丢失。
4. **全量核查不丢代码**：
   - 提交前 `git status` 盘点全部 `modified` / `untracked` / `deleted` 文件。
   - 逐个功能暂存并 commit，完成后 `git status` 必须确认 `working tree clean`。
5. **并发安全红线**：
   - 严禁 `git stash`、`git checkout .`、`git reset --hard`、`git clean` 等破坏性命令。
   - 严禁盲目 `git add .`，每次只 `git add <明确文件路径>`。

## 执行流程

```bash
# 1. 盘点改动面
git status
git diff --stat

# 2. 按功能规划分组清单，逐批暂存与提交
git add <文件1> <文件2> ...
git commit -m "feat(<模块>): 用户视角的功能描述

- 具体功能或解决的问题点1
- 具体功能或解决的问题点2"

# 3. 闭环检查（必须 clean）
git status
git log --oneline -N
```
