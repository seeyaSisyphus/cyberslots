# Bug Pattern Registry（活跃模式）

> 默认只读本文件；详情按需打开同目录 `<ID>.md`。维护规则见 `README.md`。
> 活跃上限 30 行；Top 5 高频置顶（是下方活跃表的投影，更新次数时两处同步）；90 天未复发移入归档区。

## Top 5 高频

| ID | 症状 | 次数 | 域 | 修复模式 |
|---|---|---|---|---|
| BP-ENG-004 | 工作流卡聚合用量把累计快照逐拍累加，卡头按结算顺序膨胀 | 15 | engine | 聚合行取成员累计快照只增不减（`Math.max`），时长才增量 |
| BP-UI-005 | 弹窗遮罩手写 bg-black/*，浅色模式呈水泥灰/泥浆黑脏块 | 6 | ui | LayerSurface 作用域默认遮罩 + ui-guard U8 静态零容忍门禁 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 7 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 显式 ≥60s 预算与有界轮询 |
| BP-PROC-001 | 门禁 selftest 写了但没接进 CI，门禁瞎了没人知道 | 4 | process | run-gates 派生式可达性判据 + 摘除反例 |
| BP-ENG-014 | 适配器瘦身拆叶子时搬移代码改了语义（正则/清理序/发帧入口） | 5 | engine | 拆分只搬不改：正则与清理序逐字保留，工具卡走统一入口，对照基线补回归锚点 |

## 活跃模式

| ID | 症状（≤40字） | 次数 | 域 | 修复模式（≤60字） | 状态 | 最后出现 |
|---|---|---|---|---|---|---|
| BP-ENG-002 | 引擎用量语义被判错（逐回合当累计/累计被重置），token 整块蒸发 | 2 | engine | 先实证逐回合/累计：逐回合整份入账，累计才按帧差分 | ✅ 契约 218/426 + Antigravity 实测 | 2026-11-09 |
| BP-ENG-004 | 工作流卡聚合用量把累计快照逐拍累加，卡头按结算顺序膨胀 | 15 | engine | 聚合行取成员累计快照只增不减（`Math.max`），时长才增量 | ✅ 单测锚点 | 2026-10-23 |
| BP-ENG-005 | 版本缓存作废后在途探测迟到写回，升级后仍显示「未安装」 | 2 | engine | 作废代数 + 在途结果不写回（`cliVersionProbe` / `engineConfigs`） | ✅ 单测锚点 | 2026-10-23 |
| BP-ENG-007 | 引擎重试「恢复」被任意同域帧清除，迟到旧帧假报 recovered | 1 | engine | 恢复只认当前链身份帧（`step.started` 的 assistantMessageID / `execution.succeeded`） | ✅ 单测锚点 | 2026-10-26 |
| BP-ENG-008 | 自动压缩把摘要调用 usage 当上下文水位，占用环显示虚高；快照缺 `tasks` 键被当权威空集，重连判死在跑任务 | 3 | engine | 水位取 `result.estimatedTokensAfter`；快照缺键＝无权威，数组级与条目级均不得伪造或当空集清扫 | ✅ 单测锚点 | 2026-11-10 |
| BP-ENG-010 | 后台派发未入共享账本，跨端徽标缺失且空闲回收误杀在跑子代理 | 1 | engine | 派发即 keyed register、终态 keyed settle；子会话终态只作宽限兜底 | ✅ 单测锚点 | 2026-11-03 |
| BP-ENG-011 | 子代理卡进度行双写者逐帧互覆盖，高频闪跳 | 1 | engine | 行源单一化：自给行源必须 `line:false`，缺席按 per-view 粘滞兜底；卡帧签名去重不短路 rail | ✅ 单测锚点 | 2026-11-05 |
| BP-ENG-012 | 换代/销毁后旧适配器迟到帧仍 fold 广播，旧 turnId 撞上新回合提前收尾 | 1 | engine | 事件 sink 构造期绑 adapterEpoch，入口在 fold/forward/不变量前丢旧代帧；销毁期不广播业务终态 | ✅ 单测锚点 | 2026-11-10 |
| BP-ENG-013 | 录制器按内容嗅探决定脱敏，把审批选项令牌化，回放把伪影固化成期望 | 1 | engine | 脱敏只按帧类型/字段名/枚举白名单，禁按 title 文案分支；`snapshot.json` 记脱敏策略版本，重录后逐条人审期望 | ⚠️ 已重录纠偏，嗅探待收敛 | 2026-11-11 |
| BP-ENG-014 | 适配器瘦身拆叶子时搬移代码改了语义（正则/清理序/发帧入口） | 5 | engine | 拆分只搬不改：正则与清理序逐字保留，工具卡走统一入口，对照基线补回归锚点 | ✅ 单测锚点 | 2026-11-15 |
| BP-ENG-015 | 宽松正则从任意输出嗅出 task id，前台命令被误标后台并卡死 rail | 1 | engine | 回执只认输出头锚定的 `<session>/task-<id>`、仅 execute 入账；终态/取消同源清账 | ✅ 单测锚点 | 2026-11-14 |
| BP-ENG-016 | 后台自动任务用 force 查询绕过粘性暂停，周期性弹 OAuth 并重复触发同周期动作 | 1 | engine | 后台路径只走非 force 查询；鉴权失效回报粘性暂停；同资源串行队列去重 | ✅ 单测锚点 | 2026-11-15 |
| BP-ENG-017 | 取消终态通知未识别，后台账本永挂、等待队列不自动发出 | 1 | engine | 终态回执枚举 finished / was canceled 全变体并与发送者同源校验；取消态不期待接续回合 | ⚠️ 观察中 | 2026-11-15 |
| BP-SHARED-001 | 按码元截断劈开 UTF-16 代理对，孤立代理项毒死 codex 整行 | 1 | shared | 走 `@shared/text` 的 `cutEnd`/`cutText`/`cutTail`；侧车成对写出 | ✅ 契约 456 | 2026-10-30 |
| BP-RACE-001 | 双端赛马终局/续跑判据各自手写，同一场次两端结论相反 | 1 | race | 判据收口 `@shared/race` + `raceRoleState` | ✅ 契约 250 | 2026-10-22 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 7 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 显式 ≥60s 预算与有界轮询 | ✅ 单测锚点 | 2026-11-10 |
| BP-BROWSER-002 | 串行化 registry 的 transition 内重入自身，失败清理变永久死锁 | 1 | browser | 失败清理走 `stopCurrent`，禁止 transition 内重入；补 start reject 重试用例 | ✅ 单测锚点 | 2026-10-26 |
| BP-BROWSER-003 | response 先到 request 迟到被误判重定向，响应面被清空 | 1 | browser | `partial` + 无 `redirectResponse` 走同跳补全，不递增 hop | ✅ 单测锚点 | 2026-10-26 |
| BP-BROWSER-004 | 重定向同 requestId 只按 id 记结束/正文，新 hop 继承旧状态 | 1 | browser | 结束标记与异步回填按 `(id,hop)`，续跳整幅替换 | ✅ 单测锚点 | 2026-10-26 |
| BP-BROWSER-006 | 截断 JSON/正文进 URLSearchParams 编码或缺右引号绕过行内脱敏 | 1 | browser | 先全量脱敏再裁尾；`{`/`[` 或无 `=` 禁转 URLSearchParams；行内正则兜底未闭合尾部引号 | ✅ 单测锚点 | 2026-11-17 |
| BP-REMOTE-001 | 单次 WebSocket 瞬断被当成线路持续不可用，自动换腿抢跑切备用 | 2 | remote | 探测胜者先挂起 + 3.5s/12s 恢复窗口确认失败后才换腿 | ✅ 单测锚点 | 2026-10-26 |
| BP-PROC-001 | 门禁 selftest 写了但没接进 CI，门禁瞎了没人知道 | 4 | process | run-gates 派生式可达性判据 + 摘除反例 | ✅ 静态守卫 | 2026-11-10 |
| BP-PROC-002 | 棘轮门禁只比数量，等量替换（修一条新增一条）永远不报警 | 1 | process | 基线保存稳定身份键（非行号），新增身份即红、删除允许收紧，补等量替换反例 | ✅ selftest | 2026-10-26 |
| BP-PROC-004 | 提交前未在 HEAD 快照跑类型检查：漏带被依赖模块 / 空值解引用 | 2 | process | 提交前对 `git archive HEAD` 跑四配置 tsc（工作区绿 ≠ HEAD 绿）；可选字段一律可选链 | ✅ 手工锚点 | 2026-10-29 |
| BP-PROC-005 | 指定跑的单测文件不存在时 vitest 静默跳过，验收命令整体 exit 0 假绿 | 1 | process | 验收命令逐个文件跑或先断言文件存在；新判定层必须有消费方与 CLI 退出码用例 | ✅ 单测锚点 | 2026-11-11 |
| BP-UI-002 | 文件选择器 accept 用扩展名 token，`.ts`→video/mp2t 触发 Android 相册 | 1 | ui | accept 只列 MIME（共享表 + `text/*` 兜底），禁扩展名 token | ✅ 单测锚点 | 2026-10-22 |
| BP-UI-003 | 手势结束宽限期误伤点击展开，贴底内容被顶出视口再上浮闪动 | 1 | ui | 手势层区分 tap/drag，点按同步释放触摸态并补齐流式漂移，由容器 RO 同帧钉底 | ✅ 单测锚点 | 2026-10-26 |
| BP-UI-004 | 目录/清单未就绪时按空集回写配置，已存值被静默抹掉 | 1 | ui | 目录不可用时原样保留已存值，只有就绪才做有效性收敛 | ✅ 单测锚点 | 2026-10-26 |
| BP-UI-005 | 弹窗遮罩手写 bg-black/*，浅色模式呈水泥灰/泥浆黑脏块 | 6 | ui | LayerSurface 作用域默认遮罩 + ui-guard U8 静态零容忍门禁 | ✅ 静态守卫 | 2026-10-29 |
| BP-UI-006 | 弹层卡片自身 transform 动画结束，整片重光栅闪一下 | 1 | ui | 位移迁全视口常驻 will-change:transform 轨道，卡片只保 opacity | ✅ 结构锚点/CDP | 2026-10-26 |
| BP-UI-007 | 中止后已停止下方残留半截 Working…，公告又误开在途 | 2 | ui | 尾行重绘与渲染共用真实可见性；会话公告不重开在途 | ✅ 单测锚点 | 2026-10-27 |
| BP-UI-008 | TopRails 门控误收未呈现项，无内容时外框塌陷为 2px 灰线 | 1 | ui | railsActive 剔除未呈现项 + 外框挂载 empty:hidden 双重防御 | ✅ 单测锚点 | 2026-10-28 |
| BP-UI-009 | 未就绪表单用 absolute 遮罩覆盖，内部控件 z-index 未 isolate 穿透显形 | 1 | ui | 等待态改条件分支渲染（`loading ? <BrandHero /> : <Form />`）+ 控件容器加 `isolate` | ✅ 单测锚点 | 2026-10-30 |
| BP-UI-010 | 离场/防抖定时器在卸载或宿主能力缺失后仍执行，迟到回调污染状态 | 2 | ui | 定时器句柄 `useRef` + 卸载 cleanup；调宿主 API 前 `typeof fn === 'function'` | ✅ 单测锚点 | 2026-11-02 |
| BP-UI-011 | Tailwind 非预设 z-index 类漏写方括号致规则缺失，遮罩反骑内容全屏模糊 | 1 | ui | 必须使用预设阶梯（z-10/z-20/z-30）或显式任意值 z-[N]，单测断言层叠关系 | ✅ 单测锚点 | 2026-11-05 |
| BP-UI-012 | 悬浮浮层触发行用 mouse、浮层用 pointer，跨入后落定成「已离开」致闪关 | 2 | ui | 悬浮两侧统一 pointer 事件族；回归用例按真实派发顺序（pointer 先、mouse 后）断言 | ✅ 单测锚点 | 2026-11-10 |
| BP-WORKTREE-001 | scoped add 把空 status 当待重试，单个失效路径拖垮整次 diff | 1 | worktree | status 空且非忽略即跳过 pathspec；真实 add 失败仍 ok=false | ✅ 单测锚点 | 2026-11-06 |
| BP-WORKTREE-002 | 影子 git 残留 index.lock 致基线恒缺，变更清单整栏静默消失 | 1 | worktree | 锁龄超阈值即自愈重试；无 diff 数据时 E2/E3 按 tracked:false 降级展示并提示 | ✅ 契约 578 + 单测锚点 | 2026-11-15 |
| BP-BROWSER-005 | 不可信块内页面文本只按字段净化，`</browser-recording>` 可提前闭合块 | 1 | browser | 页面可控文本统一过 `safeText()` 剥 `<`，新增字段必须走同一出口并补注入回归 | ✅ 单测锚点 | 2026-11-10 |
| BP-UI-013 | 终端自适应尺寸忽略父容器内边距与滚动条，最右列文字被滚动条遮挡 | 1 | ui | calculateTerminalDimensions 扣除宿主 padding 与 TERMINAL_SCROLLBAR_GUTTER (14px) | ✅ 契约 547 + 单测锚点 | 2026-11-11 |
| BP-UI-014 | CSS Grid 折叠容器默认 min-width:auto，长单行标题撑破窄侧栏致 loading 与操作外溢 | 1 | ui | .group-collapse 与 inner 显式 min-width:0，nav 补 overflow-x-hidden | ✅ 契约 548 + 单测锚点 | 2026-11-11 |
| BP-ENG-018 | 解码器硬编码 20K 静默截断工具结果正文，超长输出无提示丢失且可劈断代理对 | 1 | engine | 数据层禁截断（契约 225）：删硬编码 slice，实时与回放双路径补全文保真用例 | ✅ 单测锚点 | 2026-11-16 |
| BP-REMOTE-002 | partial 清账帧用 `undefined` 表达清零，JSON 序列化丢键致手机端旧值永不消失 | 1 | remote | 清零一律用 JSON 安全值（`null` + 消费端归一化删除），单测必须做 `JSON.parse(JSON.stringify())` 往返 | ✅ 单测锚点 | 2026-11-16 |
| BP-PROC-006 | 门禁按 `git ls-files` 扫工作区，已删未提交文件报「无法读取」假红并阻断打包 | 1 | process | 叠加 `git ls-files --deleted` 剔除工作区已删项；非删除不可读仍红，补两组 selftest 反例 | ✅ selftest | 2026-11-16 |
| BP-PROC-007 | 晋级门禁无条件拒结构变化，自检喂 CLEAN 假行使该闸假绿 | 2 | process | 接受标记三处同源放行（只降级 REVIEW，INCONCLUSIVE 不可接受）；自检必须喂真实评估的行级 BLOCKING | ✅ 单测锚点（`scripts/engine-candidate-eval.test.ts` + doctor selftest） | 2026-11-16 |

## 归档

> 90 天未复发时从「活跃模式」移入此处；默认不加载。

| ID | 症状 | 次数 | 归档日期 | 备注 |
|---|---|---|---|---|
| BP-ENG-001 | 合成 toolCallId 用局部计数器/墙钟，跨适配器代并进历史旧卡 | 1 | 2026-11-05 | R6 静态守卫（`toolCard.syntheticCardId(randomUUID)`）长期覆盖，2026-10-02 起未复发，不再占用活跃行 |
| BP-UI-001 | early return/条件块内调用 Hook，React #310 整树黑屏 | 1 | 2026-11-03 | `hooks-guard` 静态门禁长期覆盖（2026-08-27 至今未复发），已由门禁永久拦截 |
| BP-ENG-003 | stdio 行缓冲无上限/溢出策略漂移，畸形流撑爆堆或丢帧 | 1 | 2026-11-06 | 已由 `stdioLines` 统一行帧器 + 溢出审计长期覆盖；为保持活跃表 ≤30 提前归档 |
| BP-ENG-009 | 适配器构造被 `as any` 工厂半迁移，host/emit 错位致引擎起步即抛 | 1 | 2026-11-10 | 适配器装配守卫（`as any` 构造拦截）长期覆盖（2026-10-30 起未复发）；为保持活跃表 ≤30 提前归档 |
| BP-ENG-006 | 撤回后同 id 再引导被 409 当成已投递，steer 静默丢失 | 1 | 2026-11-10 | 已由单测锚点长期覆盖（2026-10-23 起未复发）；为保持活跃表 ≤30 提前归档 |
