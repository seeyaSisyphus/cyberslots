/**
 * Claude 模型上下文窗口习得表。
 *
 * Claude Code 只在回合末 result.modelUsage 里按**实际模型 id** 上报真实
 * contextWindow（Sonnet 的 1M beta 是否生效、网关把别名路由到哪个上游模型，
 * 都只有引擎侧知道）。把每次上报按实际 id 记下来，切模型时即可即时同步
 * ContextRing 窗口而不必等下个回合，且值来自引擎真报、不是静态猜测。
 * 持久化到 userData/claude-model-windows.json，跨进程/跨会话共享。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { app } from 'electron';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { claudeModelBaseId } from './resolveClaude';
import { parseClaudeBomJson } from './dialect/wireParse';

interface ModelWindowsFile {
  version: 1;
  windows: Record<string, number>;
}

const SAVE_DEBOUNCE_MS = 500;
/** 窗口值 Sanity 区间：低于 1k 或高于 1 亿的上报一律视为脏数据不登记。 */
const MIN_WINDOW = 1_000;
const MAX_WINDOW = 100_000_000;

export class ClaudeModelWindows {
  private windows: Record<string, number> = {};
  private loaded = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  /** filePath 缺省 = 纯内存模式（测试/非 Electron 环境），不读盘不落盘。 */
  constructor(private readonly filePath?: string) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const doc = parseClaudeBomJson<ModelWindowsFile>(readFileSync(this.filePath, 'utf8'));
      if (doc && typeof doc === 'object' && doc.windows && typeof doc.windows === 'object') {
        for (const [id, w] of Object.entries(doc.windows)) {
          if (typeof w === 'number' && w >= MIN_WINDOW && w <= MAX_WINDOW) this.windows[id] = w;
        }
      }
    } catch (err) {
      retainCorruptCopy(this.filePath);
      log.warn('engine.claude', 'model windows file unreadable; starting empty', { file: this.filePath }, err instanceof Error ? err : undefined);
    }
  }

  /** 回合末 result.modelUsage 全量登记（键 = 实际模型 id，含子代理模型）。 */
  record(modelUsage: Record<string, { contextWindow?: unknown } | undefined>): void {
    this.ensureLoaded();
    let changed = false;
    for (const [id, mu] of Object.entries(modelUsage)) {
      const cw = typeof mu?.contextWindow === 'number' && Number.isFinite(mu.contextWindow) ? Math.round(mu.contextWindow) : 0;
      if (cw >= MIN_WINDOW && cw <= MAX_WINDOW && this.windows[id] !== cw) {
        this.windows[id] = cw;
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  /** 按实际模型 id 查习得窗口；查不到时按基础 id 兜变体后缀（记录的键带
   *  `[1M]` 而别名映射是不带后缀的原值，或反之 —— 两种方向都兼容）。 */
  lookup(actualModelId: string): number | undefined {
    this.ensureLoaded();
    const direct = this.windows[actualModelId];
    if (direct) return direct;
    const base = claudeModelBaseId(actualModelId);
    for (const [id, w] of Object.entries(this.windows)) {
      if (claudeModelBaseId(id) === base) return w;
    }
    return undefined;
  }

  private scheduleSave(): void {
    if (this.saveTimer || !this.filePath) return;
    const filePath = this.filePath;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        const file: ModelWindowsFile = { version: 1, windows: this.windows };
        writeJsonAtomicSync(filePath, file);
      } catch (err) {
        log.warn('engine.claude', 'model windows persist failed', { file: filePath }, err instanceof Error ? err : undefined);
      }
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }
}

let singleton: ClaudeModelWindows | undefined;

/** 进程级共享实例（各会话 ClaudeAdapter 共同登记/查询）。惰性建路径 —
 *  模块 import 时 app 可能尚未 ready；非 Electron 环境（单测）降级纯内存。 */
export function claudeModelWindows(): ClaudeModelWindows {
  if (!singleton) {
    let filePath: string | undefined;
    try {
      filePath = join(app.getPath('userData'), 'claude-model-windows.json');
    } catch {
      filePath = undefined;
    }
    singleton = new ClaudeModelWindows(filePath);
  }
  return singleton;
}
