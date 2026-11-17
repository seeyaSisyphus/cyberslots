---
name: engine-upgrade
command: engine-upgrade
disable-model-invocation: true
description: 仅斜线命令触发（禁止 AI 自动触发）。将已接入引擎安全跃迁到目标版本：状态探查 → 定级分类（A/B/C）→ 候选录制与评估 → 单写口原子晋级 → 受控升级与收尾。【红线：单跑diff未测方差不可结论；只认 probe 证据；Staging 重算 expected 后由 promote() 唯一落 live；禁覆盖 live 目录与 --generate --write】
---

# 引擎版本跃迁（Engine Upgrade）

仅用于**已接入引擎**的版本升级与认证；新引擎接入走 `engine-onboard`，单引擎 bug 走常规修复流程。

## 0. 唯一状态机入口

任何时候先读当前状态，按给出的唯一建议命令推进：

```bash
npm run engine:doctor -- --status --engine <id>
```

> 引擎各场景差异与排障见 [references/engine-quirks.md](references/engine-quirks.md)，门禁与事务详情见 [references/promotion-internals.md](references/promotion-internals.md)。

## 1. 三层真值

| 层 | 回答问题 | 真值来源 | 禁止 |
| --- | --- | --- | --- |
| 版本因果 | 是否上游版本变化导致 | `npm run engine:protocol:diff -- --engine <id> --from <old> --to <new>`；运行时由 `cliVersionProbe`（含 `binaryStatFingerprint`）探测漂移 | 仅看单次录制字段增减反推或永久缓存旧版本 |
| 运行时能力 | 适配器能否稳定消费新 wire | 真实适配器驱动回放 + `engine-candidate-eval` + `production-composition` 冒烟 | 拿 `structural:false` 当用户无感 |
| 用户可见 | 卡片/提问/审批/子代理外观 + 兼容告警条 | Staging 重算后的 `expected.json` diff + `ProtocolIssue` / `EngineCompatBanner` 校验 | 以不报错替代外观审阅或静默吞未知帧 |

## 2. 标准化跃迁流

### S1 只读侦察与分流（A / B / C）

1. 执行 `npm run engine:doctor -- --status --engine <id>` 核对当前认证版本、缺口场景与下一步命令。
2. 对声明了上游 schema 产物的引擎执行只读对比：
   ```bash
   npm run engine:protocol:diff -- --engine <id> --from <old> --to <new>
   ```
3. 分流定级（若版本号未变且 `--status` 为 `CLEAN` 则无需跃迁，直接收尾）：
   - **Class A（纯加性扩展）**：只新增未见帧/字段、既有回放与能力面无退化 → 走 S2 录制与方差校准确认无退化，**默认零生产代码改动**，直达 S4 凭 `probe` 证据晋级。
   - **Class B（字段/帧方言变化）**：协议通道与能力面不变，仅字段名或帧形态漂移 → 进入 S3 **只改目标引擎 `*WireDecoder.ts` 纯映射层**（返回 `{ intents, issues }`，严禁静默 `default: return []` 吞帧）与 Staging 夹具（不改状态机/生命周期/UI），重跑验证后晋级。
   - **Class C（新能力/传输/认证变化）**：涉及新能力、传输通道、鉴权或跨层状态机变更 → **交接 `engine-onboard`**。

### S2 Pre-flight 与候选录制取证

先零消耗探活，再跑候选体检：

```bash
node scripts/engine-wire-recorder.mjs --engine <id> --preflight
npm run engine:doctor -- --engine <id> --evaluate --fail-on-verdict
```

- 大批量/易超时场景可调用录制器断点续录与瞬态重试：
  `node scripts/engine-wire-recorder.mjs --engine <id> --resume-dir <dir> [--scenarios s1,s2] --retry 2`
- 规则：认证仅接受 `engineVersionSource === 'probe'`；出现 diff/mismatch 时 doctor 自动触发 2 遍按需方差测量，严禁绕过。

### S3 差异审阅与映射修复（仅 Class B 或 REVIEW）

```bash
node scripts/engine-wire-diff.mjs --old <baselineDir> --new <candidateDir> --classify
```

- `BLOCKING` / 方言变化（字段改名或帧结构漂移，但不涉新能力/传输/状态机）→ 根据真实 wire **仅调整目标引擎 `*WireDecoder.ts` 纯映射层**（通过 `ProtocolIssue` 显式上报 `unknown` / `schema-drift` / `unsupported` / `parse-fail` / `safe-ignore`），并向 Staging 候选目录补齐测试，不得直接改 live 基线或扩散到生命周期/UI。
- `REVIEW`（仅值变化或搬家）→ 人工审阅用户可见变化，写明「用户后果 + 判定依据 + 证据路径」。

### S4 单写口原子晋级（唯一写 live 通道）

确认评估 verdict（`PASS` 或审阅后的 `REVIEW`）后，执行单一事务入口：

```bash
npm run engine:doctor -- --engine <id> --candidate <candidateDir> --promote --write \
  [--accept-structural-change "<已审阅的结构变更理由>"] \
  [--accept-review "<已审阅的 REVIEW 理由>"]
```

- 本命令在隔离 Staging 目录重算并校验 `expected.json`，随后原子完成「旧 live 归档 → 新三件套落盘 → `engine-certification-ledger.json` → `src/shared/engineCertification.ts`」同步与回滚自检；任何一步失败全量回滚。
- 晋级后运行回归复核与分层升级门禁：
  ```bash
  npx vitest run test/engineCertification.snapshots.test.ts test/snapshot/productionComposition.smoke.test.ts
  node scripts/run-gates.mjs engine-upgrade --engine <id>
  ```
### S5 受控升级闸门（应用侧固定顺序）

认证闸 → 忙闸复查 → 停引擎 → 安装 → 作废缓存（`invalidateAllCliVersionProbes`，含 `binaryStatFingerprint` 重检）→ 回读版本 → 装后闸。
- `allowUncertified` 仅本次放行，不落盘、不回滚；外部静默升级后由指纹漂移与 `EngineCompatBanner` / `ProtocolIssue` 非阻断告警提示，不硬拦截正常会话。
- 回滚仅限破坏性阶段失败且精确回退源版本。

### S6-S7 冒烟与收尾（证据三件套）

1. **验收证据**：定向测试与检查通过记录（未实测真机须明示「待用户实测」+ 最小复现步骤；只跑定向须写「未跑全量」）。
2. **改动面约束**：改动列表 ⊆ `scope:check` 允许面（严禁修改 `docs/**` 或回退其他会话改动）。
3. **终态门禁**：最新一版代码上的 `npm run typecheck`、`npm run verify:artifacts`、`npm run engine:compat:guard`（新测试零私有旁路，统一用 `adapterTestSeams.ts`）、`npm run engine:lifecycle:guard` 与相关 replay / `production-composition` 测试全绿。
## 3. 硬红线

1. **禁止手写或覆盖 live 基线**：禁止手动向 `test/snapshots/<engine>/<scenario>/` 拷贝文件、禁止对 live 树手动执行 `CS_SNAPSHOT=refresh`、禁止用 `engine:evidence --generate --write` 重建已存在台账。
2. **禁止跳过 fail-closed 检查**：`unknown` / `flag` 版本、损坏 JSONL（`skipped > 0`）、缺场景缺方差均不得晋级。
3. **禁止无录制通道引擎认证**：无 recorder 通道或 `legacy-unknown` 只可回放，不可写入认证清单。
4. **禁止单跑 diff 下归因结论**：未过方差地板前只能报告 `INCONCLUSIVE`。
5. **禁止泄露隐私**：证据、报告与提交物不得出现本机绝对路径、`.dev/` 临时目录、密钥或私有 registry。
