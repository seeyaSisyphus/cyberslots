/**
 * dshRailTasks — DSH 共享后台账本 → 跨引擎 rail 台账（`BackgroundTaskView`）的镜像层。
 *
 * ## 为什么要有它
 *
 * DSH 的后台账本（`BackgroundLedger`）本来就为每类后台工作登记了稳定 key + 人写
 * 标题：workflow run（`runId` / `run.name`）、连续型后台子代理（`childId` /
 * 卡标题）、一次性后台作业（`jobId` / 卡标题）。但这些登记**只广播计数**
 * （`background.status`），没有任务级明细 —— 双端 rail 于是退化成 counts-only
 * 行条（契约 502：标题写死「运行中」、不可展开）。
 *
 * 2026-11-04 手机端实证：dsh 会话在跑 `/workflow`，输入框上方同时出现
 * 「workflow 专属行条」与「后台任务 · 运行中」两行 —— 后者永远点不开，因为
 * 它唯一的账目就是那条 workflow；而 workflow 有自己的行条（契约 199 专属 rail
 * 去重）。所以这里的镜像有两个用途：
 *   ① 后台子代理/作业获得**可展开的真实明细**（标题/类型/耗时）；
 *   ② workflow run 以 `kind: 'workflow'` 进台账，经 `isGenericBackgroundTask`
 *      在三条消费路径统一剔除 —— 台账因此成为「权威存在」，通用 rail 不再为
 *      已由专属 rail 承载的在途工作伪造 counts-only 行条。
 *
 * ## 职责边界
 *
 * 纯镜像：不给计数账本加减，只把同一批登记/结算翻译成 `background.task.*` 帧。
 * 台账合并 / 节流 / 快照广播归主进程 `BackgroundTaskRegistry`；计数与明细都源自
 * 同一批调用点，故同生同灭（契约 506）。`reset()` 与计数 `rollback()` 同批、
 * `clear()` 与 `quietReset()` 同批（dispose 期不广播）。
 */
import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import type { CanonicalFrameSink } from '../ir';

/** workflow run 与子代理/作业分属两个 id 空间（runId 与 childId 都可能撞字符串）。 */
const RUN_ID_PREFIX = 'dsh:run:';
const AGENT_ID_PREFIX = 'dsh:agent:';

type RailKind = 'workflow' | 'subagent';

export class DshRailTasks {
  /** 已上报过的明细 id：只结算自己造过的（迟到/重复终态不得凭空补一条）。 */
  private readonly live = new Set<string>();

  constructor(private readonly emitFrame: CanonicalFrameSink) {}

  /** `tool-workflow/run-start`：workflow run 入账（专属 rail 承载，通用 rail 会过滤）。 */
  workflowStart(runId: string, title: string): void {
    this.upsert(`${RUN_ID_PREFIX}${runId}`, 'workflow', title, runId);
  }

  /** `tool-workflow/run-end`：workflow run 结算（completed / canceled / failed）。 */
  workflowEnd(runId: string, status: BackgroundTaskStatus): void {
    this.settle(`${RUN_ID_PREFIX}${runId}`, status);
  }

  /** 后台子代理 / 一次性作业派发成功：入账（通用 rail 的可展开明细）。 */
  subagentStart(id: string, title: string): void {
    this.upsert(`${AGENT_ID_PREFIX}${id}`, 'subagent', title, id);
  }

  /** 后台子代理 / 作业结算：引擎通知只给「结束了」，没有更细的终态词表时按完成记。 */
  subagentEnd(id: string): void {
    this.settle(`${AGENT_ID_PREFIX}${id}`, 'completed');
  }

  /** 计数账本 `rollback()` 的同批出口：有明细才发 reset（空台账帧不造注册表）。 */
  reset(): void {
    if (this.live.size === 0) return;
    this.live.clear();
    this.emitFrame({ kind: 'background.task.reset' });
  }

  /** 静默清空（dispose 期，与 `BackgroundLedger.quietReset()` 同语义：不广播）。 */
  clear(): void {
    this.live.clear();
  }

  private upsert(id: string, kind: RailKind, title: string | undefined, fallbackId: string): void {
    if (this.live.has(id)) return;
    const at = Date.now();
    const task: BackgroundTaskView = {
      id,
      engine: 'dsh',
      kind,
      status: 'running',
      // 标题取引擎/卡面的人写字（run.name / 卡标题）；缺失才回落 id（契约 199）。
      title: title?.trim() || fallbackId,
      startedAt: at,
      updatedAt: at,
      // 通用 rail 没有取消入口（DSH 的 job/run 取消走会话级通道），如实标 false。
      cancellable: false,
      tracking: 'live',
      source: 'engine',
    };
    this.live.add(id);
    this.emitFrame({ kind: 'background.task.upsert', task });
  }

  private settle(id: string, status: BackgroundTaskStatus): void {
    if (!this.live.delete(id)) return;
    this.emitFrame({ kind: 'background.task.settled', taskId: id, status });
  }
}
