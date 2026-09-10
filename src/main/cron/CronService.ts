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
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

import type { CronTask, NotificationKind } from '@shared/types';
import type { CronRailSkipReason } from '@shared/ipc';
import type { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import { cronMatches, validateCron } from './cronMatch';
import { L } from '../i18n';
import { log } from '../log/logger';
import { notifyWithSession } from '../notify';
import { generateTitle } from '../titleGen';
import type { DirectUsageRecorder } from '../usage/directUsage';

const TICK_MS = 20_000;

/** rail 批量迁移结果（applied = 已处理；skipped = 未处理 + 原因）。 */
export interface CronMigrateOutcome {
  applied: string[];
  skipped: { id: string; reason: CronRailSkipReason }[];
}

export class CronService {
  private tasks: CronTask[] = [];
  private timer: NodeJS.Timeout | undefined;
  /** Minute key of the last evaluated tick — guarantees one firing per minute. */
  private lastMinuteKey = '';
  private readonly running = new Set<string>();
  private readonly changeListeners = new Set<() => void>();

  constructor(
    private readonly sessions: SessionManager,
    private readonly settings: SettingsStore,
    /** 可选：AI 标题生成的用量记账（缺省 = 跳过 AI 档，只落截取式标题）。 */
    private readonly directUsage?: DirectUsageRecorder,
  ) {
    this.load();
    this.reconcileArchivedBindings();
  }

  /** 启动自愈：绑定会话已归档但任务仍 enabled 的存量脏数据（历史上远程归档
   *  漏调 setSessionArchived 所致）按归档暂停口径一次性修正 —— enabled=false
   *  + pausedByArchive 标记，还原会话时随既有逻辑恢复调度。 */
  private reconcileArchivedBindings(): void {
    let changed = false;
    for (const task of this.tasks) {
      if (!task.sessionId || !task.enabled || task.pausedByArchive) continue;
      if (!this.sessions.isArchived(task.sessionId)) continue;
      task.enabled = false;
      task.pausedByArchive = true;
      changed = true;
      log.info('cron', 'paused task bound to archived session (startup reconcile)', { taskId: task.id, name: task.name, sessionId: task.sessionId });
    }
    if (changed) this.persist();
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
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
      crons = [...new Set(this.effectiveCrons(task).map((c) => c.trim()).filter(Boolean))];
      if (!crons.length) throw new Error(L('至少需要配置一个时间点', 'At least one schedule is required'));
      for (const c of crons) validateCron(c);
    }
    const normalized: CronTask = {
      ...task,
      id: task.id || randomUUID(),
      crons,
      cron: crons[0] ?? '',
      onceAt: isOnce ? Math.round(task.onceAt!) : undefined,
      onceAfter: isOnce ? (task.onceAfter === 'delete' ? 'delete' : 'disable') : undefined,
    };
    // 已归档会话的定时任务不允许打开调度开关：无论 UI 传入什么，主进程一律
    // 强制 enabled=false。保留原 pausedByArchive 标记 —— 还原归档时只恢复
    // 原本因归档而暂停的任务；用户原本就关闭的任务不会被误开。
    if (normalized.sessionId && this.sessions.isArchived(normalized.sessionId)) {
      normalized.enabled = false;
    }
    // 附件先复制出持久副本（任务延迟到未来才触发，原始路径可能已失效）。
    const attachments = this.materializeAttachments(normalized.id, normalized.attachments);
    normalized.attachments = attachments.length ? attachments : undefined;
    const idx = this.tasks.findIndex((t) => t.id === normalized.id);
    if (idx >= 0) this.tasks[idx] = normalized;
    else this.tasks.push({ ...normalized, createdAt: Date.now() });
    return normalized;
  }

  delete(id: string): CronTask[] {
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.persist();
    // 顺带清理该任务在托管目录下的附件副本，避免磁盘泄漏。
    try {
      const dir = this.attachDirFor(id);
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
        log.info('cron', 'removed task attachment dir', { taskId: id, dir });
      }
    } catch (err) {
      log.warn('cron', 'failed to remove task attachment dir', { taskId: id }, err);
    }
    return this.list();
  }

  /** 源会话当前绑定任务的 id（rail 快照 / 候选实时判定共用）。 */
  boundTaskIds(sessionId: string): string[] {
    return this.tasks.filter((t) => t.sessionId === sessionId).map((t) => t.id);
  }

  /**
   * rail 表态的批量迁移：整批同步完成（循环内无 await），Node 单线程下第二个
   * 并发请求只会看到改写后的状态 —— 先到先得、幂等，不需要额外锁。
   * 归属校验（task.sessionId === from）是防多分支竞态的核心条件：任务已被
   * 别的分支取走就跳过，绝不"从当前持有者手里抢"。
   * move：原地改绑 + 用目标会话刷新兜底字段（绑定会话将来被删时按目标会话
   * 重建无头会话，不会拿旧引擎复活）；copy：新 id + 附件复制到新任务目录，
   * 一次性任务不复制（同一时刻会双触发，rail 侧已拦，这里兜底）。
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
      if (task.sessionId !== from) {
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
      this.upsert({
        ...task,
        ...fallback,
        sessionId: to,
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

  /** 当前正在执行的定时任务数（迁移前置检查用：>0 说明有 cron 正在写数据）。 */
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

  /** Manual "run now" from the UI — fires in the background. */
  runNow(id: string): void {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`unknown cron task: ${id}`);
    if (task.sessionId && this.sessions.isArchived(task.sessionId)) {
      throw new Error(L('已归档会话的定时任务已暂停，请先还原归档', 'Scheduled tasks for this archived chat are paused — restore the chat first'));
    }
    // 手动试跑不消耗一次性任务的计划（到点仍会触发），与重复任务语义一致。
    void this.run(task, { manual: true });
  }

  // ---------------------------------------------------------------- private

  private tick(): void {
    const now = new Date();
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
    if (key === this.lastMinuteKey) return;
    this.lastMinuteKey = key;
    for (const task of this.tasks) {
      if (!task.enabled || this.running.has(task.id)) continue;
      // 绑定会话已归档：调度暂停（任务保留，还原会话后由 setSessionArchived 恢复）。
      if (task.sessionId && this.sessions.isArchived(task.sessionId)) continue;
      // 一次性任务：到点即触发（含应用关闭错过时刻的补触发），触发一次后
      // 按 onceAfter 停用/删除（见 run 收尾）。
      if (task.onceAt != null) {
        if (now.getTime() >= task.onceAt) void this.run(task);
        continue;
      }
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

  private async run(task: CronTask, opts: { manual?: boolean } = {}): Promise<void> {
    if (this.running.has(task.id)) return;
    // 绑定会话已归档：调度已暂停，兜底跳过任何迟到/手动触发的执行。
    if (task.sessionId && this.sessions.isArchived(task.sessionId)) {
      log.warn('cron', 'skipped task bound to archived session', { taskId: task.id, name: task.name, sessionId: task.sessionId });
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
      attachments: task.attachments?.length ?? 0,
      cwd: task.cwd,
    });
    const startTs = Date.now();
    // 本次执行实际使用的会话（失败通知点击要能定位到出错现场）；
    // 仅在「还没建出会话就失败」时保持 undefined（此时只能聚焦窗口）。
    let runSessionId: string | undefined;
    /** 一次性任务是否已真正消耗（发起 prompt / 插入排队即算，失败也消耗）。 */
    let fired = false;
    try {
      // 会话内定时任务：对话仍在忙碌时插入其排队队列（回合结束自动出队），
      // 空闲时直接在该会话里继续 prompt，沿用其引擎/模型/思考/目录，上下文延续。
      if (task.sessionId) {
        if (this.sessions.hasSession(task.sessionId)) {
          if (this.sessions.isSessionBusy(task.sessionId)) {
            // 会话忙碌不再跳过/顺延：插入该会话的排队队列（与用户手打排队
            // 同一 FIFO），当前回合结束后自动出队作为新一轮发送。队列经渲染层
            // outbox 落盘（重启不丢），一次性任务入队即算消耗（fired=true →
            // finally 里按 onceAfter 停用/删除；手动试跑不消耗）。
            this.sessions.enqueueCron(task.sessionId, task.prompt, task.attachments, task.name);
            fired = true;
            this.current(task).lastRunAt = Date.now();
            log.info('cron', 'task queued (session busy)', { taskId: task.id, name: task.name, sessionId: task.sessionId });
            return;
          }
          runSessionId = task.sessionId;
          fired = true;
          // 定时任务直发不经渲染层 sendPromptTo：绑定的新会话（默认标题）也要
          // 按首条消息规则自动命名（AI 标题生成开启时异步覆盖，失败回退截取式）。
          this.autoTitleFirstPrompt(task.sessionId, task.prompt);
          this.sessions.announceUser(task.sessionId, task.prompt, task.attachments);
          await this.sessions.prompt(task.sessionId, task.prompt, task.attachments, task.effort || undefined, undefined, 'auto');
          const landed = this.current(task);
          landed.lastSessionId = task.sessionId;
          landed.lastResult = 'ok';
          log.info('cron', 'task completed in session', { taskId: task.id, name: task.name, sessionId: task.sessionId, ms: Date.now() - startTs });
          this.notifySuccess(task, task.sessionId);
          return;
        }
        // 绑定会话已被删除（正常路径会级联清理，这里是兜底）：降级为独立任务。
        log.warn('cron', 'bound session gone, falling back to fresh session', { taskId: task.id, sessionId: task.sessionId });
      }
      // 独立任务：新建无头会话。
      const meta = await this.sessions.create({
        engine: task.engine,
        cwd: task.cwd,
        modelId: task.modelId || undefined,
        effort: task.effort || undefined,
        workspaceId: task.workspaceId,
        title: `⏰ ${task.name}`,
      });
      this.current(task).lastSessionId = meta.id;
      runSessionId = meta.id;
      fired = true;
      // Echo the prompt so the session transcript shows what was asked.
      this.sessions.announceUser(meta.id, task.prompt, task.attachments);
      await this.sessions.prompt(meta.id, task.prompt, task.attachments, task.effort || undefined, undefined, 'auto');
      this.current(task).lastResult = 'ok';
      log.info('cron', 'task completed', { taskId: task.id, name: task.name, sessionId: meta.id, ms: Date.now() - startTs });
      this.notifySuccess(task, meta.id);
    } catch (err) {
      this.current(task).lastResult = 'error';
      log.error('cron', 'task failed', { taskId: task.id, name: task.name, ms: Date.now() - startTs }, err);
      if (this.settings.get().notifications.error) {
        this.notify(L(`定时任务失败：${task.name}`, `Scheduled task failed: ${task.name}`), err instanceof Error ? err.message : String(err), runSessionId, 'error');
      }
    } finally {
      this.running.delete(task.id);
      // 收尾一律回查当前对象（可能已被 save / rail 迁移替换）：否则一次性任务
      // 的自动停用会写到被替换掉的旧对象上，迁移后在新会话里再触发一次。
      const cur = this.current(task);
      cur.lastRunAt = Date.now();
      // 一次性任务触发一次即终结：按配置自动删除（连带清托管附件副本）
      // 或自动停用留档；手动试跑（manual）不消耗。
      if (fired && !opts.manual && cur.onceAt != null) {
        if (cur.onceAfter === 'delete') {
          log.info('cron', 'once task consumed, auto-deleted', { taskId: cur.id, name: cur.name });
          this.delete(cur.id);
          return;
        }
        cur.enabled = false;
        log.info('cron', 'once task consumed, auto-disabled', { taskId: cur.id, name: cur.name });
      }
      this.persist();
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
    if (!meta || !(meta.title === '新会话' || meta.title === 'New chat')) return;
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

  /** 会话归档/还原时暂停/恢复其绑定任务的调度。
   *  只停用归档前 enabled 的任务并标记 pausedByArchive；还原时只恢复这些任务，
   *  用户原本就关闭的任务保持关闭。 */
  setSessionArchived(sessionId: string, archived: boolean): void {
    let changed = false;
    for (const task of this.tasks) {
      if (task.sessionId !== sessionId) continue;
      if (archived) {
        if (task.enabled) {
          task.enabled = false;
          task.pausedByArchive = true;
          changed = true;
        }
      } else if (task.pausedByArchive) {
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

  /** 删除某会话时级联清理其绑定的定时任务（避免孤儿任务向已删会话里发）。 */
  deleteBySession(sessionId: string): void {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.sessionId !== sessionId);
    if (this.tasks.length !== before) {
      this.persist();
      log.info('cron', 'removed tasks of deleted session', { sessionId, removed: before - this.tasks.length });
    }
  }

  private notifySuccess(task: CronTask, sessionId: string): void {
    if (this.settings.get().notifications.taskComplete) {
      this.notify(L(`定时任务完成：${task.name}`, `Scheduled task done: ${task.name}`), L('点击查看该会话结果。', 'Click to open the result session.'), sessionId, 'cron');
    }
  }

  private notify(title: string, body: string, sessionId?: string, kind: NotificationKind = 'cron'): void {
    notifyWithSession({ title, body, sessionId, kind });
  }

  private get attachmentRoot(): string {
    return join(app.getPath('userData'), 'cron-attachments');
  }

  private attachDirFor(taskId: string): string {
    return join(this.attachmentRoot, taskId);
  }

  /** 是否已在托管附件目录内（幂等重存时直接复用，不重复复制）。 */
  private isManagedAttachment(p: string): boolean {
    try {
      return resolve(p).toLowerCase().startsWith(resolve(this.attachmentRoot).toLowerCase());
    } catch {
      return false;
    }
  }

  /** 幂等重存（同任务 id）时的「自有托管路径」：直接沿用，不重新复制；
   *  其它任务托管目录下的路径只当普通数据源复制到本任务目录 —— 否则
   *  fork「复制迁移」的任务会指向原任务的附件目录，原任务删除后被连带清掉。 */
  private isOwnManagedAttachment(taskId: string, p: string): boolean {
    if (!this.isManagedAttachment(p)) return false;
    const taskDir = resolve(this.attachDirFor(taskId));
    const src = resolve(p);
    try {
      return src.toLowerCase().startsWith(taskDir.toLowerCase());
    } catch {
      return false;
    }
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

  private persist(): void {
    try {
      writeFileSync(this.file, JSON.stringify(this.tasks, null, 2), 'utf8');
    } catch (err) {
      log.error('cron', 'persist failed', { file: this.file }, err);
    }
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (err) {
        log.warn('cron', 'change listener failed', undefined, err);
      }
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      this.tasks = JSON.parse(readFileSync(this.file, 'utf8')) as CronTask[];
    } catch (err) {
      log.error('cron', 'load failed', { file: this.file }, err);
    }
  }
}
