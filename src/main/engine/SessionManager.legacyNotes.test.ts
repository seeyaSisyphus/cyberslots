/**
 * 文件链接报错历史遗留系统公告剥离回归测试。
 *
 * 用户报障（2026-10-01）：在会话中点击不存在的工作区文件链接后，聊天记录尾部
 * 连续追加了三条「在工作区内找不到文件: ~/.config/opencode/opencode.json」；
 * 用户反馈：「这个提示也不用持久话吧？ 弹个message就好了」。
 *
 * 契约：
 * 1. 瞬态操作报错改由全局轻量 Toast / Message 承载，绝不再写入消息流；
 * 2. 存量会话中此前已落盘的该类历史系统消息，在加载期（reconcilePersistedMessages）
 *    自动且幂等地剥离清除，自愈历史对话流。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

function writeMessages(id: string, messages: unknown[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-legacy-filelink-'));
  dirs.push(state.dir);
});

function metaOf(id: string, engine: EngineId): SessionMeta {
  return makeTestSessionMeta(id, engine, { modelId: 'default', createdAt: 0, updatedAt: 0 });
}

function makeSM(): SessionManager {
  return createTestSessionManager(state.dir).sm;
}

function injectSession(sm: SessionManager, id: string): void {
  sessionManagerSeam(sm).sessions.set(
    id,
    createTestLiveSession(metaOf(id, 'claude'), { adapter: makeFakeEngineAdapter() }),
  );
}

describe('文件链接历史遗留系统消息加载期剥离（reconcilePersistedMessages）', () => {
  it('★ 用户截图事故：连续多条「在工作区内找不到文件: ...」在加载时全部剥离自愈', () => {
    const sm = makeSM();
    injectSession(sm, 's1');

    const legacy = [
      { kind: 'user', id: 'u1', turnId: 1, text: '帮我配置模型', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '已备份原配置', createdAt: 2 },
      {
        kind: 'system',
        id: 'n1',
        turnId: -1,
        text: '在工作区内找不到文件: ~/.config/opencode/opencode.json',
        createdAt: 3,
      },
      {
        kind: 'system',
        id: 'n2',
        turnId: -1,
        text: '在工作区内找不到文件: ~/.config/opencode/opencode.json',
        createdAt: 4,
      },
      {
        kind: 'system',
        id: 'n3',
        turnId: -1,
        text: '在工作区内找不到文件: ~/.config/opencode/opencode.json',
        createdAt: 5,
      },
    ];

    writeMessages('s1', legacy);

    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(out.some((m) => 'text' in m && typeof m.text === 'string' && m.text.includes('在工作区内找不到文件'))).toBe(false);
  });

  it('英文版历史文件报错同样剥离，且保留正常的系统消息', () => {
    const sm = makeSM();
    injectSession(sm, 's1');

    const mixed = [
      {
        kind: 'system',
        id: 'n1',
        turnId: -1,
        text: 'File not found in workspace: ~/.config/opencode/opencode.json',
        createdAt: 1,
      },
      {
        kind: 'system',
        id: 'n2',
        turnId: -1,
        text: 'File is outside the current workspace: /etc/hosts',
        createdAt: 2,
      },
      {
        kind: 'system',
        id: 'n_valid',
        turnId: -1,
        text: '后台任务已完成：自动化测试',
        createdAt: 3,
      },
    ];

    writeMessages('s1', mixed);

    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['n_valid']);
  });

  it('★ 瞬态操作反馈（切模型/导出回执等）在加载期剥离，会话事实类公告原样保留', () => {
    const sm = makeSM();
    injectSession(sm, 's1');

    const mixed = [
      {
        kind: 'system',
        id: 'n_setmodel',
        turnId: -1,
        text: '⚠ 切换模型失败（gpt-5）：model not available',
        createdAt: 1,
      },
      {
        kind: 'system',
        id: 'n_export',
        turnId: -1,
        text: '已导出到：D:/tmp/chat.md',
        createdAt: 2,
      },
      {
        kind: 'system',
        id: 'n_cancel',
        turnId: -1,
        text: '⚠ 中止失败：engine refused',
        createdAt: 3,
      },
      {
        kind: 'system',
        id: 'n_compact_dsh',
        turnId: -1,
        text: '⚠️ 当前 dsh 模式未挂载 /compact（极简模式不含上下文压缩）',
        createdAt: 7,
      },
      // 保留面：会话事实类公告必须原样留下（翻旧对话时仍然有意义）。
      {
        kind: 'system',
        id: 'n_race',
        turnId: -1,
        text: '赛马成果已人工放行交付（最终方案 v2）。',
        createdAt: 4,
      },
      {
        kind: 'system',
        id: 'n_switch',
        turnId: -1,
        text: '🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…',
        createdAt: 5,
      },
      {
        kind: 'system',
        id: 'n_seed',
        turnId: -1,
        text: '⚠ omp 未能恢复自己的会话记录，已按新会话继续，并把本地历史重播为上下文：1/2 轮完整带上',
        createdAt: 6,
      },
    ];

    writeMessages('s1', mixed);

    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['n_race', 'n_switch', 'n_seed']);
  });

  it('★ 引擎内部工具面状态回显（xd://: mounted）历史残留加载期全部剥离', () => {
    const sm = makeSM();
    injectSession(sm, 's1');

    const mounted =
      'xd://: mounted mcp__chrome_devtools_click, mcp__chrome_devtools_close_page, ' +
      'mcp__chrome_devtools_drag, mcp__chrome_devtools_emulate';
    // 实测会话：冷启动 + 两次 idle-sweep 恢复 → 同一文本 3 份；另有 unmounted 形态。
    const legacy = [
      { kind: 'system', id: 'n_m1', turnId: -1, text: mounted, createdAt: 1 },
      { kind: 'user', id: 'u1', turnId: 1, text: '继续', createdAt: 2 },
      { kind: 'system', id: 'n_m2', turnId: -1, text: mounted, createdAt: 3 },
      { kind: 'system', id: 'n_m3', turnId: -1, text: mounted, createdAt: 4 },
      {
        kind: 'system',
        id: 'n_u1',
        turnId: -1,
        text: 'xd://: unmounted mcp__chrome_devtools_click',
        createdAt: 5,
      },
      // 保留面：普通公告与会话事实类公告原样留下。
      { kind: 'system', id: 'n_ok', turnId: -1, text: 'MCP 注入面降级', createdAt: 6 },
      {
        kind: 'system',
        id: 'n_switch',
        turnId: -1,
        text: '🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…',
        createdAt: 7,
      },
    ];

    writeMessages('s1', legacy);

    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['u1', 'n_ok', 'n_switch']);
    expect(out.some((m) => m.kind === 'system' && m.text.startsWith('xd://:'))).toBe(false);
  });

  it('普通回答或提问中提到该句子的非系统消息绝不被误删', () => {
    const sm = makeSM();
    injectSession(sm, 's1');

    const msgs = [
      {
        kind: 'assistant',
        id: 'a1',
        turnId: 1,
        text: '如果提示 在工作区内找不到文件：xxx，请检查相对路径。',
        createdAt: 1,
      },
    ];

    writeMessages('s1', msgs);

    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['a1']);
  });
});

describe('Kimi 首回合拆号产生的空统计加载期收敛', () => {
  it('剥离同时长、无输出、无用量的空 active 统计，保留真实后台统计且幂等', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    writeMessages('s1', [
      { kind: 'user', id: 'u1', turnId: 1, text: '提问', createdAt: 1 },
      { kind: 'text', id: 'a2', turnId: 2, text: '真实回答', streaming: false, createdAt: 2 },
      {
        kind: 'turn_end', id: 'real-bg', turnId: 2, stopReason: 'background', engine: 'kimi',
        durationMs: 378_686, usage: { inputTokens: 100, outputTokens: 10 }, createdAt: 3,
      },
      {
        kind: 'turn_end', id: 'ghost-active', turnId: 1, stopReason: 'end_turn', engine: 'kimi',
        durationMs: 378_767, createdAt: 4,
      },
    ]);

    expect(sm.getMessages('s1').map((m) => m.id)).toEqual(['u1', 'a2', 'real-bg']);
    expect(sm.getMessages('s1').map((m) => m.id)).toEqual(['u1', 'a2', 'real-bg']);
  });

  it('空 active 自身有可见输出时保留统计；非 Kimi 消息不误删', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    const real = {
      kind: 'turn_end', id: 'real-bg', turnId: 2, stopReason: 'background', engine: 'kimi',
      durationMs: 378_686, usage: { inputTokens: 100, outputTokens: 10 }, createdAt: 3,
    };
    writeMessages('s1', [
      { kind: 'text', id: 'a2', turnId: 2, text: '真实回答', streaming: false, createdAt: 2 },
      real,
      { kind: 'text', id: 'a1', turnId: 1, text: '本轮也有输出', streaming: false, createdAt: 3 },
      { kind: 'turn_end', id: 'keep-active', turnId: 1, stopReason: 'end_turn', engine: 'kimi', durationMs: 378_767, createdAt: 4 },
      { kind: 'text', id: 'a4', turnId: 4, text: 'Claude 的真实回答', streaming: false, createdAt: 4 },
      { ...real, id: 'other-bg', turnId: 4, engine: 'claude' },
      { kind: 'turn_end', id: 'keep-other', turnId: 3, stopReason: 'end_turn', engine: 'claude', durationMs: 378_767, createdAt: 5 },
    ]);

    expect(sm.getMessages('s1').some((m) => m.id === 'keep-active')).toBe(true);
    expect(sm.getMessages('s1').some((m) => m.id === 'keep-other')).toBe(true);
  });
});

describe('退役引擎（qoder）历史会话加载与只读保护', () => {
  it('含 qoder 会话的 sessions.json 可恢复历史，warmUp 静默跳过，prompt 返回明确只读报错', async () => {
    writeFileSync(
      join(state.dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'qoder-old-1',
          engine: 'qoder',
          title: 'Legacy Qoder Chat',
          cwd: state.dir,
          chatMode: 'chat',
          modelId: 'qoder-hub/Ultimate-200K',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 2,
          pinned: false,
        },
      ]),
      'utf8',
    );
    writeMessages('qoder-old-1', [
      { kind: 'user', id: 'qu1', turnId: 1, text: '历史提问', createdAt: 1 },
      { kind: 'text', id: 'qa1', turnId: 1, text: '历史回答', streaming: false, createdAt: 2 },
    ]);

    const sm = makeSM();
    expect(sm.list().some((m) => m.id === 'qoder-old-1')).toBe(true);
    expect(sm.getMessages('qoder-old-1').map((m) => m.id)).toEqual(['qu1', 'qa1']);

    await expect(sm.warmUp('qoder-old-1')).resolves.toBeUndefined();
    await expect(sm.prompt('qoder-old-1', '继续')).rejects.toThrow(/retired|已退役/);
  });
});
