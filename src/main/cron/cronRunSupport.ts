import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

import type { CronRun, CronRunItem, CronTask, EngineConfigsSnapshot, EngineId, EngineSwitchHandover } from '@shared/types';
import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { isSafeCronTaskId, safeCronTaskIdOrNull, sanitizeCronTaskId } from '@shared/cronTaskId';
import { estimateSeedTokens } from '@shared/seedTokens';
import { mergeEngineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import type { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import { readEngineConfigs } from '../config/engineConfigs';
import { engineConfigProbeKey, engineProbeStore } from '../config/engineProbeStore';
import { normalizeCronHandover } from './cronHandover';
import { L } from '../i18n';
import { log } from '../log/logger';
import { isPathWithin, pathKeyOf } from '../util/pathFlavor';
import { generateTitle } from '../titleGen';
import type { DirectUsageRecorder } from '../usage/directUsage';

/** 运行台账上限（超出删最旧；全量推送体积小）。 */
export const RUNS_CAP = 50;

export interface CronInterruptedRunSummary {
  taskId: string;
  done: number;
  total: number;
  sessionId?: string;
}

export interface CronRunSupportHost {
  readonly sessions: SessionManager;
  setItem(
    runRec: CronRun,
    item: CronRunItem,
    status: CronRunItem['status'],
    extra?: { error?: string; startedAt?: number; handover?: CronRunItem['handover'] },
  ): void;
  replaceBoundSessionOnFork(task: CronTask, fromSessionId: string, toSessionId: string): void;
}

/** 台账失败/跳过原因摘要（不堆栈）。 */
export function cronErrMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/** 引擎字段迁移（幂等）：退役 id `omp-rpc` → `omp`（2026-10-21 正名）。
 *  存量 tasks.json 里的 engine/switchEngine 可能仍是旧值：不迁移则独立任务
 *  触发时 `sessions.create` 抛「未知引擎」，switchEngine 任务在
 *  `forkToEngine` 同样失败（任务直接 error，用户只能手改配置）。
 *  非法值返回 undefined 并留痕，由调用方决定回落（load）或拒绝（upsert）。 */
export function normalizeCronEngine(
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

/** switchEngine 时把目标切到指定引擎。引擎不可用/fork 失败记 error 返回
 *  false；fork 产出新会话（非原地）时 item 记录 originSessionId 并把任务
 *  绑定里的旧 id 原子替换为新 id（persist，自动迁移不走 rail 表态）。 */
export async function switchCronTargetEngine(
  host: CronRunSupportHost,
  task: CronTask,
  runRec: CronRun,
  item: CronRunItem,
  ensureEngineUsable: () => Promise<boolean>,
  opts?: { deferSameEngineModelSwitch?: boolean },
): Promise<boolean> {
  const target = task.switchEngine!;
  const meta = host.sessions.list().find((m) => m.id === item.sessionId);
  if (!meta) {
    host.setItem(runRec, item, 'skipped', { error: L('会话已删除', 'Session deleted') });
    return false;
  }
  if (meta.engine === target) {
    if (engineSupportsAgentPreset(target) && task.agentPreset) {
      // 未记录 preset 的存量/默认 DSH 会话在运行期等价于默认 'standard'，避免任务快照物化 'standard' 后误报失败。
      const effectiveMetaPreset = meta.agentPreset ?? 'standard';
      if (effectiveMetaPreset !== task.agentPreset) {
        host.setItem(runRec, item, 'error', {
          error: L(
            `会话模式为 ${meta.agentPreset ?? '未记录'}，任务要求 ${task.agentPreset}；DSH 模式创建后不可更改，请新建会话或改用匹配模式的任务`,
            `Session preset is ${meta.agentPreset ?? 'unrecorded'}, but the task requires ${task.agentPreset}; DSH presets are fixed after creation — create a new session or use a matching task`,
          ),
        });
        return false;
      }
    }
    if (task.modelId && !opts?.deferSameEngineModelSwitch) {
      try {
        await host.sessions.rehomeAntigravitySlotForModel?.(item.sessionId, task.modelId, task.effort || undefined);
        const latestMeta = host.sessions.list().find((s) => s.id === item.sessionId) ?? meta;
        if (latestMeta.modelId !== task.modelId) {
          await host.sessions.setModel(item.sessionId, task.modelId);
        }
      } catch (err) {
        const msg = cronErrMsg(err);
        log.warn('cron', 'failed to set model on existing session', { sessionId: item.sessionId, modelId: task.modelId, err });
        host.setItem(runRec, item, 'error', {
          error: L(
            `切换定时任务指定模型失败（${task.modelId}）：${msg}`,
            `Failed to switch session model to "${task.modelId}": ${msg}`,
          ),
        });
        return false;
      }
    }
    return true;
  }
  if (!(await ensureEngineUsable())) {
    host.setItem(runRec, item, 'error', { error: L(`引擎不可用：${ENGINE_LABELS[target]}`, `Engine unavailable: ${ENGINE_LABELS[target]}`) });
    return false;
  }
  const plan = await host.sessions
    .planEngineSwitch(item.sessionId, target, { modelId: task.modelId || undefined, effort: task.effort || undefined }, false)
    .catch(() => undefined);
  const cfg = task.handover;
  let handover: EngineSwitchHandover | undefined;
  if (!plan && cfg === 'full-or-fail') {
    host.setItem(runRec, item, 'error', {
      error: L(
        '全量上下文交接无法测量目标窗口（预检失败）；该任务配置为「装不下即失败」，本次不切换。',
        'Full-context handover could not measure the target window (precheck failed); the task is configured as "fail if it does not fit", so this run did not switch.',
      ),
    });
    return false;
  }
  if (plan?.tier === 'over') {
    if (cfg === 'full-or-fail') {
      host.setItem(runRec, item, 'error', {
        error:
          plan.overReason === 'single-prompt-limit'
            ? L(
                `全量上下文交接超过单次投递字符上限：历史 ${plan.turns} 轮，约 ${plan.seedChars} 字符（估算 ≈${plan.estTokens} tokens）（该任务配置为「装不下即失败」）`,
                `Full-context handover exceeds the single-message character limit: ${plan.turns} turns, about ${plan.seedChars} chars (estimated ≈${plan.estTokens} tokens) (task configured as "fail if it does not fit")`,
              )
            : plan.window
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
    handover = { mode: 'keep-prose' };
  }
  try {
    const created = await host.sessions.forkToEngine(item.sessionId, target, {
      modelId: task.modelId || undefined,
      effort: task.effort || undefined,
      ...(handover ? { handover } : {}),
      ...(task.agentPreset ? { agentPreset: task.agentPreset } : {}),
    });
    const receipt = created.id !== item.sessionId ? host.sessions.handoverReceipt(created.id) : undefined;
    const fullTurns = plan?.turns ?? 0;
    const keptTurns = fullTurns;
    if (created.id !== item.sessionId && receipt) {
      const nativeStats = receipt.native ? receipt.nativeStats : undefined;
      host.setItem(runRec, item, item.status, {
        handover: receipt.native
          ? {
              mode: receipt.mode,
              turns: receipt.turns,
              droppedTurns: receipt.droppedTurns,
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
              estTokens: receipt.seedTokens ?? estimateSeedTokens(receipt.seedChars),
              truncated: receipt.truncated,
              ...(receipt.keptToolOutputs !== undefined
                ? {
                    keptToolOutputs: receipt.keptToolOutputs,
                    droppedToolOutputs: receipt.droppedToolOutputs ?? 0,
                    keptSubagentOutputs: receipt.keptSubagentOutputs ?? 0,
                    ...(receipt.compactedDiffOutputs ? { compactedDiffOutputs: receipt.compactedDiffOutputs } : {}),
                  }
                : receipt.compactedDiffOutputs
                  ? { compactedDiffOutputs: receipt.compactedDiffOutputs }
                  : {}),
              ...(plan?.window !== undefined ? { window: plan.window } : {}),
            },
      });
    } else if (created.id !== item.sessionId && plan != null && fullTurns > 0) {
      host.setItem(runRec, item, item.status, {
        handover: {
          mode: handover?.mode ?? 'full',
          turns: keptTurns,
          droppedTurns: Math.max(0, fullTurns - keptTurns),
          estTokens: estimateSeedTokens(created.contextSeed ?? ''),
          ...(plan?.window !== undefined ? { window: plan.window } : {}),
        },
      });
    }
    if (created.id !== item.sessionId) {
      const from = item.sessionId;
      item.originSessionId = from;
      item.sessionId = created.id;
      host.replaceBoundSessionOnFork(task, from, created.id);
      log.info('cron', 'run item forked to engine', { taskId: task.id, runId: runRec.id, from, to: created.id, engine: target, handover: handover ?? { mode: 'full' } });
    }
    return true;
  } catch (err) {
    host.setItem(runRec, item, 'error', { error: cronErrMsg(err) });
    return false;
  }
}

/** 串行模式等待目标会话空闲：订阅引擎事件即时唤醒 + 轮询兜底。 */
export function waitForCronSessionIdle(
  sessions: SessionManager,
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
      if (!sessions.hasSession(sessionId)) return finish('gone');
      if (sessions.isArchived(sessionId)) return finish('archived');
      if (!sessions.isSessionBusy(sessionId)) return finish('idle');
    };
    check();
    if (done) return;
    unsubscribe = sessions.subscribe(sessionId, (event) => {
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

/** 并行/单绑 busy 排队项的终态回填。 */
export function awaitCronQueuedTurn(
  sessions: SessionManager,
  sessionId: string,
  timeoutMs: number,
  commandId?: string,
): Promise<{ ok: boolean; error?: string }> {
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
      commandId && typeof sessions.onCommandSettled === 'function'
        ? sessions.onCommandSettled(commandId, (settlement) => {
            finish({ ok: settlement.ok, error: settlement.error });
          })
        : undefined;
    unsubscribe = () => {
      unsubCommand?.();
      unsubEvent?.();
    };
    unsubEvent = unsubCommand
      ? undefined
      : sessions.subscribe(sessionId, (event) => {
          if (event.type === 'turn.started') {
            sawStarted = true;
          } else if (event.type === 'session.status' && event.status === 'closed' && event.detail === 'destroyed') {
            finish({ ok: false, error: L('会话已关闭', 'Session closed') });
          } else if (event.type === 'turn.ended' && sawStarted) {
            if (event.stopReason === 'error') finish({ ok: false, error: L('回合出错', 'Turn failed') });
            else if (event.stopReason === 'interrupted') finish({ ok: false, error: L('回合被打断', 'Turn interrupted') });
            else finish({ ok: true });
          }
        });
    poll = setInterval(() => {
      if (!sessions.hasSession(sessionId)) finish({ ok: false, error: L('会话已删除', 'Session deleted') });
    }, 2000);
    poll.unref?.();
    deadline = setTimeout(() => finish({ ok: false, error: L('等待排队回合完成超时', 'Timed out waiting for the queued turn') }), timeoutMs);
    deadline.unref?.();
  });
}

const CRON_ENGINE_PROBE_CACHE_TTL_MS = 10_000;

function entryHasUnknownProbe(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const rec = entry as { probeState?: string; authProbeState?: string; catalogProbeState?: string };
  return rec.probeState === 'unknown' || rec.authProbeState === 'unknown' || rec.catalogProbeState === 'unknown';
}

/** switchEngine 目标引擎可用性探测（复用 engineProbeStore full 单引擎槽位 + 10s TTL，避开冷全量 8 引擎探测）。 */
export async function probeCronEngineUsable(settings: SettingsStore, engine: EngineId): Promise<boolean> {
  try {
    const s = settings.get();
    const opts = {
      claudeCliPath: s.claudeCliPath,
      dshCliPath: s.dshCliPath,
      dshSourceDir: s.dshSourceDir,
      piCliPath: s.piCliPath,
      antigravityCliPath: s.antigravityCliPath,
    };
    const configKey = engineConfigProbeKey('full', opts);
    const cached = engineProbeStore.getCell('full', engine);
    if (cached && cached.configKey === configKey && Date.now() - cached.storedAt < CRON_ENGINE_PROBE_CACHE_TTL_MS) {
      const snap = {} as EngineConfigsSnapshot;
      Object.assign(snap, { [engine]: cached.value });
      return mergeEngineAvailabilityFromSnapshot(null, snap)[engine];
    }
    const res = await engineProbeStore.load(
      {
        tier: 'full',
        configKey,
        engines: [engine],
        shouldCommitCell: (_id, value) => !entryHasUnknownProbe(value),
      },
      () => readEngineConfigs({ ...opts, tier: 'full', engines: [engine] }),
    );
    return mergeEngineAvailabilityFromSnapshot(null, res.snap)[engine];
  } catch {
    return true;
  }
}

/** 定时任务直发路径的首条消息自动命名。 */
export function autoTitleCronFirstPrompt(
  sessions: SessionManager,
  settings: SettingsStore,
  directUsage: DirectUsageRecorder | undefined,
  sessionId: string,
  text: string,
): void {
  const meta = sessions.list().find((s) => s.id === sessionId);
  if (!meta || meta.parentId || !(meta.title === '新会话' || meta.title === 'New chat')) return;
  const startTitle = meta.title;
  const fallback = text.trim().slice(0, 24) || startTitle;
  const applyFallback = (): void => {
    const cur = sessions.list().find((s) => s.id === sessionId);
    if (cur && cur.title === startTitle && fallback !== startTitle) sessions.rename(sessionId, fallback);
  };
  const titleGen = settings.get().titleGen;
  if (!titleGen || titleGen.mode !== 'ai' || !text.trim() || !directUsage) {
    applyFallback();
    return;
  }
  void generateTitle(titleGen, text, directUsage)
    .then((ai) => {
      const cur = sessions.list().find((s) => s.id === sessionId);
      if (!cur || cur.title !== startTitle) return;
      if (ai) {
        sessions.rename(sessionId, ai);
        log.info('cron', 'session auto-titled from scheduled prompt', { sessionId });
      } else {
        applyFallback();
      }
    })
    .catch(() => applyFallback());
}

export function cronAttachmentRoot(): string {
  return join(app.getPath('userData'), 'cron-attachments');
}

export function cronAttachDirFor(taskId: string): string {
  const root = cronAttachmentRoot();
  if (!isSafeCronTaskId(taskId)) {
    return join(root, '_unsafe', sanitizeCronTaskId(taskId));
  }
  return join(root, taskId);
}

/** 删除某任务的托管附件目录（`cron-attachments/<taskId>/`）；幂等，失败只记日志。 */
export function removeCronAttachDir(taskId: string): void {
  if (!taskId) return;
  const root = cronAttachmentRoot();
  const dir = cronAttachDirFor(taskId);
  if (pathKeyOf(dir) === pathKeyOf(root)) {
    log.warn('cron', 'refusing to remove attachment dir that collapses to managed root', { taskId, dir });
    return;
  }
  if (!isPathWithin(dir, root)) {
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

/** 把附件绝对路径里的旧 taskId 目录段改写为新 taskId（load 期换新 id 用）。 */
export function rebaseCronAttachPath(p: string, oldId: string, newId: string): string {
  if (!oldId || !newId || oldId === newId) return p;
  const oldDir = cronAttachDirFor(oldId);
  if (!isPathWithin(p, oldDir)) return p;
  return join(cronAttachDirFor(newId), p.slice(oldDir.length + 1));
}

/** load 收尾：清理「脏 id 换新」遗留的旧附件目录（换新后已无人引用）。 */
export function sweepCronLegacyAttachDirs(legacyAttachDirsToSweep: Set<string>): void {
  for (const dir of legacyAttachDirsToSweep) {
    try {
      if (!existsSync(dir)) continue;
      rmSync(dir, { recursive: true, force: true });
      log.info('cron', 'removed legacy attachment dir after id migration', { dir });
    } catch (err) {
      log.warn('cron', 'failed to remove legacy attachment dir', { dir }, err);
    }
  }
  legacyAttachDirsToSweep.clear();
}

/** 把任务附件复制出持久副本到 userData/cron-attachments/<taskId>/。 */
export function materializeCronAttachments(taskId: string, attachments: string[] | undefined): string[] {
  if (!attachments?.length) return [];
  const root = cronAttachmentRoot();
  const taskDir = cronAttachDirFor(taskId);
  const out: string[] = [];
  for (const raw of attachments) {
    if (!raw) continue;
    const src = resolve(raw);
    if (!existsSync(src)) continue;
    if (isPathWithin(src, root) && isPathWithin(src, taskDir)) {
      out.push(src);
      continue;
    }
    const base = basename(src);
    if (!base) continue;
    try {
      mkdirSync(taskDir, { recursive: true });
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

/** 从磁盘加载并归一化定时任务列表。 */
export function loadCronTasksFromDisk(
  file: string,
  legacyIdMigrations: Map<string, string>,
  legacyAttachDirsToSweep: Set<string>,
): { tasks: CronTask[]; engineMigrated: boolean } | undefined {
  if (!existsSync(file)) return undefined;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as CronTask[];
  let engineMigrated = false;
  const tasks = parsed.map((t) => {
    const n = normalizeCronHandover(t.handover);
    if (n.legacyRecent) {
      log.info('cron', 'legacy {recent:N} handover normalized to auto (that mode was removed 2026-09-27)', {
        taskId: t.id,
        name: t.name,
        legacy: JSON.stringify(t.handover),
        phase: 'load',
      });
    }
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
    const engineFellBack = !normalizedEngine;
    const modelId = engineFellBack ? undefined : t.modelId;
    const effort = engineFellBack ? undefined : t.effort;
    const agentPreset = sanitizeCronAgentPreset({ ...t, engine, switchEngine });
    if (engine !== t.engine || switchEngine !== t.switchEngine || agentPreset !== t.agentPreset || engineFellBack) engineMigrated = true;
    const safeId = safeCronTaskIdOrNull(t.id) ?? randomUUID();
    if (safeId !== t.id) {
      log.warn('cron', 'legacy unsafe task id replaced on load', { from: t.id, to: safeId, name: t.name, phase: 'load' });
      if (t.id) {
        legacyIdMigrations.set(safeId, t.id);
        legacyAttachDirsToSweep.add(cronAttachDirFor(t.id));
      }
      const rewritten = (t.attachments ?? []).map((p) => (typeof p === 'string' ? rebaseCronAttachPath(p, t.id, safeId) : p));
      return { ...t, id: safeId, engine, switchEngine, agentPreset, modelId, effort, attachments: rewritten.length ? rewritten : undefined, handover: n.value };
    }
    return { ...t, id: safeId, engine, switchEngine, agentPreset, modelId, effort, handover: n.value };
  });
  return { tasks, engineMigrated };
}

/** 从磁盘加载运行台账并对 zombie run 自愈。 */
export function loadCronRunsFromDisk(
  runsFile: string,
  legacyIdMigrations: Map<string, string>,
  interruptedRuns: CronInterruptedRunSummary[],
): { runs: CronRun[]; reconciled: number } | undefined {
  if (!existsSync(runsFile)) return undefined;
  const parsed = JSON.parse(readFileSync(runsFile, 'utf8')) as CronRun[];
  if (!Array.isArray(parsed)) return undefined;
  let reconciled = 0;
  for (const runRec of parsed) {
    for (const [newId, oldId] of legacyIdMigrations) {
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
    interruptedRuns.push({
      taskId: runRec.taskId,
      done,
      total: runRec.items.length,
      sessionId: (runRec.items.find((i) => i.status === 'done') ?? runRec.items[0])?.sessionId,
    });
    reconciled++;
  }
  return { runs: parsed.slice(0, RUNS_CAP), reconciled };
}
