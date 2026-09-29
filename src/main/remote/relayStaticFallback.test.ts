/**
 * 中继静态托管的**缺失产物回落**守卫（LAN 腿：手机经局域网中继打开 PWA）。
 *
 * 为什么必须测这一条：`relay.js` 的 `serveStatic` 原本对**一切**未命中的路径回落
 * `index.html`。对 SPA 虚拟路由这是对的，但对带内容 hash 的构建产物（`/assets/index-<hash>.js`）
 * 是致命的 —— 入口 HTML 会以 `text/html` 顶替 JS 的位置：
 *   1. ES module 被 MIME 校验直接拦下（`Failed to load module script`），应用不启动（白屏）；
 *   2. 该响应被打上 `immutable` 长缓存，浏览器把这份 HTML 存一年 —— 白屏此后**无法自愈**，
 *      即使产物补齐、即使重启手机。
 * 2026-09-26 用户报障「PWA 打开就闪退、网页端正常」即此病：发版窗口期（`deploy-lan.mjs`
 * 先 `rm -rf` 再 `cpSync`，重建时 `mobile/dist` 也会被 Vite 清空）旧 hash 已删、新 hash 未
 * 落盘，手机端恰好在这几秒内冷启动（WebAPK 冷启动重新拉全部资源）。「过一会儿又好了」
 * 正是因为产物补齐后新会话不再命中那条被缓存的 HTML。
 *
 * 为什么这样测：relay.js 是独立 CJS 脚本，import 即 listen，不是可导入模块；而这条行为
 * 恰恰**只在真实 HTTP 响应里**才看得见（状态码 + Content-Type + Cache-Control 三者缺一不可，
 * 静态读源码断言「有没有 =404」挡不住把 header 顺序写反）。故这里真起一个 relay 子进程、
 * 真发 HTTP 请求。同目录 `relayPayloadLimit.test.ts` 用的是源码常量静态断言，两者的分工是
 * 「常量同口径」与「响应行为」——别把本用例降级成字符串匹配。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const RELAY_JS = join(ROOT, 'resources', 'relay-server', 'relay.js');

/** 取一个空闲端口：写死端口会在并发跑测时随机红。 */
async function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const srv = createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      reject(new Error('no port'));
      return;
    }
    const { port } = addr;
    srv.close(() => resolve(port));
  });
  return promise;
}

let child: ChildProcess | undefined;
let fixtureDir = '';
let base = '';
/** 真实存在的产物名：测试自己造，不依赖构建产物（测试要能在干净 checkout 上跑）。 */
const REAL_ASSET = '/assets/index-REALHASH.js';

beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'relay-static-'));
  mkdirSync(join(fixtureDir, 'assets'), { recursive: true });
  writeFileSync(join(fixtureDir, 'index.html'), '<!doctype html><html><body>ENTRY</body></html>');
  writeFileSync(join(fixtureDir, 'manifest.json'), '{"name":"t"}');
  writeFileSync(join(fixtureDir, 'assets', 'index-REALHASH.js'), 'console.log(1);\n');

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [RELAY_JS], {
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      // relay 要求 ≥24 位，否则启动即 exit(1)
      RELAY_HOST_SECRET: 'test-secret-for-relay-static-guard',
      RELAY_STATIC_DIR: fixtureDir,
      // 别继承桌面端注入的父进程看门狗 PID：那会让 relay 在探活失败时自杀
      RELAY_PARENT_PID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // 等真实就绪信号（relay 打出 "relay listening"）而非固定时长；启动失败由
  // child 'exit' 立即拒绝，永不就绪则由 beforeAll 的 20s 超时兜底。
  const ready = Promise.withResolvers<void>();
  child.stdout?.on('data', (buf: Buffer) => {
    if (buf.toString().includes('relay listening')) ready.resolve();
  });
  child.stderr?.on('data', (buf: Buffer) => {
    if (/Error|error:/.test(buf.toString())) ready.reject(new Error(`relay 启动失败: ${buf.toString()}`));
  });
  child.on('exit', (code) => ready.reject(new Error(`relay 提前退出 code=${code}`)));
  await ready.promise;
}, 20_000);

afterAll(() => {
  child?.kill();
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

async function probe(path: string): Promise<{ status: number; type: string; cache: string; body: string }> {
  const res = await fetch(`${base}${path}`);
  return {
    status: res.status,
    type: res.headers.get('content-type') ?? '',
    cache: res.headers.get('cache-control') ?? '',
    body: await res.text(),
  };
}

describe('中继静态托管：缺失构建产物必须真 404（不得回落 index.html）', () => {
  it('缺失的 /assets/*.js 返回 404 + no-store，绝不返回 HTML', async () => {
    const r = await probe('/assets/index-MISSING.js');
    expect(r.status).toBe(404);
    // 关键：不能是 text/html —— 那会让浏览器把它当模块去解析并静默失败
    expect(r.type).not.toContain('text/html');
    expect(r.body).not.toContain('ENTRY');
    // 关键：不能可缓存 —— 否则发版窗口期的 404 被存住后白屏无法自愈
    expect(r.cache).toContain('no-store');
  });

  it('缺失的 /assets/*.css 同样 404（不止 .js 一条路径）', async () => {
    const r = await probe('/assets/index-MISSING.css');
    expect(r.status).toBe(404);
    expect(r.type).not.toContain('text/html');
    expect(r.cache).toContain('no-store');
  });

  it('真实存在的产物正常 200 + immutable（修复不能把长缓存一起废掉）', async () => {
    const r = await probe(REAL_ASSET);
    expect(r.status).toBe(200);
    expect(r.type).toContain('text/javascript');
    expect(r.cache).toContain('immutable');
  });

  it('无扩展名的 SPA 虚拟路由仍回落入口页（修复不能误伤路由）', async () => {
    const r = await probe('/some/spa/route');
    expect(r.status).toBe(200);
    expect(r.type).toContain('text/html');
    expect(r.body).toContain('ENTRY');
  });

  it('根路径与入口文件仍是入口页（带 no-cache 保证发版即生效）', async () => {
    for (const p of ['/', '/index.html']) {
      const r = await probe(p);
      expect(r.status).toBe(200);
      expect(r.body).toContain('ENTRY');
      expect(r.cache).toContain('no-cache');
    }
  });

  it('真实存在的入口旁 JSON 产物不误判为缺失', async () => {
    const r = await probe('/manifest.json');
    expect(r.status).toBe(200);
    expect(r.type).toContain('json');
  });
});
