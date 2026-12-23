/**
 * workspaceTrust（cyberslots 侧统一信任门）——「打开项目/工作区即确认」。
 *
 * 各引擎信任模型参差，本服务统一收口：
 *   kimi        引擎原生：home 持久化 workspace-trust 文档，KAP REST
 *               GET/POST /v1/workspaces/{id}/trust；ACP 每次新进程启动读同一
 *               记录，故经 KAP 写入即两通道覆盖。桥由 SessionManager 注册
 *               （它持有 kapHost ，负责 KAP REST 调用）。
 *   codex       ~/.codex/config.toml [projects."<path>"] trust_level="trusted"；
 *               未决定 → 默认只读沙盒 + 项目本地配置/hooks 禁用。本服务直接
 *               读写该文件（官方 set_project_trust_level 同款格式，键优先 git
 *               仓库根，查找时 codex 按 cwd → project root → git root 命中）。
 *   claude      ~/.claude.json projects["<正斜杠路径>"].hasTrustDialogAccepted；
 *               headless（-p/管道，本程序的用法）完全不拦截，这里为行为一致
 *               与交互模式补写；检查按 claude 语义向祖先目录逐级命中。
 *   omp/opencode 引擎无信任概念（项目配置/扩展/MCP 无条件加载执行）——只有
 *               本程序的存储 + SessionManager.create 卡口在挡。
 *
 * 卡口在 SessionManager.create（引擎进程/会话创建前）；渲染层经
 * trust.check / trust.confirm IPC 走「先查 → 弹窗 → 确认写入 → 重试」。
 * 本程序存储（userData/trusted-dirs.json）为精确目录匹配（不做祖先继承，
 * 各引擎原生语义由各自检查提供）。
 */

import { app } from 'electron';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { EngineId } from '@shared/types';

import { enginePlugin } from '../engine/plugins';
import { harnessOffline } from '../devHarness';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';
import { pathKeyOf } from '../util/pathFlavor';

/** create 卡口抛出的类型化错误 — IPC 序列化只留 message，渲染层靠前缀识别。 */
export class UntrustedWorkspaceError extends Error {
  static readonly PREFIX = 'UNTRUSTED_WORKSPACE';
  constructor(
    readonly engine: EngineId,
    readonly cwd: string,
  ) {
    super(`${UntrustedWorkspaceError.PREFIX}: ${engine}: ${cwd}`);
    this.name = 'UntrustedWorkspaceError';
  }
}

export interface TrustCheckResult {
  trusted: boolean;
  /** store = 本程序信任记录；engine = 引擎原生状态（含"引擎无概念"）；exempt = 免信任。 */
  source: 'store' | 'engine' | 'exempt';
}

export interface TrustConfirmResult {
  /** 引擎原生状态是否也写入成功（store-only 引擎恒 false）。 */
  propagated: boolean;
  /** 传播失败的可读原因（本程序记录已写，引擎侧未同步）。 */
  warning?: string;
}

/** kimi 引擎原生信任桥 — SessionManager 在构造时注册。check 返回 undefined = 未知。 */
export interface KimiTrustBridge {
  check(cwd: string): Promise<boolean | undefined>;
  confirm(cwd: string): Promise<void>;
}

/** 目录比较键（兼容导出）：唯一实现见 `util/pathFlavor.pathKeyOf`。 */
export { pathKeyOf as dirKey };

interface TrustStoreShape {
  dirs: string[];
}

export class TrustService {
  private dirs = new Set<string>(); // dirKey 集合（精确匹配）
  private loaded = false;
  private kimiBridge: KimiTrustBridge | undefined;

  setKimiTrustBridge(bridge: KimiTrustBridge): void {
    this.kimiBridge = bridge;
  }

  private file(): string {
    return join(app.getPath('userData'), 'trusted-dirs.json');
  }

  /** 懒加载：模块 import 可能早于 resolveUserDataDir()，首次用时才读盘。 */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(readFileSync(this.file(), 'utf8')) as TrustStoreShape;
      for (const d of parsed.dirs ?? []) this.dirs.add(pathKeyOf(d));
    } catch {
      /* 首跑无文件 / 损坏即从空集开始 */
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file()), { recursive: true });
      writeJsonAtomicSync(this.file(), { dirs: [...this.dirs] } satisfies TrustStoreShape);
    } catch (err) {
      reportPersistError('trust', this.file(), err);
    }
  }

  listTrusted(): string[] {
    this.ensureLoaded();
    return [...this.dirs];
  }

  async isTrusted(engine: EngineId, cwd: string): Promise<TrustCheckResult> {
    this.ensureLoaded();
    if (!cwd) return { trusted: true, source: 'exempt' };
    if (this.dirs.has(pathKeyOf(cwd))) return { trusted: true, source: 'store' };
    if (harnessOffline()) return { trusted: false, source: 'engine' };
    const native = await this.engineTrusted(engine, cwd).catch((err) => {
      log.warn('trust', 'engine trust check failed', { engine, cwd }, err instanceof Error ? err : undefined);
      return undefined;
    });
    if (native) {
      // 引擎侧已信任（如 TUI 里信任过）→ 收录进本程序存储，两边对齐免重复弹窗。
      this.dirs.add(pathKeyOf(cwd));
      this.save();
      return { trusted: true, source: 'engine' };
    }
    return { trusted: false, source: 'engine' };
  }

  async confirm(engine: EngineId, cwd: string): Promise<TrustConfirmResult> {
    this.ensureLoaded();
    this.dirs.add(pathKeyOf(cwd));
    this.save();
    try {
      const propagated = harnessOffline() ? false : await this.propagate(engine, cwd);
      log.info('trust', 'workspace trusted', { engine, cwd, propagated });
      return { propagated };
    } catch (err) {
      log.warn('trust', 'engine trust propagation failed', { engine, cwd }, err instanceof Error ? err : undefined);
      return { propagated: false, warning: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * worktree 隔离创建的信任继承（G1）：调用方保证源目录已过 trust 门，
   * 这里把本程序自建的隔离检出路径静默落信任（含引擎原生传播）——
   * 否则 codex 对陌生路径默认只读沙盒，隔离会话里的 AI 无法写盘。
   * 逐目标尽力而为，单点失败不阻断其余（confirm 内部已不抛传播错）。
   */
  async inheritTrusted(engine: EngineId, targets: string[]): Promise<void> {
    for (const t of targets) {
      if (!t) continue;
      try {
        await this.confirm(engine, t);
      } catch (err) {
        log.warn('trust', 'worktree trust inherit failed', { engine, target: t }, err instanceof Error ? err : undefined);
      }
    }
  }

  /** 引擎原生信任状态：undefined = 无面/未知。 */
  private async engineTrusted(engine: EngineId, cwd: string): Promise<boolean | undefined> {
    return enginePlugin(engine)?.trustDriver?.read({ kimiBridge: this.kimiBridge }, cwd);
  }

  /** 把信任写入引擎原生状态；返回是否真正落到了引擎侧。 */
  private async propagate(engine: EngineId, cwd: string): Promise<boolean> {
    return (await enginePlugin(engine)?.trustDriver?.write({ kimiBridge: this.kimiBridge }, cwd)) ?? false;
  }
}

export const trustService = new TrustService();
