# 4.405 切引擎/切号后首条文件型技能斜杠统一携带交接历史种子（八引擎路由收口 · 契约 471 / 742 修订）

> 关联契约：[`docs/agents/engine.md`](../../agents/engine.md) 471 / 742；代码提交 `81a5925b`；周变更 [2026-W52](../changelog/2026-W52.md)。

## 1. 背景与判据

2026-12-22 用户反馈：多个对话切到 Kimi Code 后直接执行 `/commit-then-doc`，新引擎像全新会话一样没有原上下文。核查运行日志与消息库：

- 19:59:09 切引擎（Claude Code → Kimi Code，全量交接 + 文本种子）已准备 3 轮、343 条消息、489,536 字符种子，未裁轮未截断；
- 19:59:15 实际发给 Kimi 的 `prompt dispatched.chars` 只有 16（正好是 `/commit-then-doc` 本身），历史种子未随行；
- 当日 3 个切换后实际执行该命令的会话中 2 个首轮缺历史（19:59、20:13），1 个因命令前先发过普通消息已正常注入。

判据：**功能设计遗漏（跨引擎共性规则未统一收口）**。此前 2026-12-01 的 `9cbc0df3` 仅为 Antigravity（`non-control`）与 Pi（`skill-prefix`）声明原生后置 seed，Claude / Kimi / OMP 的已推送文件型技能命令仍按原生斜杠透传并把 `contextSeed` 推迟到下一条；同时 OMP / Pi / Claude 等适配器在 `commands.update` 丢失 `source`，无法区分文件型技能与常规内建/扩展命令。这不是单引擎补丁问题，必须统一在斜杠路由决策层处理。

## 2. 统一分派规则（单一决策点）

`src/main/slash/slashService.ts` 的 `nativeSlashSeedDeliveryFor` + `routeSlashPrompt` + `planPromptDispatch` 将「原生斜杠 × 待投递 seed」统一分为三类，不写引擎名分支，只读 manifest 能力声明与条目正文/来源：

1. **原生后置**：命中 `SlashEnginePolicy.nativeSlashTrailingSeed` 且未转路由展开 —— Antigravity `non-control`（控制命令豁免）、Pi `skill-prefix`（仅 `/skill:<name>`，缺空格补 ASCII 空格）；
2. **全文展开**：其余有非空本地正文且来源准入的文件型技能 / 本地命令，由 `routeSlashPrompt` 在客户端展开为普通 prompt，`planPromptDispatch` 将 `contextSeed` 折入同一载荷（Antigravity 走当前任务前置）；
3. **保留 seed**：控制命令（`/compact`、`/clear` 等 `defer` 早退）、常规注册表命令、来源未准入文件、无本地正文/不可读的内建或未知项保留 `contextSeed` 到下一条普通消息；未推送 POSIX 根同名命令按普通文本处理。

## 3. 关键落地

### 3.1 命令来源透传与归一化

- `src/shared/domain/session.ts`：`SlashCommandInfo` 增加可选 `source`（命令类别，如 `skill` / `builtin` / `extension` / `file` / `prompt` / `command` / `non-skill`；非位置枚举）。
- `src/main/engine/omp/dialect/wireParse.ts` / `ompWireDecoder.ts`：`commandInfoFrom` 保留并 trim `source`，回放解码复用同一函数（对齐黑名单、`input.hint` 与空描述省略）。
- `src/main/engine/pi/PiAdapter.ts` / `piWireDecoder.ts`：`get_commands` 的 `source` trim / 空值省略；解码签名收口为 `SlashCommandInfo[]`。
- `src/main/engine/opencode/OpencodeAdapter.ts`：`/api/command` 的 `source` 去空白，空串/非字符串不输出属性。
- `src/main/engine/claude/dialectInbound.ts` / `claudeSystemRouter.ts`：保留 `ev.skills` 是否出现的语义；出现时 `ev.skills` 成员标 `source: 'skill'`、`slash_commands \ skills` 标 `source: 'non-skill'`，缺失时省略 `source`；大小写冲突优先保留 `ev.skills` 权威拼写；TUI-only 命令大小写不敏感过滤。
- Kimi 不转发原始位置枚举（`project` / `user`），仍以无 `source` 形态由路由按可见文件展开。

### 3.2 来源准入与防劫持

- `appendEnrichedPushed`：项目级恒优先于全局级，同级内本引擎 > generic > 其他引擎；非聚合引擎只索引 `visible()` 通过的条目；`skill:` 与裸名技能同源去重；`hideAllScanned`（OMP）与 `skill-prefix`（Pi）优先保留可执行 `skill:<name>`，但非技能 `skill:` 不得压制真实裸名技能；按最终归类去重，避免重复 React key。
- `localFileExpansionAllowed`：技能仅接受无 `source` 或 `skill`；命令仅接受无 `source` 或 `file`；`skill-prefix` 裸名非技能与 `hideAllScanned` 聚合项（仅显式技能可跨目录，拒收所有命令文件）均拒绝展开；其余要求本引擎/generic 且 `visible()` 通过（`narrowProjectGenericToGitRoot` 用路径分隔符边界）。
- `pickRegistryEntry`：同名冲突按确定性等级（显式非 file/non-skill < `non-skill` < `file` < 无 `source` < `skill`）选取；`aliasPushed` 复用同一等级并排除控制命令 `compact`、禁止 Pi 把无 `source` 裸名当作 `/skill:`。
- `routeSlashPrompt`：Unicode 技能名/下划线、`extraRoots` 多根扫描、精确优先 + `skill:` 双向别名、未推送 POSIX 根保护、读盘失败/空正文区分（有注册表项回落原生 command，否则返回 `null` 不消费 seed）、`substituteArgs` 单遍替换防 `$1` 二次篡改；`planPromptDispatch` 文本展开对 Antigravity 保持当前任务前置。

### 3.3 协调器与链接前缀

- `src/main/engine/session/sessionPromptCoordinator.ts`：前导空白按斜杠处理；`awaitFirstCommandCatalog`、`pendingSeedWrite`、`latePendingSeed`、`seedInflight` 后重算 `nativeSlash`/`facts`/`expandForFacts` 并在需要时重跑 `routeSlashPrompt`；晚到超预算非交接种子收窄后再投递；`ensurePreparedForTurn` 收窄/清零后 `null -> command/skill` 复用结构化派发；重路由后补 `assertReadOnlyPromptNotSlash`；脏 worktree（缺 `workspaceRoots` 或 `entries` 为空）不泄露源仓额外根；`steer` 同步前导空白守卫。
- `src/shared/sessionLinkChips.ts`：`attachSessionLinkPrefix` 支持前导空白斜杠保持 `/` 行首；Pi 无参 `/skill:<name>` 后补 ASCII 空格，非 `skill:` 命令不多加空格。

## 4. 测试与验证（按契约 417 未跑全量）

- 定向单测 15 个文件 414 条通过；终态复跑 `slashService.workspaceFacts` / `slashService.route` / `SessionManager.workspaceFacts` 3 文件 171 条通过。覆盖：八引擎文件型技能矩阵、Claude/Kimi/OMP 宿主集成、Kimi fork `/commit-then-doc` 过 40k 地板、`S33–S49`（原生后置、晚到 seed、冷目录复核、额外根、脏 worktree、只读 steer 等）、适配器 `source` 保真、缓存与去重回归。
- 3 套 `tsc --noEmit`（node / web / tests）本任务文件 0 错误（全仓唯一报错为并发工作区 `src/main/browser/screenshotTool.ts:1344`）；22 个 TS 文件 `oxlint --type-aware` 0 告警 0 错误；`agents-md check`、`check-engine-literals`、`verify:artifacts`、`git diff --check` 通过。
- 经过 8 轮独立只读子代理对抗审核（生产代码 / 测试·契约·卫生），最终生产代码 `ZERO REAL ISSUES FOUND`，测试·契约审计零 P0/P1/P2；修复项覆盖真实适配器 `source` 丢失、OMP 聚合跨目录技能误杀、Pi/Claude/OpenCode 边界、晚到 seed 竞态、假绿断言与契约措辞。
- 契约 471 / 742 同步更新并绑定 `scripts/contract-verify.json["742"]`（11 个 verify / 15 个 owner 锚点）。
- **待用户实测**：重启应用后，在已有上下文的会话切到 Kimi / Claude / OMP / Codex / OpenCode / DSH，首条直接发 `/commit-then-doc`（OMP 用 `/skill:commit-then-doc`），确认模型同轮看到历史与技能正文；Antigravity `/swarm` 与 Pi `/skill:<name>` 原生后置不退化；控制命令 `/compact` 与同名内建命令不被本地技能劫持。

## 5. 行为口诀

**「斜杠带 seed 三分派：原生后置只认 manifest，文件技能统一全文展开，控制/常规/无源内建留到下一条；适配器保真 source，路由按 scope 与可见性准入，不写引擎名分支」**。
