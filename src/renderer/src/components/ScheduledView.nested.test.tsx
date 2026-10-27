// @vitest-environment jsdom
/**
 * ScheduledView.nested — 自动任务（W z-40）内嵌浮层的完整契约：
 * - FolderBrowser / Lightbox / RunDetail / SessionPicker 全部提升到 W root；
 * - 后开的嵌套层 seq 更大，airspace reason 精确 1 → 2 → 1；
 * - 排序菜单 / TimePicker 的 Esc 只关自身，不退出编辑态、不关 ScheduledView。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CronRun, CronTask, SessionMeta } from '@shared/types';
import { translate } from '../i18n';
import LayerRoot from '../layers/LayerRoot';
import { reset } from '../layers/layerStore';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import ScheduledView from './ScheduledView';

let container: HTMLDivElement;
let root: Root | null = null;

const TASK: CronTask = {
  id: 'task-nested',
  name: '嵌套宿主任务',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '嵌套浮层验证',
  engine: 'codex',
  cwd: 'D:\\repo',
  enabled: true,
  createdAt: 1,
  attachments: ['D:\\img.png'],
};

const RUN: CronRun = {
  id: 'run-nested',
  taskId: 'task-nested',
  firedAt: 1_700_000_000_000,
  trigger: 'schedule',
  status: 'done',
  endedAt: 1_700_000_001_000,
  items: [
    { sessionId: 's1', status: 'done' },
    { sessionId: 's2', status: 'done' },
  ],
};

function session(id: string, title: string): SessionMeta {
  return {
    id,
    title,
    engine: 'codex',
    cwd: 'D:\\repo',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

function stubBridge(): void {
  const bridge: Record<string, unknown> = {
    cronList: async () => useChatStore.getState().cronTasks,
    cronRunsList: async () => useChatStore.getState().cronRuns,
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
    fsBrowse: async () => ({
      path: 'D:\\',
      dirs: [{ name: 'repo', path: 'D:\\repo', mtime: 1 }],
      files: [],
    }),
    attachmentDataUrl: async () => 'data:image/png;base64,AAA',
    getPathForFile: () => '',
    engineConfigsGet: async () => ({
      codex: {
        catalogModels: [],
        reasoningEffort: undefined,
        model: '',
        multiAgentV2: false,
        multiAgent: false,
        agentsEnabled: false,
        exists: false,
      },
      kimi: { providers: [], exists: false },
      claude: { modelLabels: {}, installed: false },
      opencode: { installed: false },
      omp: { installed: false },
      antigravity: { installed: false },
      dsh: { installed: false },
    }),
    opencodeCatalogGet: async () => ({ models: [], defaults: {} }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [], presets: [] }),
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(bridge, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

async function mountScheduled(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <>
        <LayerRoot scope="window" />
        <LayerRoot scope="column" />
        <ScheduledView />
      </>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function surface(source: string): HTMLElement {
  const el = document.body.querySelector(`[data-layer-source="${source}"]`) as HTMLElement | null;
  expect(el, `surface ${source} 未渲染`).toBeTruthy();
  return el!;
}

function windowRoot(): HTMLElement {
  const el = document.body.querySelector('[data-layer-root="window"]') as HTMLElement | null;
  expect(el).toBeTruthy();
  return el!;
}

async function pressEscape(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

async function settleLeave(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 240));
  });
}

async function openEditForm(): Promise<void> {
  const pencil = document.body.querySelector('svg.lucide-pencil') as SVGElement | null;
  expect(pencil).toBeTruthy();
  await act(async () => {
    (pencil!.closest('button') as HTMLButtonElement).click();
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const btn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  expect(btn, `找不到按钮：${text}`).toBeTruthy();
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  reset();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
  stubBridge();
  useChatStore.setState({
    cronOpen: true,
    cronTasks: [TASK],
    cronRuns: [RUN],
    cronListSessionId: null,
    cronAttachSessionId: null,
    cronEditTask: null,
    sessions: [session('s1', '目标一'), session('s2', '目标二')],
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('ScheduledView.nested', () => {
  it('四个嵌套宿主全部提升到 W root，seq 递增，reason 精确 1→2→1', async () => {
    await mountScheduled();
    const scheduled = surface('view.scheduled');
    expect(scheduled.parentElement).toBe(windowRoot());
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    let lastSeq = Number(scheduled.dataset.layerSeq);

    await openEditForm();

    // FolderBrowser（W z-50）
    await act(async () => buttonByText(translate('cronPickFolder')).click());
    const folder = surface('folder.browser');
    expect(folder.parentElement).toBe(windowRoot());
    expect(folder.dataset.layerScope).toBe('window');
    expect(folder.dataset.layerPriority).toBe('50');
    expect(Number(folder.dataset.layerSeq)).toBeGreaterThan(lastSeq);
    lastSeq = Number(folder.dataset.layerSeq);
    expect(useAirspaceStore.getState().reasons.size).toBe(2);
    await pressEscape();
    await settleLeave();
    expect(document.body.querySelector('[data-layer-source="folder.browser"]')).toBeNull();
    expect(useChatStore.getState().cronOpen).toBe(true);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);

    // SessionPicker（W z-50）：切到绑定对话模式后打开
    await act(async () => buttonByText(translate('cronTargetBound')).click());
    await act(async () => buttonByText(translate('cronAddChat')).click());
    const picker = surface('cron.sessionPicker');
    expect(picker.parentElement).toBe(windowRoot());
    expect(picker.dataset.layerScope).toBe('window');
    expect(Number(picker.dataset.layerSeq)).toBeGreaterThan(lastSeq);
    lastSeq = Number(picker.dataset.layerSeq);
    expect(useAirspaceStore.getState().reasons.size).toBe(2);
    await pressEscape();
    await settleLeave();
    expect(document.body.querySelector('[data-layer-source="cron.sessionPicker"]')).toBeNull();
    expect(useChatStore.getState().cronOpen).toBe(true);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);

    // Lightbox（ColumnOverlay 在 W 父层里提升为 W）
    const thumb = document.body.querySelector('button[title="img.png"]') as HTMLButtonElement | null;
    expect(thumb).toBeTruthy();
    await act(async () => thumb!.click());
    const lightbox = surface('column.overlay');
    expect(lightbox.parentElement).toBe(windowRoot());
    expect(lightbox.dataset.layerScope).toBe('window');
    expect(lightbox.dataset.layerPriority).toBe('50');
    expect(Number(lightbox.dataset.layerSeq)).toBeGreaterThan(lastSeq);
    lastSeq = Number(lightbox.dataset.layerSeq);
    expect(useAirspaceStore.getState().reasons.size).toBe(2);
    await pressEscape();
    await settleLeave();
    expect(document.body.querySelector('[data-layer-source="column.overlay"]')).toBeNull();
    expect(useChatStore.getState().cronOpen).toBe(true);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);

    // RunDetail（W z-50 view）
    await act(async () => buttonByText(translate('cancel')).click());
    await act(async () => buttonByText('成功').click());
    const detail = surface('cron.runDetail');
    expect(detail.parentElement).toBe(windowRoot());
    expect(detail.dataset.layerScope).toBe('window');
    expect(detail.dataset.layerAirspaceKind).toBe('view');
    expect(Number(detail.dataset.layerSeq)).toBeGreaterThan(lastSeq);
    expect(useAirspaceStore.getState().reasons.size).toBe(2);
    await pressEscape();
    await settleLeave();
    expect(document.body.querySelector('[data-layer-source="cron.runDetail"]')).toBeNull();
    expect(useChatStore.getState().cronOpen).toBe(true);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
  });

  it('排序菜单 Esc 只关自身，FolderBrowser 与 ScheduledView 保留', async () => {
    await mountScheduled();
    await openEditForm();
    await act(async () => buttonByText(translate('cronPickFolder')).click());
    expect(surface('folder.browser')).toBeTruthy();

    const sortBtn = document.body.querySelector('button[aria-label="排序方式"]') as HTMLButtonElement | null;
    expect(sortBtn).toBeTruthy();
    await act(async () => sortBtn!.click());
    expect(document.body.textContent).toContain('名称 (A 到 Z)');
    await pressEscape();
    await settleLeave();
    expect(document.body.textContent).not.toContain('名称 (A 到 Z)');
    expect(document.body.querySelector('[data-layer-source="folder.browser"]')).toBeTruthy();
    expect(useChatStore.getState().cronOpen).toBe(true);
    // FolderBrowser 的 reason 仍在。
    expect(useAirspaceStore.getState().reasons.size).toBe(2);
  });

  it('TimePicker Esc 只关时间面板，编辑表单与 ScheduledView 保留', async () => {
    await mountScheduled();
    await openEditForm();
    // 时间点 chip（CronBuilder 默认 09:00）
    await act(async () => buttonByText('09:00').click());
    const panelBackdrop = document.body.querySelector('[data-airspace-safe="scheduled-view-overlay"]');
    expect(panelBackdrop).toBeTruthy();

    await pressEscape();
    expect(document.body.querySelector('[data-airspace-safe="scheduled-view-overlay"]')).toBeNull();
    expect(surface('view.scheduled')).toBeTruthy();
    expect(useChatStore.getState().cronOpen).toBe(true);
    // 编辑表单仍在（保存按钮存在）。
    expect(buttonByText(translate('save'))).toBeTruthy();
  });
});
