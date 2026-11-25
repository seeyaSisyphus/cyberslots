/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineCliVersionsSnapshot } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { CompatAuditCard } from './SettingsEngineCards';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;
const rollbackMock = vi.fn();
const cancelMock = vi.fn();
const versionsGetMock = vi.fn();

const claudeCliSnap: EngineCliVersionsSnapshot = {
  versions: [
    {
      engine: 'claude',
      current: '9.9.5',
      latest: '9.9.5',
      state: 'current',
      channel: 'npm',
      package: '@anthropic-ai/claude-code',
      anchorRoot: '/opt/npm-global',
      testedVersion: '2.1.331',
      rollbackTargets: [
        {
          version: '2.1.331',
          source: 'previous',
          method: 'npm',
          command: 'npm install -g --prefix "/opt/npm-global" @anthropic-ai/claude-code@2.1.331',
        },
      ],
    },
  ],
  updating: [],
  queued: [],
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  rollbackMock.mockReset();
  cancelMock.mockReset();
  versionsGetMock.mockReset();
  (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
    openIn: vi.fn(),
    engineCliRollback: rollbackMock,
    engineCliUpdateCancel: cancelMock,
    engineCliVersionsGet: versionsGetMock,
    engineConfigsGet: vi.fn(async () => ({})),
  };
  const state = useChatStore.getState();
  useChatStore.setState({
    ...state,
    settings: { ...(state.settings ?? {}), language: 'zh' },
    compatAudit: null,
    cliVersions: null,
    refreshEngineConfigs: (async () => ({})) as never,
  } as never);
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container.remove();
  useChatStore.setState({ compatAudit: null, cliVersions: null });
  vi.restoreAllMocks();
});

async function renderCard(engine?: 'claude' | 'omp'): Promise<void> {
  root = createRoot(container);
  await act(async () => {
    root!.render(<CompatAuditCard engine={engine} />);
    await Promise.resolve();
  });
}

async function clickBtn(label: string): Promise<void> {
  const btn = [...document.body.querySelectorAll('button')].find((b) =>
    (b.textContent ?? '').includes(label),
  );
  if (!btn) throw new Error(`button not found: ${label}`);
  await act(async () => {
    btn.click();
    await Promise.resolve();
  });
}

describe('CompatAuditCard 一键回退急救入口', () => {
  it('存在兼容异常且具备 rollbackTargets 时显示回退按钮，点击经弹窗确认后调用 engineCliRollback', async () => {
    rollbackMock.mockResolvedValue({ ok: true, engine: 'claude', action: 'rollback', from: '9.9.5', to: '2.1.331' });
    versionsGetMock.mockResolvedValue(claudeCliSnap);

    useChatStore.setState({
      compatAudit: {
        engines: {
          claude: [{ kind: 'unknown-event', detail: 'stream.v2', count: 3, firstTs: 1, lastTs: 2 }],
        },
        logFile: '/tmp/compat-audit.jsonl',
      },
      cliVersions: claudeCliSnap,
    });

    await renderCard();
    const text = document.body.textContent ?? '';
    expect(text).toContain('回退到 v2.1.331');
    expect(text).toContain('当前 v9.9.5 · 最近实测 v2.1.331');

    await clickBtn('回退到 v2.1.331');
    expect(document.body.textContent ?? '').toContain('回退引擎 CLI');

    await clickBtn('确认回退到 v2.1.331');
    expect(rollbackMock).toHaveBeenCalledWith('claude', '2.1.331');
    expect(versionsGetMock).toHaveBeenCalledWith(true);
  });

  it('引擎子页回退失败时就地显示错误详情、重试与关闭（绝不静默吞错）', async () => {
    rollbackMock.mockResolvedValue({
      ok: false,
      engine: 'claude',
      action: 'rollback',
      code: 'busy',
      message: '外部实例正在运行，请先关闭',
    });
    versionsGetMock.mockResolvedValue(claudeCliSnap);
    useChatStore.setState({
      compatAudit: {
        engines: {
          claude: [{ kind: 'unknown-event', detail: 'stream.v2', count: 1, firstTs: 1, lastTs: 2 }],
        },
        logFile: '/tmp/compat-audit.jsonl',
      },
      cliVersions: claudeCliSnap,
    });

    await renderCard('claude');
    await clickBtn('回退到 v2.1.331');
    await clickBtn('确认回退到 v2.1.331');

    const text = document.body.textContent ?? '';
    expect(text).toContain('回退失败');
    expect(text).toContain('外部实例正在运行，请先关闭');
    expect(text).toContain('重试');
  });

  it('引擎忙排队回退时展示「排队中 + 取消排队 + 自动回退提示」，点击取消排队调 engineCliUpdateCancel', async () => {
    rollbackMock.mockResolvedValue({
      ok: false,
      queued: true,
      engine: 'claude',
      action: 'rollback',
      blockers: 1,
    });
    cancelMock.mockResolvedValue(true);
    versionsGetMock
      .mockResolvedValueOnce({ ...claudeCliSnap, queued: ['claude'], queuedRollingBack: ['claude'] })
      .mockResolvedValue(claudeCliSnap);

    useChatStore.setState({
      compatAudit: {
        engines: {
          claude: [{ kind: 'unknown-event', detail: 'stream.v2', count: 1, firstTs: 1, lastTs: 2 }],
        },
        logFile: '/tmp/compat-audit.jsonl',
      },
      cliVersions: claudeCliSnap,
    });

    await renderCard('claude');
    await clickBtn('回退到 v2.1.331');
    await clickBtn('确认回退到 v2.1.331');

    const text = document.body.textContent ?? '';
    expect(text).toContain('排队中');
    expect(text).toContain('取消排队');
    expect(text).toContain('回合结束后自动回退');

    await clickBtn('取消排队');
    expect(cancelMock).toHaveBeenCalledWith('claude');
  });

  it('不可自动回退的渠道（native / path）不画假按钮，改为诚实提示手动降级；cliVersions 缺失时自动补拉', async () => {
    versionsGetMock.mockResolvedValue({
      versions: [
        {
          engine: 'omp',
          current: '99.0.0',
          latest: '99.0.0',
          state: 'current',
          channel: 'path',
          testedVersion: '19.1.1',
        },
      ],
      updating: [],
      queued: [],
    } satisfies EngineCliVersionsSnapshot);
    useChatStore.setState({
      compatAudit: {
        engines: {
          omp: [{ kind: 'parse-error', detail: 'bad frame', count: 1, firstTs: 1, lastTs: 2 }],
        },
        logFile: '/tmp/compat-audit.jsonl',
      },
      cliVersions: null,
    });

    await renderCard('omp');
    expect(versionsGetMock).toHaveBeenCalledWith(false);
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('回退到 v');
    expect(text).toContain('当前安装形态不支持自动回退，如需降级请手动安装 v19.1.1');
  });
});
