/**
 * @vitest-environment jsdom
 *
 * SessionCard 首页克制优化单测：
 * 1. cleanActivityText 纯文本净噪：剥除 markdown 标题符号、代码围栏、反引号，表格竖线转中点；
 * 2. hideFolder 属性控制：同名项目组/工作区组内展开时隐藏重复的 📁 <项目名>，相对时间上提至标题右侧；
 * 3. 未隐藏（置顶或平铺）时保留目录行（含多目录工作区 +N 胶囊）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionCard, cleanActivityText } from './SessionCard';
import type { SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('cleanActivityText 摘要纯呈现层净噪', () => {
  it('剥除 Markdown 标题符号并转义表格竖线为中点', () => {
    const raw = '### 部署完成 | 目标 | 构建时间戳 | 入口脚本 | 校验 |';
    expect(cleanActivityText(raw)).toBe('部署完成 · 目标 · 构建时间戳 · 入口脚本 · 校验');
  });

  it('剥除行内反引号与多余代码围栏', () => {
    const raw = '已再次推送，快速成功。 ```';
    expect(cleanActivityText(raw)).toBe('已再次推送，快速成功。');

    const raw2 = '从这张真机截图结合 `HomePage.tsx` / `App.tsx` 代码...';
    expect(cleanActivityText(raw2)).toBe('从这张真机截图结合 HomePage.tsx / App.tsx 代码...');
  });

  it('剥除粗体并处理空串', () => {
    expect(cleanActivityText('**重点提示**：继续')).toBe('重点提示：继续');
    expect(cleanActivityText('')).toBe('');
  });
});

describe('SessionCard hideFolder 降噪渲染', () => {
  let host: HTMLDivElement;
  let root: Root;

  const baseSession: SessionSummary = {
    id: 's-refine',
    title: '类型检查与单元测试',
    engine: 'claude',
    status: 'idle',
    cwd: '/workspace/cyberslots',
    updatedAt: Date.now() - 7 * 60 * 1000,
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
  } as SessionSummary;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ activeSwipeId: null, sessions: [], toast: null, dispatching: {}, digests: {} });
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('hideFolder=true 时隐藏重复的 📁 目录行，时间紧随标题', async () => {
    await act(async () => {
      root.render(
        <SessionCard
          session={baseSession}
          onOpen={vi.fn()}
          hideFolder={true}
        />,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('类型检查与单元测试');
    expect(text).toContain('7 分钟前');
    // 不渲染独立的 cyberslots 目录名
    expect(text).not.toContain('cyberslots');
  });

  it('hideFolder=false 时正常渲染 📁 cyberslots 目录行', async () => {
    await act(async () => {
      root.render(
        <SessionCard
          session={baseSession}
          onOpen={vi.fn()}
          hideFolder={false}
        />,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('类型检查与单元测试');
    expect(text).toContain('cyberslots');
    expect(text).toContain('7 分钟前');
  });

  it('含有赛马时，赛马标 🏇 位于时间左侧，确保时间恒定右对齐', async () => {
    const { makeTestRaceViewModel } = await import('@test/raceViewModelFixture');
    const race = makeTestRaceViewModel(
      {
        id: 'race-1',
        prompt: '测试赛马',
        stage: 'planning',
        parentSessionId: baseSession.id,
        sessions: {},
      },
      {},
      { includeBodies: false },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
    });

    await act(async () => {
      root.render(
        <SessionCard
          session={baseSession}
          onOpen={vi.fn()}
          hideFolder={true}
        />,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('🏇');
    expect(text).toContain('7 分钟前');
    const raceIndex = text.indexOf('🏇');
    const timeIndex = text.indexOf('7 分钟前');
    expect(raceIndex).toBeGreaterThan(-1);
    expect(timeIndex).toBeGreaterThan(raceIndex);
  });

  it('多目录工作区会话在 hideFolder=true 时依然隐藏目录行与 +1 胶囊，不与工作区组头重复', async () => {
    const wsSession: SessionSummary = {
      ...baseSession,
      workspaceRoots: ['/workspace/cyberslots', '/workspace/paseo'],
    };

    await act(async () => {
      root.render(
        <SessionCard
          session={wsSession}
          onOpen={vi.fn()}
          hideFolder={true}
        />,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('类型检查与单元测试');
    expect(text).toContain('7 分钟前');
    expect(text).not.toContain('cyberslots');
    expect(text).not.toContain('+1');
  });

  it('多目录工作区会话在 hideFolder=false（置顶或平铺）时正常渲染目录行与 +1 胶囊', async () => {
    const wsSession: SessionSummary = {
      ...baseSession,
      workspaceRoots: ['/workspace/cyberslots', '/workspace/paseo'],
    };

    await act(async () => {
      root.render(
        <SessionCard
          session={wsSession}
          onOpen={vi.fn()}
          hideFolder={false}
        />,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('类型检查与单元测试');
    expect(text).toContain('cyberslots');
    expect(text).toContain('+1');
    expect(text).toContain('7 分钟前');
  });
});
