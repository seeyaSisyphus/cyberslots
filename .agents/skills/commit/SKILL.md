---
name: commit
command: commit
description: 遵循开源 Conventional Commits 规范，按功能点拆分提交代码。面向开发者阐述功能变更与问题修复；多功能共同编辑的文件按先来后到顺序整体提交；全量核查确保不丢代码。
---

# Feature Commit（功能点提交规范）

按功能点拆分提交工作区代码，严格遵循开源主流 **Conventional Commits** 规范，面向开发者清晰阐述功能变更、架构改动与问题修复，保证代码零丢失与并发安全。

## 核心规范

### 1. 开源提交规范（Conventional Commits 1.0.0）

提交信息统一结构：

```text
<type>(<scope>): <简明准确的变更概括>

- 变更动机与解决的核心问题（Why & Problem Solved）
- 具体的功能实现、行为调整或关键接口变动（What Changed）
- 边界条件、兼容性或影响范围说明（如适用）
```

#### 常用类别（Type）
| Type | 适用场景 | 示例 |
|---|---|---|
| `feat` | 新增功能、用户特性、新接口 | `feat(stt): 增加腾讯云 ASR 实时语音识别与流式推流客户端` |
| `fix` | 修复缺陷、异常崩溃、逻辑或边界错误 | `fix(markdown): 过滤工具调用间隙的空代码块碎片，防止打断折叠` |
| `refactor` | 代码重构（既不修复 bug 也不新增特性） | `refactor(i18n): 词典拆分为业务领域模块，增加重复键静态校验` |
| `perf` | 性能提升、内存优化、流量与体积削减 | `perf(remote): WebSocket 启用报文压缩与长效缓存以降低网络流量` |
| `style` | 样式、排版、动效时长微调（不影响业务逻辑） | `style(ui): 弹窗动效时长收敛至 CSS 变量，优化滚动条通透度` |
| `test` | 单元测试、集成测试补充或测试脚手架修改 | `test(ui): 补充 DialogFrame 键盘捕获与离场动画生命周期测试` |
| `docs` | 文档、注释、开发与交接规范维护 | `docs(relay): 部署文档服务器凭据全面脱敏并补全上线指南` |
| `chore` | 构建流程、依赖版本升级、工具脚本调整 | `chore(deps): 升级 web-push 依赖并补齐类型声明` |

#### 影响范围（Scope）
精准标注受影响的子系统/模块，例如：
`mobile`, `browser`, `computer`, `engine`, `stt`, `sidebar`, `settings`, `ui`, `remote`, `workspace`, `sidechat`。

### 2. 细分独立功能点原子颗粒度（严禁按功能模块打包）
- **必须是每一个细分的独立功能点 / 独立问题修复一个 commit**；
- **严禁**把一个“功能模块”（如“UI 打磨”、“移动端改动”、“Worktree 模块”）下的多个独立改动打包成一笔提交；
- 典型负面示例：把「算力面板大字排版」+「投屏状态快照 bug 修复」+「赛马裁决策略多语言」这 3 个不同改动揉成一笔 `feat(ui): ...`；
- 正确做法：必须拆分为 3 笔独立提交，分别清晰表达对应的功能点与修复机理。

### 3. 面向开发者表达（清晰、有信息量）
- **标题**：动词开头，简练交代做了什么或修了什么，不超过 72 字符；
- **正文**：2~4 条要点，清楚解释功能变更机理与解决的问题根因，杜绝空泛套话；涉及跨端、状态机或协议变更时点明关键契约。

### 4. 共编文件整体提交（原子性防丢代码）
当核心文件（如 `SessionManager.ts`、`rpcHandler.ts`、`chatStore.ts`）同时涉及多个功能改动时：
- **按功能实现的先后顺序整体归入最先出现的 commit**；
- 避免人为跨 commit 碎片化暂存导致遗漏行或中间态编译报错；
- 正文注明该共编文件在本次提交中所承载的功能点。

### 5. 全量核查闭环（零遗漏）
- **提交前**：`git status` 逐一核对 `modified`、`untracked`、`deleted` 清单；
- **提交后**：再次 `git status` 确认 `working tree clean`，严禁遗漏任何代码或测试文件。

### 6. 并发安全红线
- **严禁**执行 `git stash`、`git checkout .`、`git reset --hard`、`git clean` 等破坏性命令，防止冲掉其他会话未提交的代码；
- **严禁**盲目 `git add .`，必须逐个功能精确 `git add <file1> <file2>...`。

## 标准执行流程

```bash
# 1. 盘点全部改动面
git status
git diff --stat

# 2. 按功能点拆分，逐批精确暂存并提交
git add src/main/browser/BrowserService.ts src/main/browser/policy.ts
git commit -m "feat(browser): 增加网络请求域名白名单并支持会话级授权

- 浏览器设置新增数据采集域名白名单配置，白名单站点读取数据免逐次审批
- 审批弹卡支持「本会话允许」，记住同域授权避免重复确认"

# 3. 闭环验证（必须 clean，严防漏代码）
git status
git log --oneline -5
```
