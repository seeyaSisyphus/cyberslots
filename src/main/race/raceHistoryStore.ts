/** 赛马冻结历史快照的专用原子存储；races.json 只保存 raceId 引用。 */
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isRaceContextSnapshot, type RaceContextSnapshot } from '@shared/raceContext';
import { reportPersistError, writeFileAtomicSync } from '../util/atomicFile';
import { log } from '../log/logger';

export class RaceHistoryStore {
  constructor(private readonly directory: string) {}

  save(snapshot: RaceContextSnapshot): void {
    mkdirSync(this.directory, { recursive: true });
    const file = this.path(snapshot.raceId);
    try {
      // 快照可能含完整工具输出：不做 pretty-print 放大体积，失败按持久化一等错误上报。
      writeFileAtomicSync(file, JSON.stringify(snapshot));
    } catch (err) {
      reportPersistError('race', file, err);
      throw err;
    }
  }

  load(raceId: string): RaceContextSnapshot | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(this.path(raceId), 'utf8'));
      if (isRaceContextSnapshot(value) && value.raceId === raceId) return value;
      log.warn('race', 'invalid race context snapshot ignored', { raceId });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') log.warn('race', 'race context snapshot unreadable', { raceId }, err instanceof Error ? err : undefined);
    }
    return undefined;
  }

  delete(raceId: string): void {
    rmSync(this.path(raceId), { force: true });
  }

  /** 启动对账：只保留仍在保留集中的快照；逐文件容错并返回实际删除的 raceId。 */
  retain(activeRaceIds: ReadonlySet<string>): string[] {
    const removed: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('race', 'race context cleanup failed', undefined, err instanceof Error ? err : undefined);
      return removed;
    }
    for (const name of names) {
      const raceId = name.endsWith('.json') ? name.slice(0, -5) : undefined;
      const staleTmp = name.includes('.json.tmp-');
      if ((!raceId || activeRaceIds.has(raceId)) && !staleTmp) continue;
      try {
        if (raceId) this.delete(raceId);
        else rmSync(join(this.directory, name), { force: true });
        if (raceId) removed.push(raceId);
      } catch (err) {
        // 单个异常文件/同名目录不阻断其余孤儿清理。
        log.warn('race', 'race context snapshot cleanup skipped', { file: name }, err instanceof Error ? err : undefined);
      }
    }
    return removed;
  }

  private path(raceId: string): string {
    if (!/^[\w-]+$/.test(raceId)) throw new Error('invalid race context id');
    return join(this.directory, `${raceId}.json`);
  }
}
