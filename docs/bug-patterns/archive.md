# Bug Pattern Registry（历史归档）

> 本文件存放已由门禁/单测稳定覆盖或 90 天未复发的历史避坑模式（共 123 条）；默认不加载，需要历史追溯时按关键词 grep 检索。
> 活跃模式见 [index.md](index.md)；维护规则见 [README.md](README.md)。
> 单文件预算 ≤ 256 KB（超限后按年切分 `archive-YYYY.md`）。

## 已归档模式


| ID | 症状 | 次数 | 域 | 修复模式 | 归档日期 | 备注 |
|---|---|---:|---|---|---|---|
| BP-ENG-017 | 取消终态通知未识别，后台账本永挂、等待队列不自动发出 | 1 | engine | 终态回执枚举 finished / was canceled 全变体并与发送者同源校验；取消态不期待接续回合 | 2026-12-24 | 原状态：⚠️ 观察中；最后出现 2026-11-15；为守活跃表 ≤30 迁入归档 |
| BP-ENG-013 | 录制器按内容嗅探决定脱敏，把审批选项令牌化，回放把伪影固化成期望 | 1 | engine | 脱敏只按帧类型/字段名/枚举白名单，禁按 title 文案分支；`snapshot.json` 记脱敏策略版本，重录后逐条人审期望 | 2026-12-24 | 原状态：⚠️ 已重录纠偏，嗅探待收敛；最后出现 2026-11-11；为守活跃表 ≤30 迁入归档 |
| BP-ENG-046 | 共享宿主换代输入各调用点手拼，漏字段致启动窗口抖动重启 | 1 | engine | 换代输入收口唯一构造函数（全字段同源），调用点禁手拼；同输入不换代回归 | 2026-12-23 | 原状态：✅ 单测锚点（`DshServerHost.error.test.ts` / `dsh.plugin.test.ts`）；最后出现 2026-12-16；为守活跃表 ≤30 迁入归档 |
| BP-PROC-016 | 启动期只读一次进程归属元数据，Chromium 尚未迁入 app scope 即判「不适用」并静默跳过 | 1 | process | 归属元数据（`/proc/self/cgroup`）读取一律有界退避重试（累计 ~2.8s、unref 定时器）；终态必落结构化日志，禁首探未命中即静默返回 | 2026-12-23 | 原状态：✅ 单测锚点（`linuxSystemdOomPolicy.test.ts`）+ 真机探针；最后出现 2026-12-12；为守活跃表 ≤30 迁入归档 |
| BP-PROC-018 | 门禁自检判据放宽成全文匹配、跳过分支零断言，门禁静默变瞎（原重号 BP-PROC-013） | 2 | process | 只认 run 正文并按命令起始边界匹配 + 合成反例；跳过分支保留端到端断言 | 2026-12-22 | 原状态：✅ selftest（`run-gates` / `health-report`，相关 BP-PROC-001）；最后出现 2026-12-07；为守活跃表 ≤30 迁入归档 |
| BP-UI-024 | 浮层锚点首帧为 null 或已拆离，弹窗落到右上角 / 整卡角落 | 2 | ui | 读锚点前判 `isConnected`；稳定 getter + `MutationObserver` 重绑 | 2026-12-22 | 原状态：✅ 单测锚点（`PopoverSurface.test.tsx` / `sessionLinkUi.test.tsx`）；最后出现 2026-12-09；为守活跃表 ≤30 迁入归档 |
| BP-PROC-014 | BSD `ps` 多列写成一个 `-o pid=,ppid=`，后续列被吞成首列表头而只输出一列 | 6 | process | 每列单独一个 `-o`（`-o pid= -o ppid= …`，长命令加 `-ww`）；解析前先核列数，少列即当枚举失败 | 2026-12-22 | 原状态：✅ 单测锚点（`parentWatchdog` / `processTree` / `orphanSweep` / `hostOrphanSweep`）；最后出现 2026-12-04；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-010 | Playwright evaluate 收到字符串函数只求值不调用，脚本静默不执行 | 16 | browser | 统一 `invokePageFn` 编译自调用 IIFE + AST 静态守卫钉住字符串函数直传 | 2026-12-21 | 原状态：✅ 单测锚点（pageEval + AST）；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-UI-023 | 手写 CSS 后置高特异性覆盖 Tailwind 工具类，可点性光标态反了 | 2 | ui | 工具类后显式补 pointer / default / not-allowed 反向规则 + CSS 文本正则断言 | 2026-12-21 | 原状态：✅ 单测锚点（`sessionLinkUi.test.tsx` 正则）；最后出现 2026-12-09；为守活跃表 ≤30 迁入归档 |
| BP-COMPUTER-004 | Win32 后台投递按前台语义移植：漏调用、坐标系错、双击多发、修饰键提前抬起 | 4 | computer | 后台动作抽共用语义级真源并逐项对齐 Win32 契约（父客户区坐标 / 消息序列 / 修饰键 down-up 配对） | 2026-12-21 | 原状态：✅ 单测锚点（`DesktopSidecar.test.ts` / `ComputerService.test.ts`）；最后出现 2026-12-08；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-013 | 探测/验证返回空或异常时按成功放行，点击与填值报成功但未生效或落到别的节点 | 3 | browser | 只有哨兵 `kind` + `applied===true` 才算成功；探测/验证异常与 owner 认不出一律 fail-closed 回「结果未知」 | 2026-12-19 | 原状态：✅ 单测锚点（`bvtRound3Regressions` / `hitTestProbe` / `fillTrusted`）；最后出现 2026-12-05；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-008 | 异步回包只在成功路径校验代次，过期错误与无 turnId 事件仍改写进行态 | 3 | remote | 请求序号 + 回合代次在成功/失败两径同守卫；无 turnId 的边沿只许 starting 推进 | 2026-12-17 | 原状态：✅ 单测锚点（`SideChatOverlay.turnActive` / `remoteStore.subagentApply`）；最后出现 2026-12-05；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-007 | 多域刷新共用一个拉取代次，并发刷新抢先即整轮丢弃其余域快照 | 1 | remote | 代次按域拆（`refreshAll` / `sessionList` / `archived`），只让位被抢先的那一域，其余按各自同步车道落地；单路失败不连坐、被取代轮次不刷新鲜度 | 2026-12-15 | 原状态：✅ 单测锚点（`remoteStore.approvalsReconcile` / `archiveEcho` / `navigateRefresh`）；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-PROC-007 | 晋级门禁对结构变化/新增无基线场景无放行口，自检喂 CLEAN 假行使闸假绿 | 3 | process | 三处同源放行（structural-change/new-baseline 只降 REVIEW）；自检喂真实行级 BLOCKING | 2026-12-15 | 原状态：✅ 单测锚点（`scripts/engine-candidate-eval.test.ts` + doctor selftest）；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-ENG-039 | 旁路列表/落盘取证只在事件到达瞬间查一次，异步落盘未就绪被当作不存在 | 2 | engine | 未命中不判无：后续生命周期信号补拉 + 事件自报字段兜底；RPC 明确 `-32600`/`-32601` 才短路 | 2026-12-15 | 原状态：✅ 单测锚点（`CodexAdapter.subagentMetaFetch`）；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-012 | 多路使用方共享单布尔与单账本，互相掐断且标志粘滞为真 | 3 | browser | 引用计数 + 每次调用独立 in-flight 令牌，detach/销毁统一归零并补回滚 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-007 | 证据/挂起工具用调用意图或完成时刻代替权威状态，假截图、假当前文档、真网回退 | 4 | browser | 文档双阶段+请求时归属；截图 surface 语义必须真机像素验证；回执只报 provenance；hold 独立取消 | 2026-12-15 | 原状态：✅ 契约 595/596/605 + 单测锚点；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-UI-022 | 分通道冷却缺目标键时回落账户级字段，同号另一通道被误判 0% | 1 | ui | 有 `cooldowns` 映射只读 `cooldowns[channel]`（未命中即无冷却），仅无映射才回落 `cooldownUntil`；抽单一取冷却函数 | 2026-12-15 | 原状态：✅ 契约 599 / 700 + 单测锚点（`antigravity.test.ts`、手机 `+` 菜单胶囊）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-PROC-013 | 提交策略钩子用「暂存区 vs HEAD」取改动面，合并提交把上游继承的改动全算本次 | 1 | process | 合并态读 `MERGE_HEAD` 逐父 `merge-base --all` 判「上游单边干净继承」（暂存=父 ∧ 父改过 ∧ HEAD 未改）才豁免；evil merge / 双边 `--theirs` / criss-cross / unrelated 覆盖 / `--squash` 全拦，异常 fail-closed | 2026-12-15 | 原状态：✅ selftest（`commit-msg.mjs --selftest` 21 组反例）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-ENG-038 | WebSocket 在 `CONNECTING` 阶段被 `close()`，异步 error 落成主进程 `uncaughtException` | 1 | engine | 关闭前先挂空 `error` 监听，`CONNECTING` 走 `terminate()`、其余 `close()`；关闭期预期错误不外溢 | 2026-12-15 | 原状态：✅ 单测锚点（`DshServerHost.error.test.ts`）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-ENG-037 | 会话收口只清索引，已终态子代理转录 / 入参与结果正文随 adapter 生命期常驻 | 1 | engine | `onSessionSettled` 释放终态视图的 `transcript` / `taskPrompt` / `resultText`（仅留去重壳），在跑视图不动 | 2026-12-15 | 原状态：✅ 单测锚点（`ompSubagentBatch.test.ts`）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-ENG-036 | 流式每条 delta 对累计全文做前缀比对 / 整串 `trim`，`ConsString` 反复平坦化成 O(L²) | 1 | engine | 尾段增量走 O(1) `tryFoldTailAppend` 直出 `appendText`；前缀判定先比廉价标量键、末段才 `startsWith`；预览先切 400 字再 trim | 2026-12-15 | 原状态：✅ 单测锚点（`messageOps.test.ts`）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-ENG-001 | 合成 id 用适配器局部计数器，跨代重计后并进历史旧卡或静默不弹卡 | 2 | engine | 跨代复用同一 id 空间的合成 id 一律 `randomUUID`（toolCallId 走 `syntheticCardId`，提问流 flowId 同） | 2026-12-15 | 原状态：✅ 契约 326 + R6 守卫 + 单测锚点（`AntigravityAdapter.test.ts` 跨代重建）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-COMPUTER-003 | JXA 侧车把桥接语义当 ObjC：连发命令崩、窗口枚举空、授权后控件树仍空 | 1 | computer | C 函数先 `ObjC.bindFunction`、可空参数传 `$()`、`NSNotFound`/`NSRange` 数值化、容器元素 `ObjC.unwrap` | 2026-12-15 | 原状态：✅ 契约 759 + 单测锚点（`DesktopSidecar.test.ts`）；最后出现 2026-12-02；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-007 | 同 ownerKey 跨回合写意图共用单槽，旧回合结算释放新回合窗口，跨会话写被错领 | 2 | worktree | writeIntent 键加回合 `intentId`，空扫描只保留他回合意图；扫描异常 defer 回队首不丢 pending | 2026-12-15 | 原状态：✅ 单测锚点（`changeTracker.attributionRaces.test.ts`）；最后出现 2026-12-01；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-006 | 影子 git 继承宿主 `GIT_CONFIG_*` / pathspec 环境，非 0 退出折叠成未忽略，保护闸 fail-open | 2 | worktree | `gitEnv()` 单一净化 + `-c core.excludesFile=<受控空文件>`；`check-ignore` 三态，`unknown` 与「未忽略」禁同形 | 2026-12-15 | 原状态：✅ 契约 737 + 单测锚点（`shadowGit.test.ts`）；最后出现 2026-12-01；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-005 | 新建归属回执链乱序/半残/迟到即被采信，外部替换文件被洗白成 AI 新建 | 3 | worktree | 回执按 owner 首次登记顺序合并、完整覆盖且确定性 match 才采签；闭合/扫描/已结算回合按 `toolCallId` 回溯撤销 | 2026-12-15 | 原状态：✅ 契约 738 + 单测锚点（同上）；最后出现 2026-12-01；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-004 | 回退/撤销删除无「已证实 AI 新建」证明，外部同名重建文件被当新建删掉 | 3 | worktree | 建前登记 `confirmedCreated` + 现盘身份签名逐次复核，写删前零间距校验父链 symlink，不可判定即冲突拒动 | 2026-12-15 | 原状态：✅ 契约 738 + 单测锚点（`changeTracker.attributionRaces.test.ts`）；最后出现 2026-12-01；为守活跃表 ≤30 迁入归档 |
| BP-UI-021 | 全选判定拿 `textContent` 比 `Selection.toString()`，多行 / 带胶囊时全选被判成部分选择、带图复制丢图 | 1 | ui | 全选只比**同一序列化函数**对输入框与选区克隆片段的输出（换行 / 胶囊 / nbsp 同口径）；禁跨 API 比文本 | 2026-12-15 | 原状态：✅ 契约 740 + 单测 / 真实 Chromium 锚点；最后出现 2026-12-01；为守活跃表 ≤30 迁入归档 |
| BP-ENG-035 | 回合已收尾仍「执行中」：idle 守卫拿自增回合号当所有权被误判接管，流尾判据又漏透明项（plan / compact / 已作答审批） | 2 | engine | 幂等只认真实已发状态闩，收尾只看静默；流尾与呈现共用透明项谓词（含已作答 `permission`），禁用计数器判所有权 | 2026-12-15 | 原状态：✅ 契约 745 / 749 + 单测锚点（`ir.test` / `KimiKapAdapter` / `turnInvariantLedger` / `turnFold.test`）；最后出现 2026-12-01；为守活跃表 ≤30 迁入归档 |
| BP-ENG-034 | 默认值回填无条件覆盖调用方显式入参，用户明确指定的档位/模型被静默换掉 | 2 | engine | 默认只在入参缺省时补（`!req.effort` 才回落）；写回以主进程回包为准，禁渲染层二次盖章 | 2026-12-15 | 原状态：✅ 契约 734 + 单测锚点；最后出现 2026-11-30；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-003 | 影子 git 读取/写盘失败与「当时不存在」混同：悬空快照被当空串参与合并可删文件或置空，台账半截被当空覆盖 | 2 | worktree | 失败路径必须带可判别的载荷（`showChecked` 三态 `ok/missing/error`，`error` 转 conflict 拒改磁盘）；台账 `writeFileAtomicSync` + 损坏 `retainCorruptCopy` 留证并上抛事件；真实 Git 探测失败/HEAD 漂移必置 `checkFailed`，禁与「空仓 / 无提交」同形（固定 `LC_ALL=C`、buffer 同口径） | 2026-12-15 | 原状态：✅ 契约 615 / 717 + 单测锚点；最后出现 2026-11-28；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-006 | ask/降级横幅消隐态只在渲染层，切回/重进/乐观克隆按旧任务表重算即复活或丢标 | 4 | remote | 主进程给权威 `askPendingCount` / `askReturnPending`，消隐用客户端纪元；拉取带 `expectedPushGen` + `cursorAdvanced`，落地通知微任务延后 | 2026-12-15 | 原状态：✅ 契约 723 + 单测锚点（`xagentRemoteActions` / `BackgroundRail.xagent`）；最后出现 2026-11-28；为守活跃表 ≤30 迁入归档 |
| BP-ENG-033 | 子代理通知按裸 `childId` 去重 + 回合窗口跨过后一轮，多轮回报只首轮生效 | 4 | engine | 去重键带轮次（时间戳+正文摘要 / `swarm:seq`）；窗口按 ACP 交付证据判同回合，下一轮发问前先冲刷未读尾段 | 2026-12-15 | 原状态：✅ 单测锚点（`antigravitySubagentController` / `antigravityTranscriptWatch` / `AntigravityAdapter.continuation`）；最后出现 2026-11-28；为守活跃表 ≤30 迁入归档 |
| BP-UI-020 | 输入框收起落底瞬间先向上回弹 5px：落定切 block 触发 textarea 降部留白 | 1 | ui | 收缩态 slot/card 恒定 `flex-col`；占位盒高度扣除自身 `paddingTop` | 2026-12-15 | 原状态：✅ 契约 507 + 单测锚点（`SessionPage.expand.test.tsx`）；最后出现 2026-11-27；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-005 | 推流暂停态清理晚于帧差早退 + 单拍失败即翻公共状态，恢复后卡遮罩/周期闪烁 | 2 | remote | 状态清理/恢复先于任何早退判等；失败连续 2 拍才翻 paused（锁屏立即）；基线样本只在真发帧时刷新 | 2026-12-15 | 原状态：✅ 单测锚点（`ComputerService.test.ts` / `screenDiff.test.ts`）；最后出现 2026-11-27；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-004 | 多设备推流的状态去重串/健康戳/档位写回流级共享字段，第 2 台设备状态被吞、慢设备被拉回高码率 | 2 | remote | 一切按订阅粒度分账（每 sub 独立去重串/健康戳/ack 窗口）；流级档位取最保守 `Math.max`，停流清零 | 2026-12-15 | 原状态：✅ 单测锚点（`screencastHub.test.ts`）；最后出现 2026-11-27；为守活跃表 ≤30 迁入归档 |
| BP-PROC-011 | git 索引里仅大小写不同的两条目争同一物理文件，Windows 检出恒脏、diff 假变化 | 1 | process | 仓库卫生门禁按 `git ls-files` 小写归一套红且不进基线；修法 `git mv` 改名而非 `rm --cached` | 2026-12-15 | 原状态：✅ selftest（`verify-tracked-artifacts --selftest` 注索引反例）；最后出现 2026-11-27；为守活跃表 ≤30 迁入归档 |
| BP-PROC-010 | 脚本把本机路径直拼进生成的 JS 字面量，Windows 上反斜杠被当转义、门禁恒红 | 1 | process | 路径先 `\`→`/` 再 `JSON.stringify` 生成字面量，禁 `replaceAll` 直拼；selftest 必备带盘符与 `$` 的反例 | 2026-12-15 | 原状态：✅ 单测锚点（`pricingCheck.script.test.ts` + `pricing-check --selftest`）；最后出现 2026-11-27；为守活跃表 ≤30 迁入归档 |
| BP-UI-019 | 菜单行点击只绑在内层小胶囊上，点行标题 / 图标无响应（Plan / 权限 / 目标 / 塔四行同病） | 1 | ui | 整行容器承载动作 + 内层胶囊 `stopPropagation` 后复用同一回调；行内按钮不得作为唯一入口 | 2026-12-15 | 原状态：✅ 单测锚点（`Composer.layout.test.tsx` / `SessionComposerFooter.layout.test.tsx`）；最后出现 2026-11-26；为守活跃表 ≤30 迁入归档 |
| BP-RACE-004 | 状态守卫只判单一维度（会话存在 / 阶段），未区分「活跃角色 + 编排器托管在飞」，健康阶段被误打断或死锁无法停止 | 3 | race | 守卫三方对齐 `raceRoleActive` + `isRoleTurnSettling` + `isRaceResumingActive`；被阻断的角色 UI 必须恒 `canStop` | 2026-12-15 | 原状态：✅ 单测锚点（`RaceOrchestrator.{roleTune,preJudge}`、`RaceManager.settlingStatus`）；最后出现 2026-11-26；为守活跃表 ≤30 迁入归档 |
| BP-RACE-003 | 异步破坏性窗口（git 回退 / 重排）未代际化 + 未占锁，并发命令二次执行踩盘、旧回调回归覆盖新链 | 2 | race | 异步前同步升 `generation` + 占准备锁，窗口内改角色 / 放行 / 恢复一律拒收，`finally` 按代际释放 | 2026-12-15 | 原状态：✅ 单测锚点（`race.journey` J17/J19、`RaceOrchestrator.roleTune`）；最后出现 2026-11-26；为守活跃表 ≤30 迁入归档 |
| BP-ENG-045 | 确认/回显路径先消费后登记，因果绑定永久失效且平回滚制造幽灵条目（原重号 BP-ENG-022） | 3 | engine | 先预登记/绑号再消费（先 `onSteerConfirmed` 再 `flush`）；派生条件（`outbox` 项）不早删，失败路径配平回滚 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-25；为守活跃表 ≤30 迁入归档 |
| BP-UI-018 | 装饰弧线横向锚点按槽位中点/比例估，未取图标簇真实圆心，两端整体偏半格 | 2 | ui | 圆心 = `i×S + 图标簇偏移`（左缘 `w-16` ⇒ `i×S+32`）；1px 描边按 `borderWidth/2` 内缩，几何用例逐宽度断言描边中线 | 2026-12-15 | 原状态：✅ 契约 665 + 单测锚点（`RaceCircuit.test.tsx`）；最后出现 2026-11-24；为守活跃表 ≤30 迁入归档 |
| BP-ENG-032 | 同 `toolCallId` 的二次 `tool_call` 帧被推成两条，前条永久 `in_progress` 且步数翻倍 | 1 | engine | 按 `toolCallId` 原地 patch、未命中才 push；渲染层同 id 原地合并且不覆写 `toolAt` | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-24；为守活跃表 ≤30 迁入归档 |
| BP-ENG-031 | 诊断正文根因行按行首锚定，缩进 `Error:` 漏匹配只剩末 N 行栈尾 | 1 | engine | 根因提取容忍前导空白；就绪前失败抛 `EngineStartError` 归 `engine/ready`，不让通用归因标 `app.startup` | 2026-12-15 | 原状态：✅ 单测锚点（`DshServerHost.error.test.ts`）+ 契约 656；最后出现 2026-11-23；为守活跃表 ≤30 迁入归档 |
| BP-ENG-030 | 日志正则按子串嗅状态词，URL 里的 `v1internal` 被当 INTERNAL 凭空打红卡 | 1 | engine | 状态词前置 `\b` 且大小写敏感；只认执行器行，`fetchUserInfo` / `ListExperiments` 等后台 RPC 噪音排除 | 2026-12-15 | 原状态：✅ 单测锚点（`antigravityFailure.test.ts`）；最后出现 2026-11-23；为守活跃表 ≤30 迁入归档 |
| BP-ENG-029 | MCP 监听已建立但 endpoint 写失败仍标就绪，后续调用永远打旧端口 | 2 | engine | 资源初始化全成功后才发布就绪；失败关闭监听并清状态，补旧端口重试锚点 | 2026-12-15 | 原状态：✅ 单测锚点（mcpLoopback endpoint 写失败）；最后出现 2026-11-22；为守活跃表 ≤30 迁入归档 |
| BP-UI-017 | 离场动画窗口内不复核最新签名/禁用态，Toast 与落库不一致、撤销串批次 | 5 | ui | 统一离场状态机：到点复核状态、Promise 必结算、撤销锁在落库后才更新；Toast 只在落库成功后弹 | 2026-12-15 | 原状态：✅ 单测锚点（useRailDismiss 27 例）；最后出现 2026-11-21；为守活跃表 ≤30 迁入归档 |
| BP-UI-016 | 重置类 effect 挂载首帧即执行，清空刚初始化的收帧锚点/抽屉缓存 | 2 | ui | 重置只在 prev 键真变化时执行；锚点/缓存按当前集合回收，补「首帧不重置」与「重挂后重新起锚」用例 | 2026-12-15 | 原状态：✅ 单测锚点（BackgroundRailPill / CronRail）；最后出现 2026-11-21；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-003 | 逐实体推送事件被收进全局幂等回放去重，多实体交错互吞终态帧 | 1 | remote | 回放去重键必须按实体分（`parentSessionId`/`raceId`）；事件分类单一真源 + W6 静态守卫 | 2026-12-15 | 原状态：✅ 契约 639 + W6 守卫 + 故障矩阵 D1/D4；最后出现 2026-11-21；为守活跃表 ≤30 迁入归档 |
| BP-ENG-028 | 启动 TodoList 快照伪造 turnId=0 污染回合锚点，首回合拆号出空统计 | 3 | engine | 无真实所属回合的合成事件省略 turnId；空 active 统计按精确同形收敛 | 2026-12-15 | 原状态：✅ 单测锚点（KimiKapAdapter / messageFold / legacyNotes）；最后出现 2026-11-19；为守活跃表 ≤30 迁入归档 |
| BP-UI-015 | 主包占位符/附属面各自取 ink-soft 与旧墨色，主包收敛后注入层与浮窗残留旧值 | 2 | ui | 占位符一律 ink-faint 且覆盖面含注入层/独立弹窗；主题同源断言按各文件 dark 块分块比对，禁全文 toContain | 2026-12-15 | 原状态：✅ 契约 162/611 + `test/typography.test.ts` 锚点；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-PROC-009 | 诊断脚本按单一 HOME 解析数据目录，槽位隔离环境静默回落仓库陈旧目录并假报 0 命中 | 2 | process | 候选目录按「槽位祖先（含 `data-path.json`）→ 平台 userData → OS realHome → 仓库兜底」排序取首个存在者；`CS_USER_DATA_DIR` 恒最高优先 | 2026-12-15 | 原状态：✅ selftest（三个 `scan.mjs --selftest`）+ 影子 git 两脚本定向用例；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-027 | 一次性预热只认 RPC 成功与 `end_turn`，额度耗尽与 403 藏在正文里被记成功 | 1 | engine | 成功判据累积正文尾部并校验 stopReason / 配额通知 / 终止日志；异常附 `stderrTail` 与可判别标记 | 2026-12-15 | 原状态：✅ 单测锚点（`antigravityWarmup.test.ts`）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-026 | 登录态探测遇 OAuth 刷新 TLS 超时被当终态失效，写粘性标记并永久暂停探测 | 2 | engine | 回读本次探测窗口 CLI 日志：真拒收（`invalid_grant`）才锁号，纯网络错误判 `unavailable` 且不写粘性标记 | 2026-12-15 | 原状态：✅ 单测锚点（`accountCliLog` / `accountPool` / `antigravityWarmup`）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-025 | 新增专属通道顺手改通用路径，非目标场景回放基线漂移 | 2 | engine | 专属镜像按 profile 白名单开闸、通用帧零字段回写；改动后必跑全场景回放 | 2026-12-15 | 原状态：✅ 回放 + 单测锚点；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-023 | `noteModelUnavailable` 在 `/usage` 额度查询前调用，quota check 发现 Pro 频道后清空刚记录的不可用信息 | 1 | engine | `noteModelUnavailable` 移至 `verifyFailoverSource()` 之后调用，确保额度验证不干扰模型可用性状态 | 2026-12-15 | 原状态：✅ 单测锚点（`SessionManager.antigravity.test.ts` 冷启动）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-022 | `closeSession` 无条件调用 `abortPendingDispatches`，交接切号期间中断在途 dispatch 导致第二发无法发出 | 1 | engine | `closeSession` 中先判 `handovering`，有交接意图时跳过 `abortPendingDispatches` | 2026-12-15 | 原状态：✅ 单测锚点（`SessionManager.antigravity.test.ts` 运行中掉级）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-021 | 适配器启动期间服务端默认模型广播覆盖用户请求模型，setModel 失败后 failover 用错 modelId | 1 | engine | `adapter.start()` 期间缓冲 `models.update`/`thinking.update`，成功后刷新，失败后丢弃；`config_option_update` 检测 `droppedModelExpected` 跳过广播 | 2026-12-15 | 原状态：✅ 单测锚点（`SessionManager.antigravity.test.ts` 冷启动 / 运行中掉级）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-ENG-020 | 重叠回合共享单槽回合态/账本，续跑被吞且正文与用量串账 | 2 | engine | 回合态与用量按 localTurn/engineTurnId 分槽（K2 `spontaneousTurns` / K3 `turnSlots`）；settled 槽不再认领；后到样本进 background 池 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-COMPUTER-002 | 侧车门把主动停机当崩溃：正常退出误报 warn 并污染服务态；并发启动未合并等待致假报未就绪 | 2 | computer | exit 回调先判子进程归属分流；`ensure` 用 `ensureInFlight` 合并等待 + `lifecycleGen` 防跨代回写 | 2026-12-15 | 原状态：✅ 单测锚点（`ComputerHost.test.ts` / `ComputerService.test.ts`）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-PROC-008 | 重试函数写着「带退避」实现零等待，连续撞同一限流窗口全败 | 2 | process | 退避 5/10/20/40s（上限 60s）+ 可注入 sleep；selftest 钉退避序列与快慢路径 | 2026-12-15 | 原状态：✅ selftest + 单测锚点；最后出现 2026-11-17；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-006 | 截断 JSON/正文进 URLSearchParams 编码或缺右引号绕过行内脱敏 | 1 | browser | 先全量脱敏再裁尾；`{`/`[` 或无 `=` 禁转 URLSearchParams；行内正则兜底未闭合尾部引号 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-17；为守活跃表 ≤30 迁入归档 |
| BP-REMOTE-002 | partial 清账帧用 `undefined` 表达清零，JSON 序列化丢键致手机端旧值永不消失 | 1 | remote | 清零一律用 JSON 安全值（`null` + 消费端归一化删除），单测必须做 `JSON.parse(JSON.stringify())` 往返 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-16；为守活跃表 ≤30 迁入归档 |
| BP-PROC-006 | 门禁按 `git ls-files` 扫工作区，已删未提交文件报「无法读取」假红并阻断打包 | 1 | process | 叠加 `git ls-files --deleted` 剔除工作区已删项；非删除不可读仍红，补两组 selftest 反例 | 2026-12-15 | 原状态：✅ selftest；最后出现 2026-11-16；为守活跃表 ≤30 迁入归档 |
| BP-ENG-018 | 解码器硬编码 20K 静默截断工具结果正文，超长输出无提示丢失且可劈断代理对 | 1 | engine | 数据层禁截断（契约 225）：删硬编码 slice，实时与回放双路径补全文保真用例 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-16；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-002 | 影子 git 残留 index.lock 致基线恒缺，变更清单整栏静默消失 | 1 | worktree | 锁龄超阈值即自愈重试；无 diff 数据时 E2/E3 按 tracked:false 降级展示并提示 | 2026-12-15 | 原状态：✅ 契约 578 + 单测锚点；最后出现 2026-11-15；为守活跃表 ≤30 迁入归档 |
| BP-ENG-016 | 后台自动任务用 force 查询绕过粘性暂停，周期性弹 OAuth 并重复触发同周期动作 | 1 | engine | 后台路径只走非 force 查询；鉴权失效回报粘性暂停；同资源串行队列去重 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-15；为守活跃表 ≤30 迁入归档 |
| BP-ENG-015 | 宽松正则从任意输出嗅出 task id，前台命令被误标后台并卡死 rail | 1 | engine | 回执只认输出头锚定的 `<session>/task-<id>`、仅 execute 入账；终态/取消同源清账 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-14；为守活跃表 ≤30 迁入归档 |
| BP-UI-014 | CSS Grid 折叠容器默认 min-width:auto，长单行标题撑破窄侧栏致 loading 与操作外溢 | 1 | ui | .group-collapse 与 inner 显式 min-width:0，nav 补 overflow-x-hidden | 2026-12-15 | 原状态：✅ 契约 548 + 单测锚点；最后出现 2026-11-11；为守活跃表 ≤30 迁入归档 |
| BP-UI-013 | 终端自适应尺寸忽略父容器内边距与滚动条，最右列文字被滚动条遮挡 | 1 | ui | calculateTerminalDimensions 扣除宿主 padding 与 TERMINAL_SCROLLBAR_GUTTER (14px) | 2026-12-15 | 原状态：✅ 契约 547 + 单测锚点；最后出现 2026-11-11；为守活跃表 ≤30 迁入归档 |
| BP-PROC-005 | 指定跑的单测文件不存在时 vitest 静默跳过，验收命令整体 exit 0 假绿 | 1 | process | 验收命令逐个文件跑或先断言文件存在；新判定层必须有消费方与 CLI 退出码用例 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-11；为守活跃表 ≤30 迁入归档 |
| BP-UI-012 | 悬浮浮层触发行用 mouse、浮层用 pointer，跨入后落定成「已离开」致闪关 | 2 | ui | 悬浮两侧统一 pointer 事件族；回归用例按真实派发顺序（pointer 先、mouse 后）断言 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-10；为守活跃表 ≤30 迁入归档 |
| BP-PROC-001 | 门禁 selftest 写了但没接进 CI，门禁瞎了没人知道 | 4 | process | run-gates 派生式可达性判据 + 摘除反例 | 2026-12-15 | 原状态：✅ 静态守卫；最后出现 2026-11-10；为守活跃表 ≤30 迁入归档 |
| BP-ENG-012 | 换代/销毁后旧适配器迟到帧仍 fold 广播，旧 turnId 撞上新回合提前收尾 | 1 | engine | 事件 sink 构造期绑 adapterEpoch，入口在 fold/forward/不变量前丢旧代帧；销毁期不广播业务终态 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-10；为守活跃表 ≤30 迁入归档 |
| BP-ENG-008 | 自动压缩把摘要调用 usage 当上下文水位，占用环显示虚高；快照缺 `tasks` 键被当权威空集，重连判死在跑任务 | 3 | engine | 水位取 `result.estimatedTokensAfter`；快照缺键＝无权威，数组级与条目级均不得伪造或当空集清扫 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-10；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-005 | 不可信块内页面文本只按字段净化，`</browser-recording>` 可提前闭合块 | 1 | browser | 页面可控文本统一过 `safeText()` 剥 `<`，新增字段必须走同一出口并补注入回归 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-10；为守活跃表 ≤30 迁入归档 |
| BP-ENG-002 | 引擎用量语义被判错（逐回合当累计/累计被重置），token 整块蒸发 | 2 | engine | 先实证逐回合/累计：逐回合整份入账，累计才按帧差分 | 2026-12-15 | 原状态：✅ 契约 218/426 + Antigravity 实测；最后出现 2026-11-09；为守活跃表 ≤30 迁入归档 |
| BP-WORKTREE-001 | scoped add 把空 status 当待重试，单个失效路径拖垮整次 diff | 1 | worktree | status 空且非忽略即跳过 pathspec；真实 add 失败仍 ok=false | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-06；为守活跃表 ≤30 迁入归档 |
| BP-UI-011 | Tailwind 非预设 z-index 类漏写方括号致规则缺失，遮罩反骑内容全屏模糊 | 1 | ui | 必须使用预设阶梯（z-10/z-20/z-30）或显式任意值 z-[N]，单测断言层叠关系 | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-05；为守活跃表 ≤30 迁入归档 |
| BP-ENG-011 | 子代理卡进度行双写者逐帧互覆盖，高频闪跳 | 1 | engine | 行源单一化：自给行源必须 `line:false`，缺席按 per-view 粘滞兜底；卡帧签名去重不短路 rail | 2026-12-15 | 原状态：✅ 单测锚点；最后出现 2026-11-05；为守活跃表 ≤30 迁入归档 |
| BP-UI-001 | early return/条件块内调用 Hook，React #310 整树黑屏 | 1 | ui | 见备注/原详情文件 | 2026-11-03 | `hooks-guard` 静态门禁长期覆盖（2026-08-27 至今未复发），已由门禁永久拦截 |
| BP-ENG-003 | stdio 行缓冲无上限/溢出策略漂移，畸形流撑爆堆或丢帧 | 1 | engine | 见备注/原详情文件 | 2026-11-06 | 已由 `stdioLines` 统一行帧器 + 溢出审计长期覆盖；为保持活跃表 ≤30 提前归档 |
| BP-ENG-009 | 适配器构造被 `as any` 工厂半迁移，host/emit 错位致引擎起步即抛 | 1 | engine | 见备注/原详情文件 | 2026-11-10 | 适配器装配守卫（`as any` 构造拦截）长期覆盖（2026-10-30 起未复发）；为保持活跃表 ≤30 提前归档 |
| BP-ENG-006 | 撤回后同 id 再引导被 409 当成已投递，steer 静默丢失 | 1 | engine | 见备注/原详情文件 | 2026-11-10 | 已由单测锚点长期覆盖（2026-10-23 起未复发）；为保持活跃表 ≤30 提前归档 |
| BP-ENG-005 | 版本缓存作废后在途探测迟到写回，升级后仍显示「未安装」 | 2 | engine | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-23 起未复发，回归锚点保留） |
| BP-ENG-010 | 后台派发未入共享账本，跨端徽标缺失且空闲回收误杀在跑子代理 | 1 | engine | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-11-03 起未复发，回归锚点保留） |
| BP-ENG-007 | 引擎重试「恢复」被任意同域帧清除，迟到旧帧假报 recovered | 1 | engine | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-RACE-001 | 双端赛马终局/续跑判据各自手写，同一场次两端结论相反 | 1 | race | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（契约 250；自 2026-10-22 起未复发，回归锚点保留） |
| BP-BROWSER-002 | 串行化 registry 的 transition 内重入自身，失败清理变永久死锁 | 1 | browser | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-BROWSER-003 | response 先到 request 迟到被误判重定向，响应面被清空 | 1 | browser | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-BROWSER-004 | 重定向同 requestId 只按 id 记结束/正文，新 hop 继承旧状态 | 1 | browser | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-REMOTE-001 | 单次 WebSocket 瞬断被当成线路持续不可用，自动换腿抢跑切备用 | 2 | remote | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-PROC-002 | 棘轮门禁只比数量，等量替换（修一条新增一条）永远不报警 | 1 | process | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（selftest；自 2026-10-26 起未复发，回归锚点保留） |
| BP-PROC-004 | 提交前未在 HEAD 快照跑类型检查：漏带被依赖模块 / 空值解引用 | 2 | process | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（手工锚点；自 2026-10-29 起未复发，回归锚点保留） |
| BP-UI-002 | 文件选择器 accept 用扩展名 token，`.ts`→video/mp2t 触发 Android 相册 | 1 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-22 起未复发，回归锚点保留） |
| BP-UI-003 | 手势结束宽限期误伤点击展开，贴底内容被顶出视口再上浮闪动 | 1 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-UI-004 | 目录/清单未就绪时按空集回写配置，已存值被静默抹掉 | 1 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-26 起未复发，回归锚点保留） |
| BP-UI-006 | 弹层卡片自身 transform 动画结束，整片重光栅闪一下 | 1 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（结构锚点/CDP；自 2026-10-26 起未复发，回归锚点保留） |
| BP-UI-007 | 中止后已停止下方残留半截 Working…，公告又误开在途 | 2 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-27 起未复发，回归锚点保留） |
| BP-UI-008 | TopRails 门控误收未呈现项，无内容时外框塌陷为 2px 灰线 | 1 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-28 起未复发，回归锚点保留） |
| BP-SHARED-001 | 按码元截断劈开 UTF-16 代理对，孤立代理项毒死 codex 整行 | 1 | shared | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（契约 456；自 2026-10-30 起未复发，回归锚点保留） |
| BP-UI-009 | 未就绪表单用 absolute 遮罩覆盖，内部控件 z-index 未 isolate 穿透显形 | 1 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-10-30 起未复发，回归锚点保留） |
| BP-UI-010 | 离场/防抖定时器在卸载或宿主能力缺失后仍执行，迟到回调污染状态 | 2 | ui | 见备注/原详情文件 | 2026-11-17 | 为保持活跃表 ≤30 提前归档（单测锚点；自 2026-11-02 起未复发，回归锚点保留） |
| BP-BROWSER-009 | 新增证据与错误回执出口未过统一脱敏，页面 URL 凭据原样外泄 | 6 | browser | 证据/回执/日志新增出口一律先过 `redactUrlForTool`，非 URL 形态再走 `maskSensitiveInlineText` | 2026-12-16 | 原状态：✅ 单测锚点；最后出现 2026-12-03；为守活跃表 ≤30 迁入归档 |
| BP-ENG-044 | 同代迟到回执/同回合 `error` 被自己的退役门控吞掉，或反被形态巡检误报（`turnId` 哨兵 / 契约 504 迟到确认）（原重号 BP-ENG-021） | 6 | engine | 同回合 `error` 必须早于 `turn.ended`；非中止迟到达标放行（`turnId: 0` 哨兵回填）；合成/回合外事件禁借已退休 `turnId` | 2026-12-16 | 原状态：✅ 单测锚点（`kapTurnErrorOrder` / `kapEventStream`）；最后出现 2026-11-28；为守活跃表 ≤30 迁入归档 |
| BP-ENG-024 | 回合收尾/进程退出后微任务补发 `idle`，把 `running`/`error`/`closed` 终态覆写成假空闲（含续跑接手后旧 finally 重复补发） | 8 | engine | 收尾一律 `emitIdle:false` + `shouldEmitIdleOnFinally` / `emitIdleIfTurnOwnsSession` 守卫；仅无开回合、非 error/closed 且本回合仍是最新回合才回 idle | 2026-12-16 | 原状态：✅ 单测锚点（8 引擎退出/销毁 + kimi 续跑 finally）；最后出现 2026-11-26；为守活跃表 ≤30 迁入归档 |
| BP-ENG-014 | 适配器瘦身拆叶子时搬移代码改了语义（正则/清理序/发帧入口/状态快照） | 7 | engine | 拆分只搬不改：正则/清理序/状态实时 getter 逐字保留，工具卡统一入口，对照基线补回归锚点 | 2026-12-16 | 原状态：✅ 单测锚点；最后出现 2026-11-19；为守活跃表 ≤30 迁入归档 |
| BP-UI-005 | 弹窗遮罩手写 bg-black/*，浅色模式呈水泥灰/泥浆黑脏块 | 6 | ui | LayerSurface 作用域默认遮罩 + ui-guard U8 静态零容忍门禁 | 2026-12-16 | 原状态：✅ 静态守卫；最后出现 2026-10-29；为守活跃表 ≤30 迁入归档 |
| BP-ENG-004 | 工作流卡聚合用量把累计快照逐拍累加，卡头按结算顺序膨胀 | 15 | engine | 聚合行取成员累计快照只增不减（`Math.max`），时长才增量 | 2026-12-16 | 原状态：✅ 单测锚点；最后出现 2026-10-23；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-008 | 导航期 CDP 上下文销毁被当致命错误：每次跨文档跳转刷 warn 且错误文案误导排查 | 13 | browser | 白名单常量识别 `Execution context was destroyed` / `Cannot find context …`，降 debug 并回固定协议错误 | 2026-12-16 | 原状态：✅ 单测锚点（`builtinCdpBridge.test.ts`）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-COMPUTER-001 | `xdotool mousemove --sync` 指针已在目标点时死等，同坐标连点/连滚必 4s 超时且动作未发出 | 13 | computer | 坐标注入禁用 `--sync`（XTest 同连接天然 FIFO）；负坐标经 `--` 分隔防被当选项 | 2026-12-16 | 原状态：✅ 单测锚点（`DesktopSidecar.test.ts`）；最后出现 2026-11-18；为守活跃表 ≤30 迁入归档 |
| BP-SESSION-001 | 并发切档只做 UI 序号，主进程无写链且回滚取爆发前旧值，界面与引擎撕裂 | 3 | session | 每会话串行写链 + 适配器成功即提交 + 回滚到最后已确认值 + 失败按权威 list 对账 | 2026-12-17 | 原状态：✅ 单测锚点（`SessionManager.setModel` / `subagentApplyEvents` / 双端 `sessionSettingController`）；最后出现 2026-12-05；为守活跃表 ≤30 迁入归档 |
| BP-ENG-042 | 无界累积缓冲 `slice` 出尾行长期驻留，V8 父串钉住整份历史致主进程堆 OOM | 1 | engine | 展示文本先 `detachDisplayText` 剥离父串再驻留；全文回退只按需 `join` 一次，进度行只读有界窗口 | 2026-12-20 | 原状态：✅ 契约 778 + 单测锚点（`subagentStream` 堆探针）；最后出现 2026-12-06；为守活跃表 ≤30 迁入归档 |
| BP-ENG-041 | 目录/运行时缓存失效只置脏标不推进代次，在途旧响应回写并清掉新脏标 | 3 | engine | 失效 = 按目标递增代次 + 清在途 + 落地校验代次；错误/空快照不写回不清脏标，权威作废需穿透首帧与在途请求 | 2026-12-20 | 原状态：✅ 单测锚点（`antigravityCatalogLoader.test.ts` / `engineCatalogFacade.test.ts`）；最后出现 2026-12-06；为守活跃表 ≤30 迁入归档 |
| BP-ENG-040 | 内部命令回执单槽被前序空 `result` 抢槽；注入回合统计行只看布尔不看产出，计数跨回合泄漏 | 3 | engine | 回执按 `uuid` + `command_lifecycle` + `local_command` 签名认领，身份不符不兑现；统计行判据同源本回合可见产出，开号与终态双向归零 | 2026-12-20 | 原状态：✅ 契约 342 / 575 + 单测锚点（`claudeGoalRuntime` / `claudeResultRouter` / `ClaudeAdapter`）；最后出现 2026-12-06；为守活跃表 ≤30 迁入归档 |
| BP-ENG-043 | 加载期整理无幂等标记，每次冷加载再裁一次并永久标脏 | 1 | engine | 一次性整理必须写幂等自证字段并在重载时短路；整理后标脏必须可收敛 | 2026-12-21 | 原状态：✅ 契约 783 + 单测锚点（`transcriptSidecar.test.ts` / `SessionManager.messageStore.test.ts`）；最后出现 2026-12-07；为守活跃表 ≤30 迁入归档 |
| BP-PROC-015 | 早期注册的 SIGTERM 被 Chromium 覆盖，外部终止卡确认弹窗 90s 后 SIGKILL | 1 | process | `whenReady` 后 `removeListener`+`on` 重绑夺回 sigaction；持久监听吸收重复信号并置 `osSessionEnding` 走 `QuitFlow` | 2026-12-22 | 原状态：✅ 单测锚点 + 真机探针；最后出现 2026-12-07；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-014 | 弹出态页面首屏失败，主窗面板被故障占位顶掉，「激活窗口」找回入口消失 | 1 | browser | 互斥状态占位按固定优先级排链（弹出态 → 故障 → 空态 → 内嵌），弹出态不镜像页面故障 | 2026-12-09 | 原状态：✅ 契约 794 + 单测锚点（`WebBrowserPanel.popupFocus.test.tsx`）；为守活跃表 ≤30 迁入归档 |
| BP-PROC-017 | 门禁失败注解多行未转义 / 写 stderr，匿名日志读不到失败门禁与上下文（原重号 BP-PROC-012） | 2 | process | 注解一律走 stdout + `%25`/`%0D`/`%0A` 转义；四条 lane 统一 tee + 末 60 行上下文 | 2026-12-22 | 原状态：✅ ci.yml + `coverage-guard`（契约 782）；最后出现 2026-12-07；为守活跃表 ≤30 迁入归档 |
| BP-BROWSER-015 | 跨窗动作中继无就绪/回执/取消/生命周期绑定，发送挂死、取消后仍执行双发 | 1 | browser | `(sessionId,requestId)` 幂等台账 + 桥接就绪/ack/超时取消 + 双端崩溃重载 fail-fast | 2026-12-23 | 原状态：✅ 单测锚点（`webActionRelay.test.ts` / `chatStore.webRecordingDelivery.test.ts`）；最后出现 2026-12-16；为守活跃表 ≤30 迁入归档 |
| BP-PROC-019 | 静态守卫只扫入口目录/静态字面量，传递共享组件与 DOM API/动态 className 绕过 | 1 | process | 沿 import 闭包扫传递依赖 + 覆盖 DOM API/动态 className + 反例 selftest | 2026-12-24 | 原状态：✅ selftest（`popup-airspace-guard.mjs --selftest`）；最后出现 2026-12-16；为守活跃表 ≤30 迁入归档 |
