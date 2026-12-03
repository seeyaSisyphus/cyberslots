/**
 * webTabRestoreStore 单测 —— 校验过滤边界、脱敏规则、原子写与损坏留证、跨重启对账裁剪。
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-tab-restore-unused') },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { WebGroup, WebTab } from './webBrowserTypes';
import {
  WebTabRestoreStore,
  buildRestoredGroup,
  extractPersistableGroup,
  sanitizeRestorableUrl,
} from './webTabRestoreStore';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-web-restore-'));
  dirs.push(dir);
  return dir;
}

function makeTab(over: Partial<WebTab> & { id: string }): WebTab {
  return {
    owner: 'user',
    sessionId: 's1',
    view: null,
    frozen: false,
    keepAlive: true,
    zeroMounted: false,
    status: 'ready',
    url: 'https://example.com/',
    title: 'Example',
    ownership: 'external',
    annotating: false,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set(),
    agentInputUntil: 0,
    consoleErrors: [],
    netErrors: [],
    consoleLog: [],
    consoleSeq: 0,
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netNavPending: false,
    blankNavIndexes: [],
    debugWatch: false,
    debugPreserve: false,
    debugPending: { console: [], network: [] },
    debugFlushTimer: null,
    captureReady: false,
    frameReady: false,
    layerReady: false,
    initPromise: null,
    captureEpoch: 0,
    captureWarmup: null,
    navSeq: 0,
    dead: false,
    devtoolsOpen: false,
    lastActiveAt: 0,
    dbg: null,
    debuggerDeferred: false,
    mainFrameId: null,
    isoContextId: null,
    layerContexts: new Map(),
    ...over,
  };
}

function makeGroup(sessionId: string, root: string, tabs: WebTab[], activeTabId: string): WebGroup {
  return {
    sessionId,
    root,
    partition: 'persist:browser-test',
    epoch: 1,
    tabs,
    activeTabId,
    tabSeq: tabs.length,
    dockRect: null,
    dockCssRect: null,
    visible: false,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    debugWatchWanted: false,
    popped: false,
    popup: null,
    popupOverlayOpen: false,
    popupGuests: new Set(),
    permDecisions: new Map(),
    annotations: [],
  };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('sanitizeRestorableUrl', () => {
  it('拒绝空白、about:blank、危险协议与受阻本地文件类型', () => {
    expect(sanitizeRestorableUrl('')).toBeNull();
    expect(sanitizeRestorableUrl('   ')).toBeNull();
    expect(sanitizeRestorableUrl('about:blank')).toBeNull();
    expect(sanitizeRestorableUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeRestorableUrl('data:text/html,<h1>x</h1>')).toBeNull();
    expect(sanitizeRestorableUrl('file:///D:/work/README.md')).toBeNull();
    expect(sanitizeRestorableUrl('file:///D:/work/report.pdf')).toBeNull();
  });

  it('保留 http(s) query/hash 与可渲染本地文件，并剥离 URL 内嵌 userinfo', () => {
    expect(sanitizeRestorableUrl('https://user:secret@localhost:5173/app?tab=logs#detail')).toBe(
      'https://localhost:5173/app?tab=logs#detail',
    );
    expect(sanitizeRestorableUrl('http://127.0.0.1:3000/#/home')).toBe('http://127.0.0.1:3000/#/home');
    expect(sanitizeRestorableUrl('file:///D:/work/index.html?v=1#top')).toBe('file:///D:/work/index.html?v=1#top');
  });
});

describe('extractPersistableGroup', () => {
  it('过滤 agent / 隔离分区 / 空白页，并准确重映射 activeIndex', () => {
    const g = makeGroup(
      's1',
      'D:/app',
      [
        makeTab({ id: 't1', url: '', title: 'New Tab' }),
        makeTab({ id: 't2', owner: 'agent', url: 'https://agent.local/', title: 'Agent' }),
        makeTab({ id: 't3', url: 'https://a.example/1?q=1', title: 'Page 1' }),
        makeTab({ id: 't4', partitionOverride: 'iso-agent-s1', url: 'https://iso.example/', title: 'Iso' }),
        makeTab({ id: 't5', url: 'https://b.example/2#sec', title: 'Page 2' }),
      ],
      't5',
    );
    g.viewportPreset = '1440';

    const snap = extractPersistableGroup(g);
    expect(snap).not.toBeNull();
    expect(snap?.tabs).toEqual([
      { url: 'https://a.example/1?q=1', title: 'Page 1' },
      { url: 'https://b.example/2#sec', title: 'Page 2' },
    ]);
    expect(snap?.activeIndex).toBe(1);
    expect(snap?.viewportPreset).toBe('1440');
  });

  it('全部为空白页或 agent 页签时返回 null', () => {
    const g = makeGroup(
      's1',
      'D:/app',
      [
        makeTab({ id: 't1', url: 'about:blank' }),
        makeTab({ id: 't2', owner: 'agent', url: 'https://agent.local/' }),
      ],
      't1',
    );
    expect(extractPersistableGroup(g)).toBeNull();
  });
});

describe('WebTabRestoreStore', () => {
  it('flush 原子落盘并在新实例启动对账时按存活会话恢复为全冻结态', () => {
    const dir = makeDir();
    const s1 = makeGroup(
      's1',
      'D:/proj-a',
      [
        makeTab({ id: 't1', url: 'https://a.example/one?a=1', title: 'One' }),
        makeTab({ id: 't2', url: 'https://b.example/two#hash', title: 'Two' }),
      ],
      't2',
    );
    const sArchived = makeGroup('s-arch', 'D:/proj-b', [makeTab({ id: 't1', url: 'https://c.example/', title: 'C' })], 't1');
    const sDeleted = makeGroup('s-del', 'D:/proj-c', [makeTab({ id: 't1', url: 'https://d.example/', title: 'D' })], 't1');

    const writer = new WebTabRestoreStore(dir);
    writer.flush([s1, sArchived, sDeleted], true);
    expect(existsSync(join(dir, 'web-tabs.json'))).toBe(true);

    const reader = new WebTabRestoreStore(dir);
    const list = reader.pendingForSync(
      [
        { id: 's1', root: 'D:/proj-a', archived: false },
        { id: 's-arch', root: 'D:/proj-b', archived: true },
      ],
      true,
      8,
      new Set(),
    );

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      sessionId: 's1',
      root: 'D:/proj-a',
      activeIndex: 1,
      tabs: [
        { url: 'https://a.example/one?a=1', title: 'One' },
        { url: 'https://b.example/two#hash', title: 'Two' },
      ],
    });

    const restored = buildRestoredGroup({
      saved: list[0]!,
      partition: 'persist:browser-test',
      epoch: 1,
      defaultViewport: 'adaptive',
      ownershipRules: [],
    })!;
    expect(restored.tabs.every((t) => t.frozen && !t.keepAlive && t.view === null)).toBe(true);
    expect(restored.activeTabId).toBe(restored.tabs[1]!.id);

    // 二次对账同一会话不再重复恢复
    expect(
      reader.pendingForSync([{ id: 's1', root: 'D:/proj-a', archived: false }], true, 8, new Set()),
    ).toEqual([]);
  });

  it('损坏的 web-tabs.json 留证 .corrupt 副本并安全空起步', () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'web-tabs.json'), '{bad json', 'utf8');

    const store = new WebTabRestoreStore(dir);
    const list = store.pendingForSync([{ id: 's1', root: 'D:/a', archived: false }], true, 8, new Set());
    expect(list).toEqual([]);
    const files = readdirSync(dir);
    expect(files.some((f) => f.startsWith('web-tabs.json.corrupt-'))).toBe(true);
  });

  it('关闭恢复开关（enabled=false）时清空已落盘页签且不恢复', () => {
    const dir = makeDir();
    const g = makeGroup('s1', 'D:/a', [makeTab({ id: 't1', url: 'https://a.example/', title: 'A' })], 't1');
    const store = new WebTabRestoreStore(dir);
    store.flush([g], true);

    const store2 = new WebTabRestoreStore(dir);
    expect(store2.pendingForSync([{ id: 's1', root: 'D:/a', archived: false }], false, 8, new Set())).toEqual([]);
    const saved = JSON.parse(readFileSync(join(dir, 'web-tabs.json'), 'utf8')) as { groups: Record<string, unknown> };
    expect(saved.groups).toEqual({});
  });

  it('removeGroup 移出后新实例不再恢复该会话', () => {
    const dir = makeDir();
    const g = makeGroup('s1', 'D:/a', [makeTab({ id: 't1', url: 'https://a.example/', title: 'A' })], 't1');
    const store = new WebTabRestoreStore(dir);
    store.flush([g], true);
    store.removeGroup('s1');
    store.flush([], true);

    const store2 = new WebTabRestoreStore(dir);
    expect(store2.pendingForSync([{ id: 's1', root: 'D:/a', archived: false }], true, 8, new Set())).toEqual([]);
  });

  it('restore 时按 tabLimit 截断页签并钳制 activeIndex', () => {
    const dir = makeDir();
    const g = makeGroup(
      's1',
      'D:/a',
      [
        makeTab({ id: 't1', url: 'https://1.example/', title: '1' }),
        makeTab({ id: 't2', url: 'https://2.example/', title: '2' }),
        makeTab({ id: 't3', url: 'https://3.example/', title: '3' }),
      ],
      't3',
    );
    new WebTabRestoreStore(dir).flush([g], true);

    const list = new WebTabRestoreStore(dir).pendingForSync(
      [{ id: 's1', root: 'D:/a', archived: false }],
      true,
      2,
      new Set(),
    );
    expect(list[0]?.tabs).toHaveLength(2);
    expect(list[0]?.activeIndex).toBe(1);
  });

  it('支持超过 20 个页签（上限随 WEB_TAB_LIMIT_MAX=50 放宽）', () => {
    const dir = makeDir();
    const tabs = Array.from({ length: 30 }, (_, i) =>
      makeTab({ id: `t${i + 1}`, url: `https://example.com/${i + 1}`, title: `T${i + 1}` }),
    );
    const g = makeGroup('s1', 'D:/a', tabs, 't30');
    new WebTabRestoreStore(dir).flush([g], true);

    const list = new WebTabRestoreStore(dir).pendingForSync(
      [{ id: 's1', root: 'D:/a', archived: false }],
      true,
      30,
      new Set(),
    );
    expect(list[0]?.tabs).toHaveLength(30);
    expect(list[0]?.activeIndex).toBe(29);
  });
});
