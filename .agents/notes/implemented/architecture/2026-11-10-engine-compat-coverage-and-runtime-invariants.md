# 引擎兼容性覆盖与运行时不变量：单 ledger、事件世代闸门与真实证据门禁

## 背景

Kimi 2.5.0 与 Antigravity 接入后，连续出现的回归不是「没登记」，而是「门禁测错层级」：
适配器单测绿、真实会话却丢 diff/答案/模型；两套不变量监视器各写一份，生产看不到后台与权限问题；
销毁期 dispose 终态继续 fold/广播，污染 undo、赛马、cron 与远程。目标是把成本从
「用户踩雷后修」前移到「合并前门禁与运行时观测」，同时不把 9 引擎 × 所有功能一次性塞进门禁。

## Alternatives considered

1. **只把 close 里的 `turnInvariants.close()` 移到 dispose 之后**：只能让日志变干净，dispose 的
   `turn.ended` 仍会经 fold/forward 广播，undo 拼回截断消息、赛马/cron 误结算；否决。
2. **加 `closing` 容忍态**：会把真正的旧代迟到帧一起放过，且掩盖 4 个不发终态引擎的真实 open turn；否决。
3. **生产/测试两套 monitor 做对账测试**：只能验证当天快照，测不到重试键、background 粘性、封口等
   状态语义分叉，还要给生产加测试 getter；否决，改为把测试 ledger 搬进 `src/main/engine/turnInvariantLedger.ts`，
   生产只 surfacing 事件时普适规则，finalize/background-close 类留在 CI 侧。
4. **把测试侧 16 条规则全部搬进生产**：finalize/background-close 在 close 上会系统性误报；否决，
   改为 `RUNTIME_CODES` / `CI_ONLY_CODES` 处置表。
5. **SessionManager 客户端重试并入适配器级 monitor**：客户端重试在失败回合 `turn.ended` 之后才发
   scheduled/recovered，会每次成功重试都报 `settled-after-turn-end`；否决，保持独立域。
6. **rehome 与 close 一样先 bump epoch 再 dispose**：会话仍存活，旧回合终态被吞，审批/工具卡悬挂；
   改为 retire（摘引用、不 bump）→ dispose（旧终态广播一次）→ bump → 新代。
7. **销毁信号复用 `session.status closed`**：引擎自报 `server-stopped`/`engine-exited` 也是 closed，
   cron/race 会误判用户销毁；改为 `detail:'destroyed'` 专用标记。
8. **opencode 按 durable 高水位去重**：version 交替会反写高水位；改为 `aggregateID+version+seq`
   精确 LRU，id 仅作无 durable 时的兜底。
9. **认证对 `latest === undefined` 放行**：原生/PATH 的 delegated 计划可绕过认证；改为有清单引擎
   一律 `certified !== true` 拒绝（用户已选「只升验证过的版本」）。
10. **guard 只扫 conformance + kimi**：dsh/omp 等新增旁路不受控；扩到全部 engine tests 与 replay，
    用一次性 1.6k 身份基线（只减不增）承接存量，新增旁路必红。

## 结论

- 生产事件入口按 `adapterEpoch` 丢弃旧代帧；销毁路径 bump 后抑制 dispose 业务终态，但保留
  in-flight 用量冲账与本地 `destroyed` 信号给 cron/race/远程审批/runtime；rehome 走 retire→dispose→bump。
- 生产与测试共用 `turnInvariantLedger` 一份状态机，runtime/ci-only 分流，所有台账有界，
  `observe` fail-open；终态判据与引擎结构集合各留一份。
- opencode 去重按 id/durable 精确坐标；门禁接入真实 guard/provenance/coverage-truth/doctor，
  `source`/`protocolGen` 必填，认证做「清单↔recorded 夹具」双向校验。
- 可观察影响：关闭/删除不再广播幽灵 `turn.ended`，但用量与审批/runtime 能收尾；后台/权限/结构
  不变量进入生产审计；CI 会在新增旁路、缺证据、认证无夹具、负锚点冒充覆盖时变红。
- 仍需真机验收：omp 模型缺失自愈、worktree 合流/迁移 mid-turn、手机端 retry 徽标消失、
  关闭时的队列/赛马/远程收尾。
