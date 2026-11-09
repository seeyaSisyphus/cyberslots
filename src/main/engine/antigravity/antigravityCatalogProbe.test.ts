/**
 * antigravityCatalogProbe — 目录探测的并发隔离（按 catalogKey 分键）。
 *
 * 根因（2026-11-09）：探针的 generation 与 inflight 都是**全局单槽**。两个账号槽
 * （或两个 CLI 身份）并发探测时，后启动的探测把全局代数顶高，先启动的探测即使
 * 成功也会被判「过期」而丢弃 —— 结果就是并发槽里总有一半目录永远不落地，
 * 直到下一次单独刷新。
 *
 * 本文件用假 `createProcess` 注入受控的 ACP 连接（**不 spawn 真 agy**），
 * 验证：不同 catalogKey 的探测各自提交目录；同一 catalogKey 的并发探测共用
 * 一次在途探测。
 */

import { describe, expect, it } from 'vitest';

import type { ClientSideConnection } from '@agentclientprotocol/sdk';

import { getAntigravityCatalog } from './antigravityCatalog';
import { warmAntigravityCatalog } from './antigravityCatalogProbe';
import type { AntigravityAcpProcess } from './AntigravityAcpProcess';
import type { AntigravityAccountEnvironment } from './accountEnvironment';
import type { AntigravitySpawnSpec } from './resolveAntigravity';

const spawn: AntigravitySpawnSpec = { command: 'agy', args: ['acp'], label: 'agy', installType: 'native' };

let probeSeq = 0;
function uniqueKey(label: string): string {
  probeSeq += 1;
  return `probe-test-${label}-${process.pid}-${probeSeq}`;
}

function account(slot: 1 | 2, catalogKey: string): AntigravityAccountEnvironment {
  return {
    slot,
    isolated: slot !== 1,
    credentialIsolated: true,
    acpArgs: ['acp'],
    catalogKey,
    ...(slot === 1 ? {} : { env: { ...process.env, GEMINI_HOME: `/tmp/${catalogKey}` } }),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface FakeProcessOptions {
  /** `session/new` 的闸门：用来精确编排并发顺序（不 resolve 就一直挂着）。 */
  newSessionGate?: Promise<void>;
  /** 本次探测返回的 canonical 模型（configOptions.model 的选项）。 */
  models?: string[];
  /** 只暴露 availableModels 的 variant 矩阵、不提供 configOptions.model 的形态。 */
  variantOnly?: string[];
}

function fakeProcess(options: FakeProcessOptions = {}): AntigravityAcpProcess {
  const models = options.models ?? ['model-a', 'model-b'];
  const advertised = options.variantOnly ?? models;
  const session = {
    sessionId: 'session-probe-1',
    configOptions: [
      ...(options.variantOnly
        ? []
        : [{
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: models.at(-1),
            options: models.map((slug) => ({ value: slug, name: slug })),
          }]),
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
    models: {
      currentModelId: advertised.at(-1),
      availableModels: advertised.map((slug) => ({ modelId: slug, name: slug })),
    },
  };
  const connection = {
    initialize: async () => ({ protocolVersion: 1 }),
    newSession: async () => {
      if (options.newSessionGate) await options.newSessionGate;
      return session;
    },
    unstable_setSessionModel: async () => ({}),
    loadSession: async () => session,
    setSessionConfigOption: async () => ({ configOptions: session.configOptions }),
    closeSession: async () => ({}),
  };
  return {
    connection: connection as unknown as ClientSideConnection,
    pid: undefined,
    stderrTail: [],
    dispose: async () => undefined,
  };
}

describe('warmAntigravityCatalog · 并发探测按 catalogKey 隔离', () => {
  it('★ 不同账号槽并发探测：先启动、后完成的探测结果不得被丢弃', async () => {
    const keyA = uniqueKey('slot1');
    const keyB = uniqueKey('slot2');
    const gateA = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      // 第一次创建 = 槽 1（先启动、被闸门挂住）；第二次 = 槽 2（后启动、立即完成）。
      return created === 1 ? fakeProcess({ newSessionGate: gateA.promise, models: ['model-a'] }) : fakeProcess({ models: ['model-b'] });
    };

    const probeA = warmAntigravityCatalog({
      account: account(1, keyA),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    });
    const probeB = warmAntigravityCatalog({
      account: account(2, keyB),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    });

    // 槽 2 先完成并提交目录；槽 1 此时仍挂在 session/new。
    const resultB = await probeB;
    expect(resultB).toMatchObject({ ok: true, cliIdentity: keyB });
    expect(getAntigravityCatalog(keyB)?.models.map((m) => m.slug)).toEqual(['model-b']);

    gateA.resolve();
    const resultA = await probeA;
    expect(resultA).toMatchObject({ ok: true, cliIdentity: keyA });
    // 旧实现：槽 2 的启动把全局代数顶到 2，槽 1 完成时被判过期 → 这里 undefined（红）。
    expect(getAntigravityCatalog(keyA)?.models.map((m) => m.slug)).toEqual(['model-a']);
  });

  it('同一 catalogKey 的并发探测共用一次在途探测（不重复 spawn）', async () => {
    const key = uniqueKey('same');
    const gate = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      return fakeProcess({ newSessionGate: gate.promise });
    };
    const options = {
      account: account(1, key),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    };
    const first = warmAntigravityCatalog(options);
    const second = warmAntigravityCatalog(options);
    expect(created).toBe(1);
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ ok: true, cliIdentity: key }),
      expect.objectContaining({ ok: true, cliIdentity: key }),
    ]);
    expect(created).toBe(1);
  });

  it('同一 catalogKey 的新探测仍可让旧探测的迟到结果失效（分键不弱化同键代际）', async () => {
    const key = uniqueKey('supersede');
    const gate = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      return created === 1
        ? fakeProcess({ newSessionGate: gate.promise, models: ['stale-model'] })
        : fakeProcess({ models: ['fresh-model'] });
    };
    const base = {
      account: account(1, key),
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    };
    // 旧探测（normal）先启动；新探测（force）不同 in-flight key，跑在它前面完成。
    const stale = warmAntigravityCatalog(base);
    const fresh = warmAntigravityCatalog({ ...base, force: true });
    await expect(fresh).resolves.toMatchObject({ ok: true, cliIdentity: key });
    expect(getAntigravityCatalog(key)?.models.map((m) => m.slug)).toEqual(['fresh-model']);

    gate.resolve();
    await expect(stale).resolves.toMatchObject({ ok: true, cliIdentity: key });
    // 迟到结果不得把更新的目录覆盖回旧模型。
    expect(getAntigravityCatalog(key)?.models.map((m) => m.slug)).toEqual(['fresh-model']);
  });

  it('只有 variant 矩阵、没有 configOptions.model 时目录仍折叠成 canonical 基名', async () => {
    const key = uniqueKey('variant');
    const result = await warmAntigravityCatalog({
      account: account(1, key),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess: () =>
        fakeProcess({
          variantOnly: [
            'gemini-4-argon-low',
            'gemini-4-argon-medium',
            'gemini-4-argon-high',
            // 基名自带 medium：没有同族 low/high 兄弟，必须保持整名。
            'gpt-oss-120b-medium',
          ],
        }),
    });
    expect(result).toMatchObject({ ok: true, cliIdentity: key });
    const catalog = getAntigravityCatalog(key);
    expect(catalog?.models.map((m) => m.slug)).toEqual(['gemini-4-argon', 'gpt-oss-120b-medium']);
    expect(catalog?.models[0]?.efforts).toEqual(['low', 'medium', 'high']);
  });
});
