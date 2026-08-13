/**
 * KimiKapAdapter 模式两轴（permission / plan）单测。
 * 回归锚点 —— ① mapModeToKap/mapKapPerm 映射（plan 不再折叠进权限枚举）；
 * ② 两轴正交：setMode('yolo') 后进/出 plan，modes.update 的 current 恒为
 * 'yolo'，且写引擎的 profile 体不跨轴；③ 引擎自进 plan 回声（权限已锚
 * yolo）→ plan 顺从为 true、权限不被弹回；④ 权限回声矛盾 → 锚定 +
 * reassert 一次 POST 同写两键。
 * 不经真实 server：internals cast 桩掉 api（直记 POST 体），直调私有
 * syncModeFromEngine 驱动回声（同 OmpAdapter.test.ts 风格）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';
import { KimiKapAdapter, mapKapPerm, mapModeToKap } from './KimiKapAdapter';
import type { KapServerHost } from './KapServerHost';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：api 桩 / 会话 id / 回声入口。 */
type AdapterInternals = {
  sessionId: string;
  api(method: string, path: string, body?: Json): Promise<unknown>;
  syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean;
};

type ApiCall = { method: string; path: string; body?: Json };

function makeAdapter(): { adapter: KimiKapAdapter; as: AdapterInternals; events: EngineEvent[]; calls: ApiCall[] } {
  const events: EngineEvent[] = [];
  const calls: ApiCall[] = [];
  const adapter = new KimiKapAdapter({ host: {} as KapServerHost, cwd: '.' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.sessionId = 'sess-1';
  internals.api = async (method, path, body) => {
    calls.push({ method, path, body });
    return {};
  };
  return { adapter, as: internals, events, calls };
}

const modes = (events: EngineEvent[]) => events.filter((e) => e.type === 'modes.update');

describe('KAP 模式映射（plan 不折叠进权限枚举）', () => {
  it('mapModeToKap：default→manual、auto→auto、yolo→yolo', () => {
    expect(mapModeToKap('default')).toBe('manual');
    expect(mapModeToKap('auto')).toBe('auto');
    expect(mapModeToKap('yolo')).toBe('yolo');
  });

  it('mapKapPerm：auto/yolo 保留，manual/未知 → default', () => {
    expect(mapKapPerm('auto')).toBe('auto');
    expect(mapKapPerm('yolo')).toBe('yolo');
    expect(mapKapPerm('manual')).toBe('default');
    expect(mapKapPerm('whatever')).toBe('default');
  });
});

describe('KimiKapAdapter 模式两轴正交', () => {
  it('setMode 后进/出 plan：current 恒为权限档，profile 写体不跨轴', async () => {
    const { adapter, events, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    const seq = modes(events);
    expect(seq.map((e) => e.current)).toEqual(['yolo', 'yolo', 'yolo']);
    expect(seq.map((e) => e.planMode)).toEqual([false, true, false]);
    expect(seq.every((e) => e.available.join('/') === 'default/auto/yolo')).toBe(true);
    expect(calls.map((c) => c.body)).toEqual([
      { agent_config: { permission_mode: 'yolo' } },
      { agent_config: { plan_mode: true } },
      { agent_config: { plan_mode: false } },
    ]);
    await adapter.dispose();
  });

  it('引擎自进 plan 回声（权限已锚 yolo）：plan 顺从、权限不弹回、只 emit 一次', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setMode('yolo');
    events.length = 0;
    const changed = as.syncModeFromEngine({ perm: 'yolo', plan: true });
    expect(changed).toBe(true);
    const seq = modes(events);
    expect(seq).toHaveLength(1);
    expect(seq[0]?.current).toBe('yolo');
    expect(seq[0]?.planMode).toBe(true);
    expect(seq[0]?.available).toEqual(['default', 'auto', 'yolo']);
    await adapter.dispose();
  });

  it('权限回声矛盾（yolo+plan 已锚，回声 manual）：锚定不 emit，reassert 一次 POST 同写两键', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    events.length = 0;
    calls.length = 0;
    const changed = as.syncModeFromEngine({ perm: 'default', plan: true });
    expect(changed).toBe(false);
    expect(modes(events)).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.path).toBe('/sessions/sess-1/profile');
    expect(calls[0]?.body).toEqual({ agent_config: { permission_mode: 'yolo', plan_mode: true } });
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- buildContent

/**
 * buildContent 配额制回归锚点 —— kap-server JSON body 上限 1MiB（fastify
 * 默认 bodyLimit，超限 50001 整回合拒收）：小图照常内联；撑破配额的图改走
 * /files 上传 + {kind:'file', file_id} 引用（服务端同一条
 * compressImageForModel 管线，像素零损失）；上传失败退化路径附注；超长正文
 * 落盘临时文件换读取指引。
 */
import { mkdtempSync, readdirSync, readFileSync as readFile, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type ContentInternals = {
  buildContent(text: string, attachments?: string[]): Promise<Json[]>;
  uploadFile(path: string): Promise<{ id: string; name: string; media_type: string; size: number }>;
};

function makeContentAdapter(upload?: (path: string) => Promise<{ id: string; name: string; media_type: string; size: number }>) {
  const adapter = new KimiKapAdapter({ host: {} as KapServerHost, cwd: '.' }, () => undefined);
  const internals = adapter as unknown as ContentInternals;
  const uploads: string[] = [];
  internals.uploadFile = async (path) => {
    uploads.push(path);
    if (upload) return upload(path);
    return { id: `up-${uploads.length}`, name: path.split(/[\/]/).pop() ?? 'f', media_type: 'image/png', size: 1 };
  };
  return { adapter, as: internals, uploads };
}

describe('KimiKapAdapter buildContent 配额制（50001 修复）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kap-content-'));
  const putPng = (name: string, bytes: number): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.alloc(bytes, 7));
    return p;
  };

  it('小图内联 base64，不走上传', async () => {
    const { as, uploads } = makeContentAdapter();
    const p = putPng('small.png', 10 * 1024);
    const blocks = await as.buildContent('hi', [p]);
    expect(blocks[0]).toEqual({ type: 'text', text: 'hi' });
    expect(blocks[1]).toEqual({
      type: 'image',
      source: { kind: 'base64', media_type: 'image/png', data: readFile(p).toString('base64') },
    });
    expect(uploads).toEqual([]);
  });

  it('单张大图超配额 → /files 上传 + kind:file 引用', async () => {
    const { as, uploads } = makeContentAdapter();
    const p = putPng('big.png', 800 * 1024);
    const blocks = await as.buildContent('hi', [p]);
    expect(blocks[0]).toEqual({ type: 'text', text: 'hi' });
    expect(blocks[1]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'up-1' } });
    expect(uploads).toEqual([p]);
  });

  it('多张图按累积预算：第一张内联、第二张转上传', async () => {
    const { as, uploads } = makeContentAdapter();
    const a = putPng('a.png', 500 * 1024);
    const b = putPng('b.png', 500 * 1024);
    const blocks = await as.buildContent('hi', [a, b]);
    expect(blocks[1]?.type).toBe('image');
    expect((blocks[1]?.source as Json).kind).toBe('base64');
    expect(blocks[2]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'up-1' } });
    expect(uploads).toEqual([b]);
  });

  it('大图上传失败 → 退化路径附注，不丢附件信息', async () => {
    const { as } = makeContentAdapter(async () => {
      throw new Error('boom');
    });
    const p = putPng('fail.png', 800 * 1024);
    const blocks = await as.buildContent('hi', [p]);
    expect(blocks).toHaveLength(1);
    expect(String((blocks[0] as Json).text)).toContain(`[附件] ${p}`);
  });

  it('非图片附件照常走 /files file 块', async () => {
    const { as, uploads } = makeContentAdapter();
    const p = join(dir, 'doc.pdf');
    writeFileSync(p, Buffer.alloc(1024, 1));
    const blocks = await as.buildContent('hi', [p]);
    expect(uploads).toEqual([p]);
    expect((blocks[1] as Json).type).toBe('file');
    expect((blocks[1] as Json).file_id).toBe('up-1');
  });

  it('超长正文落盘临时文件 + 指引含路径，文件内容完整', async () => {
    const { as } = makeContentAdapter();
    const payloadDir = join(tmpdir(), 'cyberslots-kap-payloads');
    let before: string[] = [];
    try {
      before = readdirSync(payloadDir);
    } catch {
      /* 目录可能尚未创建 */
    }
    const text = '日'.repeat(320 * 1024); // ~960KB UTF-8
    const blocks = await as.buildContent(text, undefined);
    expect(blocks).toHaveLength(1);
    const note = String((blocks[0] as Json).text);
    expect(note).toContain('prompt-');
    const created = readdirSync(payloadDir).filter((n) => !before.includes(n));
    expect(created).toHaveLength(1);
    expect(readFile(join(payloadDir, created[0]!), 'utf8')).toBe(text);
    rmSync(join(payloadDir, created[0]!), { force: true });
  });
});
