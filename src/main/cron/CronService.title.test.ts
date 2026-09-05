import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask } from '@shared/types';

const state = vi.hoisted(() => ({
  dir: '',
  aiTitle: '',
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../titleGen', () => ({
  generateTitle: vi.fn(async (_cfg: unknown, text: string) => state.aiTitle || `AI:${text.slice(0, 12)}`),
}));

import { CronService } from './CronService';
import { generateTitle } from '../titleGen';

const generateTitleMock = vi.mocked(generateTitle);
const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-title-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  state.aiTitle = '';
  dirs.push(state.dir);
  generateTitleMock.mockClear();
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeMeta(title: string) {
  return { id: 's1', title, engine: 'codex', cwd: '', chatMode: 'chat', modelId: '', permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1 };
}

function makeService(mode: 'program' | 'ai') {
  const sessions = {
    list: vi.fn(() => [makeMeta('新会话')]),
    hasSession: vi.fn(() => true),
    isArchived: vi.fn(() => false),
    isSessionBusy: vi.fn(() => false),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => undefined),
    rename: vi.fn((id: string, title: string) => {
      const meta = makeMeta(title);
      sessions.list = vi.fn(() => [meta]);
    }),
  };
  const settings = {
    get: vi.fn(() => ({
      titleGen: {
        mode,
        baseUrl: mode === 'ai' ? 'https://title.example/v1' : '',
        apiKey: mode === 'ai' ? 'sk-test' : '',
        model: mode === 'ai' ? 'title-model' : '',
      },
      notifications: { taskComplete: false, error: false },
    })),
  };
  const svc = new CronService(sessions as never, settings as never, { record: vi.fn(async () => undefined) } as never);
  return { svc, sessions, settings };
}

function task(): CronTask {
  return {
    id: 't1',
    name: '日报',
    cron: '',
    prompt: '帮我整理今天的代码改动并生成发布说明',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionId: 's1',
  };
}

describe('CronService first-prompt auto title', () => {
  it('绑定新会话的定时任务在 program 模式下直接落截取式标题', async () => {
    const { svc, sessions } = makeService('program');
    const run = (svc as unknown as { run: (t: CronTask) => Promise<void> }).run.bind(svc);
    await run(task());
    expect(sessions.rename).toHaveBeenCalledWith('s1', '帮我整理今天的代码改动并生成发布说明');
  });

  it('绑定新会话的定时任务在 AI 模式下等待 AI 标题覆盖', async () => {
    state.aiTitle = '整理代码改动';
    const { svc, sessions } = makeService('ai');
    const run = (svc as unknown as { run: (t: CronTask) => Promise<void> }).run.bind(svc);
    await run(task());
    await vi.waitFor(() => expect(sessions.rename).toHaveBeenCalledWith('s1', '整理代码改动'));
    expect(generateTitleMock).toHaveBeenCalledOnce();
  });
});
