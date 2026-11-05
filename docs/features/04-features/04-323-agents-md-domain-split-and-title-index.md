# 4.323 AGENTS.md 分域拆分与标题索引（根治巨型 repo-memory 占满上下文窗口）

- 涉及文件：
  - `AGENTS.md`（瘦身为「核心 + 标题索引」）
  - `docs/agents/*.md`（新建 10 个领域文件：`mobile` / `race` / `engine` / `session` / `remote` / `worktree` / `browser-computer` / `ui` / `process` / `architecture`）
  - `scripts/agents-md.mjs`（新建：`preview` / `migrate` / `sync` / `check` / `verify-migration` / `--selftest`）
  - `package.json`（`typecheck:web` 链挂 `node scripts/agents-md.mjs check`）
  - `.agents/skills/doc/SKILL.md`、`.agents/skills/doc-and-commit/SKILL.md`（规范沉淀改指向 `docs/agents/<域>.md`）
- 关联文档：
  - [04-features/index.md](../index.md)
  - [00-changelog.md](../00-changelog.md)

---

## 一、用户诉求与报障现象

用户附截图报障：
> **“这个对话为何连着压缩两次”**

截图中两张压缩卡（第一次「已压缩上下文 164k → 5.9k」、第二次「已自动压缩上下文 169k → 5.8k」）中间只隔一条用户消息 + 几条命令，读数却从 5.9k 猛涨回 169k，看似同一份上下文被压了两遍。

---

## 二、根因定位（Root Cause）

排查结论：**不是压缩逻辑重复触发，而是根 `AGENTS.md` 本身把上下文窗口占满**。

1. **压缩只压对话消息，不压固定前缀**。真机转录（`~/.claude/projects/<repo>/<engineSessionId>.jsonl`）显示：手动压缩 `post=5,898`，但紧接着的下一次请求真实 prompt = **155,431**；差值 ≈ 15 万 token 是压缩碰不到的**固定前缀**（AGENTS.md + 系统提示 + 工具 schema）。
2. **固定前缀主体是 AGENTS.md**。原文件 **236,971 字符（475KB，约 12 万 token）**，占 20 万窗口约 60%。
3. **六个引擎各自从 cwd 原生加载 AGENTS.md**（claude / codex / omp / kimi / opencode / dsh），应用对项目指令**零注入**（`settings.engineDefaults.*.systemPrompt` 全为 0 字符）——故止血只能在**文件层**。
4. **压后仍贴天花板**：引擎自动压缩阈值实测稳定在 ~16.7 万 token，压后请求总量仍 ~15 万，仅剩 ~1.2 万活动余量；一条提问 + 几条命令即再次越阈 ⇒ 自动压缩再次触发。

属**功能设计遗漏收口**：规则载体（AGENTS.md）未按「引擎原生 repo-memory 每次请求全量注入」的 token 成本规划。

---

## 三、落地（改法）

### 1. 按领域拆分契约正文到 `docs/agents/*.md`

- 332 条编号契约 + 头部架构散文按领域落盘 10 个文件；领域文件为**正文唯一真源**。
- **契约编号是代码里「契约 N」引用的全局稳定 ID**（全仓 241 处引用 / 57 个编号），跨分域**保持不变**；编号只作 ID，不参与分域。
- 原文件把全部契约挂在一个误标题的 `## 移动端无硬线…` 之下（实为「所有全局契约」的容器），拆分按契约标题关键词 + 显式 override 表分域。

### 2. AGENTS.md 瘦身为「核心 + 标题索引」

- 保留：项目速览、`## 常用命令`、`## 改动边界`、`## 完成定义`、`## Antigravity 引擎冻结`、`## 文档编写时机`、`## React Hook 规则`、`## 日志系统规范`，以及一页**标题索引**。
- 标题索引：每个领域一节（`### <域> → docs/agents/<文件>`），逐条列 `N. 标题`（正文按需读对应领域文件）。
- 体积：**~237k 字符 → ~35k 字符**（约 12 万 → 1.2 万 token 量级）。

### 3. 维护与门禁 `scripts/agents-md.mjs`

- `sync`：由领域文件重生成 AGENTS.md 索引区（标记区 `<!-- agents-index:start/end -->` 为**机器拥有**，勿手改）。
- `check`：接进 `typecheck:web` 链 —— 契约编号跨领域**唯一**、索引区与领域文件**无漂移**、代码「契约 N」引用**可解析**。
- `verify-migration`：对照拆分前基线 `.dev/agents-split-baseline.md` 断言契约正文**逐字节未变**（一次性迁移保真）。
- `--selftest`：合成反例自检（编号重复 / 悬空引用 / 索引漂移 / 保真失配四类均判红），符合本仓门禁纪律。

### 4. doc skill 同步

`doc` 与 `doc-and-commit` 的「研发/设计规范沉淀」改为：往 `docs/agents/<域>.md` 追加编号契约（编号取当前最大 +1）→ `node scripts/agents-md.mjs sync`。

---

## 四、验证

- `node scripts/agents-md.mjs verify-migration`：基线 332 条契约正文**逐字节一致**。
- `node scripts/agents-md.mjs check --selftest`：四类反例均判红（门禁非恒真）。
- `npm run typecheck:node` + `npm run typecheck:web`（含新门禁）通过。

---

## 五、后续演进（2026-11-05）：标题索引外移 + 领域路由 + 32KB 体积门禁

### 1. 触发与判据

用户附 Kimi Code 截图（`AGENTS.md total 45.8 KB exceeds the recommended 32 KB`）问「如何瘦身而不影响执行效果、约束效果」，随后要求 `doc` / `doc-and-commit` 一并改。实测构成：**47,175 字节中 35,687 字节（76%）是 502 条契约标题清单**，索引之后的核心规则仅 10,733 字节。

判据：**标题不约束行为**——契约正文早在 `docs/agents/*.md`、本就不进注入上下文；标题清单在注入区的唯一价值是「提示有哪些相关契约」，而按**改动面**（改哪些路径 / 哪个界面）路由比按标题关键词回忆更可靠。因此属**工程门禁补齐 / 注入面收口**，不是删规则。

### 2. 改法

- **索引外移**：`scripts/agents-md.mjs` 的 `buildIndex` 拆为 `buildFullIndex`（写 `docs/agents/INDEX.md`，502 条标题逐条保留、一字不减）与 `buildRoutes`（写 AGENTS.md 标记区）；`sync` 同时重生成两者，`check` 分别校验漂移。
- **AGENTS.md 改为 9 行领域路由**：每领域一行「领域 → 文件：按改动面写的命中条件」（如 `src/main/engine/**` → `engine.md`），**行内不带契约条数** —— 新增契约只重写 `INDEX.md`，AGENTS.md 不动，减少多会话并发冲突；标记区内另写查找方式（按关键词查 `INDEX.md` → 领域文件搜 `^N\. \*\*` 读正文）。
- **体积棘轮**：`check` 新增 `AGENTS.md ≤ 32000` 字节硬门禁（超限判红并提示「契约勿回流」），`--selftest` 补「路由漂移 / INDEX 漂移 / 超体积」三类反例。
- **`scripts/test-policy-guard.mjs`**：契约 417 的索引断言从 AGENTS.md 改到 `INDEX.md`，并用 `^417\.\s` 正则避免 `4170.` 前缀误命中。
- **两个 skill 同步**：白名单去掉根 `AGENTS.md`（禁止把契约写回去），沉淀流程改为「领域文件追加 → `sync` → `check`」；`doc-and-commit` 提交时把 `INDEX.md` 与领域文件一并精确 `git add`。
- **规范沉淀**：`docs/agents/process.md` 契约 519（AGENTS.md 只做领域路由 + 32KB 预算 + 生成物纪律）。

### 3. 验证

- `node scripts/agents-md.mjs check --selftest`：503 条契约 / 235 个代码引用编号 / **AGENTS.md 14,052 / 32,000 字节**；四类漂移与超体积反例均判红。
- 标题零丢失：`git show HEAD:AGENTS.md` 索引区标题与 `docs/agents/INDEX.md` 逐条比对 → **502 条完全一致**。
- `node scripts/test-policy-guard.mjs` 真校验与 `--selftest` 通过；`node scripts/verify-artifacts.mjs` 通过；`scope:check` 本任务 15 个文件零越界。
- 按契约 417 **未跑全量**（工作区另有其他对话 73 个未提交改动）。**待用户实测**：Kimi Code 新开对话不再出现 32 KB 提示；改移动端界面时模型按路由主动打开 `mobile.md` / `ui.md`。

### 4. 已知未收口

`docs/ai-dev-checklist.md`、`docs/architecture-analysis-optimization.md`、`docs/architecture-refactor-plan.md`、`docs/architecture-review-and-improvement.md`、`docs/architecture-visualization.md` 里仍写着「AGENTS.md 规则索引 / 索引区」。它们是历史分析文档、不是 agent 执行指令，本轮不动。
