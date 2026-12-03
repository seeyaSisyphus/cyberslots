/**
 * P1.1 / P1.2 跨 8 引擎方言收口验证：
 *  1. 8/8 引擎均实现 `DialectCensusAware`（`asDialectCensusAware(adapter)`），
 *     注入未知帧后必须产出 `ProtocolIssue(kind='unknown')` 且普查计数 `frames[...]` ≥ 1；
 *  2. 8/8 `*WireDecoder.ts` 均有真实生产 import（非 test 文件引用），无死 façade；
 *  3. `codex` 不再在方言目录 `codex/dialect/` 外保留 `KNOWN_IGNORED_*` 开关表。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { asDialectCensusAware, type FacetedEngineAdapter } from '../EngineAdapter';
import { setProtocolIssueObserver, type ProtocolIssue } from './protocolIssue';
import { createAntigravityHarness } from '../antigravity/fixtures/fakeAgent';
import { FakePiChannel } from '../pi/fixtures/fakeChannel';
import { PiAdapter } from '../pi/PiAdapter';
import {
  createFakeClaudeSession,
  createFakeCodexSession,
  createFakeDshSession,
  createFakeKimiSession,
  createFakeOmpSession,
  createFakeOpencodeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = resolve(HERE, '..');

function collectProdFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'fixtures' || entry.name === '__fixtures__') continue;
      out.push(...collectProdFiles(full));
      continue;
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts') || entry.name.endsWith('.spec.ts')) continue;
    out.push(full);
  }
  return out;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  setProtocolIssueObserver(undefined);
  await Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => undefined)));
});

describe('P1.1 / P1.2: 8/8 dialect census, unknown-frame issue, and WireDecoder production wiring', () => {
  it('all 8 *WireDecoder.ts modules have at least one production import and codex has no duplicate catalog outside dialect/', () => {
    const prodFiles = collectProdFiles(ENGINE_ROOT);
    const wireDecoders = prodFiles.filter((file) => /WireDecoder\.ts$/u.test(file));
    expect(wireDecoders.length).toBe(8);

    for (const decoderPath of wireDecoders) {
      const base = basename(decoderPath, '.ts');
      const importers = prodFiles.filter(
        (file) => file !== decoderPath && new RegExp(`['"][^'"]*${base}['"]`, 'u').test(readFileSync(file, 'utf8')),
      );
      expect(importers.length, `${decoderPath} must have >=1 production import`).toBeGreaterThanOrEqual(1);
    }

    const codexNonDialect = collectProdFiles(join(ENGINE_ROOT, 'codex')).filter(
      (file) => !file.replaceAll('\\', '/').includes('/codex/dialect/'),
    );
    for (const file of codexNonDialect) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/KNOWN_IGNORED_/u);
    }
  });

  it('all 8 engines emit ProtocolIssue(unknown) and record census counts on unknown inbound frames', async () => {
    const observed: ProtocolIssue[] = [];
    setProtocolIssueObserver((issue) => observed.push(issue));
    const assertCensus = (
      adapter: FacetedEngineAdapter,
      engine: string,
      expectedFrameKey: string,
      expectedIssueDetail: string = expectedFrameKey,
    ) => {
      const aware = asDialectCensusAware(adapter);
      expect(aware, `${engine} must implement DialectCensusAware`).toBeDefined();
      const snap = aware!.getDialectCensus();
      expect(snap.engine).toBe(engine);
      expect(snap.totalFrames).toBeGreaterThanOrEqual(1);
      const matchEntry = Object.entries(snap.frames).find(([k]) => k.includes(expectedFrameKey));
      expect(matchEntry, `${engine} census should record ${expectedFrameKey}`).toBeDefined();
      expect(matchEntry![1].classification).toBe('unknown');
      expect(matchEntry![1].count).toBeGreaterThanOrEqual(1);
      expect(
        observed.some((i) => i.engine === engine && i.kind === 'unknown' && i.detail.includes(expectedIssueDetail)),
        `${engine} must emit ProtocolIssue(unknown) for ${expectedIssueDetail}`,
      ).toBe(true);
    };

    // 1. antigravity
    const agy = createAntigravityHarness({
      promptHandler: `
        result(message.id, { stopReason: 'future_agy_probe_reason' });
      `,
    });
    cleanups.push(agy.cleanup);
    await agy.adapter.start();
    await agy.adapter.prompt('hi');
    assertCensus(agy.adapter, 'antigravity', 'future_agy_probe_reason', 'unknown prompt stopReason');
    // 2. claude
    const claude = createFakeClaudeSession();
    cleanups.push(() => claude.dispose());
    await claude.start();
    await claude.push({ type: 'future_claude_probe_event', probe: 1 });
    assertCensus(claude.adapter, 'claude', 'future_claude_probe_event');

    // 3. codex
    const codex = createFakeCodexSession();
    cleanups.push(() => codex.dispose());
    await codex.start();
    await codex.pushNotification('future/codex_probe_event', { probe: 1 });
    assertCensus(codex.adapter, 'codex', 'future/codex_probe_event');

    // 4. dsh
    const dsh = createFakeDshSession();
    cleanups.push(() => dsh.dispose());
    await dsh.start();
    dsh.pushFollowWire({ type: 'event', event: { type: 'future/dsh_probe_event', seq: 1, data: { probe: 1 } } });
    assertCensus(dsh.adapter, 'dsh', 'future/dsh_probe_event');

    // 5. kimi
    const kimi = createFakeKimiSession();
    cleanups.push(() => kimi.dispose());
    await kimi.start();
    await kimi.pushWsFrame({ type: 'future.kap.probe', session_id: 'sess-1', probe: 1 });
    assertCensus(kimi.adapter, 'kimi', 'future.kap.probe');

    // 6. omp
    const omp = createFakeOmpSession();
    cleanups.push(() => omp.dispose());
    await omp.start();
    omp.emitFrame({ type: 'future_omp_probe_event', probe: 1 });
    assertCensus(omp.adapter, 'omp', 'future_omp_probe_event');

    // 7. opencode
    const oc = createFakeOpencodeSession();
    cleanups.push(() => oc.dispose());
    await oc.start();
    oc.pushSse('future.opencode.probe', { probe: 1 });
    assertCensus(oc.adapter, 'opencode', 'future.opencode.probe');

    // 8. pi
    const piChannel = new FakePiChannel();
    const piAdapter = new PiAdapter(
      {
        cwd: '.',
        permissionMode: 'default',
        sessionDir: '/tmp/pi-dialect-test',
        turnTimeoutMin: 0,
        createChannel: (opts) => piChannel.attach(opts),
        probeVersion: () => '1.6.0',
        resolveSpawn: (args) => ({ command: 'pi', args }),
      },
      () => undefined,
    );
    cleanups.push(() => piAdapter.dispose());
    await piAdapter.start();
    piChannel.emit({ type: 'future_pi_probe_event', probe: 1 });
    assertCensus(piAdapter, 'pi', 'future_pi_probe_event');
  });
});
