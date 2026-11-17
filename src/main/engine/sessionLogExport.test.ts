import { makeTestAppSettings } from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { describe, expect, it } from 'vitest';

import type { AppSettings, SessionMeta, UnifiedMessage } from '@shared/types';

import { buildSessionLogBundle, filterSessionLogLines, redactSettingsSnapshot } from './sessionLogExport';
import { RuntimeWireRecorder } from './runtimeWire/recorder';

const meta = {
  id: 'app-s1',
  engineSessionId: 'engine-e1',
  engine: 'codex',
  title: '测试会话',
  cwd: '/tmp/proj',
  chatMode: 'work',
} as SessionMeta;

const appInfo = {
  name: 'CyberSlots',
  version: '0.0.0-test',
  electron: '30',
  chrome: '124',
  node: '20',
  platform: 'win32',
  arch: 'x64',
  locale: 'zh-CN',
  timezone: 'Asia/Shanghai',
  osType: 'Windows_NT',
  osRelease: '10',
  userData: '/u',
  logFileLevel: 'info',
} as const;

describe('buildSessionLogBundle · 运行期 wire 采集', () => {
  function bundleWith(engineWire?: { wire: string; snapshot: Record<string, unknown> }) {
    return buildSessionLogBundle({
      appInfo,
      meta,
      messages: [] as UnifiedMessage[],
      settings: {} as AppSettings,
      logFiles: {},
      compatAudit: [],
      ...(engineWire === undefined ? {} : { engineWire }),
    });
  }

  it('未开启采集时不带 engineWire 字段（默认关对导出包零影响）', () => {
    expect('engineWire' in bundleWith()).toBe(false);
  });

  it('开启时把候选夹具原样带进诊断包，且不含正文', () => {
    const rec = new RuntimeWireRecorder({ engine: 'codex', maxFrames: 10, now: () => 0 });
    rec.record('proc', 'out', { type: 'user', message: 'SECRET_PROMPT' });
    const exported = rec.exportFixture({ scenario: 'session-log-export' });
    const bundle = bundleWith(exported);
    expect(bundle.engineWire?.snapshot.source).toBe('runtime-capture');
    expect(bundle.engineWire?.wire.startsWith('//')).toBe(true);
    expect(JSON.stringify(bundle)).not.toContain('SECRET_PROMPT');
  });
});

describe('filterSessionLogLines', () => {
  const lines = [
    '{"level":"info","scope":"session","msg":"session created","data":{"sessionId":"app-s1"}}',
    '{"level":"warn","scope":"engine.codex","msg":"spawn slow","data":{}}',
    '{"level":"info","scope":"engine.kimi","msg":"kap ws closed","data":{"sessionId":"engine-e1"}}',
    '{"level":"info","scope":"settings","msg":"unrelated","data":{}}',
    'not json garbage mentioning app-s1',
  ];

  it('keeps sessionId / engineSessionId matches and warn|error lines', () => {
    const out = filterSessionLogLines({ 'main-2026-08-23.jsonl': lines }, ['app-s1', 'engine-e1']);
    const got = out['main-2026-08-23.jsonl'] ?? [];
    expect(got).toEqual([lines[0], lines[1], lines[2], lines[4]]);
  });

  it('caps per-file lines keeping the newest with a truncation marker', () => {
    const many = Array.from({ length: 10 }, (_, i) => `{"level":"warn","msg":"w${i}"}`);
    const out = filterSessionLogLines({ f: many }, ['app-s1'], 3, 16_384);
    const got = out.f ?? [];
    expect(got).toHaveLength(4);
    expect(got[0]).toContain('7 earlier line(s) truncated');
    expect(got[3]).toContain('w9');
  });

  it('truncates overlong lines', () => {
    const out = filterSessionLogLines({ f: [`{"level":"warn","msg":"${'x'.repeat(100)}"}`] }, ['app-s1'], 4000, 10);
    const got = out.f ?? [];
    expect(got[0]).toHaveLength(11);
    expect(got[0]?.endsWith('…')).toBe(true);
  });
});

describe('redactSettingsSnapshot', () => {
  it('masks sensitive keys recursively', () => {
    const settings = makeTestAppSettings({
      titleGen: { mode: 'ai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret', model: 'g' },
    });
    Reflect.set(settings, 'nested', { authToken: 't', keep: 1 });
    const out = redactSettingsSnapshot(settings) as Record<string, any>;
    expect(out.titleGen.apiKey).toBe('<redacted>');
    expect(out.titleGen.baseUrl).toBe('https://api.example.com/v1');
    expect(out.nested.authToken).toBe('<redacted>');
    expect(out.nested.keep).toBe(1);
  });

  it('reduces mcpServers/skills to id-level summaries without transport payloads', () => {
    const settings = makeTestAppSettings({
      mcpServers: [
        { id: 'a', name: 'A', transport: { type: 'stdio', command: 'npx', args: ['--token', 'x'], env: { K: 'v' } }, engines: { codex: true } },
      ],
      skills: [{ id: 's1', name: 'Skill', description: 'd', engines: { codex: true }, contentHash: 'h1', installedAt: 1, projections: [] }],
    });
    const out = redactSettingsSnapshot(settings) as Record<string, any>;
    expect(out.mcpServers[0]).toEqual({ id: 'a', name: 'A', engines: { codex: true } });
    expect(out.skills[0]).toEqual({ id: 's1', name: 'Skill' });
    expect(JSON.stringify(out)).not.toContain('npx');
  });
});

describe('buildSessionLogBundle', () => {
  it('assembles schema, session, messages and match ids', () => {
    const messages = [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }] as UnifiedMessage[];
    const bundle = buildSessionLogBundle({
      appInfo,
      meta,
      messages,
      settings: { themeMode: 'dark' } as AppSettings,
      logFiles: { 'main-2026-08-23.jsonl': ['{"level":"error","msg":"boom"}'] },
      compatAudit: Array.from({ length: 600 }, (_, i) => `c${i}`),
    });
    expect(bundle.schema).toBe('cyberslots-session-logs/1');
    expect(bundle.session.id).toBe('app-s1');
    expect(bundle.messages).toEqual(messages);
    expect(bundle.logs.matchIds).toEqual(['app-s1', 'engine-e1']);
    expect(bundle.logs.files['main-2026-08-23.jsonl']).toEqual(['{"level":"error","msg":"boom"}']);
    expect(bundle.compatAudit[0]).toBe('c100');
    expect(bundle.compatAudit).toHaveLength(500);
    expect(bundle.app.version).toBe('0.0.0-test');
  });
});
