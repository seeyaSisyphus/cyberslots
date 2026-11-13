/**
 * backgroundLedger — 引擎后台任务挂起账本的唯一实现（claude / codex / KAP / opencode / antigravity 共用）。
 *
 * 背景：四家各写一份「存活后台任务数 + 已完成待接续数」的账本，于是同一类事故被
 * 独立地踩出来又各自打补丁：
 *   · **只增不减 → 假阳性挂起 → 完成语义永久抑制 → 队列死锁**：codex 在
 *     「父回合内 wait_agent 消费完子代理」时踩过（2026-09-11 初审死锁）；
 *     omp 在带内收账路径踩过（2026-09-13 挂一整夜）；
 *   · **减记下溢 / 重复减记**：地板写法三种（`Math.max(0,x-1)` / `if(x>0)x-=1` /
 *     `if(x<=0)return`）；KAP 普通任务历史上不按 id 幂等（重复 terminated 会重复减，
 *     只有地板挡负），塔任务的双通道事件则必须按执行 key 配对；
 *   · **清账不发事件 → 渲染层徽章与主进程镜像永久滞留**：claude 初版如此
 *     （见 `04-45`）；复位该发 `reset` 还是 `terminated` 还踩出过「假报喜」
 *     （回滚发 terminated 会播一次「后台任务已完成」公告）；
 *   · **迟到残帧重新登记**：claude 与 omp 各写一套 tombstone 守卫，另两家没有。
 *
 * 本模块把这些**结构性地**收口：
 *   · 一切计数变化只能经 `register` / `settle` / `revoke` / `claimPending` /
 *     `settleOnContinuation` / `drain` / `rollback`；**清零与登记必发快照**，
 *     唯一的例外是 `pending` 的**中间档递减**（`claimPending()` 与
 *     `settleOnContinuation()` 的 `pending>1 → pending−1` 分支）—— 认领本身不改变
 *     对外可见的「存活」语义，且**归 0 时必发 `reset`**（徽章不滞留的那条契约）。
 *     另有两个显式静默口 `quietReset` / `suspendPendingTtl`，专供断连与销毁期；
 *   · 终态动词按**语义**分派，不用字符串 `change` 参数 —— 回滚路径在类型上
 *     就不具备发 `terminated` 的能力（`rollback()` 只会发 `reset`），
 *     `04-256` §1.7 那起「回滚发 terminated → 假报喜」事故不可能复发；
 *   · `key` 二级索引内建：登记即占位（重复登记拒绝），结算即出位并进
 *     **tombstone**（已结算 key 拒绝再次登记，防迟到残帧把假账重新记上）；
 *   · 地板恒为 0，且「下溢时是否补账」由调用方**显式声明**（见 `settle`）。
 *
 * **契约方向**（`AGENTS.md:17`）：**只向「少计」方向容错，绝不向「多计卡死」方向容错**。
 * 这条决定了若干默认：`drain()` **不清 key 集**（清了会让同 key 的迟到 started 重新
 * 记上一笔永远等不到终态的假账）；`settle` 的 `'ignore'` 档宁可少记也不误熄
 * 别人的徽章。
 *
 * **刻意不做的事**（属协议知识，留在适配器）：
 *   · **谁算后台任务**（`run_in_background` / `details.async` / `metadata.background` /
 *     `background.task.started` / `receiverThreadIds`）—— 七家七套，账本只收下
 *     已判定好的「这是一次登记 / 一次终态」；
 *   · **谁算终态**（`task_notification` / `SubAgentActivity` / 子线程 `turn/completed` /
 *     注入文本 / hub 快照）；
 *   · **误伤豁免**（omp「task 型不被 hub 快照收账」、claude「workflow 分流」、
 *     codex「unified exec 后台终端不入账」）；
 *   · **广播次序**（`timeout` 必须排在 `turn.started` **之后**，为避开
 *     `SessionManager` 的 drain 路径 B 判定）—— 这是调用点的编排，账本不管；
 *   · **卡级标记**（`receipt` / `background` / `bgWait`）与**标题取值表**；
 *   · **omp 整体不并入**：它是唯一「键控 + 按 kind 豁免 + per-job 到期调度 +
 *     匿名兜底子账」的引擎（见 `.agents/skills/engine-onboard/references/
 *     06-current-status-semantics.md` §③.3）—— 硬塞进来会把接口长成
 *     `if (engine !== 'omp')` 分支树，且要拆掉它防「挂一整夜」的两道防线。
 */

/** `background.status` 的变化来源。 */
export type BackgroundChange = 'started' | 'terminated' | 'timeout' | 'reset';

/** 广播载荷（适配器原样转成 `{type:'background.status', …}` 事件）。 */
export interface BackgroundStatusSnapshot {
  change: BackgroundChange;
  alive: number;
  pending: number;
  title?: string;
}

export interface BackgroundLedgerHost {
  /** 快照出口。**每一次计数变化都会调用它** —— 账本不提供裸赋值。 */
  emit(status: BackgroundStatusSnapshot): void;
  log?(message: string, fields?: Record<string, unknown>): void;
}

export interface BackgroundLedgerOpts {
  /** 该引擎是否需要「已完成、但结果接续回合尚未开始」的第二本账。
   *  claude / KAP 需要（终态后引擎会自起接续回合，且存在可被用户感知的等待窗）。
   *  codex / dsh 的完成与接续是同一信号；opencode v2 虽在协议上把结算
   *  （`session.synthetic`）与接续（`session.execution.started`）拆成两个信号，
   *  但真机样本里这个窗口没有产品价值：2026-10-24~29 可量化的 41 次
   *  background subagent 结算中，从 synthetic 到下一步 assistant 消息仅
   *  18–59ms（p50 33ms，41/41 都有接续；其中 10 次父回合已 idle，24–59ms）。
   *  `execution.started` 早于该 assistant 消息，真实窗口只会更短。
   *  还有 1 批 2 次结算合并进同一次接续；单次 `settleOnContinuation()` 只能
   *  认领一个 pending，开启后该批会留下 pending 直到 TTL，反而把 bgRunning
   *  拉长成假阳性。更关键的反例是 ae5ff41e：最后结算→接续仅 25ms，旧逻辑
   *  在结算后 250ms 就报完成，但该接续回合实际又跑了 58m33s（204 个 assistant
   *  step / 226 个 tool part）。可见长尾问题是「接续回合在途未被追踪」，不是
   *  pending 窗口；pending 在 25ms 后就会清零，帮不上忙。该长尾已由 SessionManager
   *  的 1.5s 静默窗复核覆盖，opencode v2 又有
   *  `turnActive = turnDone || spontaneous` 统一「回合在途」判据，因此不补
   *  第二本账。false 时 `pending` 恒 0。 */
  pendingChannel?: boolean;
  /** 待接续结果的**保鲜期**（ms）：到期仍无人认领 → 清零并广播 `timeout`。
   *  缺省 / 0 = 不武装。claude 与 KAP 都是 30s（`BG_PENDING_TIMEOUT_MS`）。 */
  pendingTtlMs?: number;
  /** tombstone（已结算 key）保留上限，超出淘汰最旧。防无界增长；退化的重复
   *  `started` 残帧只应在这个窗口内被拒。缺省 64。
   *  **`0` = 整体关闭 tombstone**（结算即出位、同 key 立即可重申）。
   *
   *  这个开关编码的是**引擎终态的可锚定性**，不是偏好：
   *  · claude / opencode 的终态来自**嗅探 / 注入文本**，锚不实（结果可能早已随原
   *    调用前台返回，`running` 回执此刻才到）—— 必须记 tombstone 拒绝重申，
   *    否则就是一笔永远等不到终态的假账；
   *  · codex 的终态是**按线程 id 锚定的真终态**（`SubAgentActivity` / 子线程
   *    `turn/completed`），出位即意味着该线程确实结束了，同 id 再来就是一次
   *    新的子代理 —— 关掉 tombstone 才能重新计数（既有契约，有测试钉住）。 */
  retiredMax?: number;
}

const DEFAULT_RETIRED_MAX = 64;

/**
 * 单引擎的后台任务账本。每适配器一个实例（组合式字段，`EngineAdapter` 无共享基类）。
 */
export class BackgroundLedger {
  private aliveCount = 0;
  private pendingCount = 0;
  private pendingTimer: NodeJS.Timeout | undefined;
  /** 存活 key：登记占位、结算出位（结算闸门 + 登记去重合流）。 */
  private readonly live = new Set<string>();
  /** 已结算 key（tombstone）：拒绝再次登记 —— 迟到残帧不得重新记上假账。 */
  private readonly retired = new Set<string>();

  constructor(
    private readonly host: BackgroundLedgerHost,
    private readonly opts: BackgroundLedgerOpts = {},
  ) {}

  get alive(): number {
    return this.aliveCount;
  }

  get pending(): number {
    return this.pendingCount;
  }

  /** 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 已完成待接续）。 */
  hasPending(): boolean {
    return this.aliveCount > 0 || this.pendingCount > 0;
  }

  /** key 是否登记中（存活）。 */
  isAlive(key: string): boolean {
    return this.live.has(key);
  }

  /**
   * 停掉待接续保鲜定时器但**不动计数**：断连期专用（事件流断了，认领不可能到达，
   * 让 TTL 到点清零会把「后台仍在跑」误报成已消停）。下次 `settle` 会重新武装。
   * 重连握手走 `rollback()` 归零重建。
   */
  suspendPendingTtl(): void {
    this.clearPendingTimer();
  }

  /**
   * 登记一个后台任务（`alive +1`，广播 `started`）。
   *
   * 返回是否真的登记上了。三条拒绝规则（都返回 `false` 且**不广播**）：
   *   1. 该 key 已存活 —— 同一帧重复到达（`tool_call` / `part.updated` 多次快照）；
   *   2. 该 key 已结算（tombstone）—— 迟到残帧，登记了就是一笔永远等不到
   *      终态的假账（典型形态：结果早已随原调用前台返回，running 回执此刻才到）；
   *   3. 无 key —— 调用方不需要去重时（KAP 普通任务靠事件唯一性；塔任务按执行 key 配对）。
   */
  register(key?: string, opts?: { title?: string }): boolean {
    if (key !== undefined) {
      if (this.live.has(key) || this.retired.has(key)) {
        this.host.log?.('background ledger: duplicate register ignored', { key, retired: this.retired.has(key) });
        return false;
      }
      this.live.add(key);
    }
    this.aliveCount += 1;
    this.host.emit(this.snapshot('started', opts?.title));
    return true;
  }

  /**
   * **派发被拒 / 启动失败**：该 key 出位、`alive` 地板 −1，广播 `reset`
   * —— 计数自愈，**且不播完成公告**（任务从未真正跑起来，报「已完成」是假报喜；
   * `04-256` §1.7 那起事故的形态）。其余 key 的计数不受影响。
   *
   * key 未存活则整体空转。与 `settle` 的分工：`settle` 是「任务真的跑完/失败了」，
   * `revoke` 是「任务根本没起来」。
   */
  revoke(key: string): boolean {
    if (!this.live.delete(key)) return false;
    this.retire(key);
    if (this.aliveCount > 0) this.aliveCount -= 1;
    this.host.emit(this.snapshot('reset'));
    this.host.log?.('background ledger: dispatch rolled back', { key });
    return true;
  }

  /**
   * 真终态减记（`alive` 地板 −1；有 pending 通道时 `pending +1`；广播 `terminated`）。
   *
   * - 传 `key` = **按登记幂等**：该 key 未存活（已被 `drain`/`rollback` 清掉，或从未
   *   登记）则**整体空转、不广播** —— 重复终态不会重复减记。
   * - 不传 `key` = 调用方无法按登记锚定（终态事件里给不出的 id），只能靠地板。
   *
   * `onUnderflow` **必填**，因为它编码的是该引擎的**协议事实**，不是偏好：
   *   · `'compensate'`（claude / KAP）：终态事件**本身就是「有任务存在过」的证据** ——
   *     隐式后台派发、嵌套子代理、引擎重启遗留的幽灵任务都没有对应的 `started`。
   *     `alive` 已为 0 也要 `pending +1` 并广播，否则这次完成永远等不到接续、
   *     完成语义被永久抑制（**比提前报喜更糟**）。代价是可能少记一个存活数。
   *   · `'ignore'`（codex 带上 key / opencode 不带）：终态事件不足以判定是否孤儿时
   *     `alive` 为 0 就整体空转，不误熄别人的「后台运行中」徽章 —— 代价是可能
   *     漏掉一次完成语义（由回合起点兜底收账补上）。
   *
   * `expectContinuation`（缺省 true）：该终态之后引擎是否会**自起接续回合**。
   * Monitor 这类长驻观察任务结束时不会自起接续；若仍 `pending +1`，完成语义会被
   * 空等 30s（TTL 到期才收敛）。显式 false = 只减 alive、不进 pending。
   */
  settle(opts: {
    key?: string;
    title?: string;
    onUnderflow: 'compensate' | 'ignore';
    expectContinuation?: boolean;
  }): boolean {
    const { key, onUnderflow } = opts;
    if (key !== undefined) {
      if (!this.live.delete(key)) return false;
      this.retire(key);
    } else if (onUnderflow === 'ignore' && this.aliveCount <= 0) {
      return false;
    }
    if (this.aliveCount > 0) this.aliveCount -= 1;
    if (this.opts.pendingChannel && opts.expectContinuation !== false) this.bumpPending();
    this.host.emit(this.snapshot('terminated', opts.title));
    return true;
  }

  /**
   * **接续回合**开始了 = 认领一个待接续结果（claude 口径）：`pending −1` 护 0；
   * 归 0 时补发 `reset` 快照（**必须发** —— 渲染层徽章与主进程镜像只认
   * `background.status`，不发则永远滞留）。
   *
   * `change` 用 `reset` 而非 `terminated`：后者会再播一次「后台任务已完成」公告
   * （`task_notification` 时已公告过，挂起回合内认领会重复弹两条）；`reset` 三处
   * 消费者均按计数自愈处理、零副作用。
   *
   * 无 pending 可领（引擎不会自起接续回合，或结果注入丢失）时，**接续回合的
   * 到来本身就是完成信号** —— 把嗅探漏计 / 多任务残账一并清掉。
   */
  settleOnContinuation(): void {
    if (this.pendingCount > 0) {
      this.pendingCount -= 1;
      if (this.pendingCount === 0) {
        this.clearPendingTimer();
        this.host.emit(this.snapshot('reset'));
      }
      return;
    }
    if (this.aliveCount > 0) {
      const cleared = this.aliveCount;
      this.aliveCount = 0;
      this.host.emit(this.snapshot('terminated'));
      this.host.log?.('background ledger settled by injected turn', { cleared });
    }
  }

  /**
   * 认领一个待接续结果（KAP 口径）：`pending −1` 护 0，中间档保持静默；
   * 归 0 时拆保鲜定时器并补发 `reset`，让只认快照的双端镜像与队列及时放行。
   */
  claimPending(): void {
    if (this.pendingCount <= 0) return;
    this.pendingCount -= 1;
    if (this.pendingCount === 0) {
      this.clearPendingTimer();
      this.host.emit(this.snapshot('reset'));
    }
  }

  /**
   * 不再跟踪：清零并广播 `timeout`（放行队列 / 挂起门）。新回合起跑时的兜底收账
   * 走这条 —— 引擎串行保证此前后台结果已被接续回合消费，仍活着的也只能放弃跟踪
   * （**永久挂起会把完成通知抑制到死**）。`alive` 已为 0 则完全静默。
   *
   * **刻意不清 key 集**：清了之后，同 key 的迟到 `started` 会重新登记成一笔
   * 永远等不到终态的假账 —— 正是这条路径踩出过死锁。留着 key 只让重复登记被拒，
   * 即**只向「少计」方向容错**（`AGENTS.md:17`）。
   */
  drain(): void {
    if (this.aliveCount === 0) return;
    const cleared = this.aliveCount;
    this.aliveCount = 0;
    this.host.emit(this.snapshot('timeout'));
    this.host.log?.('background ledger drained at turn start', { cleared });
  }

  /**
   * 计数自愈：清零并广播 `reset`。**唯一不具备发 `terminated` 能力的清零动词** ——
   * 用于「引擎进程更替 / 事件代级重建 / 用户中止 / 派发失败回滚」这类
   * **不该播完成公告**的场合。
   *
   * 同时清 tombstone：新事件代级里同一个 key 可以重新登记（旧代的终态永不再来，
   * 留着 tombstone 只会让新代级漏计）。
   */
  rollback(): void {
    const had = this.aliveCount > 0 || this.pendingCount > 0;
    this.aliveCount = 0;
    this.pendingCount = 0;
    this.clearPendingTimer();
    this.live.clear();
    this.retired.clear();
    this.host.emit(this.snapshot('reset'));
    if (had) this.host.log?.('background ledger rolled back', {});
  }

  /**
   * 清账但**不广播**：断连 / 销毁期用（重连握手会走 `rollback()` 重建并广播，
   * 此刻广播只会污染下一代的计数语义）。
   */
  quietReset(): void {
    this.aliveCount = 0;
    this.pendingCount = 0;
    this.clearPendingTimer();
    this.live.clear();
    this.retired.clear();
  }

  /** 待接续 `+1` 并（重）启动保鲜定时器 —— 结果接续回合理应尽快自起认领。 */
  private bumpPending(): void {
    this.pendingCount += 1;
    const ttl = this.opts.pendingTtlMs ?? 0;
    if (ttl <= 0) return;
    this.clearPendingTimer();
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      if (this.pendingCount <= 0) return;
      const pending = this.pendingCount;
      this.pendingCount = 0;
      this.host.log?.('background continuation never started — pending count reset', { pending });
      this.host.emit(this.snapshot('timeout'));
    }, ttl);
    this.pendingTimer.unref?.();
  }

  private clearPendingTimer(): void {
    if (!this.pendingTimer) return;
    clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
  }

  /** 已结算 key 进 tombstone（超上限淘汰最旧）。`retiredMax: 0` = 整体关闭。 */
  private retire(key: string): void {
    const max = this.opts.retiredMax ?? DEFAULT_RETIRED_MAX;
    if (max <= 0) return; // 该引擎的终态可锚定，出位即允许重申
    // 先腾位再插入：`Set` 迭代即插入序，首个就是最旧的。
    while (this.retired.size >= max) {
      const oldest = this.retired.values().next().value;
      if (oldest === undefined) break;
      this.retired.delete(oldest);
    }
    this.retired.add(key);
  }

  private snapshot(change: BackgroundChange, title?: string): BackgroundStatusSnapshot {
    const status: BackgroundStatusSnapshot = {
      change,
      alive: this.aliveCount,
      pending: this.pendingCount,
    };
    if (title !== undefined) status.title = title;
    return status;
  }
}
