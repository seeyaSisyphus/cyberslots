# 4.241 双端归档会话批量删除全局互斥闸与实时进度及随时中止体系 · 单一中枢 runDeleteFlow · 实时对账防误杀 · 全局排他锁 · 随时停止中断与结算汇报 · 清空全部独立模态确认面 · 契约 188

## 1. 业务背景与用户痛点

在 CyberSlots 的多引擎协同、赛马推演与日常任务分发场景中，用户随着使用深度的增加往往会积累海量（数百乃至上千条）已归档会话。在之前的版本中，系统虽然在桌面端（`ArchivedView.tsx`）与移动端（`ArchivePage.tsx`）逐步补齐了单条滑动/按钮删除、按天清理（`ArchiveCleanupSheet`）以及项目批量多选删除能力，但在处理这些高危不可逆的物理销毁操作时，暴露出了一系列严重的安全隐患与体验缺失：

1. **盲盒式批量删除，用户极度缺乏知情权**：无论是「清空全部」、「按天清理」还是「批量删除」，原逻辑均是一次性启动异步循环，界面仅有一个泛化的 Loading 状态或按钮置灰；在面对几百上千条会话时，用户完全不知道当前删除了多少条、还剩多少条，整个人机交互处于完全失控的「盲盒」状态；
2. **缺乏中途停止中止机制（不可撤销死锁）**：批量删除一旦触发，就会一直硬跑直到全部结束。若用户在开跑后突然意识到误点、或者改变主意想保留剩余尚未被删的会话，界面上没有任何「停止」或「中止」按钮，用户只能眼睁睁看着所有会话被全部清空；
3. **快照驱动缺乏实时对账，存在误杀严重风险**：原先的删除循环完全依赖触发时刻截取的会话 ID 数组快照进行 `for...of` 遍历；如果某条会话在删除批处理进行途中被用户在另一端（如桌面端在跑清理时、手机端正好点进某条会话进行了「还原」），或者后台任务/其它操作改变了其归档状态，旧逻辑依然会把已还原的活跃会话强行物理删除，造成灾难性的「会话误杀」；
4. **全局排他互斥锁缺失，并发操作导致状态撕裂**：各删除入口之间缺乏统一互斥锁，在清空全部在途时，列表中的单行「还原/删除」按钮、组头「清空本组」、批量选择框乃至清理抽屉依然能够被点击；移动端在删除在途中未拦截左右滑动手势与系统物理返回键，用户误滑或手势返回会直接退出界面，导致后台孤儿流程悬挂或状态不同步；
5. **「清空全部」确认级别脆弱**：桌面端此前的「清空全部」仅仅依靠行内按钮的 3 秒二段武装（再次点击确认），对于动辄销毁全部归档数据的毁灭性操作而言，二段武装极易因鼠标快速双击而手滑误触发，缺乏独立、明确且带有不可逆后果与操作声明的正规确认面。

---

## 2. 根因分析与判据结论

- **黄金判据归类**：**功能设计遗漏与高危不可逆操作生命周期收口**。
- **根因判定分析**：
  原系统虽然规划了数据物理删除的底层通道（`deleteSession` IPC/RPC），但在构建批量管理交互时，仅仅按「启动循环 $\to$ 等待全部 Promise 结束」的线性理想模型设计，**系统设计时整体漏掉了高危批量操作全生命周期所必须具备的实时对账、进度透出、中途可停止中止、全局单飞排他互斥与独立安全确认面**：
  - 遗漏了实时对账机制，导致快照与实时内存脱节，引发误杀风险；
  - 遗漏了用户中途叫停的控制权设计，剥夺了用户的止损能力；
  - 遗漏了全局排他互斥闸门，放任并发写冲突与移动端未决退出；
  - 遗漏了最高危全量清空动作的独立模态确认设计。

---

## 3. 全链路落地细节与架构设计

### 3.1 单一中枢执行器 `runDeleteFlow` 与单飞互斥闸门

桌面端与移动端彻底废除原先散落在「清空全部」、「按天清理」、「批量删除」、「清空本组」与单条删除等各处独立的 `for` 循环，统一抽象并收归为唯一的删除流程中枢执行器 `runDeleteFlow`：

1. **统一流程类型定义（`ArchivedView.tsx`）**：
   ```ts
   /** 删除流程类别：父级三类批量流程（清空全部 / 按天清理 / 批量删除）与两个子级入口（单行删除 / 清空本组）。 */
   type DeleteFlowKind = 'clearAll' | 'cleanup' | 'batch' | 'row' | 'group';

   /** 流程运行态：实时追踪进度 */
   interface DeleteFlowState {
     kind: DeleteFlowKind;
     key?: string; // row 对应 sessionId，group 对应组 key
     current: number;
     total: number;
   }

   /** 流程收尾汇总：明确区分 deleted、failed、kept 与 aborted */
   interface DeleteOutcome {
     kind: DeleteFlowKind;
     deleted: number;
     failed: number;
     kept: number;
     aborted: boolean;
   }
   ```
2. **同步锁单飞保障**：
   - 引入 `flowRef = useRef<DeleteFlowState | null>(null)` 与 `activeFlow` 状态协同；
   - 任何入口调用 `runDeleteFlow` 时，首行同步查验 `if (flowRef.current) return null;`，即便在同一 React 渲染帧内发生高频连点，也能实现 100% 绝对阻断，确保同一时刻全应用严格仅允许单一删除流程运行；
   - 流程开始时重置中止标记 `abortRef.current = false`，初始化实时进度 `0/total`。

### 3.2 实时对账防误杀机制（Recheck Live State）

在遍历目标会话集合的每一次循环迭代开始前，必须现场重新查验 Live Store 中的权威数据，执行防御性对账：

```ts
// 桌面端：在每条执行 deleteSession 之前重查 live store
const live = useChatStore.getState().sessions.find((s) => s.id === session.id);
if (!live || !live.archived) {
  // 会话已在在途期间被另一端或本端还原，或者已被其它操作物理移除
  // 必须立即跳过真实删除，计入保留（kept）
  kept += 1;
  continue;
}
```

- **移动端同构对账**：移动端在 `for (const id of ids)` 迭代内部，同步查验 `useRemoteStore.getState().archivedSessions`，确认目标依然存在且处于归档列表之中，未命中直接 `continue`；
- **防误杀效果**：彻底杜绝「用户在 A 端启动清空，并在 B 端紧急点进某重要会话还原后，该会话仍被 A 端旧快照随后删除」的数据灾难。

### 3.3 实时进度可视化与随时中止机制（Progress & Safe Abort）

1. **就地实时进度指示器（`DeleteProgressInline` / 移动端吸顶横幅）**：
   - 每完成一条物理删除，原子递增 `processed` 计数并刷新 `activeFlow: { ...activeFlow, current: processed }`；
   - **桌面端三处就地渲染**：根据触发来源精准挂载：
     - 清空全部 / 按天清理：在确认弹窗底部操作区就地变形呈现；
     - 批量删除：在顶部批量操作栏就地呈现；
     - 清空本组：在该项目组头部就地呈现；
     - 标题栏：全局常驻兜底进度展示；
   - **移动端列表吸顶横幅**：在归档列表容器正上方渲染醒目的进度条卡片，展示 `正在删除 X/Y`；
2. **随时停止（Abort）机制**：
   - 进度指示器旁常驻「停止」按钮；
   - 用户点击后立即置灰按钮并切换为「停止中…」（`abortPending: true`），同时置位 `abortRef.current = true`；
   - 循环体在每一项删除完成后查验 `if (abortRef.current) { aborted = true; break; }`；
   - **安全收尾纪律**：中止生效于会话与会话之间，当前在途的单条 IPC/RPC 物理删除自然平稳收尾（主进程/底层系统删除不可硬性截断），杜绝产生残留脏碎片；
3. **结算汇报与结果条（Outcome Summary）**：
   - 中止后，未处理的会话以及被实时对账跳过的会话全部安全计入 `kept`；
   - 桌面端通过独立的汇总卡片呈现：
     - 中止态：「已中止：已删除 N 条，保留 M 条」；
     - 成功态：「已删除全部 N 条会话」；
     - 包含失败态：「删除完成：N 条成功，M 条失败」；
   - 移动端通过精确参数化的 Toast（`archivedDeleteStoppedToast`）向用户清晰反馈中止与保留条数。

### 3.4 全局排他互斥锁（`deletingAny` & `locked`）与操作阻断

当 `activeFlow !== null`（或移动端 `locked`）处于激活态时，界面所有可能引发写冲突或破坏删除流程的交互全量加锁：

- **桌面端互斥矩阵**：
  - 会话行内部的「还原」与「删除」按钮一律挂载 `disabled={deletingAny}` 置灰禁用；
  - 项目组头的「清空本组」垃圾桶按钮置灰禁用；
  - 顶部「批量选择」模式开关、全选复选框、批量还原与批量删除按钮全部锁定；
  - 「按天清理」日历入口禁用，清理抽屉内的预览与执行按钮锁定；
  - 顶栏「清空全部」按钮禁用；
  - 归档弹窗右上角 X 关闭按钮与键盘 `Esc` 键拦截（在途期间禁止通过关闭弹窗逃逸）；
  - **只读操作放行**：点击卡片整行打开查看会话历史保持可用，满足用户在删除在途期间排查内容的需求。
- **移动端互斥与手势/返回键拦截**：
  - `locked = deletingAny || batchRestoring || singleCommitting`；
  - 卡片左右滑动手势（轻滑露出按钮与深滑直接提交）在 `locked` 期间全部阻断（`if (locked) return;`）；
  - 底部吸底批量操作栏、按天清理抽屉、清空全部按钮与下拉刷新全量禁用；
  - 挂载 `useBackIntercept(locked, () => {})`，在删除在途期间物理返回键与手势返回被无害拦截，杜绝用户中途退出导致数据断层。

### 3.5 「清空全部」独立模态确认面升级

桌面端彻底移除此前依赖 `ConfirmTrashButton` 行内二段武装的清空设计，升级为标准化居中模态弹窗（`clearAllConfirmOpen`）：

1. **高危警示与知情声明**：
   - 弹窗标题：`永久删除全部 N 个归档会话？`；
   - 正文警示：明确告知该操作将永久销毁所有归档会话及其关联数据且不可恢复；
   - 止损声明：明确提示「删除过程中可随时点「停止」，未处理的会话会被安全保留」；
2. **就地变形进度面板**：
   - 点击红色实底「确认删除」按钮后，弹窗**不关闭**，而是底部操作按钮平滑替换为 `DeleteProgressInline` 进度面板（展示当前进度与「停止」按钮）；
   - 执行完毕或用户点击中止后，弹窗平滑退出，并在列表上方展示汇总横幅。
3. **按键防误触规范（`ConfirmTrashButton.tsx`）**：
   - `ConfirmTrashButton` 补充 `disabled?: boolean` 属性；在处于外部互斥锁激活时，点击仅置灰、不进入 3 秒武装计时，杜绝连带误触。

### 3.6 移动端批量运行态上移 store · 逐条静默与收尾一次汇总 · 删除期防误跳出（契约 755，2026-12-02）

- **背景与用户诉求**：用户报「手机端触发了清理归档对话，一共要清理 300 多，顶部不停地弹出『已删除归档对话』的提示。离开归档对话页再回去，删除的进度行就不显示了。」
- **根因与判据：功能设计遗漏（同一系统的两处缺口，收口补齐）**
  1. **提示口径未按批量规划**：契约 188 规划了单飞互斥 / 实时进度 / 可中止，**未规划**「批量流程里逐条删除该不该各自报提示」。单条 `deleteArchivedSession` 自带 `archivedDeleteToast`，批量循环直接复用它 ⇒ 300 条清理由此弹 300 次顶部 Toast（每次覆盖上一条并重置 2.5s 定时器，视觉上就是全程不停闪）。
  2. **在途运行态住在页面闭包里**：`cleaning` / `stopRequested` / `abortRef` / `runningRef` 与异步循环都定义在 `ArchivePage` 组件内，而 `App.tsx` 用 `key={route.page}` 换页 ⇒ 离开 `#archive` 整页卸载，**循环不会停**（继续在已卸载闭包里逐条删，于是切到别的页面也照弹 toast），重挂载的新实例 `cleaning` 归零 ⇒ 进度横幅、停止按钮、互斥锁全丢；更糟的是新实例 `locked = false`，用户可以再触发一轮批量删除，直接破坏契约 188 的单飞闸。
  3. **返回键只拦一次**：`useBackIntercept(deleting, …)` 只压入一条虚拟历史帧，首次 `popstate` 被消费后 `entries` 已空且不会重装，连按两次返回即可离开归档页。
- **落地细节**
  1. **store 级单飞执行器（新增 `mobile/src/store/archiveBatchActions.ts`）**：`runArchiveDeleteFlowAction` / `stopArchiveDeleteFlowAction` / `runArchiveBatchRestoreAction` 三个纯执行器 + `bumpArchiveBatchEpoch()`；单飞判据为「已有在途 flow / 正在批量还原」，每条执行前按 live `archivedSessions` 重新对账（已还原或已在他处删除的目标跳过），逐条删除/还原一律传 `{ toast: false, refresh: false }`，**收尾只按「中止 / 部分失败 / 清空全部 / 按天清理」四态各弹 1 条汇总提示**并按需刷新一次归档列表；`archiveBatchEpoch` 换代（换主机 / 解绑 / 撤销配对）令旧循环在下个边界静默退出，不覆盖新状态、不误弹旧主机完成提示。
  2. **运行态托管进 store（`mobile/src/store/remoteStore.ts`）**：新增投影字段 `archiveDeleteFlow`（`{ kind, current, total, stopRequested }`）与 `archiveBatchRestoring`，以及 `runArchiveDeleteFlow` / `stopArchiveDeleteFlow` / `runArchiveBatchRestore` 三个 action；`deleteArchivedSession` / `restoreArchivedSession` 增可选 `{ toast, refresh }`（默认均为 `true`，单条删除/还原行为与文案完全不变）。`setPairingTarget` / `unpair` / `client.onRevoked` 递增批量代次，并在 `mobile/src/store/remoteHostProjection.ts` 的 `buildHostProjectionResetPatch` 里一并复位这两个字段（跨主机不残留别人的删除进度）。
  3. **归档页退化为纯投影（`mobile/src/pages/ArchivePage.tsx`）**：`cleaning` / `deleting` / `stopRequested` / `locked` 全部由 store 派生 ⇒ 重挂载即恢复「正在删除 X/Y」+ 停止按钮 + 全局互斥；命中在途态时跳过挂载刷新（防与逐条变更竞态闪回）；删除期锁死卡片点击与 Enter / Space、工具栏搜索按钮与搜索结果跳转、分组全选、预览横幅退出、多选底栏（含「完成」）、两个确认弹窗的关闭回调；流程结束回到本页时自动退出多选模式。
  4. **返回键持续拦截（`mobile/src/hooks/useBackIntercept.ts`）**：`useBackIntercept` 新增第五个可选参 `rearmKey`（`useEffect` 依赖追加该键，`usePageBack` 仍只依赖 `[active]`）；归档页用 `busyBackTick` 在每次被吞掉的 `popstate` 上 +1 触发重装，连按返回始终停留在归档页，流程收尾后由 hook 自行回收虚拟历史记录。
- **涉及文件**：`mobile/src/store/archiveBatchActions.ts`（新增）、`mobile/src/store/remoteStore.ts`、`mobile/src/store/remoteHostProjection.ts`、`mobile/src/store/remoteStore.archiveBatch.test.ts`（新增）、`mobile/src/pages/ArchivePage.tsx`、`mobile/src/pages/ArchivePage.test.tsx`、`mobile/src/hooks/useBackIntercept.ts`、`mobile/src/hooks/useBackIntercept.test.tsx`。
- **验证结果**：定向 `npx vitest run` **10 文件 / 84 例全绿**（`ArchivePage` 17、`ArchivePage.searchSwipe` 3、`useBackIntercept` 17、`remoteStore.archiveBatch` 5、`remoteStore.archiveEcho` 9、`remoteStore.archiveRace` 4、`remoteStore.digests` 5、`remoteStore.persist` 10、`App.toast` 3、`test/integration/remoteSyncFaults` 11）；新增锚点钉住「批量删除 5 条只弹 1 条汇总 / 单条仍弹单条提示」「部分失败循环内不弹失败 toast 且只刷新一次」「批量还原只弹 1 条并各刷新一次」「在途 `unpair` 复位进度且旧循环静默退出、零旧提示」「离开归档页再返回后进度 2/3 与停止按钮、互斥锁原样恢复且仍可中止」「删除在途点卡片 / 按 Enter / 连按系统返回都不离开归档页」；`npm run typecheck:node` / `typecheck:mobile` / `typecheck:tests` **exit 0**（`typecheck:web` 的 tsc 段被并行会话在途文件 `src/renderer/src/hooks/useBackgroundRunningIds.test.ts` 的 2 个 `TS2353` 中断，其后的 23 项静态治理守卫单独实跑全部通过）；涉改 8 文件 `oxlint` **0 warning / 0 error**；`npm run verify:artifacts` 通过；按契约 417 **未跑全量**。
- **待用户实测**：手机端归档页一次清理 300+ 条 → 顶部不再逐条闪「已删除归档对话」，收尾只出现 1 条汇总；删除中点卡片 / 搜索 / 连按系统返回都留在归档页；用地址栏或别的方式离开 `#archive` 再回来，进度行与「停止」仍在且可继续中止。

---

## 4. 研发与设计契约强制固化（`AGENTS.md`）

本项高危删除流程收口与安全防御规则已正式写入根目录 `AGENTS.md`，作为全平台后续不可逆数据管理的设计契约：

> **188. 双端归档会话批量删除全局互斥闸与实时进度及随时中止契约（强制）**：桌面端（`ArchivedView`）与移动端（`ArchivePage`/`ArchiveCleanupSheet`）所有破坏性删除流程（清空全部/按天清理/批量删除/清空本组/单条删除）必须统一收归单一中枢执行器（`runDeleteFlow`），严格遵循 `flowRef`/`activeFlow` 全局排他互斥锁（在途期间全面禁用滑动手势、行内与组头操作、批量入口、刷新与返回键/Esc 导航）；每条删除前必须实时重查 live store 对账（跳过已还原或已移除会话防误杀）；全程就地展示实时进度（`正在删除 X/Y`）并常驻提供停止按钮（点击置灰防连点，在循环边界安全中断且在途当前项自然收尾，明确结算汇报）；清空全部必须采用独立模态确认面明确不可逆风险与可随时中止声明，严禁仅凭按钮二段武装直接开跑。

---

## 5. 自动化测试与全量回归保障

为保障中枢执行器、状态机互斥与停止机制的绝对可靠，双端均补齐了高密度的组件级单元测试：

### 5.1 桌面端测试用例（`src/renderer/src/components/ArchivedView.test.tsx`）

- **用例 1：清空全部模态确认、实时进度流转与随时停止中止**：
  - 模拟包含 2 个归档会话的场景，通过挂起 `deleteSession` 探测在途状态；
  - 点击「清空全部」断言独立确认弹窗弹出、警示文本与中止声明正确展示；
  - 点击确认删除，断言进度面板呈现「正在删除 0/2」且 `deleteSession` 首条在途；
  - 点击「停止」按钮并放行在途删除，断言循环提前中止、`deleteSession` 仅调用 1 次，Store 中安全保留剩余的 `s-2`，界面准确提示「已中止：已删除 1 条，保留 1 条」；
- **用例 2：删除过程中实时对账跳过中途还原会话（防误杀测试）**：
  - 在第一条删除在途期间，通过 Store 状态模拟另一端将 `s-2` 还原为 `archived: false`；
  - 放行第一条删除后，断言执行器自动识别 `s-2` 状态变化并跳过物理删除；
  - 最终断言 `s-2` 成功保留在 Store 中，验证防误杀机制有效；
- **用例 3：删除执行在途期间全入口全局排他锁定**：
  - 断言在删除在途时，行内还原与删除按钮、组头清空按钮、批量选择开关等全部处于 `disabled === true` 状态，点击不派发任何写操作。

### 5.2 移动端测试用例（`mobile/src/pages/ArchivePage.test.tsx` & `ArchiveCleanupSheet.test.tsx`）

- 断言移动端删除在途时列表顶部常驻渲染进度横幅与「停止」按钮；
- 断言移动端点击「停止」后触发 `archivedDeleteStoppedToast` 精确汇报保留条数；
- 断言清理抽屉文案包含「删除过程中可随时中止，未处理的部分会保留」；
- 模拟滑动手势与点击，断言 `locked` 状态下深滑与轻滑完全无法触发删除或还原。

### 5.3 全量验证结果

| 验证项 | 验证命令 | 结果 |
|---|---|---|
| 桌面端归档管理测试 | `npx vitest run src/renderer/src/components/ArchivedView.test.tsx` | **6/6 passed (100%)** |
| 移动端归档管理测试 | `npx vitest run mobile/src/pages/ArchivePage.test.tsx mobile/src/components/ArchiveCleanupSheet.test.tsx` | **11/11 passed (100%)** |
| 全仓自动化测试套件 | `npx vitest run --exclude "tmp/**" --exclude "node_modules/**"` | **321 个测试文件 / 2346 项用例全部绿灯** |
| 前端类型检查与架构守卫 | `npm run typecheck:web` | **0 错误，482 个文件 hooks-guard 全部通过** |
| 移动端类型检查 | `npx tsc --noEmit -p mobile/tsconfig.json` | **exit 0，零错误通过** |
