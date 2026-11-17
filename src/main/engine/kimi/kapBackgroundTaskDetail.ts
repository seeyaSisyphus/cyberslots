/**
 * kapBackgroundTaskDetail — KAP `background.task.*` → 跨引擎 rail 台账
 * （`BackgroundTaskView`）的纯映射层。
 *
 * ## 为什么要有它
 *
 * KAP 的后台任务有**真终态事件**（`background.task.started` / `.terminated`），但此前
 * 只被折成 `background.status` 的 alive/pending 计数：rail 拿不到任务级明细，双端只剩
 * 契约 502 的 counts-only 行条 —— 标题写死「运行中」、没有明细、**刻意不可展开**。
 * 用户点它「打不开」正是这个形态（2026-11-04 手机端实证：kimi 后台 shell 在跑，
 * `background.task.*` 里连 description 都有，rail 却没有任何可列项）。
 *
 * ## 职责边界
 *
 * 这里只做「引擎帧 → 统一模型」的**纯映射**：无 IO、无节流、无广播。台账合并 /
 * 终态粘滞 / 快照节流归主进程 `BackgroundTaskRegistry`。计数账本（`background.status`）
 * 与明细台账互不推导（契约 502），但两者都以同一条 KAP 事件为源头，故同生同灭
 * （契约 506：任一方向的分叉都是缺陷）。
 *
 * ## 字段口径
 *
 * · `title` 取引擎人写字段 `description`（契约 199「标题取值」），缺失才回落 taskId；
 *   绝不把命令原文塞进标题。
 * · `startedAt` 取**本端**首帧观测时刻，不用引擎时间戳：主进程台账按 `now - startedAt`
 *   算耗时，跨时钟换算会把双端钟差带进 rail（契约 347 的同源纪律）。
 * · 匿名任务（无 taskId）返回 `undefined`：没有身份就没有可展开项，只进计数账本。
 */
import type { BackgroundTaskKind, BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';

type Json = Record<string, unknown>;

/** 台账 id 命名空间前缀：与 omp 的 job/task id 隔离，注册表按 id 合并不会撞车。 */
const DETAIL_ID_PREFIX = 'kimi:';

function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

/** `background.task.*` 的 `info.taskId` → 注册表 id（同一任务跨重连稳定）。 */
export function kapBackgroundTaskDetailId(taskId: string): string {
  return `${DETAIL_ID_PREFIX}${taskId}`;
}

/** KAP `task.kind`（`process`/`shell` / `agent`/`subagent` / …）→ 统一 rail kind。 */
export function kapBackgroundTaskKind(kind: unknown): BackgroundTaskKind {
  const raw = str(kind);
  if (raw === 'agent' || raw === 'subagent') return 'subagent';
  if (raw === 'process' || raw === 'shell') return 'shell';
  return 'job';
}

/** KAP 终态 `state` → 统一 rail 终态。
 *  「有终态帧即结束」：未知值按 completed（引擎没报失败就不虚报失败）。 */
export function kapBackgroundTaskTerminalStatus(state: unknown): BackgroundTaskStatus {
  switch (str(state)) {
    case 'failed':
      return 'failed';
    case 'timed_out':
      return 'timed_out';
    case 'killed':
      return 'canceled';
    case 'lost':
      return 'lost';
    default:
      return 'completed';
  }
}

/**
 * `background.task.started` 的 `info` → 台账任务（活跃态）。
 * 无 taskId → `undefined`（匿名任务只进计数；settle 侧同样不会为它造明细）。
 */
export function buildKapBackgroundTaskDetail(info: Json, now: number = Date.now()): BackgroundTaskView | undefined {
  const taskId = str(info.taskId);
  if (!taskId) return undefined;
  const title = str(info.description) ?? taskId;
  const parentToolCallId = str(info.parentToolCallId);
  const subagentType = str(info.subagentType);
  return {
    id: kapBackgroundTaskDetailId(taskId),
    engine: 'kimi',
    kind: kapBackgroundTaskKind(info.kind),
    status: 'running',
    title,
    startedAt: now,
    updatedAt: now,
    // 没有可用的 rail 取消入口（TaskStop 走会话级命令），如实标 false。
    cancellable: false,
    // KAP 有逐任务终态帧（background.task.terminated），属活跟踪通道。
    tracking: 'live',
    source: 'engine',
    ...(parentToolCallId === undefined ? {} : { link: { toolCallId: parentToolCallId } }),
    ...(subagentType === undefined ? {} : { detail: { agentType: subagentType } }),
  };
}
