/**
 * codexCatalogProbe 专项回归：
 *  - `model/list` 分页解析（过滤 hidden、去重、supportedReasoningEfforts / defaultReasoningEffort /
 *    inputModalities / isDefault / multiAgentVersion 归一化 + `models_cache.json` 窗口补齐）；
 *  - `account/read` 响应解析（chatgpt / apiKey / amazonBedrock / gcp / null）；
 *  - `account/read` 缺失（旧版 CLI）优雅降级保留模型目录；
 *  - 硬超时保护，不悬挂。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compatAudit } from '../compatAudit';
import { NdjsonRpc } from './rpc';
import {
  getCachedCodexRuntime,
  invalidateCodexRuntimeProbe,
  normalizeCodexAuthMode,
  parseCodexAccountReadResponse,
  parseCodexAuthStatusResponse,
  parseCodexModelListItems,
  probeCodexRuntimeAsync,
  readCodexModelsCacheWindows,
} from './codexCatalogProbe';

let home: string;

beforeEach(() => {
  invalidateCodexRuntimeProbe();
  home = mkdtempSync(join(tmpdir(), 'cs-codex-probe-'));
});

afterEach(() => {
  invalidateCodexRuntimeProbe();
  rmSync(home, { recursive: true, force: true });
});

describe('codexCatalogProbe 纯解析与缓存窗口', () => {
  it('解析 model/list 条目：过滤 hidden、去重、归一化 multiAgentVersion 并合入 models_cache.json 窗口', () => {
    writeFileSync(
      join(home, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-5.4', context_window: 272_000 },
          { slug: 'gpt-5.3-codex', context_window: 400_000 },
          { slug: 'bad-window', context_window: -1 },
        ],
      }),
      'utf8',
    );
    const windows = readCodexModelsCacheWindows(home);
    expect(windows.get('gpt-5.4')).toBe(272_000);
    expect(windows.get('gpt-5.3-codex')).toBe(400_000);
    expect(windows.has('bad-window')).toBe(false);

    const parsed = parseCodexModelListItems(
      [
        {
          id: 'm1',
          model: 'gpt-5.4',
          displayName: 'GPT-5.4',
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, { reasoningEffort: 'high' }],
          defaultReasoningEffort: 'high',
          inputModalities: ['text', 'IMAGE'],
          multiAgentVersion: 'v2',
        },
        {
          id: 'm1-dup',
          model: 'gpt-5.4',
          displayName: 'Duplicate should drop',
        },
        {
          id: 'm-hidden',
          model: 'gpt-hidden',
          hidden: true,
        },
        {
          id: 'gpt-5.3-codex',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
          multiAgentVersion: 'disabled',
        },
      ],
      windows,
    );

    expect(parsed).toEqual([
      {
        slug: 'gpt-5.4',
        displayName: 'GPT-5.4',
        contextWindow: 272_000,
        inputModalities: ['text', 'image'],
        efforts: ['low', 'high'],
        defaultEffort: 'high',
        multiAgentVersion: 'v2',
        isDefault: true,
      },
      {
        slug: 'gpt-5.3-codex',
        contextWindow: 400_000,
        efforts: ['medium'],
        multiAgentVersion: 'off',
      },
    ]);
  });

  it('models_cache.json 缺失或损坏时静默返回空映射', () => {
    expect(readCodexModelsCacheWindows(home).size).toBe(0);
    writeFileSync(join(home, 'models_cache.json'), '{not-json', 'utf8');
    expect(readCodexModelsCacheWindows(home).size).toBe(0);
  });

  it('解析 account/read：准确区分 chatgpt / apikey / none 与 requiresOpenaiAuth', () => {
    expect(parseCodexAccountReadResponse({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true })).toEqual({
      authMode: 'chatgpt',
      requiresOpenaiAuth: true,
    });
    expect(parseCodexAccountReadResponse({ account: { type: 'apiKey' }, requiresOpenaiAuth: true })).toEqual({
      authMode: 'apikey',
      requiresOpenaiAuth: true,
    });
    expect(parseCodexAccountReadResponse({ account: { type: 'amazonBedrock' } })).toEqual({
      authMode: 'apikey',
    });
    expect(parseCodexAccountReadResponse({ account: { type: 'gcp' } })).toEqual({
      authMode: 'apikey',
    });
    expect(parseCodexAccountReadResponse({ account: null, requiresOpenaiAuth: false })).toEqual({
      authMode: 'none',
      requiresOpenaiAuth: false,
    });
    expect(parseCodexAccountReadResponse(undefined)).toEqual({ authMode: 'none' });
  });

  it('解析纯本地 getAuthStatus 与 AuthMode camelCase/snake_case 归一化', () => {
    expect(parseCodexAuthStatusResponse({ authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true })).toEqual({
      authMode: 'chatgpt',
      requiresOpenaiAuth: true,
    });
    expect(parseCodexAuthStatusResponse({ authMethod: 'chatgptAuthTokens', authToken: null, requiresOpenaiAuth: true })).toEqual({
      authMode: 'chatgpt',
      requiresOpenaiAuth: true,
    });
    expect(parseCodexAuthStatusResponse({ authMethod: 'personalAccessToken', authToken: null, requiresOpenaiAuth: true })).toEqual({
      authMode: 'apikey',
      requiresOpenaiAuth: true,
    });
    expect(parseCodexAuthStatusResponse({ authMethod: null, authToken: null, requiresOpenaiAuth: false })).toEqual({
      authMode: 'none',
      requiresOpenaiAuth: false,
    });
    expect(normalizeCodexAuthMode('headers')).toBe('apikey');
    expect(normalizeCodexAuthMode('agentIdentity')).toBe('apikey');
    expect(normalizeCodexAuthMode('bedrockApiKey')).toBe('apikey');
    expect(normalizeCodexAuthMode('bedrockAccessKeys')).toBe('apikey');
    expect(normalizeCodexAuthMode('chatgpt_auth_tokens')).toBe('chatgpt');
    expect(normalizeCodexAuthMode('')).toBe('none');
  });
});

describe('probeCodexRuntimeAsync 分页、纯本地只读约束、缓存与并发竞态', () => {
  it('翻页拉取 model/list 并优先走纯本地 getAuthStatus（零网络调用，不调 account/read）', async () => {
    writeFileSync(
      join(home, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-5.4', context_window: 272_000 }] }),
      'utf8',
    );
    const seen: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const res = await probeCodexRuntimeAsync({
      home,
      requestRpc: async (method, params) => {
        seen.push({ method, params });
        if (method === 'model/list' && !params?.cursor) {
          return {
            data: [{ model: 'gpt-5.3-codex', defaultReasoningEffort: 'medium' }],
            nextCursor: 'page-2',
          };
        }
        if (method === 'model/list' && params?.cursor === 'page-2') {
          return {
            data: [{ model: 'gpt-5.4', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
            nextCursor: null,
          };
        }
        if (method === 'getAuthStatus') {
          return { authMethod: 'chatgptAuthTokens', authToken: null, requiresOpenaiAuth: true };
        }
        throw new Error(`unexpected method: ${method}`);
      },
    });

    expect(res.error).toBeUndefined();
    expect(res.authMode).toBe('chatgpt');
    expect(res.requiresOpenaiAuth).toBe(true);
    expect(res.models).toEqual([
      { slug: 'gpt-5.3-codex', defaultEffort: 'medium' },
      { slug: 'gpt-5.4', contextWindow: 272_000, efforts: ['high'], isDefault: true },
    ]);
    expect(seen).toEqual([
      { method: 'model/list', params: { includeHidden: false } },
      { method: 'model/list', params: { includeHidden: false, cursor: 'page-2' } },
      { method: 'getAuthStatus', params: { includeToken: false, refreshToken: false } },
    ]);
  });

  it('旧版 CLI 不支持 getAuthStatus 时回退只读 account/read（refreshToken: false）', async () => {
    const seen: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const res = await probeCodexRuntimeAsync({
      home,
      requestRpc: async (method, params) => {
        seen.push({ method, params });
        if (method === 'model/list') {
          return { data: [{ model: 'gpt-5.4', isDefault: true }] };
        }
        if (method === 'getAuthStatus') {
          throw new Error('Method not found');
        }
        if (method === 'account/read') {
          return { account: { type: 'chatgpt' }, requiresOpenaiAuth: true };
        }
        return {};
      },
    });
    expect(res.error).toBeUndefined();
    expect(res.authMode).toBe('chatgpt');
    expect(seen.map((s) => s.method)).toEqual(['model/list', 'getAuthStatus', 'account/read']);
    expect(seen[2]?.params).toEqual({ refreshToken: false });
  });

  it('账号探测均抛错或子预算超时时，保留已获取的 model/list 并标 authDegraded 且仅短缓存 60s（不锁死 5min 未登录）', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const p = probeCodexRuntimeAsync({
        home,
        version: '0.118.0',
        timeoutMs: 8_000,
        useCache: true,
        requestRpc: async (method) => {
          if (method === 'model/list') {
            calls += 1;
            return { data: [{ model: 'gpt-5.4', isDefault: true }] };
          }
          // 模拟 auth 探测挂死（如离线 account/read 网络阻塞）
          return new Promise<Record<string, unknown>>(() => undefined);
        },
      });
      // 仅推进账号子超时 2.5s（远小于整次 8s 超时）即可返回已拿到的目录
      await vi.advanceTimersByTimeAsync(2_600);
      const res = await p;
      expect(res.error).toBeUndefined();
      expect(res.authDegraded).toBe(true);
      expect(res.authMode).toBe('none');
      expect(res.models.map((m) => m.slug)).toEqual(['gpt-5.4']);
      expect(getCachedCodexRuntime(home, '0.118.0')).toBe(res);

      // 超过 60s 冷却后自动失效，允许自愈重试而非钉死 5 分钟
      await vi.advanceTimersByTimeAsync(61_000);
      expect(getCachedCodexRuntime(home, '0.118.0')).toBeUndefined();
      const healed = await probeCodexRuntimeAsync({
        home,
        version: '0.118.0',
        useCache: true,
        requestRpc: async (method) => {
          if (method === 'model/list') {
            calls += 1;
            return { data: [{ model: 'gpt-5.4', isDefault: true }] };
          }
          return { authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true };
        },
      });
      expect(calls).toBe(2);
      expect(healed.authMode).toBe('chatgpt');
      expect(healed.authDegraded).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('多 CODEX_HOME 并发探测彼此隔离缓存/单飞/代数，且无 version 入参时仍校验磁盘指纹', async () => {
    const homeB = mkdtempSync(join(tmpdir(), 'cs-codex-probe-b-'));
    try {
      const deferA = Promise.withResolvers<Record<string, unknown>>();
      const pA = probeCodexRuntimeAsync({
        home,
        version: '0.118.0',
        useCache: true,
        requestRpc: async (method) => {
          if (method === 'model/list') return deferA.promise;
          return { authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true };
        },
      });

      // homeB 并发完成，不得推进/驱逐 homeA 的代数与单飞
      const resB = await probeCodexRuntimeAsync({
        home: homeB,
        version: '0.118.0',
        useCache: true,
        requestRpc: async (method) => {
          if (method === 'model/list') return { data: [{ model: 'model-b', isDefault: true }] };
          return { authMethod: 'apiKey', authToken: null, requiresOpenaiAuth: true };
        },
      });
      expect(resB.models[0]?.slug).toBe('model-b');

      deferA.resolve({ data: [{ model: 'model-a', isDefault: true }] });
      const resA = await pA;
      expect(getCachedCodexRuntime(home)?.models[0]?.slug).toBe('model-a');
      expect(getCachedCodexRuntime(homeB)?.models[0]?.slug).toBe('model-b');
      expect(resA.authMode).toBe('chatgpt');

      // 即使调用 getCachedCodexRuntime(home) 不传 version，修改 auth.json 仍须使缓存立即失效
      writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apiKey' }), 'utf8');
      expect(getCachedCodexRuntime(home)).toBeUndefined();
      // homeB 未变，仍命中
      expect(getCachedCodexRuntime(homeB)?.models[0]?.slug).toBe('model-b');
    } finally {
      rmSync(homeB, { recursive: true, force: true });
    }
  });

  it('NdjsonRpc 对 skipRejectedMethodAudit 豁免 getAuthStatus 的 -32601（不触发 compatAudit 误报）', async () => {
    const recordSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const rpc = new NdjsonRpc(stdin, stdout, () => undefined, async () => ({}), {
      skipRejectedMethodAudit: new Set(['getAuthStatus']),
    });
    try {
      const p1 = rpc.request('getAuthStatus', { includeToken: false, refreshToken: false });
      stdout.write(`${JSON.stringify({ id: 1, error: { code: -32601, message: 'Method not found' } })}\n`);
      await expect(p1).rejects.toThrow('Method not found');
      expect(recordSpy).not.toHaveBeenCalled();

      // 非豁免方法的 -32601 仍正常留账
      const p2 = rpc.request('account/read', { refreshToken: false });
      stdout.write(`${JSON.stringify({ id: 2, error: { code: -32601, message: 'Method not found' } })}\n`);
      await expect(p2).rejects.toThrow('Method not found');
      expect(recordSpy).toHaveBeenCalledWith('codex', 'rejected-method', 'account/read', 'Method not found');
    } finally {
      rpc.close('test-done');
      recordSpy.mockRestore();
    }
  });

  it('探针期间 models_cache.json 被上游落盘更新后，以探针后指纹缓存不自失效（不二次 spawn）', async () => {
    let calls = 0;
    const requestRpc = async (method: string): Promise<Record<string, unknown>> => {
      if (method === 'model/list') {
        calls += 1;
        // 模拟上游 RefreshStrategy::OnlineIfUncached 在 model/list 期间落盘 models_cache.json
        writeFileSync(
          join(home, 'models_cache.json'),
          JSON.stringify({ models: [{ slug: 'gpt-5.4', context_window: 272_000 }] }),
          'utf8',
        );
        return { data: [{ model: 'gpt-5.4', isDefault: true }] };
      }
      if (method === 'getAuthStatus') {
        return { authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true };
      }
      return {};
    };

    const first = await probeCodexRuntimeAsync({ home, version: '0.118.0', requestRpc, useCache: true });
    expect(first.models).toEqual([{ slug: 'gpt-5.4', contextWindow: 272_000, isDefault: true }]);
    expect(calls).toBe(1);

    // 紧接着下一次异步探测与同步 getCachedCodexRuntime 必须直接命中缓存，不再触发第二次探针
    const second = await probeCodexRuntimeAsync({ home, version: '0.118.0', requestRpc, useCache: true });
    expect(second).toBe(first);
    expect(calls).toBe(1);
    expect(getCachedCodexRuntime(home, '0.118.0')).toBe(first);
  });

  it('force=true 超越在途旧探针时推进代数：迟到的旧探针不得把新缓存覆写回旧态', async () => {
    const firstDeferred = Promise.withResolvers<Record<string, unknown>>();
    const firstP = probeCodexRuntimeAsync({
      home,
      version: '0.118.0',
      useCache: true,
      requestRpc: async (method) => {
        if (method === 'model/list') return firstDeferred.promise;
        return { authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true };
      },
    });

    // 用户登出 Keyring 后立刻触发 force=true，且新探针先于旧探针完成
    const forced = await probeCodexRuntimeAsync({
      home,
      version: '0.118.0',
      force: true,
      useCache: true,
      requestRpc: async (method) => {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.5', isDefault: true }] };
        return { authMethod: null, authToken: null, requiresOpenaiAuth: true };
      },
    });
    expect(forced.authMode).toBe('none');
    expect(forced.models[0]?.slug).toBe('gpt-5.5');

    // 旧探针迟到落地（仍携带旧态 chatgpt / gpt-5.4），不得覆写 cachedEntry
    firstDeferred.resolve({ data: [{ model: 'gpt-5.4', isDefault: true }] });
    await firstP;

    expect(getCachedCodexRuntime(home, '0.118.0')).toEqual(forced);
  });

  it('RPC 挂死时触发硬超时并返回可降级失败结果（不抛未捕获异常）', async () => {
    vi.useFakeTimers();
    try {
      const p = probeCodexRuntimeAsync({
        home,
        timeoutMs: 50,
        requestRpc: () => new Promise<Record<string, unknown>>(() => undefined),
      });
      await vi.advanceTimersByTimeAsync(60);
      const res = await p;
      expect(res.models).toEqual([]);
      expect(res.authMode).toBe('none');
      expect(res.error).toContain('timed out');
    } finally {
      vi.useRealTimers();
    }
  });
});
