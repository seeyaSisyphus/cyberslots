/**
 * AppUpdateService 单测（node 环境，零 Electron 依赖：端口全部注入）。
 *
 * 覆盖：自动 / 手动门控、ETag 与快照同源、304 保快照、限流回退与降级、错误码分类、
 * 后台失败静默、单飞、稍后提醒 / 收起 / 跳过 / 自动开关、聚焦补查节流、落盘与损坏留证、
 * 外链白名单。每个出口各有用例。
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APP_UPDATE_SNOOZE_MS, parseLatestTagRedirect, type AppUpdateHost, type AppUpdateState } from '@shared/appUpdate';
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  APP_UPDATE_FIRST_CHECK_DELAY_MS,
  APP_UPDATE_FOCUS_MIN_GAP_MS,
  AppUpdateService,
  type AppUpdateFetch,
  type AppUpdateFetchInit,
  type AppUpdateFetchResponse,
  type AppUpdatePorts,
} from './appUpdate';

const REPO = 'seeyaSisyphus/cyberslots';
const API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const LATEST_URL = `https://github.com/${REPO}/releases/latest`;
const HOST: AppUpdateHost = { platform: 'linux', arch: 'x64', translated: false };
const T0 = new Date('2026-12-06T00:00:00Z').getTime();

interface Call {
  url: string;
  init: AppUpdateFetchInit;
}

function response(status: number, opts: { url?: string; etag?: string; json?: unknown; jsonThrows?: boolean } = {}): AppUpdateFetchResponse {
  return {
    status,
    url: opts.url ?? API_URL,
    headers: { get: (name) => (name.toLowerCase() === 'etag' ? (opts.etag ?? null) : null) },
    json: async () => {
      if (opts.jsonThrows) throw new SyntaxError('Unexpected token');
      return opts.json;
    },
  };
}

function releaseJson(version: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/${REPO}/releases/tag/v${version}`,
    body: `## Features\n\n- v${version}`,
    published_at: '2026-12-06T00:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      {
        name: `CyberSlots-${version}-linux-x86_64.AppImage`,
        browser_download_url: `https://github.com/${REPO}/releases/download/v${version}/CyberSlots-${version}-linux-x86_64.AppImage`,
        size: 135_038_608,
        digest: `sha256:${'a'.repeat(64)}`,
      },
    ],
    ...over,
  };
}

interface Harness {
  service: AppUpdateService;
  calls: Call[];
  states: AppUpdateState[];
  opened: string[];
  logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }>;
  ports: AppUpdatePorts;
}

let dir: string;
let file: string;
let harnesses: Harness[];

function makeService(
  fetchImpl: AppUpdateFetch,
  over: Partial<AppUpdatePorts> = {},
): Harness {
  const calls: Call[] = [];
  const states: AppUpdateState[] = [];
  const opened: string[] = [];
  const logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  const fetchWithCalls: AppUpdateFetch = (url, init) => {
    calls.push({ url, init });
    return fetchImpl(url, init);
  };
  const ports: AppUpdatePorts = {
    repo: REPO,
    filePath: file,
    currentVersion: () => '1.0.2',
    host: () => HOST,
    canAutoCheck: () => true,
    fetch: fetchWithCalls,
    resolveLatestTag: async (repo) => {
      const res = await fetchWithCalls(`https://github.com/${repo}/releases/latest`, {
        method: 'HEAD',
        redirect: 'follow',
        cache: 'no-store',
      });
      return parseLatestTagRedirect(res.url);
    },
    openExternal: (url) => {
      opened.push(url);
    },
    onState: (state) => {
      states.push(state);
    },
    log: (level, msg, data) => {
      logs.push({ level, msg, data });
    },
    ...over,
  };
  const service = new AppUpdateService(ports);
  const h: Harness = { service, calls, states, opened, logs, ports };
  harnesses.push(h);
  return h;
}

const ok = (version: string, etag = `W/"${version}"`): AppUpdateFetch => async () => response(200, { etag, json: releaseJson(version) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  dir = mkdtempSync(join(tmpdir(), 'app-update-'));
  file = join(dir, 'app-update.json');
  harnesses = [];
});

afterEach(() => {
  for (const h of harnesses) h.service.dispose();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('自动检查门控与排程', () => {
  it('打包版 + 开启：getState 后 8 秒首查，状态推送给渲染层并落盘', async () => {
    const h = makeService(ok('1.0.3'));
    const initial = h.service.getState();
    expect(initial.status).toBe('idle');
    expect(initial.cardVisible).toBe(false);
    expect(h.calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe(API_URL);
    expect(h.calls[0]!.init.method).toBe('GET');
    expect(h.calls[0]!.init.cache).toBe('no-store');
    expect(h.calls[0]!.init.headers!['user-agent']).toBe('CyberSlots/1.0.2');
    expect(h.calls[0]!.init.headers!['if-none-match']).toBeUndefined();

    const last = h.states.at(-1)!;
    expect(last.status).toBe('available');
    expect(last.cardVisible).toBe(true);
    expect(last.release!.version).toBe('1.0.3');
    expect(last.release!.assets[0]!.digest).toBe(`sha256:${'a'.repeat(64)}`);
    expect(last.lastCheckedAt).toBe(T0 + APP_UPDATE_FIRST_CHECK_DELAY_MS);
    // 检查中 → 终态两次推送（外加初始无推送）
    expect(h.states.map((s) => s.status)).toEqual(['checking', 'available']);

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(persisted.schema).toBe(1);
    expect(persisted.etag).toBe('W/"1.0.3"');
    expect((persisted.snapshot as { version: string }).version).toBe('1.0.3');
  });

  it('每 6 小时再查一次', async () => {
    const h = makeService(ok('1.0.3'));
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS + APP_UPDATE_CHECK_INTERVAL_MS);
    expect(h.calls).toHaveLength(2);
  });

  it('开发态（canAutoCheck=false）：不排程、自动检查是 no-op，手动检查可用', async () => {
    const h = makeService(ok('1.0.3'), { canAutoCheck: () => false });
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS + APP_UPDATE_CHECK_INTERVAL_MS);
    expect(h.calls).toHaveLength(0);
    const auto = await h.service.check(false);
    expect(auto.status).toBe('idle');
    expect(h.calls).toHaveLength(0);
    const manual = await h.service.check(true);
    expect(manual.status).toBe('available');
    expect(h.calls).toHaveLength(1);
  });

  it('自动检查关闭：不排程；重新开启后立即排程；关闭后已排程的计时被清掉', async () => {
    const h = makeService(ok('1.0.3'));
    h.service.setAutoCheck(false);
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS * 2);
    expect(h.calls).toHaveLength(0);

    const on = h.service.setAutoCheck(true);
    expect(on.autoCheck).toBe(true);
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS);
    expect(h.calls).toHaveLength(1);

    h.service.setAutoCheck(false);
    await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
    expect(h.calls).toHaveLength(1);
  });

  it('仓库未配置：自动检查不启动，手动检查回 unknown', async () => {
    const h = makeService(ok('1.0.3'), { repo: '' });
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS);
    expect(h.calls).toHaveLength(0);
    const s = await h.service.check(true);
    expect(s.status).toBe('error');
    expect(s.error).toBe('unknown');
    expect(h.calls).toHaveLength(0);
  });
});

describe('ETag 与快照同源', () => {
  it('有快照才发 If-None-Match；304 保留快照与状态', async () => {
    const h = makeService(async (_url, init) => {
      if (init.headers?.['if-none-match']) return response(304);
      return response(200, { etag: 'W/"1.0.3"', json: releaseJson('1.0.3') });
    });
    await h.service.check(true);
    expect(h.calls[0]!.init.headers!['if-none-match']).toBeUndefined();
    const second = await h.service.check(true);
    expect(h.calls[1]!.init.headers!['if-none-match']).toBe('W/"1.0.3"');
    expect(second.status).toBe('available');
    expect(second.release!.version).toBe('1.0.3');
    expect(second.release!.body).toContain('v1.0.3');
    expect(second.lastCheckedAt).toBe(T0);
  });

  it('重启后（只有落盘快照）不发条件请求也能直接显示新版；手动失败不清快照', async () => {
    const first = makeService(ok('1.0.3'));
    await first.service.check(true);
    harnesses = harnesses.filter((x) => x !== first);

    const second = makeService(async () => {
      throw new TypeError('fetch failed');
    });
    const restored = second.service.state();
    expect(restored.status).toBe('available');
    expect(restored.release!.assets).toHaveLength(1);
    expect(second.calls).toHaveLength(0);

    const afterFail = await second.service.check(true);
    expect(afterFail.status).toBe('available');
    expect(afterFail.error).toBe('offline');
    expect(afterFail.release!.version).toBe('1.0.3');
  });

  it('没有快照却收到 304：按失败处理（绝不谎报最新）', async () => {
    const h = makeService(async () => response(304, { url: LATEST_URL }));
    const s = await h.service.check(true);
    expect(h.calls[0]!.init.headers!['if-none-match']).toBeUndefined();
    expect(s.status).toBe('error');
    expect(s.error).toBe('http');
    expect(s.release).toBeNull();
  });

  it('用户已升级到同版本或更高：快照不再构成更新', async () => {
    const h = makeService(ok('1.0.3'));
    await h.service.check(true);
    h.ports.currentVersion = () => '1.0.3';
    const s = h.service.state();
    expect(s.status).toBe('upToDate');
    expect(s.cardVisible).toBe(false);
  });
});

describe('限流回退与降级', () => {
  it('403 → 302 回退取 tag：降级快照、ETag 清空、下次不再发条件请求', async () => {
    const h = makeService(async (url) => {
      if (url === API_URL) return response(403);
      // 回退响应（HTML 重定向链的终点）即使带 ETag，也绝不能写进持久态：
      // 它对应的不是 API 的 release JSON，拿它做条件请求会把新版本当旧快照。
      return response(200, { url: `https://github.com/${REPO}/releases/tag/v1.0.4`, etag: 'W/"html-redirect"' });
    });
    const s = await h.service.check(true);
    expect(h.calls.map((c) => c.url)).toEqual([API_URL, LATEST_URL]);
    expect(h.calls[1]!.init.method).toBe('HEAD');
    expect(h.calls[1]!.init.redirect).toBe('follow');
    expect(h.calls[1]!.init.cache).toBe('no-store');
    expect(s.status).toBe('available');
    expect(s.degraded).toBe(true);
    expect(s.release!.version).toBe('1.0.4');
    expect(s.release!.assets).toEqual([]);
    expect(s.release!.body).toBe('');

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(persisted.etag).toBeNull();
    expect(persisted.degraded).toBe(true);

    await h.service.check(true);
    expect(h.calls[2]!.init.headers!['if-none-match']).toBeUndefined();
  });

  it('回退拿到同版本：保留既有完整快照与 ETag，不降级', async () => {
    let calls = 0;
    const h = makeService(async (url) => {
      calls += 1;
      if (url === API_URL) return calls === 1 ? response(200, { etag: 'W/"1.0.3"', json: releaseJson('1.0.3') }) : response(429);
      return response(200, { url: `https://github.com/${REPO}/releases/tag/v1.0.3` });
    });
    await h.service.check(true);
    const s = await h.service.check(true);
    expect(s.degraded).toBe(false);
    expect(s.release!.assets).toHaveLength(1);
    expect(s.release!.body).toContain('v1.0.3');
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(persisted.etag).toBe('W/"1.0.3"');
  });

  it('连续降级回退拿到同版本：degraded 仍为 true，不谎称已有完整快照', async () => {
    const h = makeService(async (url) =>
      url === API_URL ? response(403) : response(200, { url: `https://github.com/${REPO}/releases/tag/v1.0.3` }),
    );
    const first = await h.service.check(true);
    expect(first.degraded).toBe(true);
    expect(first.release!.assets).toEqual([]);
    const second = await h.service.check(true);
    expect(second.degraded).toBe(true);
    expect(second.release!.assets).toEqual([]);
    expect(second.release!.body).toBe('');
  });

  it('429 且回退落到 /releases（没有正式版）→ rateLimited', async () => {
    const h = makeService(async (url) =>
      url === API_URL ? response(429) : response(200, { url: `https://github.com/${REPO}/releases` }),
    );
    const s = await h.service.check(true);
    expect(s.status).toBe('error');
    expect(s.error).toBe('rateLimited');
  });

  it('500 且回退失败（网络抛错）→ http', async () => {
    const h = makeService(async (url) => {
      if (url === API_URL) return response(500);
      throw new TypeError('fetch failed');
    });
    const s = await h.service.check(true);
    expect(s.error).toBe('http');
    expect(h.logs.some((l) => l.msg === 'latest tag fallback failed')).toBe(true);
  });
});

describe('错误分类与静默', () => {
  it('网络抛错 → offline；JSON 解析失败 / 载荷非法 → invalidResponse', async () => {
    const offline = makeService(async () => {
      throw new TypeError('fetch failed');
    });
    expect((await offline.service.check(true)).error).toBe('offline');

    const badJson = makeService(async () => response(200, { jsonThrows: true }));
    expect((await badJson.service.check(true)).error).toBe('invalidResponse');

    const badPayload = makeService(async () => response(200, { json: { tag_name: '' } }));
    expect((await badPayload.service.check(true)).error).toBe('invalidResponse');

    const draft = makeService(async () => response(200, { json: releaseJson('9.9.9', { draft: true }) }));
    const s = await draft.service.check(true);
    expect(s.error).toBe('invalidResponse');
    expect(s.release).toBeNull();
  });

  it('后台失败静默：error 为 null、状态不变成 error，只记 debug 日志', async () => {
    const h = makeService(async () => {
      throw new TypeError('fetch failed');
    });
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS);
    const last = h.states.at(-1)!;
    expect(last.status).toBe('idle');
    expect(last.error).toBeNull();
    expect(last.manual).toBe(false);
    expect(h.logs.some((l) => l.level === 'debug' && l.msg === 'update check failed')).toBe(true);
    expect(h.logs.some((l) => l.level === 'warn' && l.msg === 'update check failed')).toBe(false);
  });

  it('单飞：并发检查只发一次请求', async () => {
    let resolveFetch: ((r: AppUpdateFetchResponse) => void) | undefined;
    const h = makeService(
      () =>
        new Promise<AppUpdateFetchResponse>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const p1 = h.service.check(true);
    const p2 = h.service.check(true);
    expect(h.calls).toHaveLength(1);
    expect(h.states.at(-1)!.status).toBe('checking');
    resolveFetch!(response(200, { etag: 'W/"1.0.3"', json: releaseJson('1.0.3') }));
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1.status).toBe('available');
    expect(s2.status).toBe('available');
    expect(h.calls).toHaveLength(1);
  });

  it('手动检查并入在途的后台检查：失败原因按手动口径呈现（不搭便车丢错误）', async () => {
    let rejectFetch: ((err: unknown) => void) | undefined;
    const h = makeService(
      () =>
        new Promise<AppUpdateFetchResponse>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS);
    expect(h.calls).toHaveLength(1);
    const manual = h.service.check(true);
    rejectFetch!(new TypeError('fetch failed'));
    const s = await manual;
    expect(h.calls).toHaveLength(1);
    expect(s.status).toBe('error');
    expect(s.error).toBe('offline');
  });

  it('推送端口抛错不影响检查结果', async () => {
    const h = makeService(ok('1.0.3'), {
      onState: () => {
        throw new Error('renderer gone');
      },
    });
    const s = await h.service.check(true);
    expect(s.status).toBe('available');
    expect(h.logs.some((l) => l.msg === 'push app update state failed')).toBe(true);
  });
});

describe('用户决策', () => {
  it('稍后提醒：24 小时内不弹，过期后重新弹；徽标（available）保留', async () => {
    const h = makeService(ok('1.0.3'));
    await h.service.check(false);
    const snoozed = h.service.snooze();
    expect(snoozed.cardVisible).toBe(false);
    expect(snoozed.status).toBe('available');
    expect(snoozed.snoozedUntil).toBe(T0 + APP_UPDATE_SNOOZE_MS);
    expect(h.service.state().cardVisible).toBe(false);

    vi.setSystemTime(T0 + APP_UPDATE_SNOOZE_MS - 1);
    expect(h.service.state().cardVisible).toBe(false);
    vi.setSystemTime(T0 + APP_UPDATE_SNOOZE_MS);
    expect(h.service.state().cardVisible).toBe(true);
  });

  it('收起卡片：本版本不再弹；更高版本出现时重新弹', async () => {
    let version = '1.0.3';
    const h = makeService(async () => response(200, { etag: `W/"${version}"`, json: releaseJson(version) }));
    await h.service.check(false);
    const hidden = h.service.hideCard();
    expect(hidden.cardVisible).toBe(false);
    expect(hidden.status).toBe('available');
    expect(h.service.state().cardVisible).toBe(false);

    version = '1.0.4';
    const next = await h.service.check(false);
    expect(next.cardVisible).toBe(true);
    expect(next.release!.version).toBe('1.0.4');
  });

  it('没有快照时收起卡片是 no-op', () => {
    const h = makeService(ok('1.0.3'));
    const s = h.service.hideCard();
    expect(s.cardVisible).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>).toMatchObject({ cardHiddenVersion: null });
  });

  it('跳过版本：整体不再提示；传 null 恢复；非法入参按恢复处理', async () => {
    const h = makeService(ok('1.0.3'));
    await h.service.check(false);
    const skipped = h.service.skip('v1.0.3');
    expect(skipped.status).toBe('upToDate');
    expect(skipped.cardVisible).toBe(false);
    expect(skipped.skippedVersion).toBe('1.0.3');

    const resumed = h.service.skip(null);
    expect(resumed.status).toBe('available');
    expect(resumed.cardVisible).toBe(true);
    expect(resumed.skippedVersion).toBeNull();

    const bogus = h.service.skip(42 as unknown as string);
    expect(bogus.skippedVersion).toBeNull();
  });

  it('手动检查发现新版不弹卡（结果在关于页就地显示）', async () => {
    const h = makeService(ok('1.0.3'));
    const s = await h.service.check(true);
    expect(s.status).toBe('available');
    expect(s.cardVisible).toBe(false);
    expect(s.manual).toBe(true);
  });
});

describe('聚焦补查节流', () => {
  it('失焦 ≥30 分钟且距上次自动检查 ≥30 分钟才补查', async () => {
    const h = makeService(ok('1.0.3'));
    h.service.getState();
    // 启动即聚焦（从未失焦）：回焦不触发
    h.service.noteFocus();
    expect(h.calls).toHaveLength(0);

    h.service.noteBlur();
    vi.setSystemTime(T0 + APP_UPDATE_FOCUS_MIN_GAP_MS - 1);
    h.service.noteFocus();
    expect(h.calls).toHaveLength(0);

    vi.setSystemTime(T0 + APP_UPDATE_FOCUS_MIN_GAP_MS);
    h.service.noteFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls).toHaveLength(1);

    // 30 分钟内再次失焦回焦：不重复打接口
    h.service.noteBlur();
    vi.setSystemTime(T0 + APP_UPDATE_FOCUS_MIN_GAP_MS * 2 - 1);
    h.service.noteFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls).toHaveLength(1);
  });

  it('刚自动检查过：失焦够久但距上次自动检查不足 30 分钟 → 回焦不补查', async () => {
    const h = makeService(ok('1.0.3'));
    h.service.noteBlur();
    h.service.getState();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_FIRST_CHECK_DELAY_MS);
    expect(h.calls).toHaveLength(1);
    // 失焦已满 30 分钟，但上次自动检查只过去 29 分 53 秒
    vi.setSystemTime(T0 + APP_UPDATE_FOCUS_MIN_GAP_MS + 1);
    h.service.noteFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls).toHaveLength(1);
  });

  it('自动检查关闭时回焦不补查', async () => {
    const h = makeService(ok('1.0.3'));
    h.service.setAutoCheck(false);
    h.service.getState();
    h.service.noteBlur();
    vi.setSystemTime(T0 + APP_UPDATE_FOCUS_MIN_GAP_MS * 2);
    h.service.noteFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls).toHaveLength(0);
  });
});

describe('外链白名单', () => {
  it('只放行 https + GitHub 域；openExternal 抛错回 false', async () => {
    const h = makeService(ok('1.0.3'));
    expect(await h.service.openDownload(`https://github.com/${REPO}/releases/download/v1.0.3/x.AppImage`)).toBe(true);
    expect(await h.service.openDownload('https://evil.example/x.exe')).toBe(false);
    expect(await h.service.openDownload('http://github.com/a/b.exe')).toBe(false);
    expect(await h.service.openDownload('file:///etc/passwd')).toBe(false);
    expect(await h.service.openDownload(undefined)).toBe(false);
    expect(h.opened).toEqual([`https://github.com/${REPO}/releases/download/v1.0.3/x.AppImage`]);

    h.ports.openExternal = () => {
      throw new Error('no browser');
    };
    expect(await h.service.openDownload('https://github.com/a')).toBe(false);
    expect(h.logs.some((l) => l.msg === 'open download url failed')).toBe(true);
  });

  it('发布页：优先快照地址，无快照回落仓库 latest；无仓库回 false', async () => {
    const h = makeService(ok('1.0.3'));
    expect(await h.service.openRelease()).toBe(true);
    expect(h.opened).toEqual([LATEST_URL]);
    await h.service.check(true);
    expect(await h.service.openRelease()).toBe(true);
    expect(h.opened.at(-1)).toBe(`https://github.com/${REPO}/releases/tag/v1.0.3`);

    const noRepo = makeService(ok('1.0.3'), { repo: '', filePath: join(dir, 'other.json') });
    expect(await noRepo.service.openRelease()).toBe(false);
    expect(noRepo.opened).toEqual([]);
  });
});

describe('落盘与损坏留证', () => {
  it('损坏文件：回落默认 + 留证副本，不抛', () => {
    writeFileSync(file, '{ "autoCheck": true, "snapshot": { "version": ', 'utf8');
    const h = makeService(ok('1.0.3'));
    expect(h.service.state().status).toBe('idle');
    expect(h.logs.some((l) => l.msg.includes('load failed'))).toBe(true);
    expect(readdirSync(dir).some((n) => n.startsWith('app-update.json.corrupt-'))).toBe(true);
  });

  it('落盘字段类型不对：消毒后回落默认，不留证（不是损坏，是旧版本写的）', () => {
    writeFileSync(file, JSON.stringify({ autoCheck: 'yes', snapshot: 'nope' }), 'utf8');
    const h = makeService(ok('1.0.3'));
    const s = h.service.state();
    expect(s.status).toBe('idle');
    expect(s.autoCheck).toBe(true);
    expect(readdirSync(dir).some((n) => n.includes('corrupt'))).toBe(false);
  });

  it('落盘失败（目录不存在）不抛：检查照常返回状态', async () => {
    // reportPersistError 会走真实 logger（无 Electron 运行时），这里只静音控制台镜像。
    const quiet = [vi.spyOn(console, 'error').mockImplementation(() => undefined), vi.spyOn(console, 'log').mockImplementation(() => undefined)];
    try {
      const h = makeService(ok('1.0.3'), { filePath: join(dir, 'missing', 'app-update.json') });
      const s = await h.service.check(true);
      expect(s.status).toBe('available');
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }
  });
});
