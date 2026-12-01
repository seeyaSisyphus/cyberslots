// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

/**
 * `toggleFoldProfile`（Ctrl/Cmd+O 会话级临时切换）的写入规则：
 * ① 无覆盖时按设置档位取反；② 切换结果与设置档位一致时**删除覆盖键**
 * （回到跟随设置，不留同值假覆盖）；③ 覆盖只影响本会话、按会话当前引擎解析
 * （会话切引擎后跟随新引擎）；④ 纯内存，不写 settings。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';

import { useChatStore } from './chatStore';

const meta = (id: string, engine: SessionMeta['engine']): SessionMeta => ({
  id,
  engine,
  title: id,
  cwd: '',
  chatMode: 'work',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

function seed(settings: Partial<AppSettings>, sessions: SessionMeta[] = [meta('s1', 'codex'), meta('s2', 'claude')]): void {
  useChatStore.setState({
    sessions,
    settings: settings as AppSettings,
    foldProfileOverride: {},
  });
}

afterEach(() => {
  useChatStore.setState({ sessions: [], settings: null, foldProfileOverride: {} });
});

describe('toggleFoldProfile — 会话级临时档位', () => {
  it('设置未开启时切到详细，覆盖只落在本会话', () => {
    seed({});
    expect(useChatStore.getState().toggleFoldProfile('s1')).toBe('verbose');
    expect(useChatStore.getState().foldProfileOverride).toEqual({ s1: 'verbose' });
  });

  it('再切一次回到设置档位 → 删除覆盖键（跟随设置，不留同值覆盖）', () => {
    seed({});
    useChatStore.getState().toggleFoldProfile('s1');
    expect(useChatStore.getState().toggleFoldProfile('s1')).toBe('standard');
    expect(useChatStore.getState().foldProfileOverride).toEqual({});
  });

  it('设置里该引擎已开启：先切到标准，再切回 = 设置档位 → 删除键', () => {
    seed({ verboseTranscript: { codex: true } });
    expect(useChatStore.getState().toggleFoldProfile('s1')).toBe('standard');
    expect(useChatStore.getState().foldProfileOverride).toEqual({ s1: 'standard' });
    expect(useChatStore.getState().toggleFoldProfile('s1')).toBe('verbose');
    expect(useChatStore.getState().foldProfileOverride).toEqual({});
  });

  it('按会话当前引擎解析：同设置下 s1(codex 开) 与 s2(claude 关) 起手方向不同', () => {
    seed({ verboseTranscript: { codex: true } });
    expect(useChatStore.getState().toggleFoldProfile('s1')).toBe('standard');
    expect(useChatStore.getState().toggleFoldProfile('s2')).toBe('verbose');
    expect(useChatStore.getState().foldProfileOverride).toEqual({ s1: 'standard', s2: 'verbose' });
  });

  it('会话切引擎后按新引擎重算（覆盖仍优先，取反基线换成新引擎档位）', () => {
    seed({ verboseTranscript: { codex: true, claude: false } });
    useChatStore.getState().toggleFoldProfile('s1'); // codex 开 → 覆盖 standard
    // 会话切到 claude（设置里关）：当前生效档位 = 覆盖 standard → 取反 verbose。
    useChatStore.setState({ sessions: [meta('s1', 'claude'), meta('s2', 'claude')] });
    expect(useChatStore.getState().toggleFoldProfile('s1')).toBe('verbose');
    expect(useChatStore.getState().foldProfileOverride).toEqual({ s1: 'verbose' });
  });

  it('切换不写设置（纯内存态，刷新后回到跟随设置）', async () => {
    seed({ verboseTranscript: { codex: false } });
    const before = useChatStore.getState().settings;
    useChatStore.getState().toggleFoldProfile('s1');
    expect(useChatStore.getState().settings).toBe(before);
  });
});
