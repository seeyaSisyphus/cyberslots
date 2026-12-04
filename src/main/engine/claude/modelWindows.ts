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
import {
  claudeModelBaseId,
  claudeOfficialModelFamily,
  isOfficialClaudeModelId,
  resolveClaudeActualModelId,
} from './resolveClaude';
import { parseClaudeBomJson } from './dialect/wireParse';

interface ModelWindowsFile {
  version: 1;
  windows: Record<string, number>;
  /** 习得的「别名槽位 → 最近观测到的实际模型 id」（供官方订阅无重定向 env 时的窗口查询）。 */
  aliases?: Record<string, string>;
}

const SAVE_DEBOUNCE_MS = 500;
/** 窗口值 Sanity 区间：低于 1k 或高于 1 亿的上报一律视为脏数据不登记。 */
const MIN_WINDOW = 1_000;
const MAX_WINDOW = 100_000_000;
const FAMILY_ALIASES = new Set(['sonnet', 'opus', 'haiku', 'fable']);
const TRACKABLE_ALIASES = new Set(['default', 'sonnet', 'opus', 'haiku', 'fable']);

function isValidAliasTarget(alias: string, actual: string): boolean {
  if (FAMILY_ALIASES.has(alias)) {
    return claudeOfficialModelFamily(actual) === alias;
  }
  if (alias === 'default') {
    return isOfficialClaudeModelId(actual);
  }
  return false;
}

export class ClaudeModelWindows {
  private windows: Record<string, number> = {};
  private aliases: Record<string, string> = {};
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
      if (doc && typeof doc === 'object' && doc.aliases && typeof doc.aliases === 'object') {
        for (const [alias, actual] of Object.entries(doc.aliases)) {
          const key = alias.trim().toLowerCase();
          const target = typeof actual === 'string' ? actual.trim() : '';
          if (TRACKABLE_ALIASES.has(key) && target && isValidAliasTarget(key, target)) {
            this.aliases[key] = target;
          }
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
      if (cw >= MIN_WINDOW && cw <= MAX_WINDOW) {
        const keys = Object.keys(this.windows);
        const alreadyLatest = this.windows[id] === cw && keys[keys.length - 1] === id;
        if (!alreadyLatest) {
          // 删除后重写以维持最近观测序，避免同家族/剥后缀倒序回落固化到旧窗口。
          delete this.windows[id];
          this.windows[id] = cw;
          changed = true;
        }
      }
    }
    if (changed) this.scheduleSave();
  }

  /** 记录运行时观测到的官方别名解析结果（如 `sonnet` → `claude-sonnet-4-6`），供切模型即时查窗。
   *  仅允许官方同家族（四家族别名）或无 env 重定向时的官方 `claude-*`（default），
   *  防止网关模式/热切并发把第三方或跨家族模型写入全局持久化别名表。 */
  recordAlias(alias: string, actualModelId: string): void {
    this.ensureLoaded();
    const key = alias.trim().toLowerCase();
    const actual = actualModelId.trim();
    if (!TRACKABLE_ALIASES.has(key) || !actual || actual.toLowerCase() === key) return;
    if (!isValidAliasTarget(key, actual)) return;
    if (key === 'default' && resolveClaudeActualModelId('default').trim().toLowerCase() !== 'default') return;
    if (this.aliases[key] !== actual) {
      this.aliases[key] = actual;
      this.scheduleSave();
    }
  }

  private lookupConcrete(idOrBase: string): number | undefined {
    const direct = this.windows[idOrBase];
    if (direct) return direct;
    const base = claudeModelBaseId(idOrBase);
    const entries = Object.entries(this.windows);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [id, w] = entries[i]!;
      if (claudeModelBaseId(id) === base) return w;
    }
    return undefined;
  }

  /** 按实际模型 id 或官方裸别名查习得窗口：
   *  1) 精确命中 / 剥离窗口后缀命中（按最近观测优先）；
   *  2) 查习得别名映射（`system/init` 曾回报的 `alias -> resolvedModel`）；
   *  3) 官方裸家族别名（sonnet/opus/haiku/fable）按已记录的同家族官方 Claude 模型最新值回落。 */
  lookup(actualModelId: string): number | undefined {
    this.ensureLoaded();
    const hit = this.lookupConcrete(actualModelId);
    if (hit !== undefined) return hit;

    const base = claudeModelBaseId(actualModelId).trim().toLowerCase();
    const mapped = this.aliases[base];
    if (mapped && isValidAliasTarget(base, mapped)) {
      const mappedHit = this.lookupConcrete(mapped);
      if (mappedHit !== undefined) return mappedHit;
    }
    if (FAMILY_ALIASES.has(base)) {
      const entries = Object.entries(this.windows);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [id, w] = entries[i]!;
        if (claudeOfficialModelFamily(id) === base) return w;
      }
    }
    return undefined;
  }

  private scheduleSave(): void {
    if (this.saveTimer || !this.filePath) return;
    const filePath = this.filePath;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        const file: ModelWindowsFile = {
          version: 1,
          windows: this.windows,
          ...(Object.keys(this.aliases).length ? { aliases: this.aliases } : {}),
        };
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
