/**
 * CronService — scheduled prompts ("定时任务", codex desktop Scheduled
 * tasks equivalent). Zero-dependency 5-field cron matcher, one tick per
 * minute; each firing runs a fresh headless session (visible in the
 * sidebar afterwards) and raises a system notification on completion.
 *
 * A task pins its engine / model / thinking effort / workspace / prompt /
 * attachments; the attachments are copied into
 * `userData/cron-attachments/<taskId>/` at save time so the schedule keeps
 * working even if the originally-picked files are later moved or deleted.
 */

import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

import type { CronRun, CronRunItem, CronTask, EngineId, EngineSwitchHandover, NotificationKind } from '@shared/types';
import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { isSafeCronTaskId, safeCronTaskIdOrNull, sanitizeCronTaskId } from '@shared/cronTaskId';
import { estimateSeedTokens } from '../engine/historySeed';
import type { CronRailSkipReason } from '@shared/ipc';
import type { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import { readEngineConfigs } from '../config/engineConfigs';
import { engineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import { cronMatches, validateCron } from './cronMatch';
import { normalizeCronHandover } from './cronHandover';
import { L } from '../i18n';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';
import { isPathWithin, pathKeyOf } from '../util/pathFlavor';
import { notifyWithSession } from '../notify';
import { generateTitle } from '../titleGen';
import type { DirectUsageRecorder } from '../usage/directUsage';

const TICK_MS = 20_000;
/** 运行台账上限（超出删最旧；全量推送体积小）。 */
const RUNS_CAP = 50;
/** 串行模式等待目标会话空闲的绝对上限。 */
const IDLE_WAIT_TIMEOUT_MS = 60 * 60 * 1000;
/** 并行派发并发窗口的缺省值与可调范围（settings.cronParallelConcurrency 覆盖缺省）。 */
const PARALLEL_CONCURRENCY_DEFAULT = 5;
const PARALLEL_CONCURRENCY_MIN = 1;
const PARALLEL_CONCURRENCY_MAX = 20;

/** 引擎字段迁移（幂等）：退役 id `omp-rpc` → `omp`（2026-10-21 正名）。
 *  存量 tasks.json 里的 engine/switchEngine 可能仍是旧值：不迁移则独立任务
 *  触发时 `sessions.create` 抛「未知引擎」，switchEngine 任务在
 *  `forkToEngine` 同样失败（任务直接 error，用户只能手改配置）。
 *  非法值返回 undefined 并留痕，由调用方决定回落（load）或拒绝（upsert）。 */
function normalizeCronEngine(
  value: unknown,
  field: 'engine' | 'switchEngine',
  task: Pick<CronTask, 'id' | 'name'>,
  phase: 'load' | 'upsert',
): EngineId | undefined {
  if (value === LEGACY_ENGINE_ID_OMP_RPC) {
    log.info('cron', 'legacy omp-rpc engine migrated to omp', { taskId: task.id, name: task.name, field, phase });
    return 'omp';
  }
  if (typeof value === 'string' && Object.hasOwn(ENGINE_LABELS, value)) return value as EngineId;
  if (value !== undefined && value !== null && value !== '') {
    log.warn('cron', 'invalid engine value dropped', {
      taskId: task.id,
      name: task.name,
      field,
      value: typeof value === 'string' ? value : typeof value,
      phase,
    });
  }
  return undefined;
}
/**
 * 校验并清理定时任务的 agentPreset 字段（唯一真源）：
 * 仅当有效执行引擎为 dsh 时（独立任务 engine==='dsh' 或换引擎 switchEngine==='dsh'），
 * 且值为合法非空字符串时保留（trim 并限制最大 64 字符）；其余场景一律规整为 undefined。
 */
export function sanitizeCronAgentPreset(task: {
  engine?: unknown;
  switchEngine?: unknown;
  sessionId?: unknown;
  sessionIds?: unknown;
  agentPreset?: unknown;
}): string | undefined {
  const isBound = Boolean(task.sessionId || (Array.isArray(task.sessionIds) && task.sessionIds.length > 0));
  const effectiveEngine = isBound ? task.switchEngine : task.engine;
  if (!engineSupportsAgentPreset(typeof effectiveEngine === 'string' ? effectiveEngine : undefined)) return undefined;
  if (typeof task.agentPreset !== 'string') return undefined;
  const trimmed = task.agentPreset.trim();
  return trimmed ? trimmed.slice(0, 64) : undefined;
}


/** 进行中 run 的内存控制器：取消标记随进程存活，不落盘（重启后 zombie run
 *  在加载时按中断 reconciled）。 */
interface RunController {
  /** 用户已请求取消（串行循环下个 item 前检查即停）。 */
  canceled: boolean;
  /** 取消真正生效过（有 item 因此被记 canceled）——run 收尾据此记 'canceled'。 */
  canceledByUser: boolean;
  /** stopOnError 已中止后续派发——执行中新追加的 pending 项同样不再派发。 */
  aborted: boolean;
}

/** rail 批量迁移结果（applied = 已处理；skipped = 未处理 + 原因）。 */
export interface CronMigrateOutcome {
  applied: string[];
  skipped: { id: string; reason: CronRailSkipReason }[];
}

export class CronService {
  private tasks: CronTask[] = [];
  /** 多目标批量任务的运行台账（firedAt 倒序，新条目 unshift 在头部）。 */
  private runs: CronRun[] = [];
  private readonly runControllers = new Map<string, RunController>();
  private timer: NodeJS.Timeout | undefined;
  /** Minute key of the last evaluated tick — guarantees one firing per minute. */
  private lastMinuteKey = '';
  private readonly running = new Set<string>();
  private readonly changeListeners = new Set<() => void>();
  private readonly runsListeners = new Set<() => void>();
  /** 启动时自愈出的中断 run 摘要（start() 阶段补发通知后清空）。 */
  private interruptedRuns: { taskId: string; done: number; total: number; sessionId?: string }[] = [];
  /** load 期「脏 id 换新」的映射（newId → oldId），供 loadRuns 迁移台账。 */
  private readonly legacyIdMigrations = new Map<string, string>();
  /** load 期换新 id 后遗留的旧附件目录，收尾清理（防永久泄漏）。 */
  private readonly legacyAttachDirsToSweep = new Set<string>();

  constructor(
    private readonly sessions: SessionManager,
    private readonly settings: SettingsStore,
    /** 可选：AI 标题生成的用量记账（缺省 = 跳过 AI 档，只落截取式标题）。 */
    private readonly directUsage?: DirectUsageRecorder,
  ) {
    this.load();
    this.loadRuns();
    // load 期若有「脏 id 换新」，此刻 run 台账已按映射迁完，可安全清旧附件目录。
    this.sweepLegacyAttachDirs();
    // load 期若有「脏 id 换新」，此刻 run 台账已按映射迁完，可安全清旧附件目录。
    this.reconcileArchivedBindings();
  }

  /** 任务绑定的全部目标会话：旧 sessionId 单绑 + sessionIds 多绑合并去重
   * （sessionId 始终排首位，保持读取顺序稳定）。 */
  private boundSessionIds(task: CronTask): string[] {
    const out: string[] = [];
    if (task.sessionId) out.push(task.sessionId);
    for (const id of task.sessionIds ?? []) {
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  /** 规范布局回写绑定：sessionId 承载首个目标，其余进 sessionIds（读取口径
   *  是合并集，布局归一不改变语义；fork 换绑 / rail 迁移 / save 归一化共用）。 */
  private setBoundSessions(task: CronTask, ids: string[]): void {
    const deduped = [...new Set(ids.filter(Boolean))];
    task.sessionId = deduped[0];
    task.sessionIds = deduped.length > 1 ? deduped.slice(1) : undefined;
  }

  /** 全部绑定会话都已归档 = 调度暂停口径（部分归档照常触发，归档目标在
   *  run 内按 item 记 skipped）。 */
  private allBoundArchived(task: CronTask): boolean {
    const bound = this.boundSessionIds(task);
    return bound.length > 0 && bound.every((id) => this.sessions.isArchived(id));
  }

  /** 归档暂停标记的单任务复检（返回是否改动）：暂停理由 =「绑定集全部已归档」，
   *  理由消失即清标记并恢复调度。
   *
   *  标记虽由归档联动唯一维护，但**绑定集本身可变** —— 会话选择器整体替换目标、
   *  rail 迁移换绑、绑定会话被删，都会让「当初因归档而暂停」的理由消失，而
   *  setSessionArchived 只在**被还原的那个会话仍在绑定集里**时才清标记。缺了这步
   *  复检，任务会被永久钉在暂停态：桌面按实时绑定集算（可跑）、手机信标记（锁死），
   *  双端口径分裂。恢复语义与 setSessionArchived 同源：pausedByArchive 为真只可能是
   *  「归档前 enabled 且由归档停用」（setSessionArchived 只暂停 enabled 的任务，暂停后
   *  UI 又锁死开关），故恢复 enabled 不会误开用户自己关掉的任务。
   *
   *  加固：绑定会话若已全部不在册（外部删除 / sessions.json 损坏），**不**自动恢复 ——
   *  否则会以无头会话开跑，产生真实 API 消耗。合法恢复场景（选择器换绑、摘绑后剩余、
   *  还原归档）绑定的都是在册会话，不会被误拦。 */
  private reconcileArchivePause(task: CronTask): boolean {
    if (!task.pausedByArchive) return false;
    if (this.allBoundArchived(task)) return false;
    const bound = this.boundSessionIds(task);
    if (!bound.some((id) => this.sessions.hasSession(id))) return false;
    task.enabled = true;
    task.pausedByArchive = false;
    return true;
  }

  /** 启动自愈：按归档暂停口径双向对账存量脏数据（历史上远程归档漏调
   *  setSessionArchived、或绑定集替换后未复检所致）——
   *  ① 绑定会话已归档但任务仍 enabled → enabled=false + pausedByArchive 标记；
   *  ② 标记仍在但绑定集已无归档会话（暂停理由消失）→ 清标记 + 恢复调度。 */
  private reconcileArchivedBindings(): void {
    let changed = false;
    for (const task of this.tasks) {
      if (task.pausedByArchive) {
        if (this.reconcileArchivePause(task)) {
          changed = true;
          log.info('cron', 'resumed task whose archived bindings are gone (startup reconcile)', { taskId: task.id, name: task.name, sessions: this.boundSessionIds(task).length });
        }
        continue;
      }
      if (!task.enabled || !this.allBoundArchived(task)) continue;
      task.enabled = false;
      task.pausedByArchive = true;
      changed = true;
      log.info('cron', 'paused task bound to archived session (startup reconcile)', { taskId: task.id, name: task.name, sessions: this.boundSessionIds(task).length });
    }
    if (changed) this.persist();
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
    this.notifyInterruptedRuns();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  list(): CronTask[] {
    return [...this.tasks].sort((a, b) => b.createdAt - a.createdAt);
  }

  save(task: CronTask): CronTask[] {
    this.upsert(task);
    this.persist();
    return this.list();
  }

  /** 归一化 + 落数组（不落盘）——save 与 rail 批量迁移共用同一套校验，
   *  迁移路径因此不会绕过 cron 校验 / 附件物化 / 归档强制停用。 */
  private upsert(task: CronTask): CronTask {
    if (!task.name.trim()) throw new Error(L('任务名不能为空', 'Task name is required'));
    if (!task.prompt.trim()) throw new Error(L('prompt 不能为空', 'Prompt is required'));
    const isOnce = typeof task.onceAt === 'number' && Number.isFinite(task.onceAt) && task.onceAt > 0;
    let crons: string[];
    if (isOnce) {
      // 一次性任务：到点触发一次，无需 cron。过期时间不在主进程拒绝 ——
      // 「启用 + 已到期 = 立即补触发」是合法语义（tick 兜底；列表重新启用
      // 已触发任务 = 再跑一次）；表单侧 OncePicker/保存按钮已拦截误配。
      crons = [];
    } else {
      // 一个任务可配多个时间点 = 多条 cron，任一命中即触发；全部校验。
      // 无 crons 且无 onceAt = 纯手动任务：合法，tick 永不触发，只经 runNow。
      crons = [...new Set(this.effectiveCrons(task).map((c) => c.trim()).filter(Boolean))];
      for (const c of crons) validateCron(c);
    }
    const normalized: CronTask = {
      ...task,
      // id 形态闸口（**写入侧唯一真源**）：id 来自客户端并被拼进托管目录路径
      // （`cron-attachments/<taskId>/`、`remote-attachments/cron-upload/<taskId>/`），
      // 而删除侧是 `rmSync(recursive)`。三类处置：
      //   · 空 → 补 UUID（新建）；
      //   · 已是安全形态 → 原样保留（存量 UUID 是恒等变换，无迁移成本）；
      //   · **不安全（含 `.` / 分隔符等）→ 弃用客户端值、改用 UUID** —— 而不是
      //     sanitize 成 `_`：`'.'` 与 `'_'` 都归一到 `_`，若恰好有任务的合法 id
      //     就是 `_`，归一值会**撞名并覆盖那个任务**（`upsert` 按 id findIndex）。
      //     畸形 id 本就不该被信任，换新 id 既杜绝碰撞也杜绝根坍缩。
      id: safeCronTaskIdOrNull(task.id) ?? randomUUID(),
      crons,
      cron: crons[0] ?? '',
      onceAt: isOnce ? Math.round(task.onceAt!) : undefined,
      // onceAfter 由「一次性」与「纯手动」两种任务共用（表单侧「执行后」对
      // kind !== 'repeat' 一律可见）：显式配置一律保留，否则纯手动任务 +
      // delete 的收尾分支（见 run 的 else-if）会被这里静默抹成死代码。
      // 一次性任务缺省补 'disable'（与旧落库形态一致）。
      onceAfter: task.onceAfter === 'delete' || task.onceAfter === 'disable' ? task.onceAfter : isOnce ? 'disable' : undefined,
      serial: task.serial === true ? true : undefined,
      stopOnError: task.stopOnError === true ? true : undefined,
      // 写入侧引擎闸口：旧 id omp-rpc 归一为 omp（旧客户端/存量对象），其余非法值
      // 显式拒绝并留痕 —— 静默回落会让任务悄悄跑到别的引擎上。
      ...(() => {
        const engine = normalizeCronEngine(task.engine, 'engine', task, 'upsert');
        if (!engine) {
          throw new Error(L(`未知引擎: ${String(task.engine)}`, `Unknown engine: ${String(task.engine)}`));
        }
        const switchEngine = normalizeCronEngine(task.switchEngine, 'switchEngine', task, 'upsert');
        const agentPreset = sanitizeCronAgentPreset({
          engine,
          switchEngine,
          sessionId: task.sessionId,
          sessionIds: task.sessionIds,
          agentPreset: task.agentPreset,
        });
        return { engine, switchEngine, agentPreset };
      })(),
      // 交接口径归一化走唯一真源（rpcHandler 信任边界共用同一份）：桌面 IPC
      // 是直通路径、没有白名单，脏值（如手改 json 的 recent:1e9）必须在这里
      // 夹住，否则会落库再流转到手机端。
      // `{recent:N}` 是已删除的历史档 → 归一为 auto；**留痕**（否则「任务行为悄悄
      // 变了」无从归因，见 §7 主要-4）。
      ...(() => {
        const n = normalizeCronHandover(task.handover);
        if (n.legacyRecent) {
          log.info('cron', 'legacy {recent:N} handover normalized to auto (that mode was removed 2026-09-27)', {
            taskId: task.id,
            name: task.name,
            legacy: JSON.stringify(task.handover),
          });
        }
        return { handover: n.value };
      })(),
    };
    // 多目标绑定归一：合并去重后按规范布局回写（sessionId 首位）。绑定总数
    // 不设限（串行/并行均不限）——机器负载由并行派发并发窗口保护。
    this.setBoundSessions(normalized, this.boundSessionIds(task));
    // 已归档会话的定时任务不允许打开调度开关：无论 UI 传入什么，主进程一律
    // 强制 enabled=false（批量任务仅当全部绑定会话都归档；部分归档照常）。
    // 保留原 pausedByArchive 标记 —— 还原归档时只恢复原本因归档而暂停的
    // 任务；用户原本就关闭的任务不会被误开。
    if (this.allBoundArchived(normalized)) {
      normalized.enabled = false;
    }
    // 附件先复制出持久副本（任务延迟到未来才触发，原始路径可能已失效）。
    const attachments = this.materializeAttachments(normalized.id, normalized.attachments);
    normalized.attachments = attachments.length ? attachments : undefined;
    const idx = this.tasks.findIndex((t) => t.id === normalized.id);
    const prev = idx >= 0 ? this.tasks[idx] : undefined;
    // pausedByArchive 由归档联动（setSessionArchived/reconcileArchivedBindings）唯一
    // 维护：仅当调用方重建的任务对象**不含此键**（手机 RPC cron.save 白名单）时继承
    // 旧值，防止手机端编辑归档暂停任务丢标记、还原归档后无法自动恢复调度；显式传
    // undefined（migrateToSession 迁入活跃会话消除暂停理由）必须尊重为清除。
    if (!('pausedByArchive' in task) && prev?.pausedByArchive) normalized.pausedByArchive = true;
    // 标记继承后立即复检暂停理由：本次保存可能整体替换了目标集（会话选择器把归档
    // 会话摘出绑定），理由消失即清标记并恢复调度 —— 否则任务永久钉在暂停态、手机端
    // 开关与「立即运行」被锁死（见 reconcileArchivePause）。
    const pauseResolved = this.reconcileArchivePause(normalized);
    if (idx >= 0) this.tasks[idx] = normalized;
    else this.tasks.push({ ...normalized, createdAt: Date.now() });
    if (pauseResolved) {
      log.info('cron', 'resumed task whose archived bindings are gone', { taskId: normalized.id, name: normalized.name, sessions: this.boundSessionIds(normalized).length });
    }
    // 执行中编辑的目标集实时对账（仅目标增删同步当前 run，其余配置下次生效）。
    this.reconcileRunningRunTargets(prev, normalized);
    return normalized;
  }

  delete(id: string): CronTask[] {
    // 执行中删除：先停掉进行中 run 的后续派发（在途回合不杀），台账收尾由
    // finalizeRun 防御处理（任务已不存在 → 只结状态，不回写字段、不发通知）。
    const running = this.runs.find((r) => r.taskId === id && r.status === 'running');
    const runningCtl = running ? this.runControllers.get(running.id) : undefined;
    if (runningCtl) runningCtl.canceled = true;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.persist();
    // 级联删该任务的运行台账（对账随任务生命周期走，不留孤儿记录）。
    if (this.runs.some((r) => r.taskId === id)) {
      this.runs = this.runs.filter((r) => r.taskId !== id);
      this.persistRuns();
    }
    // 顺带清理该任务在托管目录下的附件副本，避免磁盘泄漏。
    this.removeAttachDir(id);
    return this.list();
  }

  /**
   * 执行中编辑的目标集实时对账：仅目标增删同步到进行中的 run——新增目标追加
   * 为 pending（串行轮到即跑 / 并行下一轮 drain 捞起，总数经 runsChanged 实时
   * 同步双端）；被移除目标的 pending 项记 canceled，在途项继续（已发消息不可
   * 撤回）。其余配置（prompt/引擎/串并行/失败策略）改动不影响当前 run——run
   * 内派发读的是起跑时的任务快照，下次触发生效。
   * 去重按 item 当前 sessionId 与 originSessionId 双重比对：fork 换绑后绑定里
   * 已是新 id，防止把 fork 前的原会话重复追加。
   */
  private reconcileRunningRunTargets(prev: CronTask | undefined, next: CronTask): void {
    if (!prev) return;
    const runRec = this.runs.find((r) => r.taskId === next.id && r.status === 'running');
    // 控制器在 run 收尾 finally 里先行摘除——以其存在为「仍可追加」的硬闸门，
    // 彻底关闭 drain 结束与 finalize 之间的竞态窗口。
    if (!runRec || !this.runControllers.has(runRec.id)) return;
    const prevIds = new Set(this.boundSessionIds(prev));
    const nextIds = this.boundSessionIds(next);
    const nextSet = new Set(nextIds);
    let touched = false;
    for (const item of runRec.items) {
      if (item.status !== 'pending' || nextSet.has(item.sessionId)) continue;
      item.status = 'canceled';
      item.error = L('已从任务移除', 'Removed from task');
      item.endedAt = Date.now();
      touched = true;
    }
    const known = new Set<string>();
    for (const i of runRec.items) {
      known.add(i.sessionId);
      if (i.originSessionId) known.add(i.originSessionId);
    }
    for (const id of nextIds) {
      if (prevIds.has(id) || known.has(id)) continue;
      runRec.items.push({ sessionId: id, status: 'pending' });
      known.add(id);
      touched = true;
    }
    if (touched) {
      log.info('cron', 'running run targets reconciled', { taskId: next.id, runId: runRec.id, total: runRec.items.length });
      this.persistRuns();
    }
  }

  /** 源会话当前绑定任务的 id（rail 快照 / 候选实时判定共用）——多绑任务
   *  任一目标命中即算绑定。 */
  boundTaskIds(sessionId: string): string[] {
    return this.tasks.filter((t) => this.boundSessionIds(t).includes(sessionId)).map((t) => t.id);
  }

  /**
   * rail 表态的批量迁移：整批同步完成（循环内无 await），Node 单线程下第二个
   * 并发请求只会看到改写后的状态 —— 先到先得、幂等，不需要额外锁。
   * 归属校验（合并绑定集含 from）是防多分支竞态的核心条件：任务已被
   * 别的分支取走就跳过，绝不"从当前持有者手里抢"。
   * move：只换绑 from → to（多绑任务其余目标保留）+ 用目标会话刷新兜底
   * 字段（绑定会话将来被删时按目标会话重建无头会话，不会拿旧引擎复活）；
   * copy：新 id + 附件复制到新任务目录（复制件只绑目标会话），一次性任务
   * 不复制（同一时刻会双触发，rail 侧已拦，这里兜底）。
   */
  migrateToSession(from: string, to: string, mode: 'move' | 'copy', ids: string[]): CronMigrateOutcome {
    const applied: string[] = [];
    const skipped: { id: string; reason: CronRailSkipReason }[] = [];
    const target = this.sessions.list().find((s) => s.id === to);
    const fallback = target
      ? {
          engine: target.engine,
          cwd: target.cwd,
          workspaceId: target.workspaceId,
          modelId: target.modelId || undefined,
          effort: target.effort,
        }
      : {};
    for (const id of ids) {
      const task = this.tasks.find((t) => t.id === id);
      if (!task) {
        skipped.push({ id, reason: 'missing' });
        continue;
      }
      // 归属校验（多绑合并集）：任务仍绑定源会话才可迁移，绝不"从当前持有者手里抢"。
      if (!this.boundSessionIds(task).includes(from)) {
        skipped.push({ id, reason: 'notBound' });
        continue;
      }
      // 执行中的任务不动：run() 的收尾会写回该任务，迁移会让本次执行落到
      // 旧会话、且一次性任务的自动停用可能落空。
      if (this.running.has(id)) {
        skipped.push({ id, reason: 'running' });
        continue;
      }
      if (mode === 'copy') {
        if (task.onceAt != null) {
          skipped.push({ id, reason: 'onceCopy' });
          continue;
        }
        const created = this.upsert({
          ...task,
          ...fallback,
          id: '',
          sessionId: to,
          sessionIds: undefined, // 复制件只绑目标会话（与单绑 copy 语义一致）
          lastRunAt: undefined,
          lastResult: undefined,
          lastSessionId: undefined,
          // 归档暂停的任务迁入未归档会话：暂停理由消失，随迁移恢复调度
          //（目标仍归档时 upsert 会再强制 disabled，无需这里判断）。
          enabled: task.pausedByArchive ? true : task.enabled,
          pausedByArchive: undefined,
        });
        applied.push(created.id);
        continue;
      }
      // move：只换绑 from → to，多绑任务的其余目标保留（upsert 归一化布局）。
      const rebound = this.boundSessionIds(task).map((x) => (x === from ? to : x));
      this.upsert({
        ...task,
        ...fallback,
        sessionId: rebound[0],
        sessionIds: rebound.slice(1),
        enabled: task.pausedByArchive ? true : task.enabled,
        pausedByArchive: undefined,
      });
      applied.push(id);
    }
    if (applied.length) this.persist();
    log.info('cron', 'rail act applied', {
      from,
      to,
      mode,
      applied: applied.length,
      skipped: skipped.length,
    });
    return { applied, skipped };
  }

  /** 当前正在执行的定时任务数（迁移前置检查用：>0 说明有 cron 正在写数据）。
   *  多目标 run 全程持有 running 标记（run 收尾才释放），在此口径内。 */
  runningCount(): number {
    return this.running.size;
  }

  /** 任务列表变更监听（返回取消函数）；persist 落盘时触发 —— 任务触发消耗
   *  （一次性任务自动停用/删除、lastRunAt/lastResult 回写）与 UI 编辑同源，
   *  桌面渲染层与手机远程端据此推送全量列表，避免各自内存副本陈旧。 */
  onChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** 运行台账变更监听（返回取消函数）；run/item 每次状态迁移即触发 ——
   *  与 onChanged 同模式直推，桌面 IPC 与远程 RPC 各自接线全量推送。 */
  onRunsChanged(listener: () => void): () => void {
    this.runsListeners.add(listener);
    return () => this.runsListeners.delete(listener);
  }

  /** 运行台账（firedAt 倒序）；taskId 过滤用于任务级对账视图。 */
  listRuns(taskId?: string): CronRun[] {
    return taskId ? this.runs.filter((r) => r.taskId === taskId) : [...this.runs];
  }

  /** 温和取消：仅对 running 的 run 生效 —— 置取消标记 + 未派发项记 canceled；
   *  串行循环在下个 item 前检查即停；在途回合/已排队 prompt 一律不杀。 */
  cancelRun(runId: string): void {
    const runRec = this.runs.find((r) => r.id === runId);
    if (!runRec || runRec.status !== 'running') return;
    const ctl = this.runControllers.get(runId);
    if (!ctl) return; // zombie（重启 reconciled 前无控制器），无从取消
    ctl.canceled = true;
    let touched = false;
    for (const item of runRec.items) {
      if (item.status !== 'pending') continue;
      item.status = 'canceled';
      item.error = L('已取消', 'Canceled');
      item.endedAt = Date.now();
      touched = true;
    }
    if (touched) {
      ctl.canceledByUser = true;
      this.persistRuns();
    }
    log.info('cron', 'run cancel requested', { runId, taskId: runRec.taskId, canceled: touched });
  }

  /** Manual "run now" from the UI — fires in the background.
   *  onlySessionIds：仅重跑指定目标（多目标任务「重试失败项」入口），产生新 run。 */
  runNow(id: string, onlySessionIds?: string[]): void {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`unknown cron task: ${id}`);
    if (this.allBoundArchived(task)) {
      throw new Error(L('已归档会话的自动任务已暂停，请先还原归档', 'Automations for this archived chat are paused — restore the chat first'));
    }
    // 手动试跑不消耗一次性任务的计划（到点仍会触发），与重复任务语义一致。
    void this.run(task, { manual: true, onlySessionIds });
  }

  // ---------------------------------------------------------------- private

  private tick(): void {
    const now = new Date();
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
    if (key === this.lastMinuteKey) return;
    this.lastMinuteKey = key;
    for (const task of this.tasks) {
      if (!task.enabled || this.running.has(task.id)) continue;
      // 绑定会话全部已归档：调度暂停（任务保留，还原会话后由 setSessionArchived
      // 恢复）；部分归档照常触发，归档目标在 run 内按 item 记 skipped。
      if (this.allBoundArchived(task)) continue;
      // 一次性任务：到点即触发（含应用关闭错过时刻的补触发），触发一次后
      // 按 onceAfter 停用/删除（见 run 收尾）。
      if (task.onceAt != null) {
        if (now.getTime() >= task.onceAt) void this.run(task);
        continue;
      }
      // 纯手动任务（无 crons 无 onceAt）：tick 永不触发，只经 runNow。
      if (!this.effectiveCrons(task).filter(Boolean).length) continue;
      try {
        for (const expr of this.effectiveCrons(task)) {
          if (cronMatches(expr, now)) {
            void this.run(task);
            break;
          }
        }
      } catch {
        /* invalid expression — surfaced at save time, skip here */
      }
    }
  }

  /** 任务对象可能已被 save / rail 迁移替换 —— 写回一律按 id 回查数组里的
   *  当前对象，避免"执行中被替换"导致收尾写丢（一次性任务会重复触发）。 */
  private current(task: CronTask): CronTask {
    return this.tasks.find((t) => t.id === task.id) ?? task;
  }

  /** 任务的触发时间点列表：优先 `crons`，旧任务回落单条 `cron`。 */
  private effectiveCrons(task: CronTask): string[] {
    return task.crons?.length ? task.crons : [task.cron];
  }

  /** 一次性任务触发一次即终结：按 onceAfter 自动删除（连带清托管附件副本与
   *  运行台账）或自动停用留档。返回 true = 已删除（任务对象已脱离列表，调用
   *  方不得再写回该对象）。
   *
   *  调度触发的一次性任务必须**在入队落点**就调用一次（见 run 的 busy 分支），
   *  不能只靠在 run 收尾调用：排队项由渲染层 outbox 持久化，消耗若推迟到回合
   *  结束，等待期进程退出会让任务停在「enabled + onceAt 已过期」——重启后 tick
   *  补触发与 outbox 恢复各跑一次，同一 prompt 执行两遍。停用形态是幂等的
   *  （重复落 enabled=false 无害），删除形态重复调用为 no-op。 */
  private consumeOnce(cur: CronTask): boolean {
    if (cur.onceAfter === 'delete') {
      log.info('cron', 'once task consumed, auto-deleted', { taskId: cur.id, name: cur.name });
      this.delete(cur.id);
      return true;
    }
    cur.enabled = false;
    log.info('cron', 'once task consumed, auto-disabled', { taskId: cur.id, name: cur.name });
    return false;
  }

  private async run(task: CronTask, opts: { manual?: boolean; onlySessionIds?: string[] } = {}): Promise<void> {
    if (this.running.has(task.id)) return;
    const boundAll = this.boundSessionIds(task);
    // 绑定会话全部已归档：调度已暂停，兜底跳过任何迟到/手动触发的执行。
    if (boundAll.length > 0 && boundAll.every((id) => this.sessions.isArchived(id))) {
      log.warn('cron', 'skipped task bound to archived session', { taskId: task.id, name: task.name, sessions: boundAll.length });
      return;
    }
    // 仅重跑指定目标（失败重试）；过滤后为空 = 无事可做。
    const bound = opts.onlySessionIds?.length ? boundAll.filter((id) => opts.onlySessionIds!.includes(id)) : boundAll;
    // 多目标路径：合并后 >1 或任务带 sessionIds 字段（单元素也走台账口径）；带 switchEngine 的任务同样走 runMulti（复用 switchTargetEngine、台账与 lazy fork 全生命周期）
    const isMulti = bound.length > 1 || (task.sessionIds?.length ?? 0) > 0 || Boolean(task.switchEngine);
    if (isMulti && !bound.length) {
      log.info('cron', 'run skipped: no matching targets', { taskId: task.id, name: task.name });
      return;
    }
    this.running.add(task.id);
    log.info('cron', 'task fired', {
      taskId: task.id,
      name: task.name,
      engine: task.engine,
      modelId: task.modelId || undefined,
      effort: task.effort || undefined,
      workspaceId: task.workspaceId || undefined,
      sessionId: task.sessionId || undefined,
      targets: bound.length || undefined,
      attachments: task.attachments?.length ?? 0,
      cwd: task.cwd,
    });
    const startTs = Date.now();
    // 本次执行实际使用的会话（失败通知点击要能定位到出错现场）；
    // 仅在「还没建出会话就失败」时保持 undefined（此时只能聚焦窗口）。
    let runSessionId: string | undefined;
    /** 一次性任务是否已真正消耗（发起 prompt / 插入排队即算，失败也消耗）。 */
    let fired = false;
    /** 一次性任务的消耗是否已在入队落点落库（busy 分支）——finally 不再重复消耗。 */
    let consumedOnEnqueue = false;
    try {
      if (isMulti) {
        // 多目标批量任务：创建运行台账并行/串行扇出；item 终态、run 收尾、
        // 结果通知全部在 runMulti 内完成（schedule 触发的消耗在 finally 统一处理）。
        fired = true;
        await this.runMulti(task, bound, { manual: opts.manual === true });
        return;
      }
      // 会话内定时任务：对话仍在忙碌时插入其排队队列（回合结束自动出队），
      // 空闲时直接在该会话里继续 prompt，沿用其引擎/模型/思考/目录，上下文延续。
      const singleBound = bound[0];
      if (singleBound) {
        if (this.sessions.hasSession(singleBound)) {
          if (this.sessions.isSessionBusy(singleBound)) {
            // 会话忙碌不再跳过/顺延：插入该会话的排队队列（与用户手打排队
            // 同一 FIFO），当前回合结束后自动出队作为新一轮发送。队列经渲染层
            // outbox 落盘（重启不丢）。排队期间占用 running 槽——同一任务在
            // 长会话忙碌期内不会按 cron 点重复入队堆叠重复 prompt。
            const commandId = this.sessions.enqueueCron(singleBound, task.prompt, task.attachments, task.name);
            fired = true;
            runSessionId = singleBound;
            this.current(task).lastSessionId = singleBound;
            log.info('cron', 'task queued (session busy)', { taskId: task.id, name: task.name, sessionId: singleBound });
            // 调度触发的一次性任务：消耗必须在入队落点就落库（理由见 consumeOnce
            // 注释），不能推迟到回合结束。delete 形态消耗即任务消失、没有可回填的
            // 对象，直接走 finally 收尾；disable 形态任务还在，继续往下等待只是为了
            // 把这次排队回合的结果回填到卡片上。
            if (!opts.manual && this.current(task).onceAt != null) {
              const gone = this.consumeOnce(this.current(task));
              consumedOnEnqueue = true;
              if (gone) return;
              this.persist();
            }
            // 走到这里的形态（手动 run、重复任务、已停用留档的一次性任务）：
            // 与多目标路径（runItemsParallel 的 busy 分支）同口径，等本次 enqueueCron
            // 对应的 commandId 因果收尾才记终态（避免前方还有其他队列项时错认终态）。
            const outcome = await this.awaitQueuedTurn(singleBound, IDLE_WAIT_TIMEOUT_MS, commandId);
            // 排队期间任务可能已被删除：与 finalizeRun 同口径，只收尾不写回
            // 不发通知（this.current 会回落成已脱离列表的旧对象）。
            if (!this.tasks.some((t) => t.id === task.id)) {
              log.info('cron', 'queued task gone before settle', { taskId: task.id, name: task.name, sessionId: singleBound });
              return;
            }
            if (!outcome.ok) throw new Error(outcome.error ?? L('排队回合失败', 'Queued turn failed'));
            const landed = this.current(task);
            landed.lastSessionId = singleBound;
            landed.lastResult = 'ok';
            log.info('cron', 'queued task completed in session', { taskId: task.id, name: task.name, sessionId: singleBound, ms: Date.now() - startTs });
            // 用回查后的对象发通知：等待期任务可能被改名（起跑快照已过期）。
            this.notifySuccess(landed, singleBound);
            return;
          }
          runSessionId = singleBound;
          fired = true;
          // 定时任务直发不经渲染层 sendPromptTo：绑定的新会话（默认标题）也要
          // 按首条消息规则自动命名（AI 标题生成开启时异步覆盖，失败回退截取式）。
          this.autoTitleFirstPrompt(singleBound, task.prompt);
          this.sessions.announceUser(singleBound, task.prompt, task.attachments);
          const delivery = await this.sessions.prompt(singleBound, task.prompt, task.attachments, task.effort || undefined, undefined, 'auto');
          // 投递期被中止 = 引擎没跑：抛错走 catch 的 error 分支，不假报成功。
          // 用 `=== false` 正向否定（同 dispatchToSession）：老调用方/测试替身
          // 返回 undefined 时保持原行为。
          if (delivery?.delivered === false) throw new Error(L('投递被中止，任务未送达引擎', 'Dispatch aborted before reaching the engine'));
          const landed = this.current(task);
          landed.lastSessionId = singleBound;
          landed.lastResult = 'ok';
          log.info('cron', 'task completed in session', { taskId: task.id, name: task.name, sessionId: singleBound, ms: Date.now() - startTs });
          this.notifySuccess(task, singleBound);
          return;
        }
        // 绑定会话已被删除（正常路径会级联清理，这里是兜底）：降级为独立任务。
        log.warn('cron', 'bound session gone, falling back to fresh session', { taskId: task.id, sessionId: singleBound });
      }
      // 独立任务：新建无头会话（兜底时优先继承 switchEngine）。
      const effectiveEngine = (singleBound ? task.switchEngine : undefined) ?? task.engine;
      const meta = await this.sessions.create({
        engine: effectiveEngine,
        cwd: task.cwd,
        modelId: task.modelId || undefined,
        effort: task.effort || undefined,
        workspaceId: task.workspaceId,
        title: `⏰ ${task.name}`,
        agentPreset: sanitizeCronAgentPreset({ ...task, engine: effectiveEngine, switchEngine: undefined, sessionId: undefined, sessionIds: undefined }),
      });
      this.current(task).lastSessionId = meta.id;
      runSessionId = meta.id;
      fired = true;
      // Echo the prompt so the session transcript shows what was asked.
      this.sessions.announceUser(meta.id, task.prompt, task.attachments);
      const delivery = await this.sessions.prompt(meta.id, task.prompt, task.attachments, task.effort || undefined, undefined, 'auto');
      // 投递期被中止 = 引擎没跑：抛错走 catch 的 error 分支，不假报成功。
      // 用 `=== false` 正向否定（同 dispatchToSession）。
      if (delivery?.delivered === false) throw new Error(L('投递被中止，任务未送达引擎', 'Dispatch aborted before reaching the engine'));
      this.current(task).lastResult = 'ok';
      log.info('cron', 'task completed', { taskId: task.id, name: task.name, sessionId: meta.id, ms: Date.now() - startTs });
      this.notifySuccess(task, meta.id);
    } catch (err) {
      this.current(task).lastResult = 'error';
      log.error('cron', 'task failed', { taskId: task.id, name: task.name, ms: Date.now() - startTs }, err);
      if (this.settings.get().notifications.error) {
        this.notify(L(`自动任务失败：${task.name}`, `Automation failed: ${task.name}`), err instanceof Error ? err.message : String(err), runSessionId, 'error');
      }
    } finally {
      this.running.delete(task.id);
      // 收尾一律回查当前对象（可能已被 save / rail 迁移替换）：否则一次性任务
      // 的自动停用会写到被替换掉的旧对象上，迁移后在新会话里再触发一次。
      const cur = this.current(task);
      cur.lastRunAt = Date.now();
      // 一次性任务触发一次即终结：按配置自动删除（连带清托管附件副本与运行
      // 台账）或自动停用留档；手动试跑（manual）不消耗。多目标 run 完全结束
      // 后才走到这里；单目标 busy 排队时已在入队落点消耗（consumedOnEnqueue），
      // 这里只有直发路径与重复任务会真正执行。
      if (fired && !opts.manual && cur.onceAt != null) {
        if (!consumedOnEnqueue && this.consumeOnce(cur)) return;
      } else if (
        opts.manual &&
        cur.onceAfter === 'delete' &&
        cur.onceAt == null &&
        !this.effectiveCrons(cur).filter(Boolean).length
      ) {
        // 纯手动任务 + onceAfter='delete'：手动 run 完全结束后删除任务（级联含台账）。
        log.info('cron', 'manual once-after-delete task consumed, auto-deleted', { taskId: cur.id, name: cur.name });
        this.delete(cur.id);
        return;
      }
      this.persist();
    }
  }

  // ------------------------------------------------------------ 多目标批量任务

  /** 多目标 run：创建台账（trigger 按来源 schedule/manual），并行/串行扇出，
   *  全部 item 终态后 finalizeRun 统一收尾（状态汇聚 + 任务回写 + 通知）。 */
  private async runMulti(task: CronTask, targets: string[], opts: { manual: boolean }): Promise<void> {
    const runRec: CronRun = {
      id: randomUUID(),
      taskId: task.id,
      firedAt: Date.now(),
      trigger: opts.manual ? 'manual' : 'schedule',
      status: 'running',
      items: targets.map((sessionId) => ({ sessionId, status: 'pending' as const })),
    };
    const ctl: RunController = { canceled: false, canceledByUser: false, aborted: false };
    this.runControllers.set(runRec.id, ctl);
    this.runs.unshift(runRec);
    if (this.runs.length > RUNS_CAP) this.runs.length = RUNS_CAP;
    this.persistRuns();
    log.info('cron', 'multi-target run started', {
      taskId: task.id,
      runId: runRec.id,
      targets: targets.length,
      mode: task.serial ? 'serial' : 'parallel',
      switchEngine: task.switchEngine,
      trigger: runRec.trigger,
    });
    // switchEngine 的可用性探测整个 run 只做一次（CLI 版本探测有进程开销）。
    let engineProbe: Promise<boolean> | undefined;
    const ensureEngineUsable = (): Promise<boolean> => {
      if (!engineProbe) engineProbe = this.probeEngineUsable(task.switchEngine!);
      return engineProbe;
    };
    try {
      if (task.serial) await this.runItemsSerial(task, runRec, ctl, ensureEngineUsable);
      else await this.runItemsParallel(task, runRec, ctl, ensureEngineUsable);
    } finally {
      this.runControllers.delete(runRec.id);
    }
    this.finalizeRun(task, runRec, ctl);
    log.info('cron', 'multi-target run finished', {
      taskId: task.id,
      runId: runRec.id,
      status: runRec.status,
      done: runRec.items.filter((i) => i.status === 'done').length,
      total: runRec.items.length,
      ms: Date.now() - runRec.firedAt,
    });
  }

  /** 并行：所有 item 立即进入派发竞争（沿用单绑逻辑：空闲直发，busy 排队），
   *  真实并发由全局信号量窗口收口（acquireParallelSlot）。
   *  drain 循环而非一次 Promise.all——执行中经对账追加的 pending 项在下一轮
   *  捞起（首轮 map 是快照，覆盖不到后到的项）；Node 单线程微任务链保证
   *  drain 结束到 finalize 之间不会插入对账（upsert 走 IPC 宏任务）。 */
  private async runItemsParallel(
    task: CronTask,
    runRec: CronRun,
    ctl: RunController,
    ensureEngineUsable: () => Promise<boolean>,
  ): Promise<void> {
    for (;;) {
      const pending = runRec.items.filter((i) => isPending(i));
      if (pending.length === 0) return;
      await Promise.all(pending.map((item) => this.runItemParallel(task, runRec, item, ctl, ensureEngineUsable)));
    }
  }

  /** 并行派发全局信号量：所有并行 run 共享同一组槽位（单服务单例），同时在途
   *  目标数 = settings.cronParallelConcurrency（缺省 5，1–20）。每个在途目标 =
   *  一个引擎进程 + 一条流式连接，全量并发对本机内存与 provider 限速都不现实；
   *  窗口即机器保护，绑定总数因此不设限。等槽的 item 保持 pending 不伪造进度。 */
  private parallelInFlight = 0;
  private parallelWaiters: Array<() => void> = [];

  private effectiveParallelConcurrency(): number {
    const n = Number(this.settings.get().cronParallelConcurrency);
    if (!Number.isFinite(n)) return PARALLEL_CONCURRENCY_DEFAULT;
    return Math.min(PARALLEL_CONCURRENCY_MAX, Math.max(PARALLEL_CONCURRENCY_MIN, Math.round(n)));
  }

  private async acquireParallelSlot(): Promise<void> {
    if (this.parallelInFlight < this.effectiveParallelConcurrency()) {
      this.parallelInFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => this.parallelWaiters.push(resolve));
  }

  private releaseParallelSlot(): void {
    this.parallelInFlight -= 1;
    const next = this.parallelWaiters.shift();
    if (next) {
      // 名额直接过继给被唤醒者（递增在其恢复前完成，杜绝第三者插队抢槽）。
      this.parallelInFlight += 1;
      next();
    }
  }

  private async runItemParallel(
    task: CronTask,
    runRec: CronRun,
    item: CronRunItem,
    ctl: RunController,
    ensureEngineUsable: () => Promise<boolean>,
  ): Promise<void> {
    await this.acquireParallelSlot();
    try {
      if (ctl.canceled) {
        ctl.canceledByUser = true;
        this.setItem(runRec, item, 'canceled', { error: L('已取消', 'Canceled') });
        return;
      }
      if (!this.sessions.hasSession(item.sessionId)) {
        this.setItem(runRec, item, 'skipped', { error: L('会话已删除', 'Session deleted') });
        return;
      }
      if (this.sessions.isArchived(item.sessionId)) {
        this.setItem(runRec, item, 'skipped', { error: L('会话已归档', 'Session archived') });
        return;
      }
      // switchEngine：并行模式开工即 fork（无 lazy 必要），绑定同步替换。
      if (task.switchEngine && !(await this.switchTargetEngine(task, runRec, item, ensureEngineUsable))) return;
      // fork 等待期间用户可能已取消（cancelRun 已把本项记 canceled）——派发前
      // 复查，保证「未派发项取消」不被后续状态覆盖。
      if (ctl.canceled || item.status === 'canceled') {
        if (item.status !== 'canceled') this.setItem(runRec, item, 'canceled', { error: L('已取消', 'Canceled') });
        if (ctl.canceled) ctl.canceledByUser = true;
        return;
      }
      if (this.sessions.isSessionBusy(item.sessionId)) {
        // 沿用单绑逻辑：busy 插入排队队列（回合结束自动出队）；排队的 item 记
        // dispatching，终态靠订阅该会话排队回合的收尾回填（不杀不抢）。
        const commandId = this.sessions.enqueueCron(item.sessionId, task.prompt, task.attachments, task.name);
        this.setItem(runRec, item, 'dispatching', { startedAt: Date.now() });
        log.info('cron', 'run item queued (session busy)', { taskId: task.id, runId: runRec.id, sessionId: item.sessionId });
        const outcome = await this.awaitQueuedTurn(item.sessionId, IDLE_WAIT_TIMEOUT_MS, commandId);
        if (outcome.ok) this.setItem(runRec, item, 'done');
        else this.setItem(runRec, item, 'error', { error: outcome.error });
        return;
      }
      await this.dispatchToSession(task, runRec, item);
    } catch (err) {
      this.setItem(runRec, item, 'error', { error: errMsg(err) });
    } finally {
      this.releaseParallelSlot();
    }
  }

  /** 串行：for..of 逐 item —— 先等目标空闲 → lazy fork（switchEngine 且引擎
   *  不同才此刻 fork）→ 派发 await prompt → 记终态 → 下一个。stopOnError
   *  遇 error 把剩余 pending 记 canceled 收尾。 */
  private async runItemsSerial(
    task: CronTask,
    runRec: CronRun,
    ctl: RunController,
    ensureEngineUsable: () => Promise<boolean>,
  ): Promise<void> {
    for (const item of runRec.items) {
      // 已被前序 stopOnError 中止 / cancelRun 落定的项直接跳过（经函数取值判定，
      // 不让 TS 把 item.status 收窄成 'pending'——本轮内 setItem 还会迁移它）。
      if (!isPending(item)) continue;
      // 用户取消：下个 item 前检查即停（在途回合不杀，温和取消）。
      if (ctl.canceled) {
        ctl.canceledByUser = true;
        this.setItem(runRec, item, 'canceled', { error: L('已取消', 'Canceled') });
        continue;
      }
      // stopOnError 已中止：对账后到的 pending 项同口径不再派发。
      if (ctl.aborted) {
        this.setItem(runRec, item, 'canceled', { error: L('前序目标失败，已中止', 'Aborted after an earlier target failed') });
        continue;
      }
      try {
        if (!this.sessions.hasSession(item.sessionId)) {
          this.setItem(runRec, item, 'skipped', { error: L('会话已删除', 'Session deleted') });
          continue;
        }
        if (this.sessions.isArchived(item.sessionId)) {
          this.setItem(runRec, item, 'skipped', { error: L('会话已归档', 'Session archived') });
          continue;
        }
        // 先等目标空闲（absolute 上限 60 分钟；超时记 error，按 stopOnError
        // 决定跳过继续还是中止剩余）。
        const wait = await this.waitForSessionIdle(item.sessionId, IDLE_WAIT_TIMEOUT_MS, () => ctl.canceled);
        if (wait === 'canceled') {
          ctl.canceledByUser = true;
          this.setItem(runRec, item, 'canceled', { error: L('已取消', 'Canceled') });
          continue;
        }
        if (wait === 'gone') {
          this.setItem(runRec, item, 'skipped', { error: L('会话已删除', 'Session deleted') });
          continue;
        }
        if (wait === 'archived') {
          this.setItem(runRec, item, 'skipped', { error: L('会话已归档', 'Session archived') });
          continue;
        }
        if (wait === 'timeout') {
          this.setItem(runRec, item, 'error', { error: L('等待会话空闲超时', 'Timed out waiting for the session to become idle') });
          if (task.stopOnError) this.cancelRemaining(runRec, ctl);
          continue;
        }
        // lazy fork：目标引擎与 switchEngine 不同此刻才切（空白会话原地换引擎
        // = 同 id，绑定无需替换）。
        if (task.switchEngine && !(await this.switchTargetEngine(task, runRec, item, ensureEngineUsable))) {
          if (task.stopOnError && item.status === 'error') this.cancelRemaining(runRec, ctl);
          continue;
        }
        // 等待/fork 期间用户可能已取消 —— 派发前复查（不覆盖已记的 canceled；
        // stopOnError 中止的项不算用户取消，run 收尾按成败分布计）。
        if (ctl.canceled || item.status === 'canceled') {
          if (item.status !== 'canceled') this.setItem(runRec, item, 'canceled', { error: L('已取消', 'Canceled') });
          if (ctl.canceled) ctl.canceledByUser = true;
          continue;
        }
        await this.dispatchToSession(task, runRec, item);
      } catch (err) {
        this.setItem(runRec, item, 'error', { error: errMsg(err) });
      }
      if (item.status === 'error' && task.stopOnError) this.cancelRemaining(runRec, ctl);
    }
  }

  /** 空闲直发：announceUser + prompt(origin 'auto')；与单绑路径同口径。 */
  private async dispatchToSession(task: CronTask, runRec: CronRun, item: CronRunItem): Promise<void> {
    this.setItem(runRec, item, 'running', { startedAt: Date.now() });
    this.autoTitleFirstPrompt(item.sessionId, task.prompt);
    this.sessions.announceUser(item.sessionId, task.prompt, task.attachments);
    const delivery = await this.sessions.prompt(item.sessionId, task.prompt, task.attachments, task.effort || undefined, undefined, 'auto');
    // 投递期被中止（用户点停止 / 会话被关 / 引擎重置）时引擎**必然没跑**：
    // 如实记 error，绝不假报成功（旧实现静默 resolve 即记 done + 发成功通知）。
    // 判据用 `=== false` 正向否定：只在我们**确知**未送达时才改判，
    // 老调用方/测试替身返回 undefined 时保持原行为（不误伤）。
    if (delivery?.delivered === false) throw new Error(L('投递被中止，任务未送达引擎', 'Dispatch aborted before reaching the engine'));
    this.setItem(runRec, item, 'done');
    log.info('cron', 'run item completed', { taskId: task.id, runId: runRec.id, sessionId: item.sessionId });
  }

  /** switchEngine 时把目标切到指定引擎。引擎不可用/fork 失败记 error 返回
   *  false；fork 产出新会话（非原地）时 item 记录 originSessionId 并把任务
   *  绑定里的旧 id 原子替换为新 id（persist，自动迁移不走 rail 表态）。
   *
   *  上下文交接口径由 task.handover（**配置时**由用户选定）决定，运行时不
   *  再替用户决策：auto = 全量装得下就全量、装不下才降级「正文全留」（keep-prose：
   *  正文与子代理结论全保、只裁早期工具输出的原文）并在 item.handover 留账披露；
   *  full-or-fail = 装不下即判本次失败（完整性优先）。
   *  历史 `{recent:N}` 档已于 2026-09-27 下线，读盘时归一化为 auto（见
   *  normalizeCronHandover 与构造器里的 legacy 留痕）。 */
  private async switchTargetEngine(
    task: CronTask,
    runRec: CronRun,
    item: CronRunItem,
    ensureEngineUsable: () => Promise<boolean>,
  ): Promise<boolean> {
    const target = task.switchEngine!;
    const meta = this.sessions.list().find((m) => m.id === item.sessionId);
    if (!meta) {
      this.setItem(runRec, item, 'skipped', { error: L('会话已删除', 'Session deleted') });
      return false;
    }
    if (meta.engine === target) {
      // DSH 的 agent preset 是**会话身份**（首回合后 `agent-preset/locked`，无事后切换入口）。
      // 同引擎但 preset 不同时绝不能早退「照常执行」：任务卡显示 minimal、实际跑在
      // standard 会话里，用户看到的模式是假的。没有合法的原地换 preset 链，明确拒绝。
      if (target === 'dsh' && task.agentPreset && meta.agentPreset !== task.agentPreset) {
        this.setItem(runRec, item, 'error', {
          error: L(
            `会话模式为 ${meta.agentPreset ?? '未记录'}，任务要求 ${task.agentPreset}；DSH 模式创建后不可更改，请新建会话或改用匹配模式的任务`,
            `Session preset is ${meta.agentPreset ?? 'unrecorded'}, but the task requires ${task.agentPreset}; DSH presets are fixed after creation — create a new session or use a matching task`,
          ),
        });
        return false;
      }
      if (task.modelId && meta.modelId !== task.modelId) {
        try {
          await this.sessions.setModel(item.sessionId, task.modelId);
        } catch (err) {
          log.warn('cron', 'failed to set model on existing session', { sessionId: item.sessionId, modelId: task.modelId, err });
        }
      }
      return true;
    }
    if (!(await ensureEngineUsable())) {
      this.setItem(runRec, item, 'error', { error: L(`引擎不可用：${ENGINE_LABELS[target]}`, `Engine unavailable: ${ENGINE_LABELS[target]}`) });
      return false;
    }
    // 预检（纯测量）：拿历史轮数与目标窗口，供 auto 档决策与台账记账。
    // 测量失败不再「按全量档走」：2026-10-23 起原生超窗在交互路径放行（行条兜底），
    // 无人值守的 full-or-fail 必须自己兜住「测不到就不冒险」；auto 档保持既有
    // 「按全量档走」语义（A5 行为不变），残余窄窗见 spec R-11。
    const plan = await this.sessions
      // needProseFit=false：cron 的自动交接只用到 tier/window/turns/estTokens —— keep-prose
      // 档的**取舍测算由 fork 内部自己算**（`handoverSeedBudget(plan.window)` 同源），cron
      // 侧不消费 `keepProseFit`（台账读的是 `handoverReceipt`）→ 不必付这份钱（大历史可达
      // 数百毫秒且阻塞主进程，批量任务会逐 item 累积）。
      .planEngineSwitch(item.sessionId, target, { modelId: task.modelId || undefined, effort: task.effort || undefined }, false)
      .catch(() => undefined);
    const cfg = task.handover;
    let handover: EngineSwitchHandover | undefined;
    if (!plan && cfg === 'full-or-fail') {
      this.setItem(runRec, item, 'error', {
        error: L(
          '全量上下文交接无法测量目标窗口（预检失败）；该任务配置为「装不下即失败」，本次不切换。',
          'Full-context handover could not measure the target window (precheck failed); the task is configured as "fail if it does not fit", so this run did not switch.',
        ),
      });
      return false;
    }
    if (plan?.tier === 'over') {
      if (cfg === 'full-or-fail') {
        // 完整性优先：不降级重试、不静默裁剪，直接判本次 item 失败（原因含数字）。
        // over 有两支来源（窗口已知超可用窗口 / 窗口未知但超绝对可投递上限），
        // 窗口未知时不能把 undefined 拼进文案。
        this.setItem(runRec, item, 'error', {
          error: plan.window
            ? L(
                `全量上下文交接装不下目标窗口：历史 ${plan.turns} 轮 ≈${plan.estTokens} tokens，${ENGINE_LABELS[target]} 窗口 ≈${plan.window} tokens（该任务配置为「装不下即失败」）`,
                `Full-context handover does not fit: ${plan.turns} turns ≈${plan.estTokens} tokens vs ${ENGINE_LABELS[target]} window ≈${plan.window} tokens (task configured as "fail if it does not fit")`,
              )
            : L(
                `全量上下文交接无法投递：历史 ${plan.turns} 轮 ≈${plan.estTokens} tokens，且 ${ENGINE_LABELS[target]} 的窗口未知（引擎未上报）——已超过可投递上限（该任务配置为「装不下即失败」）`,
                `Full-context handover cannot be delivered: ${plan.turns} turns ≈${plan.estTokens} tokens and the ${ENGINE_LABELS[target]} window is unknown (never reported) — beyond the deliverable limit (task configured as "fail if it does not fit")`,
              ),
        });
        return false;
      }
      // auto（缺省）：降级「正文全留」（keep-prose）—— 正文与子代理结论全留，只裁早期
      // 工具输出的原文（预算按目标窗口；窗口未知落 40k 地板并如实披露）。
      // 2026-09-27 用户口径：各位置一律「能无损则无损，不够则最大可能保留信息」，
      // 原先的「只带最近 N 轮」（整轮丢弃正文）已删除。
      handover = { mode: 'keep-prose' };
    }
    try {
      const created = await this.sessions.forkToEngine(item.sessionId, target, {
        modelId: task.modelId || undefined,
        effort: task.effort || undefined,
        // 全量档不传 handover（缺省即全量）：保持与既有调用完全一致的入参形状。
        ...(handover ? { handover } : {}),
        ...(task.agentPreset ? { agentPreset: task.agentPreset } : {}),
      });
      // 台账记账**优先取主进程的瞬时交接回执**（SessionManager.handoverReceipt）：
      // 它带 serializeHistoryWithStats 的实测统计（turns / droppedTurns /
      // seedChars，以及 plan 推算不出的**轮内尾部硬截断** truncated）。cron 是无
      // 人值守场景，台账是唯一披露面，所以要按真账写。
      // 回执缺席（不可达的旧路径 / 空白会话原地换引擎）才回落到下面的 plan 推算。
      const receipt = created.id !== item.sessionId ? this.sessions.handoverReceipt(created.id) : undefined;
      // 兜底记账（plan 推算）：丢轮数按「全量轮数 − 实带轮数」；estTokens 用真实
      // 种子长度（含视觉转写，≥ 预检的上界估算），窗口取预检值。
      // 只在**真的做了有历史的交接**时记：预检缺席（测量失败 → plan 未得）与
      // 空白会话原地换引擎都没有「交接了几轮」可言，硬记会写出「全量交接 0 轮
      // ≈X tokens」这种半真账。
      const fullTurns = plan?.turns ?? 0;
      // keep-prose 档正文全留 → 实带轮数就是全量轮数（该档不按轮数裁剪）。
      const keptTurns = fullTurns;
      if (created.id !== item.sessionId && receipt) {
        // 原生档（codec 写引擎原生会话文件）：receipt.seedChars 是**落盘 JSONL 的
        // 字符数，含 base64 图片**（一张 4MB 截图 ≈ 5.6M 字符），按 1 token/字符
        // 换算会夸大数个数量级，写成 estTokens 会得到「≈17,000,000 tokens vs 窗口
        // ≈200,000」这种自相矛盾的台账。故原生档**不写 estTokens**，改以件数如实
        // 披露交接了什么（件数缺省按 0，消费端不必再兜）。
        const nativeStats = receipt.native ? receipt.nativeStats : undefined;
        this.setItem(runRec, item, item.status, {
          handover: receipt.native
            ? {
                mode: receipt.mode,
                turns: receipt.turns,
                droppedTurns: receipt.droppedTurns,
                // 回执路径一定知道真相 → 显式落布尔（false = 查过，没有截断）。
                truncated: receipt.truncated,
                native: true,
                toolCalls: nativeStats?.toolCalls ?? 0,
                images: nativeStats?.images ?? 0,
                imagesSkipped: nativeStats?.imagesSkipped ?? 0,
                ...(plan?.window !== undefined ? { window: plan.window } : {}),
              }
            : {
                mode: receipt.mode,
                turns: receipt.turns,
                droppedTurns: receipt.droppedTurns,
                estTokens: estimateSeedTokens(receipt.seedChars),
                truncated: receipt.truncated,
                // keep-prose 的取舍真账（2026-09-27）：该档 droppedTurns 正常为 0，不落这三个
                // 数则「裁掉了多少工具输出」在台账上不可见（cron 无人值守，台账是唯一披露面）。
                ...(receipt.keptToolOutputs !== undefined
                  ? {
                      keptToolOutputs: receipt.keptToolOutputs,
                      droppedToolOutputs: receipt.droppedToolOutputs ?? 0,
                      keptSubagentOutputs: receipt.keptSubagentOutputs ?? 0,
                    }
                  : {}),
                ...(plan?.window !== undefined ? { window: plan.window } : {}),
              },
        });
      } else if (created.id !== item.sessionId && plan != null && fullTurns > 0) {
        this.setItem(runRec, item, item.status, {
          handover: {
            mode: handover?.mode ?? 'full',
            turns: keptTurns,
            droppedTurns: Math.max(0, fullTurns - keptTurns),
            estTokens: estimateSeedTokens(created.contextSeed?.length ?? 0),
            ...(plan?.window !== undefined ? { window: plan.window } : {}),
          },
        });
      }
      if (created.id !== item.sessionId) {
        const from = item.sessionId;
        item.originSessionId = from;
        item.sessionId = created.id;
        const cur = this.current(task);
        this.setBoundSessions(cur, this.boundSessionIds(cur).map((x) => (x === from ? created.id : x)));
        this.persist();
        this.persistRuns();
        log.info('cron', 'run item forked to engine', { taskId: task.id, runId: runRec.id, from, to: created.id, engine: target, handover: handover ?? { mode: 'full' } });
      }
      return true;
    } catch (err) {
      this.setItem(runRec, item, 'error', { error: errMsg(err) });
      return false;
    }
  }

  /** 串行模式等待目标会话空闲：订阅引擎事件即时唤醒 + 轮询兜底（删除/归档
   *  等无事件变化也能收敛），absolute 上限到点记 timeout。 */
  private waitForSessionIdle(
    sessionId: string,
    timeoutMs: number,
    isCanceled: () => boolean,
  ): Promise<'idle' | 'timeout' | 'gone' | 'archived' | 'canceled'> {
    type WaitResult = 'idle' | 'timeout' | 'gone' | 'archived' | 'canceled';
    return new Promise<WaitResult>((resolve) => {
      let done = false;
      let unsubscribe: (() => void) | undefined;
      let poll: NodeJS.Timeout | undefined;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (r: WaitResult): void => {
        if (done) return;
        done = true;
        unsubscribe?.();
        if (poll) clearInterval(poll);
        if (deadline) clearTimeout(deadline);
        resolve(r);
      };
      const check = (): void => {
        if (done) return;
        if (isCanceled()) return finish('canceled');
        if (!this.sessions.hasSession(sessionId)) return finish('gone');
        if (this.sessions.isArchived(sessionId)) return finish('archived');
        if (!this.sessions.isSessionBusy(sessionId)) return finish('idle');
      };
      check();
      if (done) return;
      unsubscribe = this.sessions.subscribe(sessionId, (event) => {
        // 会话销毁（close/delete）：明确收尾，不依赖 isSessionBusy 的旁路判据
        //（工作区写操作占用等也会算忙，不能保证 check 立即放行）。
        // **只认 detail:'destroyed'**：引擎自报 closed（server-stopped /
        // engine-exited）是引擎侧状态、可经懒唤醒恢复，不是用户销毁。
        if (event.type === 'session.status' && event.status === 'closed' && event.detail === 'destroyed') {
          finish('idle');
          return;
        }
        check();
      });
      poll = setInterval(check, 1000);
      poll.unref?.();
      deadline = setTimeout(() => finish('timeout'), timeoutMs);
      deadline.unref?.();
    });
  }

  /** 并行/单绑 busy 排队项的终态回填：优先按 enqueueCron 返回的 commandId 精确订阅
   *  CommandCausality 终态（不会误认队列前方其它回合的结束）；旧 mock 未实现
   *  onCommandSettled 或缺 commandId 时回退到下一个 started→ended 回合。 */
  private awaitQueuedTurn(sessionId: string, timeoutMs: number, commandId?: string): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      let sawStarted = false;
      let done = false;
      let unsubscribe: (() => void) | undefined;
      let poll: NodeJS.Timeout | undefined;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (r: { ok: boolean; error?: string }): void => {
        if (done) return;
        done = true;
        unsubscribe?.();
        if (poll) clearInterval(poll);
        if (deadline) clearTimeout(deadline);
        resolve(r);
      };
      let unsubEvent: (() => void) | undefined;
      const unsubCommand =
        commandId && typeof this.sessions.onCommandSettled === 'function'
          ? this.sessions.onCommandSettled(commandId, (settlement) => {
              finish({ ok: settlement.ok, error: settlement.error });
            })
          : undefined;
      unsubscribe = () => {
        unsubCommand?.();
        unsubEvent?.();
      };
      unsubEvent = unsubCommand
        ? undefined
        : this.sessions.subscribe(sessionId, (event) => {
        if (event.type === 'turn.started') {
          sawStarted = true;
        } else if (event.type === 'session.status' && event.status === 'closed' && event.detail === 'destroyed') {
          // 会话销毁（用户关闭/删除/undo/换引擎）：本地 destroyed 信号只发给主进程
          // 消费端，不再有 turn.ended —— 不在这里收口就会一直等到 60 分钟上限。
          // 引擎自报 closed（server-stopped/engine-exited）不算销毁：继续等回合
          // 终态或懒唤醒后的接续，绝不立即报「会话已关闭」。
          finish({ ok: false, error: L('会话已关闭', 'Session closed') });
        } else if (event.type === 'turn.ended' && sawStarted) {
          if (event.stopReason === 'error') finish({ ok: false, error: L('回合出错', 'Turn failed') });
          else if (event.stopReason === 'interrupted') finish({ ok: false, error: L('回合被打断', 'Turn interrupted') });
          else finish({ ok: true });
        }
      });
      poll = setInterval(() => {
        if (!this.sessions.hasSession(sessionId)) finish({ ok: false, error: L('会话已删除', 'Session deleted') });
      }, 2000);
      poll.unref?.();
      deadline = setTimeout(() => finish({ ok: false, error: L('等待排队回合完成超时', 'Timed out waiting for the queued turn') }), timeoutMs);
      deadline.unref?.();
    });
  }

  /** stopOnError 中止：剩余 pending 记 canceled（非用户取消 —— run 收尾按
   *  成功/失败分布计 partial/error，不计 canceledByUser）。 */
  /** stopOnError 中止后续：现有 pending 全部记 canceled，并置 aborted 标记——
   *  执行中经对账后到的 pending 项同样不再派发（串行循环逐 item 检查）。 */
  private cancelRemaining(runRec: CronRun, ctl: RunController): void {
    ctl.aborted = true;
    for (const rest of runRec.items) {
      if (rest.status === 'pending') {
        this.setItem(runRec, rest, 'canceled', { error: L('前序目标失败，已中止', 'Aborted after an earlier target failed') });
      }
    }
  }

  /** item 状态迁移：每次迁移即 persist + 触发 runsChanged 广播（IPC + 远程）。 */
  private setItem(
    runRec: CronRun,
    item: CronRunItem,
    status: CronRunItem['status'],
    extra?: { error?: string; startedAt?: number; handover?: CronRunItem['handover'] },
  ): void {
    item.status = status;
    if (extra?.error !== undefined) item.error = extra.error;
    if (extra?.startedAt !== undefined) item.startedAt = extra.startedAt;
    if (extra?.handover !== undefined) item.handover = extra.handover;
    if (status === 'done' || status === 'error' || status === 'skipped' || status === 'canceled') item.endedAt = Date.now();
    this.persistRuns();
  }

  /** run 收尾：全部 item 终态后算 run.status（全 done→done；有成功有失败→
   *  partial；无成功→error；用户取消→canceled），写 endedAt，回写任务
   *  lastRunAt/lastResult（done→ok，其余→error）/lastSessionId（首个 done
   *  item，没有则首个 item），落盘 + 通知（成功 kind cron / 失败 kind
   *  error，文案带 N/M 成功摘要）。 */
  private finalizeRun(task: CronTask, runRec: CronRun, ctl: RunController): void {
    const items = runRec.items;
    const doneCount = items.filter((i) => i.status === 'done').length;
    if (ctl.canceledByUser) runRec.status = 'canceled';
    else if (doneCount === items.length) runRec.status = 'done';
    else if (doneCount > 0) runRec.status = 'partial';
    else runRec.status = 'error';
    runRec.endedAt = Date.now();
    // 任务已在执行中删除：只结台账状态，不回写任务字段、不发通知。
    if (!this.tasks.some((t) => t.id === task.id)) {
      this.persistRuns();
      return;
    }
    const cur = this.current(task);
    cur.lastResult = runRec.status === 'done' ? 'ok' : 'error';
    cur.lastSessionId = (items.find((i) => i.status === 'done') ?? items[0])?.sessionId;
    this.persistRuns();
    this.persist();
    const total = items.length;
    const body = L(`${doneCount}/${total} 个目标成功`, `${doneCount}/${total} targets succeeded`);
    if (runRec.status === 'done') {
      if (this.settings.get().notifications.taskComplete) {
        this.notify(L(`自动任务完成：${cur.name}`, `Automation done: ${cur.name}`), body, cur.lastSessionId, 'cron');
      }
    } else if (this.settings.get().notifications.error) {
      this.notify(L(`自动任务失败：${cur.name}`, `Automation failed: ${cur.name}`), body, cur.lastSessionId, 'error');
    }
  }

  /** switchEngine 目标引擎可用性探测（与渲染层 engineAvailability 同口径）。
   *  save 不拦（引擎可能后装）；探测本身异常按可用放行 —— 让 prompt 的真实
   *  错误落到 item 上，而不是探测失败把 run 搞崩。 */
  private async probeEngineUsable(engine: EngineId): Promise<boolean> {
    try {
      const s = this.settings.get();
      const snap = await readEngineConfigs({ claudeCliPath: s.claudeCliPath, dshCliPath: s.dshCliPath, dshSourceDir: s.dshSourceDir, piCliPath: s.piCliPath, qoderCliPath: s.qoderCliPath, antigravityCliPath: s.antigravityCliPath });
      return engineAvailabilityFromSnapshot(snap)[engine];
    } catch {
      return true;
    }
  }

  /**
   * 定时任务直发路径的首条消息自动命名：绑定到新会话（标题仍是默认哨兵）的
   * 任务经主进程 prompt，不经过渲染层 sendPromptTo，因此不会触发桌面端的
   * autoTitleSession。这里与桌面/远端同口径：AI 模式等 AI 标题一步到位，
   * 失败/未配置回退截取式；program 模式立即落截取式。期间用户手动改名则放弃。
   * 独立任务会话带 `⏰` 任务名标题，不是哨兵，保持原样。
   */
  private autoTitleFirstPrompt(sessionId: string, text: string): void {
    const meta = this.sessions.list().find((s) => s.id === sessionId);
    // 分支（fork / 切引擎）不自动命名：标题继承自源会话，任务消息不该覆盖它。
    if (!meta || meta.parentId || !(meta.title === '新会话' || meta.title === 'New chat')) return;
    const startTitle = meta.title;
    const fallback = text.trim().slice(0, 24) || startTitle;
    const applyFallback = (): void => {
      const cur = this.sessions.list().find((s) => s.id === sessionId);
      if (cur && cur.title === startTitle && fallback !== startTitle) this.sessions.rename(sessionId, fallback);
    };
    const titleGen = this.settings.get().titleGen;
    if (!titleGen || titleGen.mode !== 'ai' || !text.trim() || !this.directUsage) {
      applyFallback();
      return;
    }
    void generateTitle(titleGen, text, this.directUsage)
      .then((ai) => {
        const cur = this.sessions.list().find((s) => s.id === sessionId);
        if (!cur || cur.title !== startTitle) return;
        if (ai) {
          this.sessions.rename(sessionId, ai);
          log.info('cron', 'session auto-titled from scheduled prompt', { sessionId });
        } else {
          applyFallback();
        }
      })
      .catch(() => applyFallback());
  }

  /** 会话归档/还原时暂停/恢复其绑定任务的调度（多绑合并集命中）。
   *  批量任务仅当全部绑定会话都归档才暂停；部分归档照常触发（归档目标在
   *  run 内按 item 记 skipped）。只停用归档前 enabled 的任务并标记
   *  pausedByArchive；还原时只恢复这些任务，用户原本就关闭的任务保持关闭。 */
  setSessionArchived(sessionId: string, archived: boolean): void {
    let changed = false;
    for (const task of this.tasks) {
      if (!this.boundSessionIds(task).includes(sessionId)) continue;
      if (archived) {
        if (task.enabled && this.allBoundArchived(task)) {
          task.enabled = false;
          task.pausedByArchive = true;
          changed = true;
        }
      } else if (task.pausedByArchive && !this.allBoundArchived(task)) {
        task.enabled = true;
        task.pausedByArchive = false;
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      log.info('cron', archived ? 'paused tasks for archived session' : 'resumed tasks for restored session', { sessionId });
    }
  }

  /** 删除某会话时级联清理其绑定的定时任务（避免孤儿任务向已删会话里发）。
   *  多绑任务只摘除该绑定，剩余目标继续；最后一个绑定被摘除时任务随之删除
   *  （与单绑级联语义一致），其运行台账随任务级联清除。 */
  deleteBySession(sessionId: string): void {
    const removed: string[] = [];
    let rebound = 0;
    let resumed = 0;
    const kept: CronTask[] = [];
    for (const task of this.tasks) {
      const bound = this.boundSessionIds(task);
      if (!bound.includes(sessionId)) {
        kept.push(task);
        continue;
      }
      const rest = bound.filter((id) => id !== sessionId);
      if (!rest.length) {
        removed.push(task.id);
        continue;
      }
      this.setBoundSessions(task, rest);
      // 被删的若是最后一个归档目标，暂停理由随绑定集一同消失（归档页删除会话
      // 是常见路径：删掉归档会话后，任务不该继续钉在「已归档暂停」态）。
      if (this.reconcileArchivePause(task)) resumed++;
      rebound++;
      kept.push(task);
    }
    if (!removed.length && !rebound) return;
    this.tasks = kept;
    this.persist();
    if (removed.length && this.runs.some((r) => removed.includes(r.taskId))) {
      this.runs = this.runs.filter((r) => !removed.includes(r.taskId));
      this.persistRuns();
    }
    // 被真正删除的任务（removed）其托管附件副本随任务一并清理 —— 与 delete(id)
    // 的级联同口径（见该方法里的 rmSync 段）。**rebound 不删**：仅摘绑定时任务
    // 仍存活、剩余目标仍引用 task.attachments 里的同一批副本路径，删了会打断它们。
    for (const taskId of removed) this.removeAttachDir(taskId);
    log.info('cron', 'removed tasks of deleted session', { sessionId, removed: removed.length, rebound, resumed });
  }

  /** 删除某任务的托管附件目录（`cron-attachments/<taskId>/`）；幂等，失败只记日志。
   *
   *  **越界闸口（两道，缺一不可）**：taskId 来自客户端（`cron.save` 原样采用，
   *  见 rpcHandler），而这里是 `rmSync(recursive)`，畸形值即灾难。
   *   ① `isPathWithin` 拦上逃（`../outside`）；
   *   ② **根相等拒绝**拦「根坍缩」—— `path.join` 会把 `'.'` / `'./'` / `'x/..'`
   *      这类 id 规范化成**托管根自身**，而 `isPathWithin` 的「root 自身」分支
   *      恰好放行，于是 `rmSync` 会连根删掉**全部任务**的附件。
   *  （身份键走 `util/pathFlavor`：Windows 形态大小写不敏感、POSIX 保留大小写；
   *  只影响比较、不改变真实路径。）
   *
   *  注：`attachDirFor` 已把非安全 id 归到 `_unsafe/<sanitize>` 子目录，故这里
   *  只需两道通用闸口（「具名子目录」+「在根内」），无需再分形态判。 */
  private removeAttachDir(taskId: string): void {
    if (!taskId) return;
    const dir = this.attachDirFor(taskId);
    // ② 根坍缩：`path.join` 对安全 id 不坍缩，但**存量脏 id** 可能仍坍缩成根
    //    （历史落库值早于写入侧闸口），故保留这道：目录必须**不是托管根本身**。
    //    判据用 `pathKeyOf` 等值而**不是** basename 比较 —— 后者会误拒合法 id
    //    `cron-attachments`（其目录名恰好与根同名，导致该任务附件永久泄漏）。
    if (pathKeyOf(dir) === pathKeyOf(this.attachmentRoot)) {
      log.warn('cron', 'refusing to remove attachment dir that collapses to managed root', { taskId, dir });
      return;
    }
    if (!isPathWithin(dir, this.attachmentRoot)) {
      log.warn('cron', 'refusing to remove attachment dir outside managed root', { taskId, dir });
      return;
    }
    try {
      if (!existsSync(dir)) return;
      rmSync(dir, { recursive: true, force: true });
      log.info('cron', 'removed task attachment dir', { taskId, dir });
    } catch (err) {
      log.warn('cron', 'failed to remove task attachment dir', { taskId }, err);
    }
  }

  /** 把附件绝对路径里的旧 taskId 目录段改写为新 taskId（load 期换新 id 用）。
   *  只改**托管目录内**的路径（用户自选的外部路径原样保留）。 */
  private rebaseAttachPath(p: string, oldId: string, newId: string): string {
    if (!oldId || !newId || oldId === newId) return p;
    const oldDir = this.attachDirFor(oldId);
    if (!isPathWithin(p, oldDir)) return p;
    return join(this.attachDirFor(newId), p.slice(oldDir.length + 1));
  }

  /** load 收尾：清理「脏 id 换新」遗留的旧附件目录（换新后已无人引用）。 */
  private sweepLegacyAttachDirs(): void {
    for (const dir of this.legacyAttachDirsToSweep) {
      try {
        if (!existsSync(dir)) continue;
        rmSync(dir, { recursive: true, force: true });
        log.info('cron', 'removed legacy attachment dir after id migration', { dir });
      } catch (err) {
        log.warn('cron', 'failed to remove legacy attachment dir', { dir }, err);
      }
    }
    this.legacyAttachDirsToSweep.clear();
  }

  private notifySuccess(task: CronTask, sessionId: string): void {
    if (this.settings.get().notifications.taskComplete) {
      this.notify(L(`自动任务完成：${task.name}`, `Automation done: ${task.name}`), L('点击查看该会话结果。', 'Click to open the result session.'), sessionId, 'cron');
    }
  }

  private notify(title: string, body: string, sessionId?: string, kind: NotificationKind = 'cron'): void {
    notifyWithSession({ title, body, sessionId, kind });
  }

  private get attachmentRoot(): string {
    return join(app.getPath('userData'), 'cron-attachments');
  }

  private attachDirFor(taskId: string): string {
    // **纵深防御**（非主路径）：upsert 与 load 都已保证在册 id 是安全形态，故正常
    // 调用走下面那行。此分支只防「未来新入口绕过写入侧闸口直调本方法」——非安全
    // 形态退到隔离的 `_unsafe/<sanitize>` 命名空间，既不会被 `path.join` 坍缩成根，
    // 也不会撞进任何任务的正常目录（正常目录名都是安全形态，不会等于 `_unsafe`）。 */
    if (!isSafeCronTaskId(taskId)) {
      return join(this.attachmentRoot, '_unsafe', sanitizeCronTaskId(taskId));
    }
    return join(this.attachmentRoot, taskId);
  }

  /** 是否已在托管附件目录内（幂等重存时直接复用，不重复复制）。
   *  包含判定走 `util/pathFlavor.isPathWithin`（child, root）——它带分隔符边界，
   *  `…/abcdef/x` 不会误命中 `…/abc`，也不会把 POSIX 上大小写不同的任务目录
   *  当成同一个。 */
  private isManagedAttachment(p: string): boolean {
    return isPathWithin(p, this.attachmentRoot);
  }

  /** 幂等重存（同任务 id）时的「自有托管路径」：直接沿用，不重新复制；
   *  其它任务托管目录下的路径只当普通数据源复制到本任务目录 —— 否则
   *  fork「复制迁移」的任务会指向原任务的附件目录，原任务删除后被连带清掉。 */
  private isOwnManagedAttachment(taskId: string, p: string): boolean {
    return this.isManagedAttachment(p) && isPathWithin(p, this.attachDirFor(taskId));
  }

  /**
   * 把任务附件复制出持久副本到 userData/cron-attachments/<taskId>/。
   * 已消失的源被丢弃；本任务自有托管路径直接保留。返回归一化后的绝对路径列表。
   */
  private materializeAttachments(taskId: string, attachments: string[] | undefined): string[] {
    if (!attachments?.length) return [];
    const taskDir = this.attachDirFor(taskId);
    const out: string[] = [];
    for (const raw of attachments) {
      if (!raw) continue;
      const src = resolve(raw);
      if (!existsSync(src)) continue;
      if (this.isOwnManagedAttachment(taskId, src)) {
        out.push(src);
        continue;
      }
      const base = basename(src);
      if (!base) continue;
      try {
        mkdirSync(taskDir, { recursive: true });
        // 同名冲突时追加 -1/-2… 序号，避免相互覆盖。
        let dest = join(taskDir, base);
        let i = 1;
        while (existsSync(dest)) {
          const ext = extname(base);
          dest = join(taskDir, `${basename(base, ext)}-${i}${ext}`);
          i++;
        }
        copyFileSync(src, dest);
        out.push(dest);
      } catch (err) {
        log.warn('cron', 'attachment copy failed', { taskId, src }, err);
      }
    }
    return out;
  }

  private get file(): string {
    return join(app.getPath('userData'), 'cron-tasks.json');
  }

  private get runsFile(): string {
    return join(app.getPath('userData'), 'cron-runs.json');
  }

  private persist(): void {
    try {
      writeJsonAtomicSync(this.file, this.tasks);
    } catch (err) {
      reportPersistError('cron', this.file, err);
    }
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (err) {
        log.warn('cron', 'change listener failed', undefined, err);
      }
    }
  }

  /** 台账落盘（与 cron-tasks.json 同模式全量重写）+ 触发 runsChanged 广播。 */
  private persistRuns(): void {
    try {
      writeJsonAtomicSync(this.runsFile, this.runs);
    } catch (err) {
      reportPersistError('cron', this.runsFile, err);
    }
    for (const listener of this.runsListeners) {
      try {
        listener();
      } catch (err) {
        log.warn('cron', 'runs listener failed', undefined, err);
      }
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as CronTask[];
      // 交接口径**读时归一**（与 save 的落库归一同一真源 `normalizeCronHandover`）：
      // 旧任务文件里的 `{recent:N}` 是已删除的档位，一律按 auto 处理。**读时也要留痕** ——
      // 那批「磁盘上有旧值、但用户此后再没编辑过」的任务，恰恰是「行为悄悄变了却无从
      // 归因」的那批，而 save 路径的留痕永远覆盖不到它们（见方案 §7 主要-4）。
      let engineMigrated = false;
      this.tasks = parsed.map((t) => {
        const n = normalizeCronHandover(t.handover);
        if (n.legacyRecent) {
          log.info('cron', 'legacy {recent:N} handover normalized to auto (that mode was removed 2026-09-27)', {
            taskId: t.id,
            name: t.name,
            legacy: JSON.stringify(t.handover),
            phase: 'load',
          });
        }
        // 引擎字段读时归一（与 save 同一真源）：退役 id omp-rpc → omp。
        // engine 非法/缺失回落 codex 并留痕（否则独立任务触发时 buildAdapter 抛错）；
        // switchEngine 非法直接丢弃（该任务退化为「跟随各对话」）。
        const normalizedEngine = normalizeCronEngine(t.engine, 'engine', t, 'load');
        const engine = normalizedEngine ?? 'codex';
        if (!normalizedEngine) {
          log.warn('cron', 'cron task engine missing/invalid, falling back to codex', {
            taskId: t.id,
            name: t.name,
            engine: t.engine,
            phase: 'load',
          });
        }
        const switchEngine = normalizeCronEngine(t.switchEngine, 'switchEngine', t, 'load');
        // 引擎回退（未知/已退役）时旧模型 slug 在目标引擎目录里不存在：与 sessions
        // 迁移同口径清空，否则 codex 会带 gemini-* 首跑报 modelNotFound。
        const engineFellBack = !normalizedEngine;
        const modelId = engineFellBack ? undefined : t.modelId;
        const effort = engineFellBack ? undefined : t.effort;
        const agentPreset = sanitizeCronAgentPreset({ ...t, engine, switchEngine });
        if (engine !== t.engine || switchEngine !== t.switchEngine || agentPreset !== t.agentPreset || engineFellBack) engineMigrated = true;
        // id 形态**读时也收敛**（与 save 同策略）：历史落库值可能早于写入侧闸口
        // （手改 json / 旧版本），脏 id 会让 `attachDirFor` 拼出坍缩到托管根的路径。
        // 同 save：**不安全则换新 UUID** 而非 sanitize —— 两个不同脏 id（如 `.` 与
        // `_`）会归一到同一值而在本数组里互相覆盖。换新后下次 persist 落盘收敛。
        const safeId = safeCronTaskIdOrNull(t.id) ?? randomUUID();
        if (safeId !== t.id) {
          log.warn('cron', 'legacy unsafe task id replaced on load', { from: t.id, to: safeId, name: t.name, phase: 'load' });
          // 换新 id 会留下两类孤儿，这里一并收口（2026-10-02 审核次要②）：
          //   ① 旧附件目录 —— `attachments[]` 仍指旧路径，delete 只删新 id 目录，
          //      旧目录永不回收；登记下来在 load 收尾清理（含路径前缀重写）。
          //   ② 运行台账 —— `cron-runs.json` 的 taskId 不随迁会让旧 run 从
          //      `listRuns` 消失、`delete` 级联删不到；记映射供 loadRuns 迁移。
          if (t.id) {
            this.legacyIdMigrations.set(safeId, t.id);
            this.legacyAttachDirsToSweep.add(this.attachDirFor(t.id));
          }
          const rewritten = (t.attachments ?? []).map((p) => (typeof p === 'string' ? this.rebaseAttachPath(p, t.id, safeId) : p));
          return { ...t, id: safeId, engine, switchEngine, agentPreset, modelId, effort, attachments: rewritten.length ? rewritten : undefined, handover: n.value };
        }
        return { ...t, id: safeId, engine, switchEngine, agentPreset, modelId, effort, handover: n.value };
      });
      // 引擎迁移立即落盘（幂等）：否则每次启动都重复归一 + 留痕，且磁盘上永远
      // 留着已移除的引擎名。落盘失败由 persist 内部 reportPersistError 兜底。
      if (engineMigrated) this.persist();
    } catch (err) {
      log.error('cron', 'load failed', { file: this.file }, err);
    }
  }

  /** 台账加载：zombie 自愈 —— 上次退出时仍 running 的 run（在途回合随进程
   *  消失，不可能再收尾）按中断记 error，非终态 item 一并记 error。中断信息
   *  暂存 interruptedRuns，由 start() 阶段发通知（构造函数期通知中心未就绪）。 */
  private loadRuns(): void {
    try {
      if (!existsSync(this.runsFile)) return;
      const parsed = JSON.parse(readFileSync(this.runsFile, 'utf8')) as CronRun[];
      if (!Array.isArray(parsed)) return;
      let reconciled = 0;
      for (const runRec of parsed) {
        // 脏 id 换新的迁移：台账的 taskId 同步迁到新 id，否则旧 run 会从
        // `listRuns` 消失、`delete` 级联也删不到（只等 RUNS_CAP 淘汰）。
        // 脏 id 换新的迁移：台账的 taskId 同步迁到新 id，否则旧 run 会从
        // `listRuns` 消失、`delete` 级联也删不到（只等 RUNS_CAP 淘汰）。
        for (const [newId, oldId] of this.legacyIdMigrations) {
          if (oldId === runRec.taskId) {
            runRec.taskId = newId;
            break;
          }
        }
        if (runRec.status !== 'running') continue;
        for (const item of runRec.items) {
          if (item.status === 'pending' || item.status === 'dispatching' || item.status === 'running') {
            item.status = 'error';
            item.error = L('应用退出中断', 'Interrupted by app exit');
          }
        }
        runRec.status = 'error';
        runRec.interrupted = true;
        runRec.endedAt = Date.now();
        const done = runRec.items.filter((i) => i.status === 'done').length;
        this.interruptedRuns.push({
          taskId: runRec.taskId,
          done,
          total: runRec.items.length,
          sessionId: (runRec.items.find((i) => i.status === 'done') ?? runRec.items[0])?.sessionId,
        });
        reconciled++;
      }
      this.runs = parsed.slice(0, RUNS_CAP);
      if (reconciled) {
        log.info('cron', 'reconciled interrupted runs on startup', { reconciled });
        this.persistRuns();
      }
    } catch (err) {
      log.error('cron', 'runs load failed', { file: this.runsFile }, err);
    }
  }

  /** 启动后补发「运行被退出中断」通知：批量任务常在后台长跑，用户重开程序
   *  需要知道那次运行停在了哪（已完成 N/M，其余标记中断）。 */
  private notifyInterruptedRuns(): void {
    if (!this.interruptedRuns.length) return;
    const interrupted = this.interruptedRuns.splice(0);
    if (!this.settings.get().notifications.error) return;
    for (const z of interrupted) {
      const task = this.tasks.find((t) => t.id === z.taskId);
      this.notify(
        L(`自动任务被中断：${task?.name ?? z.taskId}`, `Automation interrupted: ${task?.name ?? z.taskId}`),
        L(
          `程序退出时仍在运行：已完成 ${z.done}/${z.total}，其余 ${z.total - z.done} 项标记为中断。`,
          `App exited mid-run: ${z.done}/${z.total} done; the other ${z.total - z.done} were marked interrupted.`,
        ),
        z.sessionId,
        'error',
      );
    }
  }
}

/** 台账失败/跳过原因摘要（不堆栈）。 */
function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/** item 是否仍待派发（函数判定避免 TS 控制流收窄 status——循环体内 setItem
 *  会把它迁移到其它状态）。 */
function isPending(item: CronRunItem): boolean {
  return item.status === 'pending';
}
