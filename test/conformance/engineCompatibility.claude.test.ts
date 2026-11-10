/**
 * claude 事件级全管线（P1）：真实适配器解析 + 真实 fold/远程投影。
 *
 * 边界：claude 的回合起跑由 `prompt()` spawn CLI 触发，本文件不 spawn；用公开的
 * `ingestStreamLine` 把**真实 stream-json 帧**喂进同一条解析器，再走真实
 * `foldMessages` / `toRemoteMessages`。覆盖工具卡结构保留（diff/locations）与
 * 正文投影——这是 7b50f10b 类「终态把开卡结构冲掉」的 claude 版锚点。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

import type { EngineEvent } from '@shared/types';

import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';

const roots: string[] = [];
const adapters: ClaudeAdapter[] = [];

function makePipeline(): { adapter: ClaudeAdapter; driver: EngineTestDriver; events: readonly EngineEvent[] } {
  const root = mkdtempSync(join(tmpdir(), 'claude-conformance-'));
  roots.push(root);
  electronState.userData = join(root, 'user-data');
  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter({ cwd: root }, source.emit);
  adapters.push(adapter);
  const driver = new EngineTestDriver({
    adapter,
    engine: 'claude',
    sessionId: 'claude-conformance',
    cwd: root,
    eventSource: source,
  });
  return { adapter, driver, events: driver.events };
}

beforeEach(() => {
  electronState.userData = '';
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('claude 事件级全管线', () => {
  it('Edit 终态保留开卡 diff/locations，正文与远程工具卡同源', () => {
    const { adapter, driver } = makePipeline();
    const path = join(roots[0]!, 'src', 'a.ts');
    const toolUseId = 'tool-edit-1';

    adapter.ingestStreamLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'claude-fake-session',
        model: 'claude-fake',
      }),
    );
    adapter.ingestStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: toolUseId,
              name: 'Edit',
              input: { file_path: path, old_string: 'before', new_string: 'after' },
            },
          ],
        },
      }),
    );
    adapter.ingestStreamLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'updated' }] },
      }),
    );
    adapter.ingestStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'CLAUDE_PIPE_OK' }] },
      }),
    );

    const cards = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        event.type === 'tool.upsert' && event.toolCallId === toolUseId,
    );
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.at(-1)?.status).toBe('completed');
    expect(cards.some((card) => card.content?.diff?.path === path)).toBe(true);

    const foldedCard = driver.messages.find(
      (message) => message.kind === 'tool_call' && message.content?.diff?.path === path,
    );
    expect(foldedCard?.kind === 'tool_call' ? foldedCard.content?.diff : undefined).toEqual({
      path,
      oldText: 'before',
      newText: 'after',
    });

    expect(driver.finalize().violations).toEqual([]);
  });
});
