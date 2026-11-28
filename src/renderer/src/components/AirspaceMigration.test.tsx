// @vitest-environment jsdom
/**
 * airspace 迁移契约测试（Phase 2）：
 * - 五个漏网浮层 + 全局确认层都经 OverlaySurface/useAirspaceLayer 自动登记；
 * - 密码气泡只在面板内挂载登记（global 弹出态不登记）；
 * - view 级组件（设置/用量/定时/归档）在源码层保留 useAirspaceLayer('view')；
 * - 工作流/赛马/文件夹选择/赛马发令等以源码形状锚定迁移结果。
 *
 * 原生 WebContentsView 的层叠无法在 jsdom 证明；这里证明的是「登记契约」与
 * 「不再回退成逐信号接线」。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WebPermissionAsk } from '@shared/webBrowser';
import { useAirspaceStore } from '../store/airspaceStore';
import { useWebAcceptStore } from '../store/webAcceptStore';
import { useWebExternalAnnotateStore } from '../store/webExternalAnnotateStore';
import { useWebPasswordStore } from '../store/webPasswordStore';
import { useWebPermissionStore } from '../store/webPermissionStore';
import { useWebSendGateStore } from '../store/webSendGateStore';
import WebPermissionDialog from './WebPermissionDialog';
import WebSendConfirmDialog from './WebSendConfirmDialog';
import WebAcceptCompareDialog from './WebAcceptCompareDialog';
import WebExternalAnnotateDialog from './WebExternalAnnotateDialog';
import WebPasswordSaveDialog from './WebPasswordSaveDialog';
import SelectionViewerModal from './SelectionViewerModal';
import WorkspaceDialog from './WorkspaceDialog';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
}

function reasons(): { kind: string; source: string }[] {
  return [...useAirspaceStore.getState().reasons.values()].map((r) => ({ kind: r.kind, source: r.source }));
}

function src(file: string): string {
  return readFileSync(join(process.cwd(), 'src/renderer/src/components', file), 'utf8');
}

const ASK: WebPermissionAsk = {
  requestId: 'perm-1',
  sessionId: 's1',
  origin: 'https://example.test',
  permission: 'geolocation',
};

beforeEach(() => {
  act(() => {
    useAirspaceStore.getState().clear();
    useWebPermissionStore.setState({ pending: null });
    useWebSendGateStore.setState({ pending: null });
    useWebAcceptStore.setState({ compare: null });
    useWebExternalAnnotateStore.setState({ phase: null });
    useWebPasswordStore.setState({ pending: null });
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => useAirspaceStore.getState().clear());
});

describe('全局浮层自动登记', () => {
  it('WebPermissionDialog：pending → overlay reason，关闭后释放', async () => {
    await mount(<WebPermissionDialog />);
    expect(reasons()).toEqual([]);
    await act(async () => {
      useWebPermissionStore.setState({ pending: ASK });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.permission' }]);
    await act(async () => {
      useWebPermissionStore.setState({ pending: null });
    });
    // 离场动画期间 reason 必须保活（surface 仍挂载），动画结束后才释放。
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.permission' }]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(reasons()).toEqual([]);
  });

  it('WebSendConfirmDialog：pending → web.sendGate', async () => {
    await mount(<WebSendConfirmDialog />);
    await act(async () => {
      useWebSendGateStore.setState({
        pending: {
          kind: 'annotations',
          n: 1,
          n2: 0,
          url: 'https://example.test',
          ownership: 'external',
          hits: [],
          resolve: () => undefined,
        },
      });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.sendGate' }]);
  });

  it('WebAcceptCompareDialog：compare → web.acceptCompare', async () => {
    await mount(<WebAcceptCompareDialog />);
    await act(async () => {
      useWebAcceptStore.setState({
        compare: { sessionId: 's1', batchId: 'b1', itemId: 'i1', phase: 'loading' },
      });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.acceptCompare' }]);
  });

  it('WebExternalAnnotateDialog：phase → web.extAnnotate', async () => {
    await mount(<WebExternalAnnotateDialog />);
    await act(async () => {
      useWebExternalAnnotateStore.setState({ phase: 'pick', sessionId: 's1' });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.extAnnotate' }]);
  });

  it('WebPasswordSaveDialog：面板内挂载登记；global 弹出态不登记', async () => {
    await mount(<WebPasswordSaveDialog />);
    await act(async () => {
      useWebPasswordStore.setState({ pending: { requestId: 'p1', origin: 'https://a.test', username: 'u' } });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.passwordAsk' }]);

    // 卸载面板内实例，换 global 挂载。
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    act(() => useAirspaceStore.getState().clear());
    await mount(<WebPasswordSaveDialog anchor="global" />);
    expect(reasons()).toEqual([]);
  });

  it('SelectionViewerModal：open → window 模式 portal 到 body + reason', async () => {
    await mount(<SelectionViewerModal open onClose={() => undefined} selections={[]} />);
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'selection.viewer' }]);
    const overlay = document.querySelector('body > div.fixed.inset-0') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('modal-backdrop');
    expect(overlay.className).not.toContain('bg-black/');
  });

  it('WorkspaceDialog：无宿主时就地 fixed、不登记；有宿主时列内也不登记', async () => {
    await mount(<WorkspaceDialog open onClose={() => undefined} />);
    // 无 ChatView 即无 dock：column 模式就地渲染 fixed，不登记 airspace reason。
    expect(reasons()).toEqual([]);
    expect(document.querySelector('div.fixed.inset-0')).not.toBeNull();
  });
});

describe('源码形状锚点（迁移不得回退）', () => {
  it('WorkflowRail / FolderBrowserModal / RaceSetup 使用 OverlaySurface window', () => {
    for (const [file, source] of [
      ['WorkflowRail.tsx', 'workflow.rail'],
      ['FolderBrowserModal.tsx', 'folder.browser'],
      ['race/RaceSetup.tsx', 'race.setup'],
    ] as const) {
      const text = src(file);
      expect(text, file).toContain('<OverlaySurface');
      expect(text, file).toContain('mode="window"');
      expect(text, file).toContain(`source="${source}"`);
    }
    // 根级 body portal 已移除；FolderBrowserModal 仅保留内部排序菜单的 portal。
    expect(src('WorkflowRail.tsx')).not.toContain('createPortal(');
    expect(src('race/RaceSetup.tsx')).not.toContain('createPortal(');
    expect(src('FolderBrowserModal.tsx')).toContain('data-airspace-safe="folder-browser-sort-menu"');
  });

  it('WorkspaceDialog 使用 OverlaySurface column 且遮罩层为纯透明（bg-transparent，契约 289）', () => {
    const text = src('WorkspaceDialog.tsx');
    expect(text).toContain('mode="column"');
    expect(text).toContain('source="workspace.dialog"');
    expect(text).toContain('bg-transparent');
    expect(text).not.toContain('bg-black/');
  });

  it('顶栏通知中心 / 设备负载 / 控制状态浮层使用 PopoverSurface（不再裸 fixed / body portal）', () => {
    for (const [file, source] of [
      ['NotificationCenterButton.tsx', 'source="header.notification"'],
      ['DeviceOverloadBadge.tsx', 'source="header.deviceOverload"'],
      ['ControlStatusBadges.tsx', 'source={`header.control.${desc.kind}`}'],
    ] as const) {
      const text = src(file);
      expect(text, file).toContain('<PopoverSurface');
      expect(text, file).toContain(source);
      expect(text, file).not.toContain('fixed inset-0');
    }
  });

  it('view 级组件登记 view reason（不渲染提示）', () => {
    const expected: [string, string][] = [
      ['SettingsView.tsx', "useAirspaceLayer(mounted && !!settings, 'view', 'view.settings')"],
      ['UsageView.tsx', "useAirspaceLayer(mounted, 'view', 'view.usage')"],
      ['ScheduledView.tsx', 'source="view.scheduled"'],
      ['ArchivedView.tsx', "useAirspaceLayer(mounted, 'view', 'view.archived')"],
    ];
    for (const [file, needle] of expected) {
      expect(src(file), file).toContain(needle);
    }
    const scheduled = src('ScheduledView.tsx');
    expect(scheduled).toContain('airspaceKind="view"');
    expect(scheduled).not.toContain('useAirspaceLayer(');
  });

  it('WebBrowserPanel 不再消费 sendGate/password/acceptCompare/race/dockMenu 信号', () => {
    const text = src('WebBrowserPanel.tsx');
    for (const dead of [
      'sendGateOpen',
      'passwordAskOpen',
      'acceptCompareOpen',
      'raceOverlay',
      'dockMenusOpen',
      'legacyOverlayOpen',
      'dockMenuCount',
    ]) {
      expect(text, dead).not.toContain(dead);
    }
    expect(text).toContain("useAirspaceLayer(reviewVisible || errorReviewOpen, 'overlay', 'web.review')");
  });
});
