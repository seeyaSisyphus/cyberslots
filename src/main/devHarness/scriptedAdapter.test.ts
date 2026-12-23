import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import type { AdapterFactoryContext } from '../engine/session/sessionTypes';
import { createScriptedHarnessAdapter } from './scriptedAdapter';

let cwd = '';
let events: EngineEvent[] = [];
let ctx: AdapterFactoryContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'cs-scripted-adapter-'));
  events = [];
  ctx = {
    meta: {
      id: 'session-1',
      engine: 'kimi',
      title: 'Harness',
      cwd,
      chatMode: 'work',
      modelId: 'synthetic',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    },
    sink: (event) => events.push(event),
    adapterEpoch: 1,
  };
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('ScriptedHarnessAdapter', () => {
  it('确定性完成 prompt 并显式声明统计行', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'harness-kimi-session-1' });
    await adapter.prompt('hello');
    expect(events.map((event) => event.type)).toEqual(['turn.started', 'session.status', 'text.delta', 'turn.ended', 'session.status']);
    expect(events.find((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn', showStats: true });
  });

  it('WRITE 真实写入沙盒并拒绝路径逃逸', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('WRITE:notes/a.txt:payload');
    expect(readFileSync(join(cwd, 'notes', 'a.txt'), 'utf8')).toBe('payload');
    expect(events.some((event) => event.type === 'tool.upsert')).toBe(true);
    await adapter.prompt('WRITE:../escape.txt:no');
    expect(events.some((event) => event.type === 'error' && event.message.includes('escaped'))).toBe(true);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
  });

  it('SideChat 具备只读证明且 WRITE 不产生磁盘写入', async () => {
    ctx.meta.sidechat = true;
    const adapter = createScriptedHarnessAdapter(ctx);
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({ active: false, detail: 'not-live' });
    await adapter.start();
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({
      enforcement: 'approval-veto',
      active: true,
      toolMode: 'tools-disabled',
    });
    await adapter.prompt('WRITE:forbidden.txt:no');
    expect(existsSync(join(cwd, 'forbidden.txt'))).toBe(false);
    expect(events.some((event) => event.type === 'error' && event.message.includes('read-only sidechat'))).toBe(true);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({ active: false, detail: 'not-live' });
  });

  it('HANG 不伪造 turn.ended，cancel 才按中断结算', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('HANG forever');
    expect(events.some((event) => event.type === 'turn.ended')).toBe(false);
    await adapter.cancel();
    expect(events.find((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
  });

  it('REPLAY 拒绝沙盒外文件且不回显内容，失败回合仍收尾', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'cs-scripted-parent-'));
    try {
      const outside = join(parent, 'outside-secret.json');
      writeFileSync(outside, 'SENTINEL-NOT-JSON');
      const adapter = createScriptedHarnessAdapter(ctx);
      await adapter.prompt(`REPLAY:${outside}`);
      const error = events.find((event) => event.type === 'error');
      expect(error?.message).toContain('outside the session sandbox');
      expect(error?.message).not.toContain('SENTINEL');
      expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('REPLAY 校验形状与终止事件，归一当前 turnId 并过滤启动 status', async () => {
    const fixture = join(cwd, 'replay.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'session.status', status: 'starting' },
          { type: 'turn.started', turnId: 9 },
          { type: 'text.delta', turnId: 9, text: 'replayed' },
          { type: 'turn.ended', turnId: 9, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.start();
    await adapter.prompt(`REPLAY:${fixture}`);
    expect(events.map((event) => event.type)).toEqual([
      'turn.started',
      'session.status',
      'text.delta',
      'turn.ended',
      'session.status',
    ]);
    expect(events[2]).toMatchObject({ type: 'text.delta', turnId: 1, text: 'replayed' });
    expect(events[3]).toMatchObject({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    for (const invalid of [
      JSON.stringify({ events: [] }),
      JSON.stringify({ events: [{ type: 1 }] }),
      JSON.stringify({ events: [{ type: 'text.delta', turnId: 1, text: 'never ends' }] }),
      JSON.stringify({ nope: true }),
      '{not-json',
    ]) {
      events = [];
      writeFileSync(fixture, invalid);
      await adapter.prompt(`REPLAY:${fixture}`);
      expect(events.some((event) => event.type === 'error')).toBe(true);
      expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    }
  });

  it('REPLAY 取消/新 prompt 清理旧回放，合成 ID 跨回合不复用', async () => {
    const fixture = join(cwd, 'question.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'permission.request', optionIds: ['allow', 'deny'] },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const request = events.find((event) => event.type === 'permission.request');
    expect(request?.type === 'permission.request' && request.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    await adapter.cancel();
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
    events = [];
    await adapter.prompt('WRITE:a.txt:one');
    await adapter.prompt('WRITE:b.txt:two');
    const ids = events.filter((event) => event.type === 'tool.upsert').map((event) => event.toolCallId);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => !id?.includes('session-1-1') || id.startsWith('harness-write-'))).toBe(true);
  });

  it('REPLAY 丢弃危险 session.meta 字段与嵌套路径，不接受未知事件类型', async () => {
    const fixture = join(cwd, 'unsafe.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'session.meta', patch: { cwd: '/etc', worktree: { path: '/tmp' }, title: 'safe' } },
          { type: 'session.meta', patch: { cwd: '/etc' } },
          {
            type: 'tool.upsert',
            turnId: 1,
            toolName: 'workflow',
            status: 'completed',
            content: { workflow: { transcriptDir: '/etc', nested: { transcriptDir: '/root' } } },
          },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const metaEvents = events.filter((event) => event.type === 'session.meta');
    expect(metaEvents).toHaveLength(1);
    expect(metaEvents[0]).toMatchObject({ type: 'session.meta', patch: { title: 'safe' } });
    const tool = events.find((event) => event.type === 'tool.upsert');
    expect(tool?.type === 'tool.upsert' && JSON.stringify(tool.content)).not.toContain('/etc');
    expect(tool?.type === 'tool.upsert' && JSON.stringify(tool.content)).not.toContain('/root');

    for (const invalid of [
      JSON.stringify({ events: [{ type: 'turn.started' }, { type: 'evil.event' }, { type: 'turn.ended' }] }),
      JSON.stringify({ events: [{ type: 'turn.started' }, { type: 'text.delta', text: 1 }, { type: 'turn.ended' }] }),
      JSON.stringify({ events: [{ type: 'turn.started' }, { type: 'session.status' }, { type: 'turn.ended' }] }),
    ]) {
      events = [];
      writeFileSync(fixture, invalid);
      await adapter.prompt(`REPLAY:${fixture}`);
      expect(events.some((event) => event.type === 'error')).toBe(true);
      expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    }
  });

  it('REPLAY 保留 permission options 的 kind，并顺序回放多个 turn 与 permission', async () => {
    const fixture = join(cwd, 'multi.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          {
            type: 'permission.request',
            isQuestion: true,
            multiSelect: true,
            options: [
              { optionId: 'a', kind: 'allow_always', name: 'Always' },
              { optionId: 'b', kind: 'reject_once' },
            ],
          },
          { type: 'permission.resolved', optionId: 'a' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
          { type: 'session.status', status: 'idle' },
          { type: 'turn.started', turnId: 2 },
          { type: 'text.delta', turnId: 2, text: 'second' },
          { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' },
          { type: 'session.status', status: 'idle' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const request = events.find((event) => event.type === 'permission.request');
    expect(request?.type === 'permission.request' && request.options).toMatchObject([
      { optionId: 'a', kind: 'allow_always', name: 'Always' },
      { optionId: 'b', kind: 'reject_once', name: 'b' },
    ]);
    expect(request?.type === 'permission.request' && request.multiSelect).toBe(true);
    const requestId = request?.type === 'permission.request' ? request.requestId : '';
    await adapter.answerPermission(requestId, 'a');
    expect(events.filter((event) => event.type === 'turn.ended')).toMatchObject([
      { turnId: 1, stopReason: 'end_turn' },
      { turnId: 2, stopReason: 'end_turn' },
    ]);
    expect(events.filter((event) => event.type === 'text.delta')).toMatchObject([{ turnId: 2, text: 'second' }]);
  });

  it('REPLAY 跳过归一化摘要里不完整的 background 事件，避免破坏台账', async () => {
    const fixture = join(cwd, 'bg.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'background.status' },
          { type: 'background.task.upsert' },
          { type: 'text.delta', turnId: 1, text: 'ok' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    expect(events.some((event) => event.type === 'background.status')).toBe(false);
    expect(events.some((event) => event.type === 'background.task.upsert')).toBe(false);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
  });

  it('重启后局部序号从 1 起，由 SessionManager 的 turnIdBase 续号', async () => {
    ctx.startupFacts = { hasHistory: true, maxTurnId: 41 };
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('next');
    expect(events[0]).toMatchObject({ type: 'turn.started', turnId: 1 });
  });
});
