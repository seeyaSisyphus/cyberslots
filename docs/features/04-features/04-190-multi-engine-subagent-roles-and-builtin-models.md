# 4.190 多引擎子代理角色配置与内置角色模型覆盖体系

> Claude 动态下发 · OMP/Codex/OpenCode 内置角色只选模型 · Kimi 统一次级模型 · 会话级独立覆盖与任务卡指标回填

---

## 1. 业务背景与用户诉求

在现代 AI Coding Agent 中，多智能体协同（Subagents / Delegated Tasks）已成为复杂工程研发、代码探索排查与自动化审查的核心工作流。然而，各大主流引擎底层的子代理架构理念与配置机制存在显著分歧：

1. **OMP（Oh My Pi）**：原生内置了 5 个特化 Agent 角色（`scout`、`sonic`、`task`、`reviewer`、`security-reviewer`；2026-09-17 校正：librarian / designer 已被上游移除），各角色具备固定的工具集与提示词，其 CLI 协议原生支持通过配置项 `task.agentModelOverrides`（键值对）直接为指定角色覆写生效模型；
2. **Codex**：内置了 `default`、`explorer`、`worker` 等角色，在多代理机制（multi-agent v2）下支持在配置中根据角色类型声明覆盖模型；（卡面对账补充：Codex 的子代理模型只在 spawn 显式指定时才由引擎自报，角色绑定模型通常不自报 —— 适配层按子线程 `thread/started.agentRole` + 本应用角色模型表收敛兼底值（`modelSource: configured`，卡面 `≈` 与实测区分），并在引擎确自报且与角色配置不一致时记 `model-drift`；引擎自报值恒压过一切推断）；
3. **OpenCode**：内置了 `general`（通用编码）与 `explore`（快速探索）子代理，支持在 `OPENCODE_CONFIG_CONTENT` 配置中按 `agent.<name>.model` 注入特定模型；
4. **Claude Code**：其 CLI 官方内置的探索与计划角色编译在二进制内，**模型无法逐角色配置**（2026-09-22 真机实测 2.1.274：内置 `Explore` 的 AgentDefinition.model 是 `inherit`，但 CLI 内部解析分支把它固定落到 **opus 别名槽位**，与主模型无关；同为内置的 `Plan` 才真跟随主模型）。应用侧因此以**只读台账**如实展示该策略（`src/shared/subagentPresets.ts` 的 `ENGINE_BUILTIN_AGENTS`，设置页「引擎内置代理（模型由引擎决定）」小节），不伪造逐角色编辑入口；别名槽位 → 展示名的映射（`readClaudeAliasModelMap`）经引擎设置目录投影（`engine.settingsCatalog` 的 `modelLabels`）下发手机端：内置代理文案「固定 {alias} 槽位 → {actual}」两端显示同一个真实模型名（少了这份投影，桌面显示 `k3-256k`、手机回落别名 `opus` —— 跨端口径分叉）。唯一可用的引擎侧开关是 `CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP`（让 Explore 改为跟随主模型），本应用把它做成**进程级开关**（`settings.builtinAgentSwitches`，键形如 `claude:Explore`）：只对 spawn 出来的引擎进程注入受控 env（环境变量名一律取自台账，用户值只做选择，防任意 env 注入），**永不改写用户 `~/.claude` 配置**，且用户自己在 settings.json 里配的同名变量（CLI 后读）优先级更高；开关变更走与子代理角色同一套「回合边界换进程」生效路径（未启动会话 spawn 时即生效）。CLI 协议另支持在会话初始化阶段通过控制协议 `initialize.agents` 动态注册自定义子代理（`model`/`prompt`/`tools`/`description`），且**同名注册会顶掉内置定义**（同名 `Explore` 实测可绕开上述 cap，代价是丢 `disallowedTools` 只读护栏与 `omitClaudeMd` 隔离，属引擎未提供的整体覆盖语义）——本应用以**默认关闭的同名接管开关**提供这一能力（`settings.builtinAgentTakeovers`，键形如 `claude:Explore`：启用后把「深度探索」角色的提示词/工具白名单/模型整体顶到原生 `Explore` 槽位，来源近名 slug 不再单独注册——防 Explore/explorer 两套并存让模型随机二选一）。接管代价在设置页逐条明示：只读护栏改由本应用按角色工具白名单重建、引擎的 CLAUDE.md 隔离与 whenToUse 文案不再生效、企业策略与 safe mode 仍可能压过本应用；后者由模型漂移对账自动标出（接管开关因此具备自证能力）；来源角色缺失时开关禁用并点名缺谁，绝不凭空造定义。回归探针：`node scripts/probe-claude-takeover.mjs`（全程本地 mock 端点、零真实消耗；三个用例：内置 cap 对照 / 同名接管生效 / 接管+内置摘除开关），CLI 升级后一条命令可重验。另有两项**诚实化**收口（2026-09-22 追加）：① **模型漂移对账**：适配器在子代理实际模型回报时与本应用为该角色配置的模型对账（别名经 `readClaudeAliasModelMap` 解析、窗口后缀按基名比对；2026-12-04 补：官方裸别名（`sonnet` / `opus` / `haiku` / `fable` 及 `sonnet[1m]`、`opusplan`、`best`）与同家族官方完整模型 ID 视为一致 —— 官方订阅无重定向 env 时不再假阳性；`default` 槽在主会话同处 default 且已观测到解析模型时按同家族严格对账，详见 [04-12-engine-layer.md](04-12-engine-layer.md) 末节），不一致只记一条兼容性审计 `model-drift`（复用设置页「引擎兼容性诊断」卡与小黄点，按指纹聚合计数，**不打断会话**）；卡面另随帧下发 `configured`/`drift`，使任务卡同屏渲染 `⚠ 配置 → 实际`；引擎内置代理与 `inherit` 不参与对账（前者不受本应用管辖，后者本就随会话变化）。② **下发证据档**：`subagents.update` 的 applied×degraded 归约为 `ack`（引擎已回执）/ `assumed`（未回执或被拒），**由主进程 SessionManager 落账（SSOT）并随 `subagent.applyStatus` 一起下发**，桌面与手机端各按其现状渲染「确认生效」或「按已投递处理」—— 两端各推一份必然分叉，故渲染层不再自行推导；**投递不等于生效**，不再让 ack 超时静默冒充成功；
5. **Kimi KAP**：采用统一的次级模型池设计（`secondary_model`），不设细分角色，通过服务配置 PATCH 单点控制全局子代理模型。

### 1.1 初始设计的认知缺陷与用户反馈

在第一阶段实现中，系统为所有引擎提供了通用的「子代理角色增删改查」弹层，要求用户手动输入角色代号（slug）、显示名称、图标、功能描述、系统提示词以及选择工具与模型。

用户在实际配置 OMP 等引擎时提出了直接且深刻的反馈与质疑：
> **「引擎设置里， omp等为何要自己添加角色？ 不是引擎有内置角色吗？ 我只需要给引擎内置角色设置模型不就可以了吗？」**

### 1.2 黄金判据分析与交互重塑

经分析，这属于典型的**功能设计遗漏与心智模型错位收口**：
- **错位根因**：OMP、Codex 与 OpenCode 的内置角色是经过上游深度调优的系统级资产（拥有严密的只读护栏、提示词模板与工具白名单）。迫使用户从零自建角色不仅步骤繁琐，且极其容易因提示词粗糙导致子代理行为劣化；更重要的是，用户最核心的诉求是在保持引擎原生角色分工的前提下，**按需将耗费大的分析角色（如 scout）绑定到轻量快速模型、将代码生成角色（如 task/worker）绑定到高能力模型**；
- **重塑决策**：全应用子代理配置重构为**「内置角色按需选模型 + 自定义角色动态扩展 + 统一次级模型」**的三分流架构：
  - **内置角色引擎（OMP / Codex / OpenCode）**：设置页直出内置角色卡片（只读展示图标、名称、描述与 slug），仅暴露模型选择下拉（「跟随主模型」`inherit` 保持引擎缺省，选定具体模型则精准只覆盖 `model`）；
  - **动态角色引擎（Claude Code）**：保留出厂模板（`CLAUDE_SUBAGENT_PRESETS`）与自定义角色增删改通道，经控制协议动态注入；
  - **统一池引擎（Kimi KAP）**：保留单体次级模型选择卡。

---

## 2. 核心架构与模型合并视图

### 2.1 引擎内置角色台账（`BUILTIN_SUBAGENT_ROLES`）

在 `src/shared/subagentPresets.ts` 中固化各引擎官方内置子代理角色的权威台账：

```typescript
export const BUILTIN_SUBAGENT_ROLES: Partial<Record<EngineId, SubagentRole[]>> = {
  // 2026-09-17 校正：omp 18.x 实际内建 5 个角色（EMBEDDED_AGENT_DEFS）。早先的
  // librarian / designer 已被上游移除，保留只会得到永不生效的死配置。
  omp: [
    { slug: 'scout', displayName: 'Scout', icon: '🔍', description: 'omp 内置快速侦察代理。', prompt: '', model: 'inherit' },
    { slug: 'sonic', displayName: 'Sonic', icon: '⚡', description: 'omp 内置极速代理。', prompt: '', model: 'inherit' },
    { slug: 'task', displayName: 'Task', icon: '🛠', description: 'omp 内置任务执行代理。', prompt: '', model: 'inherit' },
    { slug: 'reviewer', displayName: 'Reviewer', icon: '👁', description: 'omp 内置代码审查代理。', prompt: '', model: 'inherit' },
    { slug: 'security-reviewer', displayName: 'Security Reviewer', icon: '🛡', description: 'omp 内置安全审查代理。', prompt: '', model: 'inherit' },
  ],
  codex: [
    { slug: 'default', displayName: 'Default', icon: '🤖', description: '通用多步骤任务子代理', model: 'inherit' },
    { slug: 'explorer', displayName: 'Explorer', icon: '🔍', description: '只读代码库探索与上下文发现', model: 'inherit' },
    { slug: 'worker', displayName: 'Worker', icon: '🛠️', description: '代码修改与构建执行子代理', model: 'inherit' },
  ],
  opencode: [
    { slug: 'general', displayName: 'General', icon: '🤖', description: '通用子代理，具备代码修改与命令执行能力', model: 'inherit' },
    { slug: 'explore', displayName: 'Explore', icon: '🔍', description: '快速只读探索与代码分析', model: 'inherit' },
  ],
};
```

### 2.2 无损合并视图算法（`mergedSubagentRoles`）

为了兼顾「内置角色始终可见」与「用户只持久化改动项」的原则，前端渲染与主进程投影统一调用纯函数 `mergedSubagentRoles`：

```typescript
export function mergedSubagentRoles(engine: string | undefined, stored: SubagentRole[] | undefined): SubagentRole[] {
  const builtins = engine ? ((BUILTIN_SUBAGENT_ROLES as Record<string, SubagentRole[] | undefined>)[engine] ?? []) : [];
  const bySlug = new Map((stored ?? []).map((r) => [r.slug, r]));
  const out: SubagentRole[] = builtins.map((b) => ({ ...b, model: bySlug.get(b.slug)?.model ?? b.model }));
  // 追加用户在内置角色之外额外新建的高级自定义角色
  for (const role of stored ?? []) if (!builtins.some((b) => b.slug === role.slug)) out.push(role);
  return out;
}

/** 逐引擎比对两张角色表，返回**内容真的变了**的引擎（待生效入队只针对它们）。 */
export function changedSubagentRoleEngines(before, after): EngineId[] { /* JSON 逐引擎等值比对，见源码 */ }
```

- **保证内置角色不可删除**：内置角色的名称、图标与功能定位始终与官方版本保持绝对同步；
- **配置轻量化存储**：用户只在 `settings.subagentRoles[engine]` 中写入发生变更的角色（`{ slug: 'scout', model: '...' }`）；
- **回退安全**：当用户在下拉框选回「引擎默认（`inherit`）」时，无需冗余配置，随时无缝回归引擎原生模型；

- **「不覆盖」的真实语义（2026-09-17 补齐）**：内置角色留空**不等于**「跟随当前主模型」——`BUILTIN_ROLE_INHERIT_PATTERN`（同文件）是唯一真源：omp 的 `scout`/`sonic` 走 `@smol`、`reviewer` 走 `@slow`（经 `settings.modelRoles` 展开，未配置时回落 `modelRoles.default`，即**该会话进程启动时**的主模型），`task`（`@task`）与 `security-reviewer`（无 frontmatter）才跟随当前主模型 —— 双端 inherit 文案必须消费该真源，严禁笼统写「跟随主模型」造成认知倒错；

---

## 3. 各引擎协议适配与配置投影

配置投影逻辑位于主进程 `src/main/engine/SessionManager.ts` 与各引擎适配器中，严格遵循非侵入与最小覆盖原则：

```
                              ┌── OMP ───────> task.agentModelOverrides = { scout: '...' }
                              ├── Codex ─────> [agents.<role>] model = '...' (原名 slug)
settings.subagentRoles ───────┼── OpenCode ──> OPENCODE_CONFIG_CONTENT: { agent: { general: { model } } }
                              ├── Claude ────> control_request: initialize.agents (动态注册)
                              └── Kimi ──────> kap-server PATCH /api/v1/profile: secondary_model
```

### 3.1 OMP（Oh My Pi）配置覆盖
- 读取 `mergedSubagentRoles('omp', ...)` 中所有非 `inherit` 的角色；
- 组装为字典：
  ```json
  {
    "task": {
      "agentModelOverrides": {
        "scout": "anthropic/claude-haiku-4-5",
        "reviewer": "anthropic/claude-sonnet-4-5"
      }
    }
  }
  ```
- 写入会话运行时的 `--config` 覆盖层文件，**进程启动时**生效（2026-09-17 收口：改配置后由 SessionManager 在该引擎空闲时挂起进程实现落地，严禁在此路径上打断在途回合；真机实测 overlay 优先级 = `--config` > `~/.omp/agent/config.yml` > agent frontmatter > 会话当前模型）。
- **运行时实际解析模型提取（2026-09-13 补齐，详见 §4.203）**：除了配置下发覆盖，OMP 适配器现从 ACP `tool_call_update.rawOutput.details.progress[].resolvedModel` 提取运行时真实解析的模型，单发与批量并行槽位双级回填任务卡 `subagent.model`，实现配置覆盖与回退态的真实可视。

### 3.2 Codex 角色映射
- 区分内置角色与自定义角色：
  - **内置角色**：保持原生 slug（如 `explorer`），直接覆写目标角色的 `model` 字段；
  - **自定义角色**：自动追加 `cs-` 前缀命名空间（如 `cs-myrole`），写入完整 role 配置；
- 输出 TOML 覆盖文件并随 `-c` 命令行注入；
- **角色文件语义（2026-09-17 真机实测确立）**：`agents.<slug>.config_file` **只覆盖文件里写了的字段** —— 只写 `name`/`description`/`model` 即可换模型且不清空该角色原有指令（内置 explorer 本身没有独立 developer_instructions）；`description` 是**必填**字段（只有 `name` 的文件会被 `Ignoring malformed agent role definition` 整体丢弃 → 覆盖静默失效，故生成侧对空描述做兜底）；`developer_instructions` 是「写了才注入」，自定义角色必须携带。

### 3.3 OpenCode 保护性注入
- OpenCode 通过 `OPENCODE_CONFIG_CONTENT` 环境变量注入配置；
- 对内置角色（`general` / `explore`），**严格只注入 `{ model: role.model }` 节点**，绝不注入空的 `prompt`、`description` 或 `tools`，确保引擎原生的系统角色定义不被破坏；
- 对自定义角色，写入完整的 `{ description, mode: 'subagent', prompt, tools, model }`。

### 3.4 Claude Code 动态下发与报告提取
- **控制协议初始化**：`ClaudeAdapter` 在子进程准备就绪后，发送控制请求：
  ```json
  {
    "type": "control_request",
    "request_id": "agents-init",
    "request": {
      "subtype": "initialize",
      "agents": {
        "explorer": {
          "description": "只读探索子代理",
          "prompt": "你专注于代码库探索...",
          "tools": ["Read", "Grep", "Glob"],
          "model": "claude-haiku-4-5"
        }
      }
    }
  }
  ```
- **结构化指标回填**：Claude CLI 在 Task 工具执行完成后，会在上游消息中下发结构化 `tool_use_result` 对象：
  ```json
  {
    "status": "completed",
    "agentType": "explorer",
    "resolvedModel": "claude-haiku-4-5",
    "totalTokens": 3367,
    "totalDurationMs": 1589,
    "totalToolUseCount": 0
  }
  ```
  适配器自动提取 `resolvedModel` 与性能指标，回填至 `ToolCallContent.subagent` 中，使得前端任务卡即时展示真实执行模型与三维消耗。

---

## 4. 前端交互界面实现

### 4.1 设置页分流呈现（`SettingsSubagents.tsx`）

- **`BuiltinSubagentModelsCard`（内置角色卡片）**：
  - 针对 OMP、Codex、OpenCode 渲染；
  - 顶部显示温和提示文案（`builtinSubagentHint`：「以下角色由引擎内置提供，这里只设置模型；选择『跟随主模型』即不覆盖引擎默认」）；
  - 每行展示 18px 角色图标、粗体角色名、代码字体 slug 与详细功能描述；
  - 右侧仅提供模型下拉选择框（`ModelSelect`），支持快速搜索模型，首项为固定的「跟随主模型（`inherit`）」；
  - 消除冗余的「添加角色」、「编辑」与「删除」按钮，实现零摩擦配置。
- **`SubagentRolesCard`（自定义角色卡片）**：
  - 针对 Claude Code 渲染，支持预设模板恢复（`restoreClaudeSubagentPresets`）与全属性编辑；移动端设置页（`SettingsPage.tsx` 的 `SubagentRolesSection`）同步补齐空态恢复：当 Claude 尚未配置任何角色时，展示提示 `subagentEmpty`（「尚未配置自定义角色。恢复出厂模板后，可分别选择各角色使用的模型。」）并渲染「恢复默认模板」按钮，调用 `restoreClaudeSubagentPresets` 一键写回出厂模板并持久化，消除移动端初始化盲区；
- **`KimiSubagentCard`（次级模型卡片）**：
  - 针对 Kimi KAP 渲染全局单一模型选择器。

### 4.2 输入框子代理模型快速选择（`Composer.tsx`）

- 遵循 §301「下拉浮层二级导航头规范」，顶部配备带有整行大热区与返回箭头的 `‹ 子代理模型` Header Bar；
- 角色列表通过 `mergedSubagentRoles` 完整列出内置角色与自定义角色；
- 支持**会话级单点覆盖**：用户在当前对话内修改子代理模型，仅保存在当前会话的 `meta.subagentOverrides[engine][slug]` 中，不污染全局全局默认配置。

---

## 5. 研发与架构契约（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀强制契约：

> **引擎内置子代理角色模型覆盖与自定义角色分流契约（强制）**：
> 对具备固有内置角色的引擎（omp: scout/sonic/task/reviewer/security-reviewer 5 角色（librarian/designer 已被上游移除）；codex: default/explorer/worker 3 角色；opencode: general/explore 2 角色），设置页与选择器统一通过 `mergedSubagentRoles` 直出内置角色列表，以只读卡片形式仅提供模型覆盖选择（「跟随主模型」不写覆盖保持引擎默认），严禁迫使用户重复手工新建内置角色；投影层（SessionManager）对内置角色严格保持原名 slug，且 opencode 等引擎仅注入 `{ model }` 覆盖项，严禁覆写引擎原生 prompt/description/mode/tools 造成内置行为断层；仅对 CLI 原生角色无法按角色绑定模型的引擎（Claude Code）开放完整自定义角色创建，并经 `initialize.agents` 动态下发。

---

## 6. 自动化测试与实测验证

### 6.1 单元测试矩阵
- `src/shared/subagentPresets.test.ts`：
  - 内置角色合并逻辑验证（缺省为 inherit、用户存储覆盖生效、非内置自定义角色追加）；
  - OMP 5 个内置角色全覆盖断言（2026-09-17 校正，随上游移除 librarian/designer）；
- `src/shared/subagentPresets.merge.test.ts`：逐引擎增量合并（空数组 = 清空该引擎、缺键 = 保留）、`changedSubagentRoleEngines` 只报真变了的引擎；
- `src/main/engine/SessionManager.subagentApply.test.ts`：空闲即挂起 / 忙则排队 / 后台子代理在跑不挂起、kimi host 级配置 `requestSubagentApply` 触发空闲换代重启、`refreshSubagentRoles(changed)` 只挂起变化引擎、会话关闭摘除 pending；
- `src/main/engine/SessionManager.subagentSlug.test.ts`：内置角色会话级准入（含首次覆盖）、非法模型值（claude `default` 槽位）拒绝且不写脏 meta、codex spawn 参数投影；
- `mobile/src/components/SessionToolbar.subagents.test.tsx` / `mobile/src/pages/SettingsPage.engineDefaults.test.tsx`：移动端双入口真 DOM 渲染（inherit 别名点名、全局作用域只读、角色候选过滤、改一条不删其余）；
  - 存储非法/空数据时的鲁棒性回退；
- `src/main/engine/claude/ClaudeAdapter.subagents.test.ts`：
  - `initialize.agents` 控制请求组装与发送测试；
  - 顶层 `tool_use_result` 结构化报告写入任务卡 `subagent.model`、`agentType` 与 `stats` 测试；
  - 全局环境变量覆盖警告与门控测试；
- `src/main/config/settings.test.ts`：
  - 角色表消毒与验证测试（放宽内置角色空 prompt，收敛 claude 必填 prompt）；
- `src/renderer/src/store/chatStore.subagent.test.ts`：
  - 会话级子代理覆盖状态更新与持久化。

### 6.2 真实 CLI 与端到端验证
1. **Claude Code 真实 E2E 验证**：
   - 通过本地代理路由测试，主线程使用 `claude-haiku-4-5`；
   - 动态注册自定义角色 `explorer`（指定 `claude-haiku-4-5`）；
   - 主线程触发 `Task` 工具调用派发 `subagent_type="explorer"`；
   - 收到 `control_response`（`subtype: "success"`）与 `agents` 列表（包含 `explorer`）；
   - 收到结构化 `tool_use_result`，实测耗时 1589ms，Token 消耗 3367，任务状态正常收敛为 `completed`；
2. **OpenCode 原生配置探针验证**：
   - 启动 `opencode serve`，探测 `OPENCODE_CONFIG_CONTENT`；
   - 确认内置角色 `general` 成功只覆盖 `{ model: "anthropic/claude-haiku-4-5" }`，其余选项未受干扰；
3. **静态类型与代码门禁**：
   - `npm run typecheck:web` 100% 零错误通过；
   - `npx tsc -p tsconfig.node.json` 零错误通过；
   - 全量 8 个关键测试文件 121 项单测 100% 通过。
4. **五引擎真机探针（2026-09-17 收口）**：
   - `scripts/probe-omp-agent-model-override.mjs`：真机派发 scout 子代理，基线 `resolvedModel` 取自 config.yml、带 overlay 后变为 overlay 指定值（事件流 `progress[].resolvedModel` 与子会话 `model_change` 双证）→ `task.agentModelOverrides` 生效；
   - `scripts/probe-codex-agent-role.mjs`：启动期校验矩阵（非法 TOML / 缺 description → `Ignoring malformed agent role definition`；缺 `developer_instructions` → 静默通过）+ 真实 spawn explorer（父线程模型 ≠ 子线程模型 → 文件里的 `model` 生效；无 instructions 变体的子代理上下文与内置基线逐条一致 → 无指令被清空）；
   - `scripts/probe-kimi-secondary-model.mjs`：真实 kimi web（隔离 home）验证统一子代理模型经 `POST /api/v1/config` 落 server 并可回读，`stop() → ensure()` 换代后为新值（证伪「只换内存 key」）；
   - `scripts/probe-claude-agents-init.mjs` / `scripts/probe-opencode-agents-config.mjs`：Claude `initialize.agents` wire 与 OpenCode `OPENCODE_CONFIG_CONTENT` 注入的真 CLI / 真 serve 验证。

---

---

## 7. 2026-09-17 收口：会话级覆盖双端落地与「生效链路」闭环

本轮把「角色模型可配」从**桌面设置页单入口**补齐为**双端三入口**，并把「改完什么时候生效」这条链路一次性收口 —— 起因是用户反馈「切了主模型，子代理还跑旧模型」，排查后发现既有实现存在三类**功能设计遗漏**：入口只规划了桌面、生效时机没有权威编排、跨端写入缺少增量语义。

### 7.1 入口补齐（双端三入口）
- 移动端设置页「子代理角色」卡（`mobile/src/pages/SettingsPage.tsx`）：内置 ⊕ 已存合并直出，只改模型；
- 移动端会话抽屉「子代理模型」视图（`mobile/src/components/SessionToolbar.tsx`）：per-role 引擎可改（写 `meta.subagentOverrides`），`global` 作用域（opencode/kimi）只读并给出「去引擎设置修改」出口；
- 桌面 Composer / 设置页保持原入口并同口径收口；移动端经 `#settings?engine=<id>` 深链直达对应引擎页。

### 7.2 生效链路（改完何时生效）
- `SessionManager` 统一编排：`markSubagentApplyPending(engine[, sessionId])` → 空闲即挂起（codex/omp，下次发送懒唤醒原生续接）/ 全引擎空闲才换代重启（opencode/kimi 共享 server）；**忙时绝不挂起**（`canSuspendAdapter` 覆盖 running/awaiting/派发在途/goal/`bgAlive`/`bgPending`/race/sidechat）；
- 收口补强：后台账本归零（`background.status` alive/pending 双零）与会话关闭（`close()`）都会重新收敛待生效集合，杜绝「等 N 个对话执行结束自动生效」长期悬挂与 pending 计数虚高；
- kimi 统一子代理模型是 **host 级**配置：设置写入路径（桌面 `IPC.settingsSet` + 手机 `settings.update`）在值真变时显式 `requestSubagentApply('kimi')` —— host 内指纹自动换代已移除（那会打断在途回合），少这一步改设置永不生效（真机探针实证）；
- 生效进度经 `IPC.subagentApplyStatus` 推送渲染层（设置页 `SettingEffectToast` 提示「N 个对话执行结束后自动生效」），claude 为 `hotApply`（`initialize.agents` 回合边界下发）不入队。

### 7.3 跨端增量写与准入
- `mergeSubagentRolesPatch`（`@shared/subagentPresets`）是逐引擎增量语义的唯一真源：缺键 = 保留、`[] `= 清空该引擎（回落内置）；合并在 `sanitize` **之前**执行（sanitize 会丢空数组键，之后无法区分「清空」与「未提供」）；
- 手机 RPC 层**不再**预合并一次（预合并把清空表达成删键，再进 `SettingsStore.set` 的第二遍合并会被当成「未提供」→ 被删引擎复活）；桌面 `SettingsSubagents` 与手机设置页都改为只提交被改引擎，杜绝跨端并发各自回写整表互相回滚；
- 模型值准入统一走 `isValidSubagentModel`：claude 的 `default` 只是主模型选择器槽位，写进 AgentDefinition 会被引擎拒绝，桌面/移动端选项与 `setSubagentModel` 入口双双拦截；
- 移动端角色卡以**已存表**为基准改模型（命中只换 model、未命中才追加），只有内置 slug 允许在 `inherit` 时折回真覆盖 —— 修掉「改一条、其余 inherit 自定义角色连同 prompt/tools 被整表覆盖删除」的数据丢失缺陷。

### 7.4 准入与下发面同源（2026-09-17 补记：三处「按已存表读、按合并表显示」的分叉）

`mergedSubagentRoles` 是**显示**态真源（内置 ⊕ 已存），而准入与下发原先只读**已存表**（`settings.subagentRoles[engine]`，缺省空数组）—— 两处判据分叉，产生三个同族缺陷：

- **`setSubagentModel` 准入（`src/main/engine/SessionManager.ts`）** —— 原只比对已存表，而 UI 列出的行来自合并表：用户从未在设置页存过任何角色时，**首次给内置角色选模型必然抛「子代理角色不存在」**（入口可见却永远拒绝）。现改按 `mergedSubagentRoles` 判定；真不存在的 slug 仍拒绝（不写脏 `meta.subagentOverrides`）；
- **`resolveSubagentDefs` 下发面** —— 原同样只遍历已存表，导致内置角色的**会话级覆盖永远到不了引擎**（面板可点、defs 里查无此角色）。现按合并表遍历，但**只下发「确有增量」的角色**（内置角色在 `model === 'inherit'` 且 `prompt` 为空时剔除）：未改动的内置角色本就该维持引擎原生定义，无条件纳入会凭空产生非空 defs 指纹 —— codex/claude 的 `subagents.update` 会把「零配置」误报成「有改动待生效」，codex 还会拿空 description/prompt 写壳覆盖原生角色；
- **`codexSubagentOverrideArgs(meta)`** —— 原签名不带 `meta`、只读全局表，于是**会话级覆盖对 codex 完全失效**（spawn 参数永远不含它）；且无条件写 `developer_instructions`（空串会把 codex 原生角色指令抹掉）。现改为消费 `resolveSubagentDefs(meta)`（内置 ⊕ 已存 ⊕ 会话覆盖）并「写了才注入」，与 §3.2 的「只覆盖写了的字段」语义一致。

另：移动端会话抽屉对 `unified` 作用域（kimi 统一子代理模型）渲染**只读一行真值**（`runtime.subagents.unified`，`appliesOnSuspend: false` —— 其生效靠共享 server 换代而非会话挂起），引导去设置页修改，不提供对话内可编辑假象。

### 7.5 验证
- §7.1–7.3 收口时：`npm run typecheck`（node + web + `hooks-guard` + `check-reuse`）全绿；`npm run build:mobile` 通过；`npx vitest run` 372 文件 / 3109 项全绿；
- §7.4 补记复核（2026-09-27）：三条分叉各自的回归锚点先复现后修复 —— `SessionManager.subagentSlug.test.ts` 在修复前实测报 `子代理角色不存在：scout`（首次覆盖内置角色被拒），修复后转绿；`codex spawn 参数：子代理覆盖投影` 断言「会话级覆盖必须落进 `-c agents.<slug>.config_file`」且「未改动的内置角色不得注入」；`subagentPresets.merge.test.ts` 锁定逐引擎增量语义。本轮全量 `npx vitest run` = 370 文件 / 3070 项全绿（与收口时的 372 / 3109 有差，系其间其他改动增删用例所致，非本节回归）；
- 真机探针见 §6.2 第 4 条（omp 覆盖生效 / codex 角色文件语义 / kimi 换代落地 / claude 与 opencode 注入链路）。
---

## 8. 生效链路收口（2026-09-17 第二轮：清空语义 / 挂起时序安全 / 外部实例诚实降级）

> 本节记录第二轮评审收口：修掉「改回跟随主模型却不生效」「挂起时序把在途进程打断」「外部实例谎报已生效」三类缺陷。判据：**功能设计遗漏补齐**（原设计只规划了「改配置 → 挂起」，漏了清空语义、启动窗口与不可写实例的诚实反馈）。

### 8.1 provider 唯一真源与「显式清空」（改得回去，才算改得动）

- **真源唯一**：`OpencodeServerHost.setSubagentConfigProvider()` / `KapServerHost.setSecondaryModelProvider()` 注册后即**唯一真源**，适配器构建期传入的快照（`OpencodeAdapter` 的 `opts.subagentConfig`）一律不参战 —— 否则「打开设置那一刻」的旧值会盖掉后续更新；
- **空值 = 真清除**（关键回归点）：`ensure()` 对 provider 返回值**无条件赋值**（`this.subagentConfig = next` / `this.secondaryModel = next`）。旧写法 `if (next) …` 会让清空变成「不覆盖」，下次 spawn 仍注入已删除的角色配置（表现为重启了却没生效）；
- **opencode**：空配置时 spawn env 不再带 `agents`（回归由真机探针锁定：注入 → 换代 → 清空后 `GET /config` 里该 agent 条目必须消失）；允许 feature-scoped `experimental`（todo 开关）——B 案：首启不带本端 `experimental` → 读回 `/api/config` 的 effective → 用户显式 `todo:false` 尊重、`todo:true` 不重复注入、未设置才在保留其它 `experimental` 键的前提下合并 `todo:true` 并至多重启一次；父环境 `OPENCODE_CONFIG_CONTENT` 逐键合并保留。
- **kimi**：spawn env 显式写 `KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL = 有配置 ? '1' : '0'`。
  > **2026-10-04 更正（原表述已证伪，见 §11）**：本行原写「**只有这个 env 开关能压过残留配置**，让子代理真正回到「继承主模型」」—— 实测该 env 在已装 CLI 全包里**出现 0 次**，是**空操作**；真实 env 名为 `KIMI_SECONDARY_MODEL` / `KIMI_SECONDARY_EFFORT`，且它们只是**注入**模型、并无清除池子的能力。KAP 的 `POST /api/v1/config` 是 merge 语义、**没有任何删除通道**（穷举 `{}` / `null` / 空表等 8 种 payload 均无法清除 `[secondary_model]`），故「跟随引擎默认」在本 CLI 版本上**无法经引擎 API 达成**。现改为**如实上报**（`degradedReason: 'residual'`）并指引用户手改 `config.toml`，不再宣称 env 压得过。env 本身保留（有配置时为 1，语义无害）。

### 8.2 挂起时序安全（谁算忙、什么时候算干净）

- **启动窗口算忙**：判据收敛为单一真源 `engineBusySessions(engine)`（`engineFullyIdle` 与 UI 报数同源）。kimi 在 `buildAdapter` 里先 `ensure()` KAP server 才返回 adapter，此刻若判「空闲」就会把正在握手的 server 停掉 → 启动失败并**永久降级到 ACP**（还会污染兼容审计）；现在 `starting`（或 `status==='starting'`）一律计入阻塞；
- **`closed` 不算忙**：引擎进程已退出（`closed`）的会话不挡换代（`stop()` 对已停 host 是幂等空操作），并从待生效集合摘除 —— 否则 pending 会永久挂着不收敛；
- **不可挂起会话不入队**：赛马角色 / sidechat 分支恒不可挂起（`canSuspendAdapter` 明拒），把它们收进待生效集只会让计数永不归零；它们的进程随自身生命周期自然读新配置；
- **挂起后串行等死透**：`suspendAdapter` 把 dispose promise 登记在案（identity 比对自删），下一次 spawn 前 `awaitAdapterDisposal()` 串行等待（10s 超时兜底）—— 「改设置即刻挂起」把「改完立刻发消息」变成常见时序，不等就会撞旧进程残留的状态文件锁（codex sqlite state）。

### 8.3 外部实例诚实降级（绝不谎报已生效）

- kimi 复用**用户自跑的** `kimi web` 实例时，进程不归应用杀、`patchSecondaryModel` 直接跳过 —— 配置根本写不进去；
- 判定为**实时判据**（`subagentApplyDegradedFor`：确配了模型 ∧ 当前是外部实例），不做缓存：`KapServerHost.onServerOwnershipChange()` 在「自有进程起好」「adopt 外部实例」时回调 `SessionManager` 重新推送，覆盖「先改设置、之后才开会话触发 adopt」与「外部实例退出、自有 server 接管」两个时序；
- 渲染层收到 `degraded: true` 时**不弹「已生效」**，改在 kimi 卡显示「外部实例接管中，未应用」；窗口重开由 `pushSubagentApplyStatus()` 回放当前状态（含 degraded 现算）。

### 8.4 验证（实测）

- `npm run typecheck`（node + web + `hooks-guard` + `check-reuse`）全绿；`npm test` **379 文件 / 3158 用例**全绿；
- **真机探针**：`scripts/probe-opencode-agent-config.mjs`（打包真实 `OpencodeServerHost` + 起真实 `opencode serve` + 真实 HTTP 读回 `GET /config`）三断言全过：注入的 agent 条目进引擎 / 清空后换代 / 换代后旧条目消失；用旧实现（`if (next)`）跑同一探针第三条**必红**（真机证伪）。kimi 侧探针验证 `stop()→ensure()` 换代后 `POST /api/v1/config` 落新值、进程确为新生；
- **单元与证伪**：`SessionManager.subagentApplyEvents.test.ts`（走真实 `onEngineEvent` 接线，非手调私有 flush）、`OpencodeServerHost.test.ts` / `KapServerHost.test.ts`（桩外部世界测真身）、`SettingsSubagents.scope.test.tsx`（实渲染 chip 与状态行）；把修复点逐个改坏（provider 赋值 / kimi 开关 / 赛马过滤 / 后台 drain 补挂起 / 启动窗口算忙 / 归属回调 / degrade 判据）→ 对应用例**各自变红**后还原。

---

## 9. 2026-09-28 收口：桌面端 Kimi 统一子代理模型受控下拉候选项保真对齐（消除目录延迟时受控 select 静默回退「引擎默认」）

### 9.1 现象与根因
用户在桌面端 Kimi 引擎设置中配置统一子代理模型（`KimiSubagentCard`）后反馈：**「怎么kimi引擎设置里我选择子代理模型点了后没反应，还是引擎默认呢」**。

经全面链路排查（配置解析、主进程落盘、IPC 通信、KAP 进程配置、渲染层选项比对），确认这属于典型的**双端功能设计遗漏与受控下拉保真对齐收口**：
1. **受控 select 缺失已存值兜底选项**：在 `src/renderer/src/components/SettingsSubagents.tsx` 的 `KimiSubagentCard` 中，模型选择下拉框直接由 `<option value="inherit">{t('subagentFollowMain')}</option>` 与 `{kimiModels.map((m) => <option key={m.alias} value={m.alias}>{m.alias}</option>)}` 组装；
2. **DOM 渲染静默回退特性**：在前端受控组件 `<select value={cfg.model}>` 中，若当前 `cfg.model`（如用户先前配置的 `k3-256k` 或外部已生效的模型）未在下属的 `<option>` 集合中找到匹配项，浏览器原生 DOM 规则会静默回退到第一项 `<option>` 进行折叠渲染（即显示第一项文本「引擎默认」）；
3. **双端设计不对称缺陷**：移动端 `mobile/src/pages/SettingsPage.tsx` 的 `KimiSubagentSection` 早期已充分考虑了目录异步加载延迟与失配场景，显式规划了 `options = [{ value: 'inherit', label: ... }, ...(model !== 'inherit' && !models.some((m) => m.value === model) ? [{ value: model, label: model }] : []), ...]` 保护逻辑；而桌面端 `SettingsSubagents.tsx` 在实现时遗漏了此兜底项。当用户打开设置页、引擎配置快照（`kimiModels`）尚未完成拉取或网络延迟时，即使磁盘配置中已经正确保存了具体模型，界面仍会被强行画成「引擎默认」，误导用户以为选择操作未生效或被还原；
4. **生效机制的认知说明**：Kimi KAP 统一子代理模型是 host 共享 server 级配置（非逐会话热下发），桌面点选后主进程立刻将 `settings.json` 落盘并触发 `shared engine restarted for subagent config` 将旧 server 停机；真实的 `POST /api/v1/config` 则在用户下一次发起该引擎对话（`ensure()` 懒唤醒）时随环境开关同步注入生效。空闲态改设置时在途会话数为 0，故不展示排队进度提示条，属于正常的懒生效生命周期。

### 9.2 落地改动
1. **桌面端补齐动态兜底选项（`src/renderer/src/components/SettingsSubagents.tsx`）**：
   在 `KimiSubagentCard` 的 `<select>` 候选项中注入保真选项：
   ```tsx
   {cfg.model !== 'inherit' && !kimiModels.some((m) => m.alias === cfg.model) && (
     <option value={cfg.model}>{cfg.model}</option>
   )}
   ```
   即使 `kimiModels` 为空或当前配置的模型暂未被目录包含，受控 `<select>` 也始终能精准命中已存值，界面恒定如实反映真实配置，杜绝静默回退假象；当目录加载就绪且包含该别名时，兜底项自动让位，保持选项列表纯净不重复。
2. **研发规范沉淀（`AGENTS.md` 契约 27）**：
   在契约 27 补充固化「**子代理模型受控下拉候选项保真（强制）**」规则：桌面与移动端子代理模型受控下拉组件必须保证已存配置值恒在候选项集合内，严禁因目录未就绪或未匹配导致受控 select 静默回退显示第一项。

### 9.3 验证结果
1. **自动化单元测试（`src/renderer/src/components/SettingsSubagents.scope.test.tsx`）**：
   - 增补「kimi 卡：已存模型恒在候选项里，目录为空也不画出『引擎默认』（显示≠实际回归）」单测，模拟 `kimiModels: []` 时受控 select 的值与展示文本必须严格保持为已存模型 `m3`，目录就绪后不重复；
   - 增补「kimi 卡：follow（inherit）时不额外补项，候选项就是引擎默认 + 目录」边界测试。
2. **契约 203 可失败性反例自检（Mutation Testing）**：
   - 故意移除 `SettingsSubagents.tsx` 中的已存模型动态补项代码并重跑测试，单测精准报错转红：`AssertionError: expected 'inherit' to be 'm3'`；
   - 恢复修复代码后测试立即 100% 绿灯重现（12/12 passed），证明测试具有真实判别力，绝非形式空跑。
3. **全量回归验证**：
   - `npm run typecheck:web` 零错误通过（`hooks-guard` 609 文件 OK、`check-reuse` 1135 文件 OK、`ui-guard` 62 处 OK）；
   - `npm run typecheck:node` 零错误通过；
   - 渲染层全量测试（`npx vitest run src/renderer`）**132 个测试套件、872 项测试 100% 绿灯全量通过**；
   - 子代理与配置相关测试（`settings.test.ts`、`SessionManager.subagentApply*.test.ts`）全部通过。

---

## 10. 2026-10-01 收口：桌面端子代理角色卡片交互与视觉升级（移除纯文字「编辑」、整卡可点直达编辑、X 按钮悬浮淡入）

### 10.1 现象与用户反馈
用户附桌面端设置页截图（Claude Code 引擎配置中的「子代理角色」列表）反馈：
> **「配置子代里那里不用写着文字的“编辑”吧， 太没设计了」**
> **「X按钮也不需要一直显示， 悬浮再出现就够了」**

经排查与走查，确认为**功能设计遗漏与视觉交互规范收口**：
1. **纯文字按钮割裂感强**：在角色卡片右侧，直接渲染小字文本按钮 `{t('subagentRoleEdit')}`（“编辑”），与邻近的 `×` 图标按钮视觉语言割裂，缺乏卡片级交互规范；
2. **缺乏整卡交互心智**：用户无法直接点击角色卡片主体展开编辑，只能精确寻找并点击右侧狭小的“编辑”两字；
3. **破坏性删除按钮常驻造成视觉噪音**：每个角色后方常驻显示灰色 `×` 删除图标，整列一字排开，界面凌乱并给用户带来不必要的心理压迫感。

### 10.2 落地改动
1. **移除生硬的纯文字「编辑」按钮，统一升级为微型 Pencil 图标按钮（`src/renderer/src/components/SettingsSubagents.tsx`）**：
   - 彻底废除裸文字 `<button>{t('subagentRoleEdit')}</button>`；
   - 替换为统一规格的定宽定高图标按钮 `<Pencil size={13} />`，配备 `<Tip content={t('subagentRoleEdit')}>` 悬浮提示与 `aria-label={t('subagentRoleEdit')}`；
2. **整卡支持点击直达编辑弹窗**：
   - 卡片外层容器挂载 `cursor-pointer` 与 `hover:border-line hover:bg-bg-hover/60`，点击卡片主体任意区域直接打开 `SubagentRoleEditor` 编辑弹窗，交互更符合现代桌面卡片规范；
   - 右侧动作按钮区（Pencil 与 X）挂载 `e.stopPropagation()`，点击删除或触发二段确认时不会误开卡片编辑弹窗；
3. **删除（X）按钮常态隐形、悬浮时平滑淡入（零抖动）**：
   - 常态下 X 按钮保持 `h-6 w-6` 占位，挂载 `opacity-0 pointer-events-none transition-opacity`；
   - 鼠标悬浮到角色卡片（`group-hover`）或获得焦点（`focus-visible`）时平滑淡入（`group-hover:opacity-100 group-hover:pointer-events-auto`），完全消除元素显隐引发的横向位移抖动（Zero Jitter）；
   - 点击 X 按钮进入二段确认删除态（`confirmDelete === r.slug`）时，红色确认按钮常驻完全可见；鼠标移出卡片（`onMouseLeave`）自动复位收起，避免卡在确认态。

### 10.3 研发规范沉淀（`AGENTS.md` 契约 29）
在契约 29 补充固化「**自定义子代理角色卡片交互与操作按钮规范（强制）**」。

### 10.4 验证结果
1. **自动化单元测试（`src/renderer/src/components/SettingsSubagents.test.tsx`）**：
   - 验证角色卡操作区不再渲染裸文字「编辑」按钮，而是提供 Pencil 图标按钮与 `aria-label`；
   - 验证点击整张卡片主体可直接展开编辑弹窗并正确回填 draft 数据；
   - 验证点击 Pencil 按钮同样可打开编辑弹窗；
   - 验证常态下 X 按钮包含 `opacity-0` 与 `group-hover:opacity-100`，点击触发二段确认不误开弹窗，鼠标移开自动复位；
   - 验证点击「确认删除」成功派发 `saveSettings` 删除该角色。
2. **可失败性反例自检（Mutation Testing，契约 203）**：
   - 变异验证：临时将整卡点击移除或改坏，测试精准失败转红；还原后 5/5 PASS。
3. **全量回归验证**：
   - `npm test -- src/renderer/src/components/SettingsSubagents`（17/17 PASS）；
   - `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误全通过；
   - `npm run scope:check` 通过。

## 11. 2026-10-04 收口：kimi 统一子代理模型全链路根治（别名准入单一真源 · wire 形态对齐引擎 merge 语义 · 删不掉的残留如实上报）

### 11.1 现象与根因（判据：功能设计遗漏）

用户附手机端截图报障：**设置 › 引擎 › Kimi Code › 统一子代理模型** 选完值后弹「**设置保存失败**」。主进程日志坐实症状：`{"msg":"rpc error","data":{"method":"settings.update","code":-32602}}`。

根因是**同一份数据存在两套语法**：

1. **候选项侧**（`mobile/src/pages/SettingsPage.tsx` 的 `KimiSubagentSection`）把引擎目录 `engine.settingsCatalog` 的别名**原样铺出**。用户机器上 `~/.kimi-code/config.toml` 的真实别名含 `wb/deepseek-flash`、`wb/g:deepseek-flash`、`GLM 5.3`、`Kimi K3`（**含斜杠与空格**）；
2. **写入准入侧**（`src/main/config/settings.ts` 的 `sanitizeKimiSubagentModel`）另**手写了一份正则** `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`，不收空格与斜杠 → 判非法 → 返回 `undefined` → `sanitizeRemotePublicPatch` 返回 `null` → `throw new RemoteError(-32602, 'invalid_params')` → 手机端「设置保存失败」。

**这是功能设计遗漏**：准入面只规划了「引擎给什么就显示什么」，漏了「**候选项必须与写入准入同源**」。kimi 的值是 `config.toml` 里 `[models.<alias>]` 的**用户自定义别名**，不是引擎模型 id —— 空格与斜杠本就合法；它只作为 JSON 键与 TOML 键下行（TOML 侧由引擎自己给非 bare key 加引号），**不进 shell、不进 env**，故只需排除**真会出事**的形态：控制字符（换行/制表/NUL）与空串/纯空白。

### 11.2 落地改动

1. **别名准入单一真源（`src/shared/subagentCapabilities.ts`）**：新增 `KIMI_SUBAGENT_ALIAS_RE = /^[^\u0000-\u001F\u007F][^\u0000-\u001F\u007F]{0,127}$/`，`isValidSubagentModel('kimi', model)` 委派它（kimi 判**别名语法**，与逐角色引擎的模型 id 语法是两套，**严禁合并成一条正则**）；`sanitizeKimiSubagentModel` 改为委派同一谓词。
2. **桌面端同源收口**：`Composer.tsx` 的 kimi 子代理下拉原先同样直接铺出目录别名，改为过 `isValidSubagentModel('kimi', …)`。桌面 `SettingsSubagents.tsx` 的 `KimiSubagentCard` 下拉**无需过滤** —— 其候选项就是目录别名本身，准入谓词修好后已全部放行（该处本轮只改了降级文案分流，见第 5 条）。
3. **`force` 恒显式下发（`SessionManager.kimiSecondaryModelConfig`）**：payload 由「按 force 分支拼两种形状」改为恒 `{ default_model, force }`。理由见 11.3。
4. **wire 形态自适应 + 写后自愈（`KapServerHost.patchSecondaryModel`）**：PATCH 前先 `readSecondaryModel` 读现状，按是否有池决定唯一合法形态；PATCH 后回读，若落成非法的 `force+models` 则**纠正一次**。
5. **残留如实上报**：新增 `hasResidualSecondary` / `liveSecondaryModel`（**自有 server 与 adopt 外部实例两条路径都回读**），`SessionManager.subagentApplyDegradedFor` 返回成因 `'external' | 'residual'`，经 `SubagentApplyStatus.degradedReason` 下发；`@shared/subagentApply` 消毒该字段、`mobile/src/rpc/protocol.ts` 镜像同字段；双端状态行按成因给**不同处置指引**。
6. **文案四处齐备（契约 206）**：新增 `subagentKimiResidualNotCleared`，补齐 `mobile/src/i18n/{types,zh,en}.ts` 与 `src/renderer/src/i18n/domains/misc.ts`。

### 11.3 引擎硬约束（实测，三条都被旧实现踩中）

以沙箱 `KIMI_CODE_HOME` + 真 `kimi web`（CLI 2.1.1）实测，`POST /api/v1/config` 是 **deepMerge**（只覆盖、不删除），由此派生出三条约束：

| # | 约束 | 旧实现的表现 |
|---|---|---|
| 1 | **缺键 = 不动旧值** | 非 force 分支不写 `force` 键 ⇒ 关掉「强制覆盖」后引擎侧仍残留 `force: true`，开关显示已关、子代理继续被钉住（**显示≠实际**） |
| 2 | **`force` 与 `models` 互斥**（`SECONDARY_MODEL_FORCE_EXCLUDES_MODELS_MESSAGE`） | 非 force 时硬写 `models` 池 ⇒ 一旦池子存在，`force:true` 与池并存即非法（子代理派发时抛 `CONFIG_INVALID`），且「强制覆盖」**永久不可达** |
| 3 | **池子删不掉** | 穷举 `{}` / `null` / `{models:{}}` / `{default_model:'primary'}` / `models:{"":""}` 等 8 种 payload，**无一能清除** `[secondary_model]`；而 `default_model` 单独存在即构成隐式单条目池 ⇒ 子代理仍绑定它 |

由约束 3 得出：**「跟随引擎默认」在本 CLI 版本上无法经引擎 API 达成**。此前用 `KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL=0` 宣称「压过残留」是**假事实** —— 该 env 在已装 CLI 全包里出现 **0 次**（真实 env 为 `KIMI_SECONDARY_MODEL` / `KIMI_SECONDARY_EFFORT`，且它们只**注入**模型、无清除能力）。故本轮改为**如实上报**，绝不谎报「已回到继承主模型」。

最终 wire 形态（读现状后自适应）：无池 → `{default_model, force}`；有池 → `{default_model, force:false, models:{…原有池键, [目标别名]:''}}`。

### 11.4 验证结果

1. **真 CLI 端到端**（沙箱 `KIMI_CODE_HOME`，不碰用户真实配置）：① 非 force 后能开 `force`（旧实现会写出池 → 永久锁死）；② 关 `force` 后确清（旧实现残留 `true`）；③ 池子在场时不产生非法组合（含读-改-写竞争，自愈纠正一次）—— 三场景全绿。
2. **能红自检（契约 203）**：payload 契约 / `force` 清除 / 写后自愈 / 残留上报 / adopt 回读 / `degradedReason` 消毒**六组新测试逐一回退修复均精准转红**后还原。
3. **回归**：受影响面 **1514 例全绿**；全量 **8087 例通过**（3 个既有失败与本改动无关 —— 已用 `git stash` 逐个证明不带本改动也照样红）；`npm run typecheck`（Node + Web + Mobile 三配置 + `hooks-guard` / `check-reuse` / `ui-guard` / `agents-md` / `notes-guard` 五道守卫）零错误。
4. **未做（如实记录）**：未改为直接写用户 `~/.kimi-code/config.toml` 来清除残留 —— 本应用对用户 CLI 配置文件是**只读**纪律，且「跟随引擎默认」的清除应由引擎提供删除通道；本轮以如实上报 + 手改指引收口，待引擎支持删除语义后再改为自动清除。

---

## 12. 子代理角色模型列表跟随展示黑名单（2026-10-18，功能设计遗漏补齐）

### 12.1 根因（同一交互多入口只规划了一条）

「模型展示管理」的隐藏黑名单（opencode / omp / omp-rpc）已作用于主对话选择器、赛马下拉与手机端服务端目录，但**子代理角色的模型下拉**没有跟上：桌面 `SettingsSubagents` 的 `modelOptions` 直接铺全量目录（完全不过滤），手机端 `SettingsPage` 虽然服务端已过滤，但选择器渲染与对话内列表不同源。用户隐藏一个模型后，在子代理角色设置里仍能选到它 —— 同一份黑名单在不同入口表现不一致。

### 12.2 改法（双端同规则，当前值保留）

- **桌面（`src/renderer/src/components/SettingsSubagents.tsx`）** —— `hiddenModelSet` + `subagentModelOptions(engine, catalog)`：过滤隐藏项，**但保留当前已选中的值**（受控选择器若候选项不含当前值，会静默回退显示「引擎默认」，等于替用户改配置）。内置角色卡与自定义编辑器共用该函数；自定义编辑器的过滤链内联在 `modelOptions` 属性内（engineParity 探针锚点约束）。
- **手机（`mobile/src/pages/SettingsPage.tsx` + `mobile/src/components/SessionToolbar.tsx`）** —— 同规则：子代理角色与引擎默认模型选择器都走 `optionsFor` / `subagentOptionsFor`，保留隐藏的当前模型。
- **列表呈现同源**：手机端三处选择器统一走共享件 `ModelList`（provider 等宽分组标题 + 强调色 ✓ + 禁用支持），见 [04-96](04-96-mobile-settings-categories-and-engine-defaults.md) §⑧。

### 12.3 验证

- `SettingsSubagents.test.tsx` 补 3 例（隐藏项不出现 / 当前隐藏值保留 / 无黑名单时全量）；`SettingsPage.engineDefaults.test.tsx` 补分组与保留用例；`SettingsPage.hiddenModels.test.tsx` 补 omp-rpc 交叉不影响 omp。定向全绿；`npm run typecheck` 三配置通过。
- **待用户实测**：隐藏某模型 → 子代理角色下拉不再出现它；若该角色此前正选着它，下拉仍显示它（不静默回退「引擎默认」）。

---

> [← 返回功能索引](../index.md)
