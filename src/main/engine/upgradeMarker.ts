/**
 * 升级中断标记 —— 「破坏性阶段已开始」的落盘凭据（POSIX 上尤其需要）。
 *
 * ## 为什么需要
 * `spawnProbe` 在 POSIX 上以 `detached: true` 启动 npm / 厂商更新器：应用退出后
 * 子进程**继续跑完**并替换全局包。`quitGuard` 只把「升级中」算作在途工作用于提示，
 * 既不 await 也不 kill；下次启动也没有任何对账 —— 于是一次「升级到一半退出」会留下
 * 换了但没验证的 CLI，用户只看到「版本未变 / 读不到版本」，没有回滚入口。
 *
 * ## 做法
 * 破坏性阶段开始前写一个标记（engine / from / to / 时间），收尾（成功或已回滚）
 * 即清除。**只有应用被硬杀/崩溃时标记才会留在盘上**。下次启动读它做一次对账：
 *   · 装出来的版本 == 目标 → 升级其实已完成，清标记；
 *   · 装出来的版本 == 起点 → 没落地（或已回滚），清标记；
 *   · 两者都不是 / 读不到版本 → 如实留痕（warn + 审计），标记保留到用户下次成功升级。
 *
 * 纯决策函数与文件读写分开，决策可单测；路径由调用方注入（不在本模块拿 userData）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface UpgradeMarker {
  engine: string;
  from?: string;
  to?: string;
  /** 写入时刻（ISO）。 */
  at: string;
  /** 破坏性阶段类型（npm 安装 / 厂商更新器 / 直连下载）。 */
  phase: 'npm' | 'self-updater' | 'direct-download';
}

export const UPGRADE_MARKER_FILENAME = 'engine-cli-upgrade-in-flight.json';

export function upgradeMarkerPath(dir: string): string {
  return join(dir, UPGRADE_MARKER_FILENAME);
}

/** 原子写：先写临时文件再 rename（半截 JSON 不得被当成标记）。 */
export function writeUpgradeMarker(dir: string, marker: UpgradeMarker): void {
  const path = upgradeMarkerPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** 读标记；不存在/损坏一律返回 undefined（损坏的标记不应阻塞升级）。 */
export function readUpgradeMarker(dir: string): UpgradeMarker | undefined {
  const path = upgradeMarkerPath(dir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<UpgradeMarker>;
    if (typeof parsed.engine !== 'string' || parsed.engine === '') return undefined;
    if (typeof parsed.at !== 'string' || parsed.at === '') return undefined;
    const phase =
      parsed.phase === 'self-updater' || parsed.phase === 'direct-download' ? parsed.phase : 'npm';
    return { engine: parsed.engine, from: parsed.from, to: parsed.to, at: parsed.at, phase };
  } catch {
    return undefined;
  }
}

export function clearUpgradeMarker(dir: string): void {
  rmSync(upgradeMarkerPath(dir), { force: true });
}

export interface ReconcileInput {
  marker: UpgradeMarker | undefined;
  /** 对账时实际读到的版本（`undefined` = 读不到：替换窗口 / CLI 起不来）。 */
  installed: string | undefined;
}

export type ReconcileVerdict =
  | { kind: 'none' }
  /** 装到了目标版本：上次升级其实成功，只是没走到收尾。 */
  | { kind: 'completed' }
  /** 仍是起点版本：没落地（或已回滚）。 */
  | { kind: 'not-applied' }
  /** 既不是起点也不是目标：需要人工确认（可能是外部安装，也可能是半替换）。 */
  | { kind: 'unknown-version'; installed: string }
  /** 读不到版本：可能正被替换或 CLI 已损坏。 */
  | { kind: 'version-unreadable' };

/**
 * 纯决策：只有「既不是起点也不是目标」与「读不到版本」需要留痕/人工处理，
 * 其余两种情况清掉标记即可。`from` 缺失（升级前没读到版本）时按 unknown 处理 ——
 * 没有起点就无法证明「已回滚」。
 */
export function reconcileUpgradeMarker(input: ReconcileInput): ReconcileVerdict {
  const { marker, installed } = input;
  if (marker === undefined) return { kind: 'none' };
  if (marker.to !== undefined && installed !== undefined && installed === marker.to) {
    return { kind: 'completed' };
  }
  if (marker.from !== undefined && installed !== undefined && installed === marker.from) {
    return { kind: 'not-applied' };
  }
  if (installed === undefined) return { kind: 'version-unreadable' };
  return { kind: 'unknown-version', installed };
}
