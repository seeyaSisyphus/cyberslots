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
