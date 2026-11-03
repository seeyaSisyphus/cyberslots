# BP-ENG-010：引擎后台派发未入共享账本 —— 跨端徽标缺失且空闲回收误杀在跑子代理

- **症状**：子代理派发回执已落卡（卡面显示「后台」且仍在转圈），但**输入框 placeholder 与侧栏会话行不显示「后台运行中」**；主回合收尾后该会话仍被判为可空闲回收，正在跑的子代理有被回收杀掉的暴露面。真机现场：dsh `standard` 预设、continuable 子代理（回执 `started subagent <childId>`），回合 `end_turn` 后子代理仍在跑 20 分钟以上，rail 有后台任务条而计数通道恒为 0。
- **根因**：适配器只对**部分**后台形态登记共享账本 —— dsh 侧仅 workflow run 与 one-shot 后台作业调 `bg.register`，continuable 派发分支只落回执文案、保持 `in_progress`，计数恒为 0（契约 199 要求后台工作一律登记共享账本，契约 502 要求 placeholder/侧栏按同一计数源判「后台运行中」）。三处 UI 不同源：rail 走消息派生，placeholder/侧栏只读 `bgPending`。同型事故此前在 claude workflow 上发生过（2026-10-08，未入账 → 回 idle → 被空闲回收树杀，13 份子代理结果丢失），本次是同一根因在另一引擎的复现。次生三处：① 权威结算在「catalog 未认领」时提前 `return`，已知 childId 却没结账 → 永久存活；② 子会话终态若立即清账，会抢在结果正文前触发完成通知；③ 迟到回执可能把已终态的子代理重新挂上一笔永不到账的活。
- **修复模式**：**派发即 keyed 登记、终态 keyed 结账、兜底只清计数不伪造终态**。① 回执命中 continuable 形态即 `register(childId)`（键=子会话 id，与 one-shot 的作业 id 分开）；② 权威结算**先结账再收卡**，未认领的 childId 同样结账（`settle` 未命中即空转、不广播）；③ 子会话 `turn/end` 只作**宽限兜底**（延时后再清计数，不伪造卡片完成、也不抢先报喜），`turn/start` 撤销兜底（续跑不算终态），普通正文/工具事件不得武装兜底；④ 迟到回执用「已见终态」集合挡住；⑤ 只用 keyed `settle`，**不开 pending 通道、不用匿名补偿减记**（否则会把别人的存活数误清）。
- **错误示例**：
  ```ts
  // ❌ 只对 one-shot 作业入账；continuable 回执只落文案 → 计数恒 0
  if (SUBAGENT_BACKGROUND_RE.test(body)) this.bg.register(jobId);
  if (SUBAGENT_CREATED_RE.test(body)) { /* 只发回执卡，未入账 */ }
  ```
- **正确实现**：
  ```ts
  // ✓ 派发即 keyed 登记；权威结算先结账（未认领也结）；子会话终态只作宽限兜底
  this.subagentBackground.register(continuableId, title);
  // 权威结算：先结账，再决定是否收卡
  this.subagentBackground.settle(childId);
  ```
- **回归锚点/守卫**：`src/main/engine/dsh/DshAdapter.subagent.test.ts` —— ① 回执入账后 `alive=1` 且主回合 `backgroundPending=true`；② 权威结算 keyed 出账且重复结算不重复减记；③ 结算通知丢失时子会话终态宽限后只清计数、不伪造卡片完成；④ 宽限内权威结算抢先到达则撤销兜底定时器；⑤ catalog 未认领时权威结算仍清账；⑥ 宽限内 `turn/start` 续跑撤销兜底、下一回合终态重新武装；⑦ 普通子流活动不得武装兜底；⑧ 迟到回执不得重新挂账。one-shot 作业另有用例断言 `started → terminated` 计数闭环。共享账本不变量见 `src/main/engine/backgroundLedger.test.ts`。
- **相关模式**：契约 199 记载的 claude workflow 同型事故（2026-10-08，workflow 未入账被空闲回收树杀）—— 同一根因的两次跨引擎复现，说明「后台派发一律入共享账本」必须由门禁或锚点长期看守，不能只靠人工记忆；BP-ENG-001 / BP-ENG-009 同属「引擎适配层装配与身份口径」家族。
