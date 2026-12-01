import { createFakeFetch } from '../../../test/helpers/engineCompatibility/adapterTestSeams';
/**
 * engineResumableDownload 单测 —— 可续传直连下载的回归锚点。
 *
 * 钉住的是「慢网下 214MB 包差 586KiB 被杀」这条事故链的每一环：
 *  ① 已有分片必须走 `Range` 续传（不是从零重下）；
 *  ② 服务端忽略 Range 时必须重写而不是把整包追加到旧分片后；
 *  ③ 字节数 / SHA-256 不符必须拒绝并删掉坏分片；
 *  ④ 替换失败必须回滚，不能留下「装了一半」的 exe；
 *  ⑤ 取消要保留分片（下次接着下），不能把已下载的 99% 丢掉。
 *
 * 网络用本地 http server（真实 Range 语义），不 mock fetch —— 这样续传的
 * 请求头/状态码分支都是真跑过的。
 */

import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  adoptVendorTemp,
  backupPathFor,
  downloadWithResume,
  installDownloadedBinary,
  isTrustedAssetUrl,
  listUpdateArtifacts,
  partPathFor,
  probeDownloadSpeed,
  removeUpdateArtifacts,
  resetReleaseAssetCache,
  resolveReleaseAsset,
  type ReleaseAsset,
} from './engineResumableDownload';

// 让「替换 rename 失败」可被单测触发（真实环境里由 Windows 文件锁造成）。
const fsStub = vi.hoisted(() => ({ failPartRename: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (fsStub.failPartRename && String(from).endsWith('.part')) {
        throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
      }
      return actual.renameSync(from, to);
    },
  };
});

const PAYLOAD = Buffer.alloc(96 * 1024, 7);
const DIGEST = createHash('sha256').update(PAYLOAD).digest('hex');

let server: Server;
let baseUrl = '';
let lastRange: string | undefined;
let requestCount = 0;
let dir = '';

function startServer(): Promise<void> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      requestCount++;
      const url = req.url ?? '/';
      if (url === '/asset-416-always') {
        res.statusCode = 416;
        res.end();
        return;
      }
      if (url === '/asset-416') {
        // 第一次带 Range 回 416；不带 Range 回整包（模拟资产被重新发布）。
        if (req.headers.range) {
          res.statusCode = 416;
          res.end();
          return;
        }
        res.setHeader('content-length', String(PAYLOAD.length));
        res.end(PAYLOAD);
        return;
      }
      if (url === '/asset') {
        lastRange = req.headers.range;
        const m = /^bytes=(\d+)-$/.exec(lastRange ?? '');
        if (m) {
          const start = Number(m[1]);
          if (start >= PAYLOAD.length) {
            res.statusCode = 416;
            res.end();
            return;
          }
          res.statusCode = 206;
          res.setHeader('content-range', `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`);
          res.setHeader('content-length', String(PAYLOAD.length - start));
          res.end(PAYLOAD.subarray(start));
          return;
        }
        res.setHeader('content-length', String(PAYLOAD.length));
        res.end(PAYLOAD);
        return;
      }
      if (url === '/asset-norange') {
        // 故意忽略 Range：模拟不支持续传的 CDN / 代理。
        lastRange = req.headers.range;
        res.setHeader('content-length', String(PAYLOAD.length));
        res.end(PAYLOAD);
        return;
      }
      if (url === '/asset-slow') {
        res.setHeader('content-length', String(PAYLOAD.length));
        let offset = 0;
        const timer = setInterval(() => {
          if (offset >= PAYLOAD.length) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(PAYLOAD.subarray(offset, offset + 8 * 1024));
          offset += 8 * 1024;
        }, 30);
        res.on('close', () => clearInterval(timer));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

function assetFor(path = '/asset'): ReleaseAsset {
  return { url: `${baseUrl}${path}`, size: PAYLOAD.length, digest: DIGEST, version: '18.12.6', name: 'omp.exe' };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cs-resume-'));
  lastRange = undefined;
  requestCount = 0;
  fsStub.failPartRename = false;
  resetReleaseAssetCache();
  await startServer();
});

afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe('resolveReleaseAsset — 元数据与 digest 真源', () => {
  const meta = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({
      tag_name: 'v18.12.6',
      assets: [
        {
          name: 'omp-windows-x64.exe',
          size: 224254976,
          digest: `sha256:${DIGEST}`,
          browser_download_url: 'https://github.com/can1357/oh-my-pi/releases/download/v18.12.6/omp-windows-x64.exe',
          ...over,
        },
      ],
    });

  it('从 GitHub 元数据解析 size/digest/version', async () => {
    const fetchImpl = createFakeFetch(async () => new Response(meta(), { status: 200 }));
    const asset = await resolveReleaseAsset({
      repo: 'can1357/oh-my-pi',
      tag: 'v18.12.6',
      assetName: 'omp-windows-x64.exe',
      fetchImpl,
    });
    expect(asset.size).toBe(224254976);
    expect(asset.digest).toBe(DIGEST);
    expect(asset.version).toBe('18.12.6');
  });

  it('拒绝非 GitHub 域的下载 URL（防元数据被改成任意源）', async () => {
    const fetchImpl = createFakeFetch(async () =>
      new Response(meta({ browser_download_url: 'https://evil.example/x.exe' }), { status: 200 }));
    await expect(
      resolveReleaseAsset({ repo: 'r', tag: 'v1', assetName: 'omp-windows-x64.exe', fetchImpl }),
    ).rejects.toThrow(/trusted/i);
  });

  it('digest 缺失时回退 SHA256SUMS.txt', async () => {
    const fetchImpl = createFakeFetch(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/releases/tags/v1')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1',
            assets: [
              {
                name: 'omp-windows-x64.exe',
                size: 123,
                browser_download_url: 'https://github.com/o/r/releases/download/v1/omp-windows-x64.exe',
              },
              {
                name: 'SHA256SUMS.txt',
                size: 100,
                browser_download_url: 'https://github.com/o/r/releases/download/v1/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(`${DIGEST}  omp-windows-x64.exe\n`, { status: 200 });
    });
    const asset = await resolveReleaseAsset({ repo: 'o/r', tag: 'v1', assetName: 'omp-windows-x64.exe', fetchImpl });
    expect(asset.digest).toBe(DIGEST);
  });

  it('api.github.com 不可用 → 退回确定性 URL + SHA256SUMS（仍校验 digest）', async () => {
    const fetchImpl = createFakeFetch(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.startsWith('https://api.github.com')) throw new Error('blocked');
      if (u.endsWith('/SHA256SUMS.txt')) return new Response(`${DIGEST}  omp-windows-x64.exe\n`, { status: 200 });
      return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/224254976' } });
    });
    const asset = await resolveReleaseAsset({
      repo: 'can1357/oh-my-pi',
      tag: 'v18.12.6',
      assetName: 'omp-windows-x64.exe',
      fetchImpl,
    });
    expect(asset.size).toBe(224254976);
    expect(asset.digest).toBe(DIGEST);
    expect(asset.url).toBe(
      'https://github.com/can1357/oh-my-pi/releases/download/v18.12.6/omp-windows-x64.exe',
    );
  });

  it('备用通道拿不到 SHA256SUMS 时仍拒绝下载', async () => {
    const fetchImpl = createFakeFetch(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.startsWith('https://api.github.com')) throw new Error('blocked');
      if (u.endsWith('/SHA256SUMS.txt')) return new Response('nope', { status: 404 });
      return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/100' } });
    });
    await expect(
      resolveReleaseAsset({ repo: 'o/r', tag: 'v1', assetName: 'omp-windows-x64.exe', fetchImpl }),
    ).rejects.toThrow(/digest/i);
  });

  it('没有任何 digest 来源时拒绝下载', async () => {
    const fetchImpl = createFakeFetch(async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1',
          assets: [
            { name: 'omp-windows-x64.exe', size: 123, browser_download_url: 'https://github.com/o/r/releases/download/v1/omp-windows-x64.exe' },
          ],
        }),
        { status: 200 },
      ));
    await expect(resolveReleaseAsset({ repo: 'o/r', tag: 'v1', assetName: 'omp-windows-x64.exe', fetchImpl })).rejects.toThrow(
      /digest/i,
    );
  });
});

describe('isTrustedAssetUrl', () => {
  it('只放行 https 的 github.com / *.githubusercontent.com', () => {
    expect(isTrustedAssetUrl('https://github.com/a/b/releases/download/v1/x')).toBe(true);
    expect(isTrustedAssetUrl('https://release-assets.githubusercontent.com/x')).toBe(true);
    expect(isTrustedAssetUrl('http://github.com/x')).toBe(false);
    expect(isTrustedAssetUrl('https://github.com.evil.example/x')).toBe(false);
    expect(isTrustedAssetUrl('https://evil.example/x')).toBe(false);
  });
});

describe('downloadWithResume', () => {
  it('从零下载：写盘 + 校验 + 进度回调', async () => {
    const part = join(dir, 'omp.part');
    const events: number[] = [];
    const res = await downloadWithResume({
      asset: assetFor(),
      partPath: part,
      onProgress: (p) => events.push(p.receivedBytes),
    });
    expect(res.receivedBytes).toBe(PAYLOAD.length);
    expect(res.resumedFrom).toBe(0);
    expect(readFileSync(part).equals(PAYLOAD)).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    expect(events.at(-1)).toBe(PAYLOAD.length);
    expect(lastRange).toBeUndefined();
  });

  it('已有分片：发 Range 只补剩余字节', async () => {
    const part = join(dir, 'omp.part');
    const have = 40 * 1024;
    writeFileSync(part, PAYLOAD.subarray(0, have));
    const res = await downloadWithResume({ asset: assetFor(), partPath: part });
    expect(lastRange).toBe(`bytes=${have}-`);
    expect(res.resumedFrom).toBe(have);
    expect(readFileSync(part).equals(PAYLOAD)).toBe(true);
  });

  it('服务端忽略 Range（200）：重写整包，不能追加成两倍', async () => {
    const part = join(dir, 'omp.part');
    writeFileSync(part, PAYLOAD.subarray(0, 40 * 1024));
    const res = await downloadWithResume({ asset: assetFor('/asset-norange'), partPath: part });
    expect(lastRange).toBe('bytes=40960-');
    expect(res.receivedBytes).toBe(PAYLOAD.length);
    expect(statSync(part).size).toBe(PAYLOAD.length);
    expect(readFileSync(part).equals(PAYLOAD)).toBe(true);
  });

  it('digest 不符：删除坏分片并报错', async () => {
    const part = join(dir, 'omp.part');
    const bad: ReleaseAsset = { ...assetFor(), digest: 'f'.repeat(64) };
    await expect(downloadWithResume({ asset: bad, partPath: part })).rejects.toThrow(/digest/i);
    expect(existsSync(part)).toBe(false);
  });

  it('取消：保留已下载分片（下次续传）', async () => {
    const part = join(dir, 'omp.part');
    const ctrl = new AbortController();
    const p = downloadWithResume({
      asset: assetFor('/asset-slow'),
      partPath: part,
      signal: ctrl.signal,
      onProgress: (prog) => {
        if (prog.receivedBytes > 0) ctrl.abort();
      },
    });
    await expect(p).rejects.toThrow();
    expect(existsSync(part)).toBe(true);
    const size = statSync(part).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(PAYLOAD.length);
    // 分片必须是**合法前缀**：否则下次续传会拼出一个 digest 永远不对的文件。
    expect(readFileSync(part).equals(PAYLOAD.subarray(0, size))).toBe(true);
  });

  it('分片已完整：只校验、不再发请求', async () => {
    const part = join(dir, 'omp.part');
    writeFileSync(part, PAYLOAD);
    const before = requestCount;
    const res = await downloadWithResume({ asset: assetFor(), partPath: part });
    expect(res.resumedFrom).toBe(PAYLOAD.length);
    // 断言「零请求」而不是「没有 Range 头」：普通 GET 也没有 Range 头。
    expect(requestCount).toBe(before);
  });

  it('416：删除失效分片并从头重下一次', async () => {
    const part = join(dir, 'omp.part');
    writeFileSync(part, PAYLOAD.subarray(0, 100));
    const res = await downloadWithResume({ asset: assetFor('/asset-416'), partPath: part });
    expect(res.receivedBytes).toBe(PAYLOAD.length);
    expect(readFileSync(part).equals(PAYLOAD)).toBe(true);
    // 第一次带 Range 被 416 拒绝，第二次无 Range 整包。
    expect(lastRange).toBeUndefined();
  });

  it('持续 416：只允许一次全量重试，不能递归重试到进程耗尽', async () => {
    const part = join(dir, 'omp.part');
    writeFileSync(part, PAYLOAD.subarray(0, 100));
    const before = requestCount;
    await expect(downloadWithResume({ asset: assetFor('/asset-416-always'), partPath: part })).rejects.toThrow(/416 persisted after one full retry/);
    expect(requestCount - before).toBe(2);
  });

  it('分片比资产还大：删除并从头下载', async () => {
    const part = join(dir, 'omp.part');
    writeFileSync(part, Buffer.concat([PAYLOAD, Buffer.alloc(100)]));
    const res = await downloadWithResume({ asset: assetFor(), partPath: part });
    expect(res.receivedBytes).toBe(PAYLOAD.length);
    expect(res.resumedFrom).toBe(0);
    expect(readFileSync(part).equals(PAYLOAD)).toBe(true);
  });

  it('坏前缀（长度对、内容错）：digest 失败并删除分片', async () => {
    const part = join(dir, 'omp.part');
    writeFileSync(part, Buffer.alloc(40 * 1024, 9));
    await expect(downloadWithResume({ asset: assetFor(), partPath: part })).rejects.toThrow(/digest/i);
    expect(existsSync(part)).toBe(false);
  });

  it('完整分片但 digest 错：拒绝并删除分片', async () => {
    const part = join(dir, 'omp.part');
    const corrupt = Buffer.from(PAYLOAD);
    corrupt[0] = (corrupt[0] ?? 0) ^ 0xff;
    writeFileSync(part, corrupt);
    await expect(downloadWithResume({ asset: assetFor(), partPath: part })).rejects.toThrow(/digest/i);
    expect(existsSync(part)).toBe(false);
  });
});

describe('probeDownloadSpeed', () => {
  it('返回正的速度样本', async () => {
    const speed = await probeDownloadSpeed(assetFor());
    expect(speed?.bytesPerSec).toBeGreaterThan(0);
    expect(speed?.sampleBytes).toBeGreaterThan(0);
  });
});

describe('installDownloadedBinary', () => {
  it('替换 + 备份，校验通过', async () => {
    const target = join(dir, 'omp.exe');
    const part = join(dir, 'omp.exe.18.12.6.part');
    const backup = backupPathFor(target, '18.2.8');
    writeFileSync(target, 'old');
    writeFileSync(part, 'new');
    await installDownloadedBinary({ targetPath: target, partPath: part, backupPath: backup, verify: async () => true });
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(readFileSync(backup, 'utf8')).toBe('old');
    expect(existsSync(part)).toBe(false);
  });

  it('既有备份不被覆盖（用户手动留的 .bak 原样保留）', async () => {
    const target = join(dir, 'omp.exe');
    const backup = backupPathFor(target, '18.2.8');
    const part = join(dir, 'omp.exe.18.12.6.part');
    writeFileSync(target, 'old');
    writeFileSync(backup, 'user-manual-backup');
    writeFileSync(part, 'new');
    await installDownloadedBinary({ targetPath: target, partPath: part, backupPath: backup, verify: async () => true });
    expect(readFileSync(backup, 'utf8')).toBe('user-manual-backup');
    expect(readFileSync(target, 'utf8')).toBe('new');
    // 新备份另起一个带时间戳的名字，而不是覆盖用户那份。
    expect(readdirSync(dir).filter((n) => n.startsWith('omp.exe.18.2.8.bak.')).length).toBe(1);
  });

  it('替换 rename 失败：已校验分片原样保留，旧 exe 不被挪成 .part', async () => {
    const target = join(dir, 'omp.exe');
    const part = join(dir, 'omp.exe.18.12.6.part');
    const backup = backupPathFor(target, '18.2.8');
    writeFileSync(target, 'old');
    writeFileSync(part, 'new');
    fsStub.failPartRename = true;
    try {
      await expect(
        installDownloadedBinary({ targetPath: target, partPath: part, backupPath: backup, verify: async () => true }),
      ).rejects.toThrow();
    } finally {
      fsStub.failPartRename = false;
    }
    // 替换没发生：旧 exe 原地不动，新文件仍是 .part（下次续传/重装的 214MB 起点）。
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(readFileSync(part, 'utf8')).toBe('new');
    expect(existsSync(backup)).toBe(false);
  });

  it('自检失败：回滚到旧文件，不留半装状态', async () => {
    const target = join(dir, 'omp.exe');
    const part = join(dir, 'omp.exe.18.12.6.part');
    const backup = backupPathFor(target, '18.2.8');
    writeFileSync(target, 'old');
    writeFileSync(part, 'new');
    await expect(
      installDownloadedBinary({ targetPath: target, partPath: part, backupPath: backup, verify: async () => false }),
    ).rejects.toThrow(/verification/i);
    expect(readFileSync(target, 'utf8')).toBe('old');
    // 已校验的新文件退回分片：重试时不必重新下载。
    expect(existsSync(part)).toBe(true);
    expect(readFileSync(part, 'utf8')).toBe('new');
  });
});

describe('残留文件', () => {
  it('只认目标名派生的 .new / .part，不误伤同目录其它文件', () => {
    const target = join(dir, 'omp.exe');
    writeFileSync(join(dir, 'omp.exe.123.456.0.new'), 'x');
    writeFileSync(join(dir, 'omp.exe.new'), 'x');
    writeFileSync(join(dir, 'omp.exe.18.12.6.part'), 'x');
    writeFileSync(join(dir, 'omp.exe.18.2.8.bak'), 'x');
    writeFileSync(join(dir, 'other.exe.new'), 'x');
    const artifacts = listUpdateArtifacts(target).map((p) => p.slice(dir.length + 1)).sort();
    expect(artifacts).toEqual(['omp.exe.123.456.0.new', 'omp.exe.18.12.6.part', 'omp.exe.new']);
    removeUpdateArtifacts(listUpdateArtifacts(target));
    expect(existsSync(join(dir, 'omp.exe.new'))).toBe(false);
    expect(existsSync(join(dir, 'omp.exe.18.2.8.bak'))).toBe(true);
  });

  it('接管厂商遗留分片：取本次窗口内最大的 .new', () => {
    const target = join(dir, 'omp.exe');
    const old = join(dir, 'omp.exe.1.1.0.new');
    const fresh = join(dir, 'omp.exe.2.2.0.new');
    writeFileSync(old, Buffer.alloc(10));
    writeFileSync(fresh, Buffer.alloc(20));
    const now = Date.now() / 1000;
    utimesSync(old, now - 3600, now - 3600);
    utimesSync(fresh, now, now);
    expect(adoptVendorTemp(target, Date.now())).toBe(fresh);
  });
});

describe('partPathFor / backupPathFor', () => {
  it('稳定命名：同一目标 + 同一版本跨尝试复用同一分片', () => {
    expect(partPathFor('/a/omp.exe', '18.12.6')).toBe('/a/omp.exe.18.12.6.part');
    expect(partPathFor('/a/omp.exe', '18.12.6')).toBe(partPathFor('/a/omp.exe', '18.12.6'));
    expect(backupPathFor('/a/omp.exe', '18.2.8')).toBe('/a/omp.exe.18.2.8.bak');
  });
});
