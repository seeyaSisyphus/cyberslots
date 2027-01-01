import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebDownloadState } from '@shared/webBrowser';
import { WebAgentDownloadReader } from './downloadAgent';
import { WebDownloadStore, type DownloadRecord } from './downloadStore';
import { WebDownloadHost } from './webDownloadHost';
import type { WebGroup, WebTab } from './webBrowserTypes';

const electronTest = vi.hoisted(() => ({ downloadsPath: '' }));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => electronTest.downloadsPath) },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  },
}));

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let workspace = '';
let downloadsPath = '';
let downloadRoot = '';

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'cs-agent-download-'));
  downloadsPath = join(workspace, 'Downloads');
  downloadRoot = join(downloadsPath, 'CyberSlots');
  electronTest.downloadsPath = downloadsPath;
  await mkdir(downloadRoot, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
});

function readerFor(store: WebDownloadStore): WebAgentDownloadReader {
  return new WebAgentDownloadReader({
    store,
    downloadDir: () => downloadRoot,
    resolveGroupSessionId: (sessionId) => sessionId.startsWith('child-') ? 'host' : sessionId,
  });
}

function seed(
  store: WebDownloadStore,
  opts: {
    name: string;
    savePath: string;
    receivedBytes: number;
    groupSessionId?: string;
    agentOwnerSessionId?: string;
    state?: WebDownloadState;
    url?: string;
  },
): DownloadRecord {
  const rec = store.add({
    sessionId: opts.groupSessionId ?? 'host',
    filename: opts.name,
    host: 'example.com',
    url: opts.url ?? `https://example.com/${opts.name}`,
    savePath: opts.savePath,
    totalBytes: opts.receivedBytes,
    wcId: 42,
    startedAt: 1000,
    ...(opts.agentOwnerSessionId ? { agentOwnerSessionId: opts.agentOwnerSessionId } : {}),
  });
  store.patch(rec.id, { receivedBytes: opts.receivedBytes });
  const state = opts.state ?? 'completed';
  if (state === 'completed' || state === 'cancelled' || state === 'interrupted') {
    store.finish(rec.id, state, 2000);
  } else if (state === 'paused') {
    store.patch(rec.id, { state });
  }
  return store.get(rec.id)!;
}

class FakeDownloadItem extends EventEmitter {
  savePath = '';
  receivedBytes = 0;

  constructor(private readonly filename: string, private readonly url: string) {
    super();
  }

  getFilename(): string { return this.filename; }
  getURL(): string { return this.url; }
  getTotalBytes(): number { return this.receivedBytes; }
  getReceivedBytes(): number { return this.receivedBytes; }
  setSavePath(path: string): void { this.savePath = path; }
  getState(): string { return 'progressing'; }
  isPaused(): boolean { return false; }
  canResume(): boolean { return false; }
}

function downloadHostFixture(): {
  host: WebDownloadHost;
  item: FakeDownloadItem;
  wc: Electron.WebContents;
} {
  const wc = { id: 42, isDestroyed: () => false } as Electron.WebContents;
  const tab = {
    id: 'tab-child-a',
    owner: 'agent',
    sessionId: 'child-a',
    recording: false,
    recordPaused: false,
    recordSignals: [],
    view: { webContents: wc },
  } as unknown as WebTab;
  const group = {
    sessionId: 'host',
    epoch: 7,
    tabs: [tab],
    popupGuests: new Set(),
    popup: null,
  } as unknown as WebGroup;
  const host = new WebDownloadHost({
    groups: new Map([['host', group]]),
    activeTab: () => tab,
    send: () => undefined,
    pushState: () => undefined,
    findTabByWc: (id) => id === wc.id ? { g: group, tab } : null,
    resolveGroupSessionId: (sessionId) => sessionId.startsWith('child-') ? 'host' : sessionId,
  });
  return {
    host,
    item: new FakeDownloadItem(
      'report.txt',
      'https://alice:pw@example.com/report.txt?token=supersecret&ok=1#private',
    ),
    wc,
  };
}

describe('WebDownloadHost Agent 归属接线', () => {
  it('派生 agent 页签完成后可投影并流式校验，UI 快照口径不变', async () => {
    const { host, item, wc } = downloadHostFixture();
    host.trackDownload(item as unknown as Electron.DownloadItem, wc);
    const payload = Buffer.from('downloaded payload\n');
    await writeFile(item.savePath, payload);
    item.receivedBytes = payload.length;
    item.emit('updated');
    item.emit('done', {}, 'completed');

    const snapshot = await host.agentDownloadSnapshot('child-a');
    expect(snapshot).toHaveLength(1);
    const projected = snapshot[0]!;
    expect(projected).toMatchObject({
      name: 'report.txt',
      state: 'completed',
      receivedBytes: payload.length,
      totalBytes: payload.length,
      landed: true,
      sizeBytes: payload.length,
      sizeMatch: true,
      host: 'example.com',
    });
    expect(projected.redactedUrl).toContain('token=***');
    expect(projected.redactedUrl).toContain('ok=1');
    expect(projected.redactedUrl).not.toContain('supersecret');
    expect(projected.redactedUrl).not.toContain('alice');
    expect(projected.redactedUrl).not.toContain('private');
    for (const key of ['savePath', 'wcId', 'agentOwnerSessionId', 'originTabKey']) {
      expect(projected).not.toHaveProperty(key);
    }

    // originTabKey 页身份精准过滤：匹配放行，失配 fail-closed 返回空/not-found
    await expect(host.agentDownloadSnapshot('child-a', '7:tab-child-a')).resolves.toHaveLength(1);
    await expect(host.agentDownloadSnapshot('child-a', '7:tab-other')).resolves.toEqual([]);
    await expect(host.agentDownloadVerify('child-a', projected.id, '7:tab-child-a')).resolves.toMatchObject({
      ok: true,
      id: projected.id,
      sizeMatch: true,
    });
    await expect(host.agentDownloadVerify('child-a', projected.id, '7:tab-other')).resolves.toEqual({
      ok: false,
      id: projected.id,
      reason: 'not-found',
    });

    await expect(host.agentDownloadVerify('child-a', projected.id)).resolves.toEqual({
      ok: true,
      id: projected.id,
      sizeBytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      sizeMatch: true,
    });
    await expect(host.agentDownloadSnapshot('child-b')).resolves.toEqual([]);
    await expect(host.agentDownloadSnapshot('host')).resolves.toEqual([]);

    // 契约 197 的既有 UI 投影仍按宿主组列记录，字段形态也未混入 Agent 内部归属。
    const ui = host.downloadSnapshot('host');
    expect(ui).toHaveLength(1);
    expect(ui[0]).toMatchObject({ id: projected.id, filename: 'report.txt', state: 'completed' });
    expect(ui[0]).not.toHaveProperty('agentOwnerSessionId');
    host.clearAll();
  });
});

describe('WebAgentDownloadReader 落盘校验', () => {
  it('完成文件被替换且大小不符时返回实际大小与 hash，并标 sizeMatch=false', async () => {
    const store = new WebDownloadStore();
    const file = join(downloadRoot, 'replace.bin');
    await writeFile(file, 'old');
    const rec = seed(store, {
      name: 'replace.bin', savePath: file, receivedBytes: 3, agentOwnerSessionId: 'child-a',
    });
    const replacement = Buffer.from('replacement-with-new-length');
    await writeFile(file, replacement);
    const reader = readerFor(store);

    await expect(reader.snapshot('child-a')).resolves.toMatchObject([{
      id: rec.id, landed: true, sizeBytes: replacement.length, sizeMatch: false,
    }]);
    await expect(reader.verify('child-a', rec.id)).resolves.toEqual({
      ok: true,
      id: rec.id,
      sizeBytes: replacement.length,
      sha256: createHash('sha256').update(replacement).digest('hex'),
      sizeMatch: false,
    });
  });

  it('拒绝根外路径与根内 symlink 逃逸，不返回外部文件大小或 hash', async () => {
    const store = new WebDownloadStore();
    const outside = join(workspace, 'outside.txt');
    await writeFile(outside, 'outside-secret');
    const direct = seed(store, {
      name: 'direct.txt', savePath: outside, receivedBytes: 14, agentOwnerSessionId: 'child-a',
    });
    const link = join(downloadRoot, 'escape.txt');
    await symlink(outside, link, 'file');
    const viaLink = seed(store, {
      name: 'escape.txt', savePath: link, receivedBytes: 14, agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);

    const snapshot = await reader.snapshot('child-a');
    expect(snapshot).toHaveLength(2);
    for (const item of snapshot) {
      expect(item.landed).toBe(false);
      expect(item).not.toHaveProperty('sizeBytes');
      expect(item).not.toHaveProperty('sizeMatch');
    }
    for (const id of [direct.id, viaLink.id]) {
      const result = await reader.verify('child-a', id);
      expect(result).toMatchObject({ ok: false, id, reason: 'outside-download-root' });
      expect(result).not.toHaveProperty('sha256');
    }
  });

  it('缺失文件与目录均明确拒绝；根内 symlink 即使不逃逸也不是普通文件', async () => {
    const store = new WebDownloadStore();
    const missing = seed(store, {
      name: 'missing.txt', savePath: join(downloadRoot, 'missing.txt'), receivedBytes: 0,
      agentOwnerSessionId: 'child-a',
    });
    const directory = seed(store, {
      name: 'folder', savePath: downloadRoot, receivedBytes: 0, agentOwnerSessionId: 'child-a',
    });
    const target = join(downloadRoot, 'target.txt');
    await writeFile(target, 'ok');
    const link = join(downloadRoot, 'inside-link.txt');
    await symlink(target, link, 'file');
    const insideLink = seed(store, {
      name: 'inside-link.txt', savePath: link, receivedBytes: 2, agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);

    await expect(reader.verify('child-a', missing.id)).resolves.toMatchObject({
      ok: false, reason: 'missing-file',
    });
    await expect(reader.verify('child-a', directory.id)).resolves.toMatchObject({
      ok: false, reason: 'not-regular-file',
    });
    await expect(reader.verify('child-a', insideLink.id)).resolves.toMatchObject({
      ok: false, reason: 'not-regular-file',
    });
  });

  it.each<WebDownloadState>(['progressing', 'paused', 'cancelled', 'interrupted'])(
    '%s 明确不可校验，不为部分文件造 hash',
    async (state) => {
      const store = new WebDownloadStore();
      const file = join(downloadRoot, `${state}.part`);
      await writeFile(file, 'partial');
      const rec = seed(store, {
        name: `${state}.part`, savePath: file, receivedBytes: 7,
        agentOwnerSessionId: 'child-a', state,
      });
      const reader = readerFor(store);

      await expect(reader.snapshot('child-a')).resolves.toMatchObject([{
        id: rec.id, state, landed: false,
      }]);
      const result = await reader.verify('child-a', rec.id);
      expect(result).toMatchObject({ ok: false, reason: 'not-completed', state });
      expect(result).not.toHaveProperty('sha256');
    },
  );
});

describe('WebAgentDownloadReader 会话隔离', () => {
  it('派生 xagent 只按 ownerSessionId 隔离，父会话与其他 owner 均不可见', async () => {
    const store = new WebDownloadStore();
    const mineFile = join(downloadRoot, 'mine.txt');
    const otherFile = join(downloadRoot, 'other.txt');
    const parentFile = join(downloadRoot, 'parent.txt');
    await Promise.all([writeFile(mineFile, 'mine'), writeFile(otherFile, 'other'), writeFile(parentFile, 'parent')]);
    const mine = seed(store, {
      name: 'mine.txt', savePath: mineFile, receivedBytes: 4, agentOwnerSessionId: 'child-a',
    });
    const other = seed(store, {
      name: 'other.txt', savePath: otherFile, receivedBytes: 5, agentOwnerSessionId: 'child-b',
    });
    seed(store, {
      name: 'parent.txt', savePath: parentFile, receivedBytes: 6, agentOwnerSessionId: 'host',
    });
    const reader = readerFor(store);

    await expect(reader.snapshot('child-a')).resolves.toMatchObject([{ id: mine.id }]);
    await expect(reader.snapshot('child-b')).resolves.toMatchObject([{ id: other.id }]);
    await expect(reader.verify('child-a', other.id)).resolves.toMatchObject({
      ok: false, reason: 'not-found',
    });
    const parentItems = await reader.snapshot('host');
    expect(parentItems.map((item) => item.id)).not.toContain(mine.id);
    expect(parentItems.map((item) => item.id)).not.toContain(other.id);
  });

  it('共享 user 页与其他宿主会话的下载不可见，跨会话 id 同形拒绝', async () => {
    const store = new WebDownloadStore();
    const user = seed(store, {
      name: 'user.txt', savePath: join(downloadRoot, 'user.txt'), receivedBytes: 0,
      groupSessionId: 'host', // 无 agentOwnerSessionId：user 页签绝不靠 sessionId 猜测归属。
    });
    const otherGroup = seed(store, {
      name: 'other-group.txt', savePath: join(downloadRoot, 'other-group.txt'), receivedBytes: 0,
      groupSessionId: 'other-host', agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);

    await expect(reader.snapshot('child-a')).resolves.toEqual([]);
    for (const id of [user.id, otherGroup.id, 'dl-unknown']) {
      const result = await reader.verify('child-a', id);
      expect(result).toMatchObject({ ok: false, id, reason: 'not-found' });
      expect(result).not.toHaveProperty('sha256');
    }
  });
});

describe('Step 3.3：WebAgentDownloadReader.read 有界脱敏文本读取与二进制拒读', () => {
  it('读取 <=8KB 文本并脱敏敏感凭据与 URL query，绝不回传绝对路径', async () => {
    const { host, item, wc } = downloadHostFixture();
    host.trackDownload(item as unknown as Electron.DownloadItem, wc);
    const body = 'hello\nAuthorization: Bearer sk-proj-ABCDEF1234567890SECRET\nlink=https://a.example/cb?token=MY_SECRET_TOKEN&ok=1\n';
    await writeFile(item.savePath, body, 'utf8');
    item.receivedBytes = Buffer.byteLength(body, 'utf8');
    item.emit('updated');
    item.emit('done', {}, 'completed');

    const [snap] = await host.agentDownloadSnapshot('child-a');
    const res = await host.agentDownloadRead('child-a', snap!.id, '7:tab-child-a');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.truncated).toBe(false);
      expect(res.name).toBe('report.txt');
      expect(res.content).toContain('hello');
      expect(res.content).not.toContain('sk-proj-ABCDEF1234567890SECRET');
      expect(res.content).not.toContain('MY_SECRET_TOKEN');
      expect(res.content).toContain('ok=1');
      expect(res.redactedUrl).not.toContain('supersecret');
      expect(JSON.stringify(res)).not.toContain(downloadRoot);
      expect(res).not.toHaveProperty('savePath');
      expect(res).not.toHaveProperty('originTabKey');
    }

    // originTabKey 不匹配与跨会话均 fail-closed 返回 not-found
    await expect(host.agentDownloadRead('child-a', snap!.id, '7:tab-other')).resolves.toEqual({
      ok: false,
      id: snap!.id,
      reason: 'not-found',
    });
    await expect(host.agentDownloadRead('child-b', snap!.id)).resolves.toEqual({
      ok: false,
      id: snap!.id,
      reason: 'not-found',
    });
    host.clearAll();
  });

  it('超过 8KB 的 UTF-8 多字节中文文本在 8KB 边界安全截断且不误判为二进制', async () => {
    const store = new WebDownloadStore();
    const file = join(downloadRoot, 'large-zh.txt');
    // 每个汉字 3 字节，3000 字 = 9000 字节 > 8192，且 8192 % 3 === 2 会腰斩边界多字节字符
    const bigText = '测'.repeat(3000);
    await writeFile(file, bigText, 'utf8');
    const rec = seed(store, {
      name: 'large-zh.txt',
      savePath: file,
      receivedBytes: Buffer.byteLength(bigText, 'utf8'),
      agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);
    const res = await reader.read('child-a', rec.id);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.truncated).toBe(true);
      expect(res.readBytes).toBeLessThanOrEqual(8192);
      expect(res.readBytes).toBeGreaterThan(8188);
      expect(res.content).not.toContain('\uFFFD');
    }
  });

  it('拒绝 PNG/PDF/ZIP/ELF/NUL/非法 UTF-8 二进制文件与 symlink/根外路径', async () => {
    const store = new WebDownloadStore();
    const samples: Array<[string, Buffer, string]> = [
      ['img.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]), 'png'],
      ['doc.pdf', Buffer.from('%PDF-1.7\n1 0 obj\n'), 'pdf'],
      ['arc.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'zip'],
      ['bin.elf', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), 'elf'],
      ['nul.dat', Buffer.from([0x61, 0x62, 0x00, 0x63]), 'binary-nul'],
      ['badutf8.dat', Buffer.from([0xff, 0xfe, 0xfd, 0xfc]), 'invalid-utf8'],
    ];
    const reader = readerFor(store);
    for (const [name, buf, expectedType] of samples) {
      const f = join(downloadRoot, name);
      await writeFile(f, buf);
      const rec = seed(store, { name, savePath: f, receivedBytes: buf.length, agentOwnerSessionId: 'child-a' });
      const res = await reader.read('child-a', rec.id);
      expect(res).toMatchObject({ ok: false, id: rec.id, reason: 'binary-file', detectedType: expectedType });
    }

    // 根内 symlink 仍走 O_NOFOLLOW + inspectRegularFile 拒绝
    const target = join(downloadRoot, 'plain.txt');
    await writeFile(target, 'plain');
    const link = join(downloadRoot, 'link.txt');
    await symlink(target, link, 'file');
    const linkRec = seed(store, { name: 'link.txt', savePath: link, receivedBytes: 5, agentOwnerSessionId: 'child-a' });
    await expect(reader.read('child-a', linkRec.id)).resolves.toMatchObject({
      ok: false,
      id: linkRec.id,
      reason: 'not-regular-file',
    });
  });

  it('Wave 3 Remediation：data:/blob: URL 绝不回显载荷或秘密；脱敏膨胀后仍硬守 <=8KB 字节上限；非 completed/根外/缺失/目录全拒', async () => {
    const store = new WebDownloadStore();
    const reader = readerFor(store);

    // 1) data: 与 blob: URL 含秘密与超长负载均必须脱敏为固定占位，且超长 http URL 截断不得切碎代理对（emoji）
    const dataFile = join(downloadRoot, 'from-data.txt');
    await writeFile(dataFile, 'safe-body', 'utf8');
    const dataRec = seed(store, {
      name: 'from-data.txt',
      savePath: dataFile,
      receivedBytes: 9,
      agentOwnerSessionId: 'child-a',
      url: `data:text/plain,token=DATA_URL_SECRET_999&pad=${'x'.repeat(10_000)}`,
    });
    const dataRead = await reader.read('child-a', dataRec.id);
    expect(dataRead.ok).toBe(true);
    if (dataRead.ok) {
      expect(dataRead.redactedUrl).toBe('<data-url-omitted>');
      expect(dataRead.sourceScheme).toBe('data');
      expect(dataRead.sourceMime).toBe('text/plain');
      expect(dataRead.sourceBase64).toBeUndefined();
      expect(JSON.stringify(dataRead)).not.toContain('DATA_URL_SECRET_999');
    }

    const dataB64Rec = seed(store, {
      name: 'from-data-b64.txt',
      savePath: dataFile,
      receivedBytes: 9,
      agentOwnerSessionId: 'child-a',
      url: 'data:text/csv;charset=utf-8;filename=LEAK_NAME_999;base64,U0VDVkFM',
    });
    const dataSnap = (await reader.snapshot('child-a')).find((item) => item.id === dataB64Rec.id);
    expect(dataSnap).toMatchObject({
      redactedUrl: '<data-url-omitted>',
      sourceScheme: 'data',
      sourceMime: 'text/csv',
      sourceBase64: true,
    });
    expect(JSON.stringify(dataSnap)).not.toContain('LEAK_NAME_999');
    expect(JSON.stringify(dataSnap)).not.toContain('U0VDVkFM');

    const blobRec = seed(store, {
      name: 'from-blob.txt',
      savePath: dataFile,
      receivedBytes: 9,
      agentOwnerSessionId: 'child-a',
      url: `blob:https://app.example/secret-blob-token-888-${'y'.repeat(5_000)}`,
    });
    const blobRead = await reader.read('child-a', blobRec.id);
    expect(blobRead.ok).toBe(true);
    if (blobRead.ok) {
      expect(blobRead.redactedUrl).toBe('<blob-url-omitted>');
      expect(JSON.stringify(blobRead)).not.toContain('secret-blob-token-888');
    }

    // 畸形超长 http URL（保留原始 emoji 不被百分号编码）在索引 2047 处放置代理对 emoji（2 个 UTF-16 码元），
    // 断言精确保留合法前缀且无孤立高/低代理项
    const emojiPrefix = 'http://[bad/' + 'a'.repeat(2047 - 'http://[bad/'.length);
    const emojiRec = seed(store, {
      name: 'from-emoji.txt',
      savePath: dataFile,
      receivedBytes: 9,
      agentOwnerSessionId: 'child-a',
      url: `${emojiPrefix}🚀tail`,
    });
    const emojiRead = await reader.read('child-a', emojiRec.id);
    expect(emojiRead.ok).toBe(true);
    if (emojiRead.ok) {
      expect(emojiRead.redactedUrl).toBe(`${emojiPrefix}…`);
      expect(emojiRead.redactedUrl.isWellFormed()).toBe(true);
    }

    // 2) 脱敏把短敏感值扩张为 *** 后，最终 content UTF-8 字节数仍硬 <= 8192
    const expandFile = join(downloadRoot, 'expand.txt');
    const expandPayload = 'https://a.example/x?token=a '.repeat(400);
    await writeFile(expandFile, expandPayload, 'utf8');
    const expandRec = seed(store, {
      name: 'expand.txt',
      savePath: expandFile,
      receivedBytes: Buffer.byteLength(expandPayload, 'utf8'),
      agentOwnerSessionId: 'child-a',
    });
    const expandRead = await reader.read('child-a', expandRec.id);
    expect(expandRead.ok).toBe(true);
    if (expandRead.ok) {
      expect(Buffer.byteLength(expandRead.content, 'utf8')).toBeLessThanOrEqual(8192);
      expect(expandRead.readBytes).toBe(Buffer.byteLength(expandRead.content, 'utf8'));
      expect(expandRead.truncated).toBe(true);
    }

    // 3) 非 completed 状态 + 根外路径 + 缺失文件 + 目录均拒绝 read
    for (const st of ['progressing', 'paused', 'cancelled', 'interrupted'] as const) {
      const f = join(downloadRoot, `st-${st}.txt`);
      await writeFile(f, 'partial', 'utf8');
      const r = seed(store, { name: `st-${st}.txt`, savePath: f, receivedBytes: 7, agentOwnerSessionId: 'child-a', state: st });
      await expect(reader.read('child-a', r.id)).resolves.toMatchObject({ ok: false, reason: 'not-completed', state: st });
    }
    const outside = join(workspace, 'outside-read.txt');
    await writeFile(outside, 'secret', 'utf8');
    const outsideRec = seed(store, { name: 'outside-read.txt', savePath: outside, receivedBytes: 6, agentOwnerSessionId: 'child-a' });
    await expect(reader.read('child-a', outsideRec.id)).resolves.toMatchObject({ ok: false, reason: 'outside-download-root' });

    const missingRec = seed(store, { name: 'gone.txt', savePath: join(downloadRoot, 'gone.txt'), receivedBytes: 1, agentOwnerSessionId: 'child-a' });
    await expect(reader.read('child-a', missingRec.id)).resolves.toMatchObject({ ok: false, reason: 'missing-file' });

    const dirRec = seed(store, { name: 'dir', savePath: downloadRoot, receivedBytes: 0, agentOwnerSessionId: 'child-a' });
    await expect(reader.read('child-a', dirRec.id)).resolves.toMatchObject({ ok: false, reason: 'not-regular-file' });
  });
});
