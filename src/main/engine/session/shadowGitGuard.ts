import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ShadowCleanResult, ShadowGcResult, ShadowMaintResult } from '@shared/ipc';
import type { EngineEvent, ShadowRefusal } from '@shared/types';

import { log } from '../../log/logger';
import { writeJsonAtomicSync } from '../../util/atomicFile';
import type { ShadowGitAllEvent } from '../shadowGitObserver';

/** shadow-git 安全 gc 的触发间隔（启动维护按此节流；手动压缩不受限）。 */
export const SHADOW_GC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export function sessionCatalogReadyFromFile(metaFile: string): boolean {
  try {
    return !existsSync(metaFile) || Array.isArray(JSON.parse(readFileSync(metaFile, 'utf8')));
  } catch {
    return false;
  }
}

export interface ShadowCleanDetails extends ShadowCleanResult {
  removedRepoNames?: string[];
}

export interface ShadowGitGuardHost {
  /** 全量会话快照（含 cwd=''；模块内逐字跳过空 cwd，保持原逻辑位置）。 */
  listSessions(): Array<{ id: string; cwd: string }>;
  /** 会话目录是否已可信加载；读取失败时所有维护都必须 fail-closed。 */
  sessionCatalogReady(): boolean;
  /** 下发渲染层（晚绑定：`(id, e) => this.forward(id, e)`，禁止构造期缓存）。 */
  forward(sessionId: string, event: EngineEvent): void;
  /** 清扫孤儿仓库 + 陈旧 tmp_pack（晚绑定委托 ChangeTracker）。 */
  sweepShadow(liveRoots: ReadonlySet<string>, opts: { removeOrphans: boolean }): Promise<ShadowCleanDetails>;
  /** 安全 gc（晚绑定委托 ChangeTracker）。 */
  gcShadow(root: string, keepSessionIds: string[]): Promise<{ beforeBytes: number; afterBytes: number } | null>;
  /** 调用时现取 userData 路径（不 import electron）。 */
  userDataDir(): string;
  /** 默认 Date.now（仅用于 7 天节流判定与 marker 时间戳）。 */
  now?(): number;
  /** 影子 git 观测事件总线回调（由宿主注入，隔离 shadowGitObserver 单例 / electron 依赖）。 */
  emitShadowEvent?(event: ShadowGitAllEvent): void;
}

/**
 * 影子 git 判拒状态 + 容量维护。
 *
 * 判拒是**工作区级能力状态**，不是对话事件 —— 广播瞬态事件（渲染层行条）+ 供远程
 * runtime 投影/渲染层重连后补拉，绝不写进消息流。旧实现往每个同 root 会话的消息流里
 * 塞系统公告，去重集合是进程内 Set，于是每次启动都重刷一遍同一段话（本机实测单会话
 * 最多堆 4 条、14 个会话受影响，观感即「每条回答下面都跟一段影子 git 警告」）。
 *
 * 维护单飞：启动延迟任务与设置页手动按钮共用，防并发重入。
 */
export class ShadowGitGuard {
  /** root → 已广播的判拒（进程内；判拒本身由 ShadowGit 记忆，这里只做
   *  「状态变化才广播」的去重，避免每次 ensure 命中都刷事件）。 */
  private readonly refusals = new Map<string, ShadowRefusal>();
  /** 单飞句柄：启动延迟任务与设置页手动按钮共用，防并发重入。 */
  private inFlight: Promise<ShadowMaintResult> | null = null;
  private readonly now: () => number;

  constructor(private readonly host: ShadowGitGuardHost) {
    this.now = host.now ?? Date.now;
  }

  /** 影子 git 容量闸门判拒：**工作区级能力状态**，不是对话事件 —— 广播瞬态
   *  事件（渲染层行条）+ 供远程 runtime 投影/渲染层重连后补拉，绝不写进
   *  消息流。旧实现往每个同 root 会话的消息流里塞系统公告，去重集合是进程内
   *  Set，于是每次启动都重刷一遍同一段话（本机实测单会话最多堆 4 条、14 个
   *  会话受影响，观感即「每条回答下面都跟一段影子 git 警告」）。 */
  publishRefusal(root: string, refusal: ShadowRefusal): void {
    const prev = this.refusals.get(root);
    const same =
      prev?.reason === refusal.reason && prev?.files === refusal.files && prev?.bytes === refusal.bytes;
    this.refusals.set(root, refusal);
    if (same) return;
    for (const s of this.host.listSessions()) {
      if (s.cwd !== root) continue;
      this.host.forward(s.id, { type: 'session.shadowRefusal', refusal });
    }
  }

  /** 会话所属工作区的判拒状态（null = 未拒用 / 尚未探测）。渲染层行条与手机端
   *  runtime 投影的同一真源：进程内记忆，重启后首次快照探测时重新学习。 */
  refusalForCwd(cwd: string): ShadowRefusal | null {
    return this.refusals.get(cwd) ?? null;
  }

  /** 瞬时判拒（scan-timeout）已恢复：**清记忆并广播**，否则行条与手机 pill 会
   *  永久停在「稍后自动恢复」这句不再为真的话上（2026-09-29 审核 A1/B3 独立指出）。
   *  与 publishRefusal 对称：只动工作区级状态，绝不写消息流。 */
  clearRefusal(root: string): void {
    if (!this.refusals.delete(root)) return; // 本来就没记 → 无需广播
    for (const s of this.host.listSessions()) {
      if (s.cwd !== root) continue;
      this.host.forward(s.id, { type: 'session.shadowRefusal', refusal: null });
    }
  }

  maintenance(mode: 'startup' | 'clean' | 'gc'): Promise<ShadowMaintResult> {
    if (this.inFlight) return this.inFlight;
    const p = this.run(mode).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }

  /**
   * 陈旧 tmp_pack 每次都清；整仓删除只开放给用户显式 clean。启动/GC 的会话
   * 快照可能为空或受其他实例影响，绝不能据此把影子仓库判成孤儿。
   */
  private nextTraceId(): string {
    return createHash('md5').update(`${this.now()}-${Math.random()}`).digest('hex').slice(0, 16);
  }

  private async run(mode: 'startup' | 'clean' | 'gc'): Promise<ShadowMaintResult> {
    const traceId = this.nextTraceId();
    const startedAt = Date.now();
    const sessions = this.host.listSessions();
    const sessionIdsCount = sessions.reduce((n, s) => n + (s.cwd ? 1 : 0), 0);
    if (!this.host.sessionCatalogReady()) {
      const clean = { removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 };
      log.warn('session', 'shadow-git maintenance skipped — session catalog not ready', { mode, sessionIdsCount });
      this.host.emitShadowEvent?.({
        timestamp: Date.now(),
        traceId,
        root: '',
        scope: 'maintain',
        phase: mode,
        status: 'warn',
        durationMs: Date.now() - startedAt,
        sessionIdsCount,
        sessionCatalogReady: false,
        orphanRemovalEnabled: false,
        removedRepos: 0,
        removedTmpPacks: 0,
        freedBytes: 0,
        reason: 'session-catalog-not-ready',
      });
      return { clean, gc: null };
    }
    try {
      const byRoot = new Map<string, string[]>();
      for (const s of sessions) {
        const cwd = s.cwd;
        if (!cwd) continue;
        const ids = byRoot.get(cwd) ?? [];
        ids.push(s.id);
        byRoot.set(cwd, ids);
      }
      const orphanRemovalEnabled = mode === 'clean';
      const clean = await this.host.sweepShadow(new Set(byRoot.keys()), { removeOrphans: orphanRemovalEnabled });
      let gc: ShadowGcResult | null = null;
      const due = this.now() - this.readMarker() > SHADOW_GC_INTERVAL_MS;
      if (mode === 'gc' || (mode === 'startup' && due)) {
        gc = { repos: 0, beforeBytes: 0, afterBytes: 0 };
        for (const [root, ids] of byRoot) {
          const r = await this.host.gcShadow(root, ids);
          if (r) {
            gc.repos++;
            gc.beforeBytes += r.beforeBytes;
            gc.afterBytes += r.afterBytes;
          }
        }
        this.writeMarker();
        log.info('session', 'shadow-git gc finished', { mode, repos: gc.repos, beforeBytes: gc.beforeBytes, afterBytes: gc.afterBytes });
      }
      this.host.emitShadowEvent?.({
        timestamp: Date.now(),
        traceId,
        root: '',
        scope: 'maintain',
        phase: mode,
        status: 'success',
        durationMs: Date.now() - startedAt,
        sessionIdsCount,
        sessionCatalogReady: true,
        orphanRemovalEnabled,
        reposProcessed: gc?.repos ?? 0,
        removedRepos: clean.removedRepos,
        removedTmpPacks: clean.removedTmpPacks,
        removedRepoNames: clean.removedRepoNames,
        freedBytes: clean.freedBytes + (gc ? gc.beforeBytes - gc.afterBytes : 0),
      });
      return { clean, gc };
    } catch (error) {
      this.host.emitShadowEvent?.({
        timestamp: Date.now(),
        traceId,
        root: '',
        scope: 'maintain',
        phase: mode,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
        sessionIdsCount,
        sessionCatalogReady: true,
        orphanRemovalEnabled: mode === 'clean',
      });
      throw error;
    }
  }

  private markerFile(): string {
    return join(this.host.userDataDir(), 'shadow-git', 'maintenance.json');
  }

  private readMarker(): number {
    try {
      const j = JSON.parse(readFileSync(this.markerFile(), 'utf8')) as { lastGc?: unknown };
      return typeof j.lastGc === 'number' ? j.lastGc : 0;
    } catch {
      return 0;
    }
  }

  private writeMarker(): void {
    try {
      mkdirSync(join(this.host.userDataDir(), 'shadow-git'), { recursive: true });
      writeJsonAtomicSync(this.markerFile(), { lastGc: this.now() });
    } catch {
      /* best effort */
    }
  }
}
