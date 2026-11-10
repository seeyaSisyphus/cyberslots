# 4.345 引擎 P1 场景覆盖（后台任务 / 看门狗 / steer / 模型热切 / 附件 / 压缩）与 codex·claude 出站接缝

> 归属：引擎层（兼容性测试覆盖）· 对应总览 [index.md](../index.md) 与 [00-changelog.md](../00-changelog.md) 同日条目
> 状态：已落地；真机 UI 冒烟待用户实测

## 背景与根因（功能设计遗漏）

P0 只覆盖了「普通回合 / 编辑 / 提问 / 取消 / 审批 / 子代理」六条主链。历史事故集中在这六条之外的场景：后台任务 rail、看门狗强杀、steer 确认与撤回、模型/权限档热切、图片附件、上下文压缩。这些场景原先只有适配器单测（直接改私有字段、只断言单帧），没有走真实折叠/投影，也没有跨引擎一致性；codex / claude 更进一步：只有入站事件入口，`prompt` 出站（附件、模型/模式、steer）无法在无真进程下断言。

## 落地

### ① 六个场景的公开管线覆盖

| 场景 | 文件 | 用例 | 覆盖要点 |
|---|---|---|---|
| 后台任务全生命周期 | `engineCompatibilityBackground.test.ts` | 9 | register→`turn.ended(backgroundPending)`→settle→reset；跨回合存活；重复 settle 不双计；kimi/omp/dsh 各自真实帧 |
| 看门狗接线 | `engineCompatibilityWatchdog.test.ts` | 30（1 skip） | 假时钟；`holdTool` 让位、权限/提问挂起 `pause`、作答 `resume`；fire→宽限→kill 只一次；`dispose` 撤防；dsh/kimi/omp/pi/qoder/opencode |
| steer 全生命周期 | `engineCompatibilitySteer.test.ts` | 19 | 按 `steer/steerAck/steerCancel` 能力位分档；`steer.confirmed` 恰一次、迟到确认不复活回合；dsh native `cancelSteer`（spliced→updateQueue remove→`cancelled(user)`；not-found→`consumed` 不假装撤回）；opencode 撤回后 409 重投必须返回未投递 |
| 模型/模式热切 | `engineCompatibilityModelSwitch.test.ts` | 24 | 以 `MODEL_SWITCH_EFFECT` 为唯一真源逐引擎分档：dsh 先下发成功才翻本地、omp `set_model` hot、opencode next-turn；codex `thread/settings/update` 的 snake/camel 字段；kimi profile 三写与两轴正交；pi/antigravity hot；claude control_request |
| 附件/图片 | `engineCompatibilityAttachments.test.ts` | 14 | 真实 PNG 字节；image/localImage/resource_link 三种真实块形状；白名单外退化不静默丢；空正文+图片不产生空 text；prompt 与 steer 装配同源 |
| 压缩 | `engineCompatibilityCompact.test.ts` | 25 | 压缩卡 `in_progress→completed` 有序、同回合两次压缩两个不同 `toolCallId`；水位取 `estimatedTokensAfter`（缺失保留原值，不拿摘要 usage/tokensBefore）；缺完成帧/失败收 `failed`；kimi marker 真实帧、codex `item/started|completed`（契约 413） |

每个用例结束都 `expect(driver.finalize().violations).toEqual([])`，走同一套运行时 ledger。

### ② codex / claude 构造期进程接缝

- `CodexAdapterOptions.createProcess` / `ClaudeAdapterOptions.createProcess`：入参 `{command,args,cwd,env,shell}`，返回 `ChildProcessWithoutNullStreams`；缺省仍真实 spawn，env/shell/cwd 逐字段一致，协议与握手顺序不变。
- 配套真实子进程 fake agent（`codexFakeAgent.ts` / `claudeFakeAgent.ts`，脚本写 tmpdir、真实 `spawn` 起 node）与出站测试：
  - `engineCompatibilityCodexOutbound.test.ts`（6 条）：`localImage` 块与混合附件；`setModel` 成功载荷与「引擎拒绝时真实语义是吞错+本地不回滚」；`setMode/setPlanMode` 的 `sandboxPolicy.type`/`writableRoots`/`reasoning_effort`；`turn/steer` 的 `clientUserMessageId`/`expectedTurnId`；`turn/interrupt` 单帧。
  - `engineCompatibilityClaudeOutbound.test.ts`（4 条）：`{type:'image',source:{type:'base64',...}}`；`control_request{subtype:'set_model'}`；plan 与权限两轴正交；steer 的 uuid 与 `steer.confirmed` 恰一次。

### ③ 覆盖推进中暴露并修复的真实缺陷

- **omp 审批选项族漂移**：18.14.0 的真实工具审批是三选项（`Approve / Approve <tool> for this session / Deny`），旧判定只认恰好两项 → 被误判成「提问卡」，真实录制录不出 approval。改为按审批选项族识别、逐项保真出卡、原样回传所选文本。
- **omp 取消后幽灵回合**：`prompt_result` 之后迟到的 `message_update` / 工具帧仍会 `ensureTurn(false)` 新开回合；新增 `promptSettled` 闸门，合法新回合入口只认 `agent_start`。
- **kimi 平铺 `task` 帧未消费**：2.5 经顶层 `type:'task'` 携带 `model` / `child_agent_id`，旧适配器不消费 → 子代理卡缺模型与过程流关联；现已接入并与 `task.list` 对账（设计遗漏，详见 04-26）。
- **kimi 审批收卡不回带答案**：成功收卡补 `optionId`/`note`，否则折叠层落成「已跳过」（契约 521）。
- **dispose 后迟到事件**：kimi `refreshStatus`/`refreshSkills` 返回后检查 `disposed`；测试反向断言「dispose 后零业务事件」。

## 关键文件

- `test/conformance/engineCompatibility{Background,Watchdog,Steer,ModelSwitch,Attachments,Compact,ClaudeOutbound,CodexOutbound}.test.ts`
- `test/helpers/engineCompatibility/{codexFakeAgent,claudeFakeAgent,watchdogProbe}.ts`
- `src/main/engine/{claude/ClaudeAdapter,codex/CodexAdapter,omp/OmpAdapter,kimi/KimiKapAdapter}.ts`

## 验证（绑定终态）

- 批一（20 个 conformance 文件）：**259 通过 / 1 skip**；九引擎目录 + SessionManager：**3080 通过 / 8 skip**。
- 变异验证（均逐字节恢复）：删 `localImage` 分支 / `reasoning_effort` 改 camelCase / 删 claude image 块 / `model` 改名 → 对应用例精确转红；后台 `backgroundPending` 改 false → 2 条红；看门狗计时器 ×10 → 全部 fire 用例红；compact 水位取摘要 usage → 红。
- `typecheck:node` / `typecheck:tests` / `typecheck:mobile` 通过；web tsc 被其他会话文件阻断；`lint` 147/148；`arch-budget` 全绿。

## 待用户实测

- Kimi 派子代理：卡上模型徽标与过程流；OMP 触发一次审批看 session 选项；dsh/kimi/omp 各跑一次编辑卡看路径与变更清单；
- 发图片与文档附件，双端对比块形状与注记兜底；
- 手动触发一次看门狗（长静默工具）与一次压缩，确认卡与水位。

## 行为口诀

**「后台认 register/settle，看门狗认 hold/pause；steer 分能力位，模型分 hot/next-turn；附件认真实块，压缩只认 estimatedTokensAfter」**。
