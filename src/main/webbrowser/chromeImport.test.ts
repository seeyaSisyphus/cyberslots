/**
 * chromeImport / chromeHistoryStore / bookmarks 单测：
 * - Chrome History SQLite 解析（sql.js 真实 asm 构建）：http(s) 过滤、hidden 忽略、
 *   按 last_visit_time 降序、query/hash 剥离、去重、Chrome 时间戳换算；
 * - Chrome Bookmarks JSON 遍历（bookmark_bar/other/synced、嵌套文件夹）；
 * - 历史建议持久化合并/删除；
 * - 书签新增/去重/Chrome 导入/删除。
 * electron 与 logger mock，每个用例独立 userData。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs from 'sql.js/dist/sql-asm.js';

import { setMainLang } from '../i18n';

let dataDir = '';

vi.mock('electron', () => ({
  app: { getPath: () => dataDir },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../util/chromeProfiles', () => ({ browserProfileRoots: vi.fn() }));

import { addBookmark, importChromeBookmarks, listBookmarks, removeBookmark, resetBookmarksCache } from './bookmarks';
import { listChromeHistory, mergeChromeHistory, removeChromeHistory, resetChromeHistoryCache } from './chromeHistoryStore';
import { chromeProfileNames, importChromeData, listChromeProfiles, parseChromeBookmarks, parseChromeHistoryWith, stripForSuggestions } from './chromeImport';
import { browserProfileRoots } from '../util/chromeProfiles';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cyberslots-chrome-import-test-'));
  resetChromeHistoryCache();
  resetBookmarksCache();
});

/** 2026-08-15T00:00:00Z → Chrome History microsecond epoch。 */
const NOW_MS = Date.UTC(2026, 7, 15, 0, 0, 0);
const chromeMicros = (ms: number): number => (ms + 11644473600000) * 1000;

type TestSql = Parameters<typeof parseChromeHistoryWith>[0];
function historyDb(SQL: TestSql, rows: Array<{ url: string; title: string; visits: number; lastMs: number; hidden?: number }>): Uint8Array {
  const db = new SQL.Database() as unknown as {
    run(sql: string, params?: unknown[]): void;
    export(): Uint8Array;
    close(): void;
  };
  db.run('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)');
  for (const r of rows) db.run('INSERT INTO urls(url,title,visit_count,last_visit_time,hidden) VALUES (?,?,?,?,?)', [
    r.url, r.title, r.visits, chromeMicros(r.lastMs), r.hidden ?? 0,
  ]);
  const out = new Uint8Array(db.export());
  db.close();
  return out;
}

describe('chromeImport profile 身份', () => {
  it('Chrome Stable/Beta/Canary 同名 Default 不再共用导入 ID，稳定版保留旧 ID', () => {
    const specs = [
      { label: 'Chrome', kind: 'chrome', profileDir: join(dataDir, 'chrome'), exe: '' },
      { label: 'Chrome Beta', kind: 'chrome', profileDir: join(dataDir, 'beta'), exe: '' },
      { label: 'Chrome Canary', kind: 'chrome', profileDir: join(dataDir, 'canary'), exe: '' },
    ];
    for (const spec of specs) mkdirSync(join(spec.profileDir, 'Default'), { recursive: true });
    for (const spec of specs) writeFileSync(join(spec.profileDir, 'Default', 'Bookmarks'), '{"roots":{}}', 'utf8');
    vi.mocked(browserProfileRoots).mockReturnValue(specs as never);
    const profiles = listChromeProfiles();
    expect(profiles.map((p) => p.id)).toEqual([
      'chrome-Default',
      'chrome-chrome-beta-Default',
      'chrome-chrome-canary-Default',
    ]);
    expect(new Set(profiles.map((p) => p.id)).size).toBe(3);
  });
});

describe('chromeImport 解析', () => {
  it('stripForSuggestions：只留 http(s) 且剥离 query/hash', () => {
    expect(stripForSuggestions('https://a.example/x/y?a=1#z')).toBe('https://a.example/x/y');
    expect(stripForSuggestions('http://a.example/')).toBe('http://a.example/');
    expect(stripForSuggestions('chrome://settings')).toBeNull();
    expect(stripForSuggestions('file:///etc/passwd')).toBeNull();
  });

  it('parseChromeHistoryWith：过滤 hidden/非 http、时间换算与降序、同 path 去重', async () => {
    const SQL = (await initSqlJs()) as unknown as TestSql;
    const rows = historyDb(SQL, [
      { url: 'https://a.example/old?token=1#frag', title: 'A old', visits: 1, lastMs: NOW_MS - 2000 },
      { url: 'https://a.example/old?token=2', title: 'A newer', visits: 3, lastMs: NOW_MS - 1000 },
      { url: 'https://b.example/page', title: 'B', visits: 7, lastMs: NOW_MS },
      { url: 'chrome://settings/', title: 'Settings', visits: 99, lastMs: NOW_MS + 5000 },
      { url: 'https://hidden.example/', title: 'Hidden', visits: 9, lastMs: NOW_MS + 4000, hidden: 1 },
    ]);
    const entries = parseChromeHistoryWith(SQL, rows);
    expect(entries.map((e) => e.url)).toEqual(['https://b.example/page', 'https://a.example/old']);
    expect(entries[0]).toMatchObject({ title: 'B', visitCount: 7, lastVisitTime: NOW_MS });
    expect(entries[1]?.visitCount).toBe(3); // 同 path 保留较新/较大 visitCount 的那条
  });

  it('parseChromeBookmarks：遍历书签栏/其他书签/已同步，只收 http(s)，保留文件夹路径', () => {
    const raw = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder', name: '书签栏',
          children: [
            { type: 'url', name: 'Dev', url: 'https://dev.example.com/' },
            { type: 'folder', name: 'Docs', children: [{ type: 'url', name: 'Doc', url: 'https://docs.example.com/a?x=1' }] },
            { type: 'url', name: 'Bad', url: 'chrome://settings' },
          ],
        },
        other: { type: 'folder', name: '其他书签', children: [{ type: 'url', name: 'Other', url: 'https://other.example.com/' }] },
        synced: { type: 'folder', name: '移动设备书签', children: [] },
      },
    });
    const items = parseChromeBookmarks(raw);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ url: 'https://dev.example.com/', title: 'Dev', folder: 'bookmark_bar/书签栏' });
    expect(items[1]?.folder).toBe('bookmark_bar/书签栏/Docs');
    expect(items.map((i) => i.url)).toContain('https://other.example.com/');
  });

  it('chromeProfileNames：读 Local State 的 profile.info_cache，缺失时回退目录名', () => {
    const root = join(dataDir, 'profiles');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Person 1' }, 'Profile 1': { name: 'Work' } } } }));
    expect(chromeProfileNames(root)).toEqual(new Map([['Default', 'Person 1'], ['Profile 1', 'Work']]));
  });
});

describe('chromeHistoryStore / bookmarks store', () => {
  it('历史建议合并/去重/上限外排序，删除单条', () => {
    const added = mergeChromeHistory([
      { url: 'https://a.example/path', title: 'A', visitCount: 2, lastVisitTime: 2 },
      { url: 'https://b.example/path', title: 'B', visitCount: 5, lastVisitTime: 3 },
      { url: 'https://a.example/path', title: 'A2', visitCount: 4, lastVisitTime: 1 },
    ]);
    expect(added).toBe(2);
    const list = listChromeHistory();
    expect(list.map((e) => e.url)).toEqual(['https://b.example/path', 'https://a.example/path']);
    expect(list[1]).toMatchObject({ title: 'A2', visitCount: 4, lastVisitTime: 2 });
    expect(removeChromeHistory('https://a.example/path')).toHaveLength(1);
    const file = join(dataDir, 'web-chrome-history.json');
    expect(existsSync(file)).toBe(true);
  });

  it('书签：新增去重刷新标题、Chrome 导入不改用户来源、删除', () => {
    expect(addBookmark('https://a.example/x?a=1', 'A')).toHaveLength(1);
    // 同 URL 再星标 = 刷新标题，不产生第二条
    const afterTitle = addBookmark('https://a.example/x?a=1', 'A2');
    expect(afterTitle).toHaveLength(1);
    expect(afterTitle[0]?.title).toBe('A2');

    // Chrome 导入同 URL 不覆盖用户书签；新 URL 标 chrome 来源与 folder
    expect(importChromeBookmarks([
      { url: 'https://a.example/x?a=1', title: 'Imported A', folder: 'bookmark_bar' },
      { url: 'https://b.example/', title: 'B', folder: 'other/Dev' },
    ])).toBe(1);
    const list = listBookmarks();
    expect(list).toHaveLength(2);
    const a = list.find((b) => b.url === 'https://a.example/x?a=1')!;
    expect(a.source).toBe('user');
    const b = list.find((x) => x.url === 'https://b.example/')!;
    expect(b).toMatchObject({ source: 'chrome', folder: 'other/Dev' });

    expect(removeBookmark(b.id)).toHaveLength(1);
    expect(readFileSync(join(dataDir, 'web-bookmarks.json'), 'utf8')).toContain('https://a.example/x?a=1');
  });

  describe('importChromeData (English localization)', () => {
    afterEach(() => {
      setMainLang('zh');
    });

    it('mainLang=en 时 profile 缺失、缺文件与无合法书签均返回英文错误', async () => {
      setMainLang('en');
      const mockedRoots = vi.mocked(browserProfileRoots);
      mockedRoots.mockReturnValue([]);

      const missing = await importChromeData({ profileId: 'nonexistent', kinds: ['history'] });
      expect(missing.ok).toBe(false);
      expect(missing.errors).toEqual(['Selected Chrome/Edge profile not found (may have been deleted)']);

      const root = join(dataDir, 'chrome-root');
      const def = join(root, 'Default');
      mkdirSync(def, { recursive: true });
      writeFileSync(join(def, 'Bookmarks'), JSON.stringify({ roots: {} }));
      mockedRoots.mockReturnValue([{ kind: 'chrome', label: 'Chrome', profileDir: root } as never]);

      const partial = await importChromeData({ profileId: 'chrome-Default', kinds: ['history', 'bookmarks'] });
      expect(partial.ok).toBe(false);
      expect(partial.errors).toEqual([
        'History: This profile has no History file',
        'Bookmarks: No importable http(s) bookmarks found',
      ]);
    });
  });
});
