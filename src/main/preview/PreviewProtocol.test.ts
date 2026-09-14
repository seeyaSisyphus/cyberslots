/**
 * HTML 预览管道单测（node 环境，不启 Electron）。
 * Electron 模块整体 mock：被测的是 store / 响应解析 / referrer 闸等纯逻辑。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getAppPath: () => 'C:/dummy/app', getPath: () => 'C:/dummy/userData' },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  shell: { openPath: vi.fn(async () => '') },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  createPreviewStore,
  isAllowedPreviewFrameUrl,
  isPreviewReferrerAllowed,
  isValidPreviewId,
  parsePreviewUrl,
  previewSourceUrls,
  resolvePreviewResponse,
} from './PreviewProtocol';
import type { PreviewPublishInput, PreviewStore } from './PreviewProtocol';
import { buildPreviewDocument, classifyHtmlFence, HTML_PREVIEW_LIMITS } from '@shared/htmlPreview';

const MAIN_URLS = ['http://localhost:7777/', 'file:///C:/dummy/app/out/renderer/'];

function publishInput(over: Partial<PreviewPublishInput> = {}): PreviewPublishInput {
  return {
    id: 'preview-0001',
    raw: '<!doctype html><html><head><title>Hi</title></head><body><h1>Hi</h1></body></html>',
    lang: 'html',
    streaming: false,
    revision: 1,
    policy: { scripts: 'block', external: 'block' },
    ...over,
  };
}

describe('预览 id / URL 形状', () => {
  it('id 白名单只放行 URL 安全字符与长度区间', () => {
    expect(isValidPreviewId('abcdefgh')).toBe(true);
    expect(isValidPreviewId('A-b_c-9Z0x')).toBe(true);
    expect(isValidPreviewId('short')).toBe(false);
    expect(isValidPreviewId('has space 123456')).toBe(false);
    expect(isValidPreviewId('x'.repeat(65))).toBe(false);
    expect(isValidPreviewId(undefined)).toBe(false);
  });

  it('解析出 id，拒绝非法 scheme/host/路径', () => {
    expect(parsePreviewUrl('cs-preview://doc/preview-0001?r=3')).toBe('preview-0001');
    expect(parsePreviewUrl('cs-preview://doc/preview-0001')).toBe('preview-0001');
    expect(parsePreviewUrl('https://doc/preview-0001')).toBeNull();
    expect(parsePreviewUrl('cs-preview://evil/preview-0001')).toBeNull();
    expect(parsePreviewUrl('cs-preview://doc/../secret')).toBeNull();
    expect(parsePreviewUrl('not a url')).toBeNull();
  });

  it('子帧导航闸只放行预览协议与 about:blank', () => {
    expect(isAllowedPreviewFrameUrl('cs-preview://doc/preview-0001?r=1')).toBe(true);
    expect(isAllowedPreviewFrameUrl('about:blank')).toBe(true);
    expect(isAllowedPreviewFrameUrl('https://example.com')).toBe(false);
    expect(isAllowedPreviewFrameUrl('file:///C:/Windows/System32/calc.exe')).toBe(false);
    expect(isAllowedPreviewFrameUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('createPreviewStore 发布与解析', () => {
  it('publish → url 形状 + 主进程重算 kind/mode + CSP 与 shared builder 一致', () => {
    const store = createPreviewStore();
    const res = store.put(publishInput());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.url).toBe('cs-preview://doc/preview-0001?r=1');
    expect(res.mode).toBe('final');
    expect(res.kind).toBe('document');

    const rec = store.get('preview-0001');
    expect(rec).toBeDefined();
    const rebuilt = buildPreviewDocument({
      raw: publishInput().raw,
      info: classifyHtmlFence(publishInput().raw, 'html', false),
      mode: 'final',
      policy: { scripts: 'block', external: 'block', eval: false },
    });
    // nonce 每次构建随机生成：逐字比对时归一化 nonce，其余指令必须逐字节一致。
    const normalize = (csp: string): string => csp.replace(/nonce-cs-[0-9a-f]+/g, 'nonce-cs-<n>');
    expect(normalize(rec?.csp ?? '')).toBe(normalize(rebuilt.csp));
    expect(rec?.csp).toMatch(/script-src 'nonce-cs-[0-9a-f]+'/);
    expect(rec?.csp).toContain("default-src 'none'");
    expect(rec?.csp).toContain('script-src');
    expect(rec?.html).toContain('<!doctype html>');
  });

  it('渲染层无法打开 eval；policy 缺字段时按最严档回落', () => {
    const store = createPreviewStore();
    store.put(publishInput({ policy: { scripts: 'run', external: 'allow' } }));
    const rec = store.get('preview-0001');
    expect(rec?.policy.eval).toBe(false);
    const loose = createPreviewStore();
    loose.put(publishInput({ policy: undefined as unknown as PreviewPublishInput['policy'] }));
    expect(loose.get('preview-0001')?.policy).toEqual({ scripts: 'block', external: 'block', eval: false });
  });

  it('非 HTML（kind=none）拒绝发布', () => {
    const store = createPreviewStore();
    const res = store.put(publishInput({ raw: 'const a = 1;\nconsole.log(a);', lang: 'ts' }));
    expect(res).toEqual({ ok: false, error: 'not-html' });
    expect(store.size()).toBe(0);
  });

  it('超单条上限拒绝（2MB），流式 >256KB 拒绝', () => {
    const store = createPreviewStore();
    const huge = '<!doctype html><html><body>' + 'x'.repeat(HTML_PREVIEW_LIMITS.maxBytes) + '</body></html>';
    expect(store.put(publishInput({ raw: huge }))).toEqual({ ok: false, error: 'too-large' });
    const mid = '<!doctype html><html><body>' + 'x'.repeat(HTML_PREVIEW_LIMITS.liveMaxBytes) + '</body></html>';
    expect(store.put(publishInput({ raw: mid, streaming: false })).ok).toBe(true);
    expect(store.put(publishInput({ id: 'preview-0002', raw: mid, streaming: true }))).toEqual({
      ok: false,
      error: 'too-large',
    });
  });

  it('LRU：超条数上限淘汰最久未访问（命中会提升热度）', () => {
    const store = createPreviewStore({ maxEntries: 3, maxTotalBytes: 64 * 1024 * 1024 });
    const ids = ['a1b2c3d4', 'b1b2c3d4', 'c1b2c3d4', 'd1b2c3d4'];
    for (const id of ids.slice(0, 3)) store.put(publishInput({ id }));
    expect(store.size()).toBe(3);
    // 访问 a，使其成为最新；再插入 d 时应��汰 b。
    expect(store.get('a1b2c3d4')).toBeDefined();
    store.put(publishInput({ id: 'd1b2c3d4' }));
    expect(store.size()).toBe(3);
    expect(store.get('b1b2c3d4')).toBeUndefined();
    expect(store.get('a1b2c3d4')).toBeDefined();
    expect(store.get('d1b2c3d4')).toBeDefined();
  });

  it('总量上限：按最旧淘汰，命中后重新插入不改变淘汰序的前提下收敛到上限内', () => {
    const body = '<!doctype html><html><body>' + 'y'.repeat(900) + '</body></html>';
    const store = createPreviewStore({ maxEntries: 32, maxTotalBytes: 3000 });
    for (const id of ['a1b2c3d4', 'b1b2c3d4', 'c1b2c3d4', 'd1b2c3d4']) {
      expect(store.put(publishInput({ id, raw: body })).ok).toBe(true);
    }
    expect(store.totalBytes()).toBeLessThanOrEqual(3000);
    expect(store.size()).toBeLessThan(4);
  });

  it('TTL：过期条目在读写时惰性清除', () => {
    let clock = 1_000;
    const store = createPreviewStore({ ttlMs: 5_000, now: () => clock });
    store.put(publishInput());
    clock += 4_000;
    expect(store.get('preview-0001')).toBeDefined();
    clock += 2_000; // 距最后一次写入 6s > TTL
    expect(store.get('preview-0001')).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it('同 id 重复发布覆盖（流式 → 收尾），字节账目不出错', () => {
    const store = createPreviewStore();
    const small = '<!doctype html><html><body>v1</body></html>';
    const big = '<!doctype html><html><body>' + 'z'.repeat(2000) + '</body></html>';
    store.put(publishInput({ raw: big, streaming: true, revision: 1 }));
    const first = store.totalBytes();
    const res = store.put(publishInput({ raw: small, streaming: false, revision: 2 }));
    expect(res.ok).toBe(true);
    expect(store.size()).toBe(1);
    expect(store.totalBytes()).toBeLessThan(first);
    expect(store.totalBytes()).toBe(Buffer.byteLength(small, 'utf8'));
  });

  it('release 删除条目', () => {
    const store = createPreviewStore();
    store.put(publishInput());
    expect(store.release('preview-0001')).toBe(true);
    expect(store.get('preview-0001')).toBeUndefined();
    expect(store.release('preview-0001')).toBe(false);
  });
});

describe('resolvePreviewResponse 协议语义', () => {
  let store: PreviewStore;

  beforeEach(() => {
    store = createPreviewStore();
    store.put(publishInput());
  });

  function resolve(over: Partial<{ method: string; url: string; referrer?: string }> = {}) {
    return resolvePreviewResponse(
      store,
      {
        method: 'GET',
        url: 'cs-preview://doc/preview-0001?r=1',
        referrer: MAIN_URLS[0],
        ...over,
      },
      MAIN_URLS,
    );
  }

  it('GET 命中：200 + 全套安全响应头', () => {
    const res = resolve();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toBe(store.get('preview-0001')?.csp);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.body).toContain('<h1>Hi</h1>');
  });

  it('开发地址与打包 file:// 都算合法来源', () => {
    expect(resolve({ referrer: 'http://localhost:7777/' }).status).toBe(200);
    expect(resolve({ referrer: 'file:///C:/dummy/app/out/renderer/index.html' }).status).toBe(200);
  });

  it('无 referrer（直开）仍放行，CSP 不放宽', () => {
    const res = resolve({ referrer: undefined });
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('外部来源 referrer → 403', () => {
    expect(resolve({ referrer: 'https://evil.example/page' }).status).toBe(403);
  });

  it('非 GET → 405', () => {
    expect(resolve({ method: 'POST' }).status).toBe(405);
    expect(resolve({ method: 'HEAD' }).status).toBe(405);
  });

  it('未知 id / 非法 URL → 404（纯文本）', () => {
    const unknown = resolve({ url: 'cs-preview://doc/zzzzzzzz?r=1' });
    expect(unknown.status).toBe(404);
    expect(unknown.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(resolve({ url: 'cs-preview://evil/preview-0001' }).status).toBe(404);
    expect(resolve({ url: 'cs-preview://doc/short' }).status).toBe(404);
  });

  it('release 之后同 URL → 404', () => {
    store.release('preview-0001');
    expect(resolve().status).toBe(404);
  });
});

describe('referrer 白名单与来源列表', () => {
  it('未接线（白名单为空）时不拦截，避免误伤', () => {
    expect(resolvePreviewResponse(createPreviewStore(), { method: 'GET', url: 'cs-preview://doc/abcdefgh' }, []).status).toBe(404);
    // 白名单为空只表示「未接线不拦截」（由 resolvePreviewResponse 短路），
    // 判定函数本身对任何 referrer 都保守返回 false。
    expect(isPreviewReferrerAllowed('https://evil.example', [])).toBe(false);
  });

  it('dev 与打包地址都在白名单里', () => {
    const urls = previewSourceUrls({ ELECTRON_RENDERER_URL: 'http://localhost:7777' } as NodeJS.ProcessEnv);
    expect(urls.some((u) => u.startsWith('http://localhost:7777'))).toBe(true);
    expect(urls.some((u) => u.startsWith('file:///'))).toBe(true);
  });
});
