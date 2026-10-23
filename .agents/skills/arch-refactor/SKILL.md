---
name: arch-refactor
description: CyberSlots 架构重构/公共件提取的定制工作流。任何涉及多文件搬迁、共享层提取、双端复用、MessageItem/MessageList/SubagentTranscript/TurnParts 改造的任务，必须先加载本 skill，按「基线→设计→分步→多路审核→终验」执行，禁止直接动手改代码。
---

# CyberSlots 架构重构工作流（强制）

> 目标：把「AI 改一处、漏三处」变成「按契约、按基线、按门禁改」。
> 本 skill 只约束**架构重构/公共件提取**；普通 bugfix 不适用。

## 0. 三条红线（先背下来）

1. **禁止半迁移**（契约 202）：共享件建了、旧实现还在第三个文件 = 未完成。必须同批改完所有消费点、删除旧实现、旧导出点只留一行 re-export。
2. **禁止复制唯一壳**：`MdRender`（桌面 markdown）、`MdBody`（手机）、`useStickToBottom`（桌面贴底）、`StreamPane`（手机滚动）、`motionTokens`、`ExecTranscriptModalHost`/`execTranscriptStore`（大窗生命周期）——这些是唯一真源，复制即架构倒置。
3. **禁止用测试变绿代替行为正确**：不得改测试断言、不得 `as any`/`@ts-ignore`、不得跳过测试来让门禁绿。

## 1. 开工：隔离与声明（缺一不可）

```bash
# 多文件/高风险必须独立 worktree，从干净 HEAD 起
git worktree add ../cyberslots-refactor -b refactor/<task> <clean-head>
# 若共享工作树：只声明，不覆盖他人改动
node scripts/scope-guard.mjs --init --scope .dev/scope-session-<id>.json
```

- `task` 写一句话目标；`allowed` 按最小必要声明（目录/文件）。
- 同一会话派生的子代理共用父声明，不各自 `--init`。
- 共享工作树里别人在基线之后改的文件 = 他人改动，只点名，不回退（契约 359/368）。

## 2. 基线快照（红名单是数据，不是记忆）

开工前记录到 `.dev/refactor-baseline/`：

```bash
git rev-parse HEAD > .dev/refactor-baseline/head.txt
git status --porcelain=v1 > .dev/refactor-baseline/status.txt
npx tsc --noEmit -p tsconfig.web.json --composite false > .dev/refactor-baseline/tsc-web.txt 2>&1
npx tsc --noEmit -p mobile/tsconfig.json > .dev/refactor-baseline/tsc-mobile.txt 2>&1
node scripts/arch-budget-guard.mjs > .dev/refactor-baseline/arch.txt 2>&1
node scripts/check-reuse.mjs > .dev/refactor-baseline/reuse.txt 2>&1
npx vitest run <本任务锚点测试> --reporter=json --outputFile=.dev/refactor-baseline/tests.json
```

判定口径：**失败集合按「文件 + 用例 fullName」比较**，不允许用「全绿/全红」布尔。每步只允许「基线失败集合 ⊆ 基线」；新增失败即停。

## 3. 设计先行（没有设计不开工）

设计文档必须包含：
- 事实核验（每个断言带 `file:line` 命令证据，不接受「方案说已完成」）；
- 目标分层与依赖方向（renderer/mobile → shared-ui → shared；renderer → stream → shared-ui/shared）；
- 共享 vs 端内矩阵（逐项写「为什么必须不同」）；
- 文件级步骤（每步文件清单、验收命令、风险、回滚）；
- 契约冲突登记（发现 docs/源码/测试三方矛盾时，冻结行为并单列，不擅自改）。

## 4. 分步实施（一步一子代理）

每步流程：
1. 读本步对应的 `docs/agents/<域>.md` 契约（见 §6 矩阵）。
2. 读设计文档本步 + §4 文件级设计。
3. 只改本步文件；搬移用 cut-paste，不重写。
4. 跑本步验收命令（`npx vitest run <file...>`，只跑定向，报告注明「未跑全量」——契约 417）。
5. 对照基线：无新增失败、无新增 arch-budget 违规、tsc 双端 0 错误。
6. `git add -A && git commit -m "refactor(<scope>): <步骤> <简述>"`；一步一提交，便于 revert。

### 单一真源提取七步

1. 先写共享实现 + colocated 测试（shared 纯函数 / shared-ui 纯表现）。
2. `grep -rn` 列出全部消费点，逐个切换。
3. 同批删除旧实现（不是注释、不是保留）。
4. 旧导出点改一行 `export { X } from './新路径'`（保持公开 API）。
5. 登记：shared-ui → `scripts/shared-ui-registry.json`；纯逻辑 → `check-reuse.mjs` 的 `REPEAT_DENYLIST`。
6. 门禁：`check-reuse` / `arch-budget` / `tsc` / 定向 vitest。
7. 收口：`node scripts/check-reuse.mjs --dupes` + `--parity` + 全仓 grep 符号名，确认定义只有一处。

## 5. 每步门禁矩阵

| 改动面 | 必跑 |
|---|---|
| `src/renderer` / `src/shared` | `npx tsc -p tsconfig.web.json --composite false` + `node scripts/check-reuse.mjs` |
| `mobile/src` | `npx tsc -p mobile/tsconfig.json` + `node scripts/check-reuse.mjs` |
| 新增/改 shared-ui | `npx vitest run src/shared-ui` + `node scripts/check-reuse.mjs --selftest`（改 registry 时） |
| 新增/改 shared 纯逻辑 | `npx vitest run <module>.test.ts` + `npx vitest run src/shared --coverage` |
| 动 MessageItem/MessageList/SubagentTranscript | `node scripts/arch-budget-guard.mjs` + 对应锚点测试 |
| 动样式/DOM | `node scripts/ui-guard.mjs` + `node scripts/airspace-guard.mjs` |
| 动 i18n | `npx vitest run test/i18nParity.test.ts` |
| 改门禁脚本 | 对应 `--selftest` + `node scripts/run-gates.mjs --selftest` |

## 6. 按域读契约（开工前必读）

| 改动面 | 必读契约 |
|---|---|
| 子代理转录/大窗/任务书 | `docs/agents/engine.md` 150/154/189/212/225/305/343/355/363/371/440/442 |
| 消息流/贴底/折叠 | `docs/agents/ui.md` 221/277/290/445/453/466；`docs/agents/engine.md` 29 |
| 共享层 | `docs/agents/process.md` 202/203/204/205/206/344/417/448/452/455 |
| 赛马 | `docs/agents/race.md` 95 |
| 移动端 | `docs/agents/mobile.md` 241/315/375/381 |
| 会话/消息库 | `docs/agents/session.md` 210/432/433/434/451 |

引用契约一律写「契约 N + 文件:行」，不写「第 N 条」。

## 7. 多路并发审核（每批改动后强制）

至少 5 路，只读、互不共享上下文：

1. **架构审核**：分层、依赖方向、是否出现 `core/` 第三实现、是否复制唯一壳、是否半迁移、公开 API 是否保持。
2. **行为契约审核**：逐条对照 305/343/189/225/221/455/202，重点任务书置顶、大窗生命周期、WorkedRow padStart、工具摘要文案。
3. **测试门禁审核**：跑锚点测试 JSON，比较基线失败集合；跑 shared-ui 覆盖率、tsc、check-reuse、arch-budget。
4. **回归猎手**：全仓 grep 旧符号定义数、检查删除/改名导出、无关文件、测试断言改动、`as any`、重复常量、循环依赖。
5. **越界流程审核**：`npm run scope:check`、`git diff --stat`、一步一提交、无 `.backup/.orig/.tmp` 散落物。

审核输出统一格式：`severity(P0/P1/P2/P3) / area / evidence(file:line) / fix`。P0/P1 必须修复后复跑。

## 8. 终验（AGENTS 完成定义）

- **验收先行**：每条用户操作写「点哪里、看到什么、期望什么」。
- **实测分级**：无真机/像素能力时，标注「待用户实测」并给最小复现；**禁止**以 typecheck/单测自证完成。
- **证据三件套**：①验收证据或待实测声明；②`npm run scope:check` 绿；③检查结果绑定终态变更（最后一笔改完后再跑）。
- **报告模板**：基线 commit / 本步范围 / 已跑命令（注明未跑全量）/ 红名单对比 / arch-budget 对比 / scope:check / 待用户实测。

## 9. 回滚

- 单步：`git revert <commit>`（一步一提交）。
- 整线：删除 worktree（分支保留）。
- 共享件已合入但下游未接：只能整批回滚该步，**禁止**保留共享件再恢复旧实现（半迁移）。
- 数据层误改：立即 revert 并跑 `test/engineParity.test.ts`。
