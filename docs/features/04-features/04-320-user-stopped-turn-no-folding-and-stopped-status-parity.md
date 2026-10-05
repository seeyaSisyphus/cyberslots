# 4.320 用户主动停止回合过程块保留现场与已停止状态对齐（取消回合整轮不折叠 · 根除停止后工具卡蒸发 · 双端统计行 interrupted 收口 · 契约 328）

## 1. 业务背景与用户诉求

用户在会话执行中途点击「停止」（`session.cancel`）中止正在执行的回合时，附实拍截图提请报障：
- 「这句话本来底下是有工具调用的，我主动停止后，工具调用就没显示了。这是问题吗？」
- 截图现场展示：正文最后一句话下方原本正在执行一系列 Bash 命令工具卡（如停服、改文件、查状态等），用户手动点击停止按钮后，回合立即收尾并生成了统计行（`↑ 1.38M · ↓ 5.9k · 142.2 t/s · 3m 41s · ¥1.06`），但正文底部的所有工具调用卡片瞬间从视野中彻底消失，原地只留下最后一句正文与统计行，给用户造成“刚才调用的工具被丢弃抹除”的认知倒错。

---

## 2. 根因剖析与黄金判据

排查与落盘消息反解证实，**工具卡数据未丢失**（快照中 5 张工具卡均完好以 `completed` 终态持久化在磁盘），但触发了严重违背用户心智的体验缺陷：

1. **根因归因（功能设计遗漏：回合折叠未对「主动停止」分流）**：
   - 回合过程块折叠函数 `foldFinishedTurns`（`src/shared/turnFold.ts`）在设计时，判定准入仅依赖 `turnEnds.has(key)`（即该回合是否存在 `turn_end` 封闭标记），**完全未识别 `stopReason`**；
   - 无论是正常生成完毕（`end_turn`）、出错退出（`error`）还是用户主动喊停（`cancelled` / `interrupted`），一律强行把整回合的所有思考块与工具卡折叠收拢为单行 `Worked for Xm Xs`；
   - 叠加既有折叠行的锚定机制：折叠行恒定钉在**本回合首个过程块的位置**（紧随用户提问气泡之后）。对于耗时数分钟、穿插多段正文的长回合，折叠行落点距离用户停止时正盯着的末尾工具卡有整屏甚至数屏之遥；
   - 用户主动点击停止，核心意图恰恰是**介入现场、检查当前究竟执行到哪一步、工具调用输出了什么**；而系统收尾后不仅未保留现场，反而将工具卡全部抽走并移至屏幕上方的折叠行内，导致视口内工具卡凭空“蒸发”，原地什么都不剩。
2. **状态前缀口径遗漏（`stopReason === 'interrupted'` 漏网）**：
   - 回合统计行（桌面 `MessageItem.tsx` 的 `TurnStats` 与移动端 `TurnParts.tsx` 的 `TurnStats`）在渲染状态前缀时，此前仅写死判断 `msg.stopReason === 'cancelled'` 才前缀「已停止」；
   - Claude 引擎等适配器在处理用户中止时，线网上真实回报并落库的收尾标识为 `interrupted`；
   - 导致中断回合的统计行完全没有「已停止」标识，整回合在界面上没有任何中断标记，视觉上与正常收尾毫无二致。
3. **黄金判据与决策**：
   - 属于**功能设计遗漏与收口**：系统设计时漏掉了「用户主动喊停 = 保留现场排查」的关键心智模型，且状态词判定存在单引擎硬编码遗漏；
   - 收口决策：**用户主动停止的回合整轮不折叠**。所有过程块（思考块、工具组、文件编辑卡等）按原始先后顺序 100% 完整保留在原地；工具组与思考块自身保持既有的紧凑二级折叠（`Thought for Ns` / `Ran N commands`），既不破坏现场拓扑，也不会无界撑爆版面；双端统计行统一对齐「已停止」前缀。

---

## 3. 核心落地细节

### 3.1 跨端共享纯逻辑真源（`src/shared/turnFold.ts`，契约 24/328）

在跨端纯逻辑真源模块中抽象单一真源判据，并对折叠入口实施硬门控：

1. **新增 `isUserStoppedTurn` 纯函数导出**：
   ```ts
   /** 用户主动停止的回合收尾词汇（omp/codex 'cancelled'、claude 'interrupted'）。
    *  消费点：foldFinishedTurns 的「中断回合不折叠」门控 + 双端统计行「已停止」
    *  前缀（桌面 MessageItem TurnStats / 手机 TurnParts）——判据只许这一份。 */
   export function isUserStoppedTurn(stopReason: string | undefined): boolean {
     return stopReason === 'cancelled' || stopReason === 'interrupted';
   }
   ```
2. **`foldFinishedTurns` 注入停止门控**：
   - `turnEnds` Map 扩展记录 `stopReason?: string`；
   - 在迭代回合折叠判定时，若检测到 `isUserStoppedTurn(end.stopReason)` 直接 `return false`：
   ```ts
   // 用户主动停止的回合不折叠（保留现场）——整回合所有条目原样保留原位。
   if (isUserStoppedTurn(end.stopReason)) return false;
   ```
   - 彻底跳过 `Worked for` 折叠行的生成，该回合内所有流项（思考、工具组、独立工具卡、正文段）完整按原位输出。

### 3.2 桌面端统计行状态词对齐（`src/renderer/src/components/MessageItem.tsx`）

桌面端 `TurnStats` 中，将原有的单值匹配：
```tsx
// 改造前
if (msg.stopReason === 'cancelled') parts.unshift(t('msgStopped'));

// 改造后
if (isUserStoppedTurn(msg.stopReason)) parts.unshift(t('msgStopped'));
```
完整覆盖 `cancelled`（omp / codex）与 `interrupted`（claude）双形态，确保中止回合必带「已停止」前缀。

### 3.3 移动端统计行状态词同构（`mobile/src/components/TurnParts.tsx`）

移动端 `TurnStats` 同构引入 `isUserStoppedTurn` 统一真源：
```tsx
// 改造前
if (msg.stopReason === 'cancelled') metaParts.push('已停止');

// 改造后
if (isUserStoppedTurn(msg.stopReason)) metaParts.push('已停止');
```
消除跨端口径分裂。

---

## 4. 验证与回归断言

1. **真实历史会话数据回放验证**：
   - 使用用户当事会话 `00000000-0000-4000-8000-000000000102`（my-gateway）的真实落盘数据（102 轮真实长文本与工具调用）运行全套生产渲染管线：
   - 改动前：当事第 102 轮被折叠成 `WORKED(102#0)` 挪到提问下方，导致视口末尾工具卡消失；
   - 改动后：第 102 轮条目序列呈现为：
     `user#102 | thinking#102 | text#102 | tools#102 | text#102 | tool_call#102 | ask_user#102 | thinking#102 | text#102 | tools#102 | text#102 | tools#102 | turn_end#102`
     所有工具卡与思考块全部原位保留，无 `WORKED` 折叠项；而正常完成的第 101 轮与第 103 轮依然稳定生成 `WORKED(101#0)` 与 `WORKED(103#0)`。
2. **单元测试与可失败性反向自检（契约 203）**：
   - `src/shared/turnFold.test.ts` 新增 5 项单测，全面覆盖：
     - `isUserStoppedTurn` 判据对 `cancelled` 与 `interrupted` 正确返回 true，其余值（`end_turn`、`error`、`background`、undefined）返回 false；
     - `stopReason='interrupted'` 回合整轮不折叠；
     - `stopReason='cancelled'` 回合整轮不折叠；
     - 中断回合带最终正文时中间过程与过渡文本原样保留不被吞并；
     - 同一会话内中断回合与正常回合混排时「中断不折、正常照折」的隔离性。
   - **契约 203 可失败性反向自检**：临时注销 `isUserStoppedTurn` 门控，4 项折叠测试全部精确变红转 FAIL；恢复后 81 项测试全绿 PASS。
3. **全工程类型检查与门禁**：
   - `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）：全部 PASS 零错误。

---

## 5. 契约沉淀与架构防漂移

规范沉淀至根目录 `AGENTS.md`：
- **契约 328（用户主动停止回合过程块保留现场与已停止状态对齐契约）**：明确用户主动停止（`isUserStoppedTurn`，涵盖 `cancelled` 与 `interrupted`）的回合必须跳过 `Worked for` 二次折叠，所有过程块与文本段按原始时序原位保留，忠实反映中断前的真实工作现场；双端统计行必须基于同一纯函数判据前缀展示「已停止」，严禁单侧写死单个字面量导致跨引擎中断标识缺失。
