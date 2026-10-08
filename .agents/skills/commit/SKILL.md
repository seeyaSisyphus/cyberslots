---
name: commit
command: commit
description: 遵循开源 Conventional Commits 规范，按功能点拆分提交代码。【核心禁令：限制死不要改代码！本 skill 纯粹只做盘点与提交，严禁修改任何业务代码/测试/脚本/配置/注释，严禁顺手修 bug、补测试、改配置或格式化，所有文件在此阶段绝对只读】。面向开发者阐述功能变更与问题修复；多功能共同编辑的文件按先来后到顺序整体提交；全量核查确保不丢代码；【安全红线：commit 信息中绝对严禁包含任何 key、password、token、IP 地址、密钥、密码等敏感凭据与网络环境信息，示例一律占位符脱敏】。
---

# Feature Commit（功能点提交规范）

开发回合纯提交代码的标准动作：**限制死不要改代码，只做盘点与提交！严禁在执行本 skill 时修改任何业务代码、测试代码、配置文件、构建脚本或注释！** 代码改动与测试验证必须在进入本 skill 前已全部就绪。

## 核心红线：限制死不要改代码，纯粹只做提交（绝对禁令）

- **执行期严禁修改任何代码文件**：本 skill 的职责**纯粹是盘点工作区既有改动并按功能点拆分提交（commit）**。在此期间，**绝对禁止使用 Edit、Write、脚本、重定向等任何手段修改任何文件**（包括但不限于业务代码 `src/**`、测试代码 `**/*.test.ts`、构建脚本 `scripts/**`、配置文件 `package.json`、`.gitignore` 等）。**允许修改的文件白名单：无！所有工作区文件在此阶段一律绝对只读！**
- **严禁借口修 bug、补单测、改配置或加注释动代码**：严禁借由“测试挂了顺手修一下”、“补全缺失单测”、“修复类型报错”、“顺手加注释防缺陷复发”、“格式化代码”、“修改 .gitignore 忽略文件”等任何借口动代码！如果在盘点或测试中发现报错，**绝对禁止就地修改代码**，应原样提交已有改动并在 commit 说明或最终回复中如实说明现状！
- **严禁执行具有修改/格式化副作用的命令**：严禁执行 `npm run lint --fix`、代码生成脚本或任何会改动磁盘文件的工具；只允许执行只读检查与 git 提交流程（`git status`、`git diff`、`git log`、`npm run scope:check`、`git add <具体文件>`、`git commit -m "..."`）。
- **严禁包含任何敏感凭据与 IP 地址（绝对安全红线）**：commit 提交信息（commit message）中**绝对严禁出现任何真实的或形式上的 API Key、password、token、Secret、真实 IP 地址（公网/内网/局域网真实 IP）、密钥、密码等敏感信息**！凡需在提交说明中展示网络配置或测试示例，一律使用标准占位符（如 `<API_KEY>`、`<PASSWORD>`、`<SERVER_IP>`、`your-token`，或保留示例 IP/本地回环如 `127.0.0.1`、`localhost`）严格脱敏，绝不泄漏真实网络资产。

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
npm run scope:check   # 改动面边界核对（只读；用本会话声明 .dev/scope-session-<id>.json，未声明会失败并提示）

# 2. 按功能点拆分，逐批精确暂存并提交
git add src/main/browser/BrowserService.ts src/main/browser/policy.ts
git commit -m "feat(browser): 增加网络请求域名白名单并支持会话级授权

- 浏览器设置新增数据采集域名白名单配置，白名单站点读取数据免逐次审批
- 审批弹卡支持「本会话允许」，记住同域授权避免重复确认"

# 3. 闭环验证（必须 clean，严防漏代码）
git status
git log --oneline -5
```

## 收尾自检清单

- [ ] 【核心禁令】执行本 skill 期间未修改任何文件（含源码、测试、配置、脚本、.gitignore，未在代码中添加注释或修改逻辑，文件写入权限为 0），严格只进行了 `git status`、`git diff`、`git add`、`git commit`
- [ ] 改动面边界已核对：`npm run scope:check` 已执行（读本会话声明 `.dev/scope-session-<id>.json`）；存在越界或未声明的改动时，已在提交说明/最终回复中如实点名并区分「本会话改动」与「他会话在途改动」（严禁为消除越界而回退或修改他人改动）
- [ ] 细分原子功能点：每一个独立的特性/修复拆分为独立 commit，未按“大模块”粗暴打包
- [ ] 提交信息面向开发者：Conventional Commits 规范，Why + What 结构清晰有信息量
- [ ] 共编文件已按先后顺序整体提交，未碎拆导致中间态损坏
- [ ] 全量核查已闭环：最后 `git status` 确认 working tree clean（或仅余明确非本回合的外部未跟踪项），零漏提
- [ ] 并发安全守卫：未使用 `git stash` / `git checkout .` / `git reset --hard` / `git add .`，逐个精确 `git add`
- [ ] 【安全红线】已核对 commit message，确认**绝对没有任何 key、password、token、真实 IP 地址、密钥、密码等敏感信息**
