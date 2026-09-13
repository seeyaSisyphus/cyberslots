# 4.190 多引擎子代理角色配置与内置角色模型覆盖体系

> Claude 动态下发 · OMP/Codex/OpenCode 内置角色只选模型 · Kimi 统一次级模型 · 会话级独立覆盖与任务卡指标回填

---

## 1. 业务背景与用户诉求

在现代 AI Coding Agent 中，多智能体协同（Subagents / Delegated Tasks）已成为复杂工程研发、代码探索排查与自动化审查的核心工作流。然而，各大主流引擎底层的子代理架构理念与配置机制存在显著分歧：

1. **OMP（Oh My Pi）**：原生内置了 7 个特化 Agent 角色（`scout`、`sonic`、`task`、`librarian`、`reviewer`、`security-reviewer`、`designer`），各角色具备固定的工具集与提示词，其 CLI 协议原生支持通过配置项 `task.agentModelOverrides`（键值对）直接为指定角色覆写生效模型；
2. **Codex**：内置了 `default`、`explorer`、`worker` 等角色，在多代理机制（multi-agent v2）下支持在配置中根据角色类型声明覆盖模型；
3. **OpenCode**：内置了 `general`（通用编码）与 `explore`（快速探索）子代理，支持在 `OPENCODE_CONFIG_CONTENT` 配置中按 `agent.<name>.model` 注入特定模型；
4. **Claude Code**：其 CLI 官方内置的探索与计划角色均硬编码编译在二进制内，无法通过外部配置修改模型；但 CLI 协议支持在会话初始化阶段通过控制协议 `initialize.agents` 动态注册自定义子代理（指定 `model`、`prompt`、`tools`、`description`）；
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
  omp: [
    { slug: 'scout', displayName: 'Scout', icon: '🔍', description: '只读代码库探索与快速代码分析，返回高压缩上下文', model: 'inherit' },
    { slug: 'sonic', displayName: 'Sonic', icon: '⚡', description: '严格机械性更新或数据采集，低推理成本模型', model: 'inherit' },
    { slug: 'task', displayName: 'Task', icon: '📋', description: '通用多步骤任务子代理，具备完整工具调用能力', model: 'inherit' },
    { slug: 'librarian', displayName: 'Librarian', icon: '📚', description: '代码库知识、文档与架构规范检索子代理', model: 'inherit' },
    { slug: 'reviewer', displayName: 'Reviewer', icon: '🧐', description: '代码审查专家，针对修改做质量与规范评审', model: 'inherit' },
    { slug: 'security-reviewer', displayName: 'Security', icon: '🛡️', description: '代码安全性分析专家，证据驱动的漏洞排查', model: 'inherit' },
    { slug: 'designer', displayName: 'Designer', icon: '🎨', description: '架构与系统设计专家，负责方案设计与推导', model: 'inherit' },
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
export function mergedSubagentRoles(engine: EngineId | undefined, stored: SubagentRole[] | undefined): SubagentRole[] {
  const builtins = engine ? BUILTIN_SUBAGENT_ROLES[engine] : undefined;
  if (!builtins?.length) return stored ?? [];
  const bySlug = new Map((stored ?? []).map((r) => [r.slug, r]));
  const out: SubagentRole[] = builtins.map((b) => {
    const override = bySlug.get(b.slug);
    return override ? { ...b, model: override.model } : b;
  });
  // 追加用户在内置角色之外额外新建的高级自定义角色
  for (const role of stored ?? []) {
    if (!builtins.some((b) => b.slug === role.slug)) out.push(role);
  }
  return out;
}
```

- **保证内置角色不可删除**：内置角色的名称、图标与功能定位始终与官方版本保持绝对同步；
- **配置轻量化存储**：用户只在 `settings.subagentRoles[engine]` 中写入发生变更的角色（`{ slug: 'scout', model: '...' }`）；
- **回退安全**：当用户在下拉框选回「跟随主模型（`inherit`）」时，无需冗余配置，随时无缝回归引擎原生模型。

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
- 写入会话运行时的 `--config` 覆盖层文件，进程启动时即时生效。
- **运行时实际解析模型提取（2026-09-13 补齐，详见 §4.203）**：除了配置下发覆盖，OMP 适配器现从 ACP `tool_call_update.rawOutput.details.progress[].resolvedModel` 提取运行时真实解析的模型，单发与批量并行槽位双级回填任务卡 `subagent.model`，实现配置覆盖与回退态的真实可视。

### 3.2 Codex 角色映射
- 区分内置角色与自定义角色：
  - **内置角色**：保持原生 slug（如 `explorer`），直接覆写目标角色的 `model` 字段；
  - **自定义角色**：自动追加 `cs-` 前缀命名空间（如 `cs-myrole`），写入完整 role 配置；
- 输出 TOML 覆盖文件并随 `-c` 命令行注入。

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
  - 针对 Claude Code 渲染，支持预设模板恢复（`restoreClaudeSubagentPresets`）与全属性编辑；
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
> 对具备固有内置角色的引擎（omp: scout/sonic/task 等 7 角色；codex: default/explorer/worker 3 角色；opencode: general/explore 2 角色），设置页与选择器统一通过 `mergedSubagentRoles` 直出内置角色列表，以只读卡片形式仅提供模型覆盖选择（「跟随主模型」不写覆盖保持引擎默认），严禁迫使用户重复手工新建内置角色；投影层（SessionManager）对内置角色严格保持原名 slug，且 opencode 等引擎仅注入 `{ model }` 覆盖项，严禁覆写引擎原生 prompt/description/mode/tools 造成内置行为断层；仅对 CLI 原生角色无法按角色绑定模型的引擎（Claude Code）开放完整自定义角色创建，并经 `initialize.agents` 动态下发。

---

## 6. 自动化测试与实测验证

### 6.1 单元测试矩阵
- `src/shared/subagentPresets.test.ts`：
  - 内置角色合并逻辑验证（缺省为 inherit、用户存储覆盖生效、非内置自定义角色追加）；
  - OMP 7 个内置角色全覆盖断言；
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

---

> [← 返回功能索引](../index.md)
