/**
 * downloadStore 单测 —— 下载真源的纯逻辑面：重名不覆盖、状态机与未读口径、
 * 计数投影、环形回收只吃终态、投影剔除落盘路径（隐私红线）。
 */
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DOWNLOAD_KEEP, WebDownloadStore, isTerminal, uniqueTargetPath } from './downloadStore';

const DIR = join('C:', 'Users', 'me', 'Downloads', 'CyberSlots');
const SID = 's-1';

function seed(store: WebDownloadStore, name = 'a.zip', sessionId = SID): string {
  return store.add({
    sessionId,
    filename: name,
    host: 'example.com',
    url: `https://example.com/${name}`,
    savePath: join(DIR, name),
    totalBytes: 100,
    wcId: 7,
    startedAt: 1000,
  }).id;
}

describe('uniqueTargetPath', () => {
  it('无同名文件：原样落盘', () => {
    expect(uniqueTargetPath(DIR, 'a.zip', () => false)).toBe(join(DIR, 'a.zip'));
  });

  it('同名存在：追加 base36 时间戳且保留扩展名', () => {
    const p = uniqueTargetPath(DIR, 'a.zip', (x) => x === join(DIR, 'a.zip'), 1699999999999);
    expect(p).toBe(join(DIR, `a-${(1699999999999).toString(36)}.zip`));
  });

  it('无扩展名 / 点开头文件：整名加时间戳（不当成扩展名切）', () => {
    const stamp = 1234567;
    expect(uniqueTargetPath(DIR, 'archive', () => true, stamp)).toBe(join(DIR, `archive-${stamp.toString(36)}`));
    expect(uniqueTargetPath(DIR, '.gitignore', () => true, stamp)).toBe(join(DIR, `.gitignore-${stamp.toString(36)}`));
  });
});

describe('记录与状态机', () => {
  it('新记录 progressing、未读为假、总长未知归 0', () => {
    const store = new WebDownloadStore();
    const id = store.add({
      sessionId: SID, filename: 'a.zip', host: 'h', url: 'u', savePath: 'p', totalBytes: -1, wcId: 0, startedAt: 5,
    }).id;
    const rec = store.get(id);
    expect(rec?.state).toBe('progressing');
    expect(rec?.unread).toBe(false);
    expect(rec?.totalBytes).toBe(0);
    expect(isTerminal(rec!.state)).toBe(false);
  });

  it('完成 / 中断置未读，用户主动取消不置', () => {
    const store = new WebDownloadStore();
    const done = seed(store, 'a.zip');
    const failed = seed(store, 'b.zip');
    const cancelled = seed(store, 'c.zip');
    store.finish(done, 'completed', 2000);
    store.finish(failed, 'interrupted', 2000);
    store.finish(cancelled, 'cancelled', 2000);
    expect(store.get(done)?.unread).toBe(true);
    expect(store.get(failed)?.unread).toBe(true);
    expect(store.get(cancelled)?.unread).toBe(false);
    expect(store.get(cancelled)?.endedAt).toBe(2000);
  });

  it('list 新的在前', () => {
    const store = new WebDownloadStore();
    const a = seed(store, 'a.zip');
    const b = seed(store, 'b.zip');
    expect(store.list(SID).map((r) => r.id)).toEqual([b, a]);
  });

  it('计数：在途 / 未读 / 未读失败', () => {
    const store = new WebDownloadStore();
    const active = seed(store, 'a.zip');
    const done = seed(store, 'b.zip');
    const failed = seed(store, 'c.zip');
    store.finish(done, 'completed', 1);
    store.finish(failed, 'interrupted', 1);
    expect(store.counts(SID)).toEqual({ active: 1, unread: 2, failed: 1 });
    store.finish(active, 'cancelled', 1); // 用户自己点的取消：不计未读
    expect(store.counts(SID)).toEqual({ active: 0, unread: 2, failed: 1 });
  });

  it('markRead 清未读并只在有改动时返回 true', () => {
    const store = new WebDownloadStore();
    const id = seed(store);
    store.finish(id, 'completed', 1);
    expect(store.markRead(SID)).toBe(true);
    expect(store.counts(SID).unread).toBe(0);
    expect(store.markRead(SID)).toBe(false);
  });

  it('未读按会话隔离（别家会话的徽标不受影响）', () => {
    const store = new WebDownloadStore();
    const mine = seed(store, 'a.zip', 's-1');
    seed(store, 'b.zip', 's-2');
    store.finish(mine, 'completed', 1);
    store.markRead('s-2');
    expect(store.counts('s-1').unread).toBe(1);
  });
});

describe('移除与清空', () => {
  it('在途记录不可移除（必须先取消），终态可移除', () => {
    const store = new WebDownloadStore();
    const id = seed(store);
    expect(store.remove(id)).toBe(false);
    store.finish(id, 'completed', 1);
    expect(store.remove(id)).toBe(true);
    expect(store.get(id)).toBeUndefined();
  });

  it('clearTerminal 只清本会话终态并返回 id', () => {
    const store = new WebDownloadStore();
    const active = seed(store, 'a.zip');
    const done = seed(store, 'b.zip');
    const other = seed(store, 'c.zip', 's-2');
    store.finish(done, 'completed', 1);
    store.finish(other, 'completed', 1);
    expect(store.clearTerminal(SID)).toEqual([done]);
    expect(store.list(SID).map((r) => r.id)).toEqual([active]);
    expect(store.get(other)).toBeDefined();
  });
});

describe('环形回收', () => {
  it('超封顶丢最旧的终态条目，在途一律保留', () => {
    const store = new WebDownloadStore();
    const ids: string[] = [];
    for (let i = 0; i < DOWNLOAD_KEEP; i++) ids.push(seed(store, `f${i}.zip`));
    // 全部终态，只留最后一条在途（回收不得吃掉它）
    for (const id of ids.slice(0, DOWNLOAD_KEEP - 1)) store.finish(id, 'completed', 1);
    const active = ids[DOWNLOAD_KEEP - 1]!;
    seed(store, 'new.zip'); // 触发超限
    expect(store.get(active)).toBeDefined();
    expect(store.get(ids[0]!)).toBeUndefined();
    expect(store.list(SID).length).toBe(DOWNLOAD_KEEP);
  });
});

describe('投影（隐私红线）', () => {
  it('toView 不含落盘路径与发起方 webContents', () => {
    const store = new WebDownloadStore();
    const id = seed(store);
    const view = store.toView(store.get(id)!);
    expect(Object.keys(view)).not.toContain('savePath');
    expect(Object.keys(view)).not.toContain('wcId');
    expect(view).toMatchObject({ id, filename: 'a.zip', host: 'example.com', state: 'progressing' });
  });
});
