import type { MessageBoxOptions, MessageBoxReturnValue, NativeImage } from 'electron';
import type { CronTask, GoalInfo } from '@shared/types';
import { cronTaskHasNoSchedule } from '@shared/cronFmt';
import { raceWaitingForUser, type RaceUserWaitFacts } from '@shared/race';

export type ScheduledTaskFacts = Pick<
  CronTask,
  'enabled' | 'pausedByArchive' | 'onceAt' | 'crons' | 'cron'
>;

/** 淘汰保护保留未完成 Goal；退出只拦真正 active 的 Goal。 */
export function goalHasPendingWork(status: GoalInfo['status'] | undefined, forQuit: boolean): boolean {
  if (forQuit) return status === 'active';
  return status !== undefined && status !== 'complete';
}

export interface RaceQuitFacts extends RaceUserWaitFacts {
  interrupted?: boolean;
  error?: string;
}

export interface QuitWorkInput {
  activeSessionCount: number;
  races: readonly RaceQuitFacts[];
  runningCronCount: number;
  runningCliUpdateCount: number;
  queuedCliUpdateCount: number;
  queuedMessageCount: number;
  tasks: readonly ScheduledTaskFacts[];
}

export interface QuitWorkSnapshot {
  activeTasks: boolean;
  scheduledTasks: boolean;
}

/** 退出检查单一真源：活跃工作与关闭期间不会运行的自动任务分别归类。 */
export function inspectQuitWork(input: QuitWorkInput): QuitWorkSnapshot {
  const raceActive = input.races.some(
    (race) =>
      race.stage !== 'config' &&
      race.stage !== 'done' &&
      !race.interrupted &&
      !race.error &&
      !raceWaitingForUser(race),
  );
  const scheduledTasks = input.tasks.some(
    (task) => task.enabled && !task.pausedByArchive && !cronTaskHasNoSchedule(task),
  );
  return {
    activeTasks:
      input.activeSessionCount > 0 ||
      raceActive ||
      input.runningCronCount > 0 ||
      input.runningCliUpdateCount > 0 ||
      input.queuedCliUpdateCount > 0 ||
      input.queuedMessageCount > 0,
    scheduledTasks,
  };
}

/** 渲染层 outbox 是排队消息的持久副本；退出时只计数，不改写。 */
export function countQueuedMessages(outbox: Readonly<Record<string, readonly unknown[]>>): number {
  let count = 0;
  for (const items of Object.values(outbox)) count += items.length;
  return count;
}

export type QuitPrompt = 'active' | 'scheduled' | 'both' | undefined;

export function resolveQuitPrompt(snapshot: QuitWorkSnapshot): QuitPrompt {
  if (snapshot.activeTasks && snapshot.scheduledTasks) return 'both';
  if (snapshot.activeTasks) return 'active';
  if (snapshot.scheduledTasks) return 'scheduled';
  return undefined;
}

export interface QuitDialogCopy {
  title: string;
  message: string;
  active: string;
  scheduled: string;
  both: string;
  quit: string;
  cancel: string;
}

export interface QuitDialogParentWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  restore(): void;
  moveTop(): void;
  focus(): void;
}

/**
 * 为退出确认框选取并唤起可见的宿主窗口。
 * Linux 下无父窗口的 `dialog.showMessageBox(options)` 不带 transient-for/modal 关系，
 * 容易被主窗口盖在底下；绑定可见主窗并置顶聚焦可使弹窗稳定保持在主窗之上。
 * 窗口已销毁或处于隐藏态（如 Windows 缩到托盘）时不强行拉出主窗，退回无父窗弹窗。
 */
export function prepareQuitDialogParent<W extends QuitDialogParentWindow>(
  win: W | null | undefined,
  focusApp?: () => void,
): W | undefined {
  if (!win || win.isDestroyed() || !win.isVisible()) {
    focusApp?.();
    return undefined;
  }
  if (win.isMinimized()) win.restore();
  win.moveTop();
  win.focus();
  focusApp?.();
  return win;
}

export interface QuitConfirmationOptions {
  copy: QuitDialogCopy;
  inspect: () => QuitWorkSnapshot | Promise<QuitWorkSnapshot>;
  show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>;
  icon?: NativeImage;
  focus?: () => void;
  onError?: (phase: 'inspect' | 'show', error: unknown) => void;
}

/**
 * 退出确认闸门：空闲时静默放行；检查失败按有活跃任务处理；同一时刻只保留一个决定。
 * 默认按钮是取消，破坏性退出不能被回车误确认。
 */
export class QuitConfirmation {
  private pending: Promise<boolean> | undefined;
  private disposed = false;

  constructor(private readonly options: QuitConfirmationOptions) {}

  confirm(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.pending !== undefined) {
      this.options.focus?.();
      return this.pending;
    }
    const pending = this.decide().finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return pending;
  }

  /** 已开始不可取消的退出路径（系统关机等）不再接受新的确认请求。 */
  dispose(): void {
    this.disposed = true;
  }

  private async decide(): Promise<boolean> {
    let snapshot: QuitWorkSnapshot;
    try {
      snapshot = await this.options.inspect();
    } catch (error) {
      this.options.onError?.('inspect', error);
      snapshot = { activeTasks: true, scheduledTasks: false };
    }
    if (this.disposed) return false;

    const prompt = resolveQuitPrompt(snapshot);
    if (prompt === undefined) return true;

    let result: MessageBoxReturnValue;
    try {
      result = await this.options.show({
        type: 'warning',
        ...(this.options.icon === undefined ? {} : { icon: this.options.icon }),
        title: this.options.copy.title,
        message: this.options.copy.message,
        detail: prompt === 'both'
          ? this.options.copy.both
          : prompt === 'active'
            ? this.options.copy.active
            : this.options.copy.scheduled,
        buttons: [this.options.copy.quit, this.options.copy.cancel],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
    } catch (error) {
      this.options.onError?.('show', error);
      return false;
    }
    if (this.disposed) return false;
    return result.response === 0;
  }
}
