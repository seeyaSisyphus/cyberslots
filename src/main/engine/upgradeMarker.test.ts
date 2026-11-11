/**
 * 升级中断标记：落盘往返 + 对账决策（2026-11-11）。
 *
 * 背景：POSIX 上 npm/厂商更新器是 detached 子进程，应用退出后仍会跑完并替换全局包；
 * 一次「升级到一半退出」会留下换了但没验证的 CLI，而下次启动没有任何对账。
 * 这里钉住三件事：
 *   ① 标记是原子写、可往返；损坏的 JSON 不得阻塞升级（读成 undefined）；
 *   ② 对账决策只在「装到目标 / 仍是起点」时清除，其余情况必须留痕；
 *   ③ 缺起点（from 缺失）时不得把任何版本判成「已回滚」。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearUpgradeMarker,
  readUpgradeMarker,
  reconcileUpgradeMarker,
  upgradeMarkerPath,
  writeUpgradeMarker,
} from './upgradeMarker';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'upgrade-marker-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const marker = {
  engine: 'kimi',
  from: '2.5.0',
  to: '2.5.2',
  at: '2026-11-11T00:00:00.000Z',
  phase: 'npm' as const,
};

describe('升级中断标记', () => {
  it('写读往返 + 清除', () => {
    writeUpgradeMarker(dir, marker);
    expect(readUpgradeMarker(dir)).toEqual(marker);
    clearUpgradeMarker(dir);
    expect(readUpgradeMarker(dir)).toBeUndefined();
  });

  it('损坏的标记读成 undefined（不阻塞升级）', () => {
    writeFileSync(upgradeMarkerPath(dir), '{not-json', 'utf8');
    expect(readUpgradeMarker(dir)).toBeUndefined();
    // 空文件同样不得让升级异常。
    writeFileSync(upgradeMarkerPath(dir), '', 'utf8');
    expect(readUpgradeMarker(dir)).toBeUndefined();
  });

  it('对账：装到目标=completed，仍是起点=not-applied，其余必须留痕', () => {
    expect(reconcileUpgradeMarker({ marker, installed: '2.5.2' })).toEqual({ kind: 'completed' });
    expect(reconcileUpgradeMarker({ marker, installed: '2.5.0' })).toEqual({ kind: 'not-applied' });
    expect(reconcileUpgradeMarker({ marker, installed: '2.6.0' })).toEqual({
      kind: 'unknown-version',
      installed: '2.6.0',
    });
    expect(reconcileUpgradeMarker({ marker, installed: undefined })).toEqual({
      kind: 'version-unreadable',
    });
    expect(reconcileUpgradeMarker({ marker: undefined, installed: '2.5.2' })).toEqual({
      kind: 'none',
    });
  });

  it('缺起点（from 缺失）时不得判成已回滚', () => {
    const noFrom = { ...marker, from: undefined };
    expect(reconcileUpgradeMarker({ marker: noFrom, installed: '2.5.0' })).toEqual({
      kind: 'unknown-version',
      installed: '2.5.0',
    });
  });
});
