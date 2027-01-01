/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SeedSourceMessage } from '@shared/raceSeed';
import { useRaceSeedController } from './useRaceSeedController';

type Api = ReturnType<typeof useRaceSeedController>;

function Harness(props: Parameters<typeof useRaceSeedController>[0] & { onReady: (a: Api) => void }) {
  const api = useRaceSeedController(props);
  useEffect(() => { props.onReady(api); });
  return null;
}

const msg = (id: string, text: string, withReply = true): SeedSourceMessage[] => [
  { id: `${id}-u`, kind: 'user', text },
  ...(withReply ? [{ id: `${id}-a`, kind: 'text' as const, text: 'assistant answer' }] : []),
];

describe('useRaceSeedController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('manages open reset, incremental merge, edits, toggles, and conversation fallback', async () => {
    let api!: Api;
    const render = (open: boolean, sourceMessages: SeedSourceMessage[], prompt = '') =>
      act(async () => {
        root.render(
          <Harness
            open={open}
            sourceMessages={sourceMessages}
            lang="zh"
            prompt={prompt}
            onReady={(a) => (api = a)}
          />,
        );
      });

    await render(false, msg('1', 'Build feature A'));
    await render(true, msg('1', 'Build feature A'));
    expect(api.withContext).toBe(true);
    expect(api.seedMode).toBe('user-only');
    expect(api.seedItems).toHaveLength(1);
    const id1 = api.seedItems[0]!.id;

    // Toggle / edit / switch to conversation mode
    await act(async () => {
      api.onEditSeedItem(id1, 'Edited feature A');
      api.onToggleSeedItem(id1);
      api.onToggleSeedAssistant(id1);
      api.setSeedMode('conversation');
    });
    expect(api.seedMode).toBe('conversation');

    // Incremental merge keeps edited item while adding second item
    await render(true, [...msg('1', 'Build feature A'), ...msg('2', 'Build feature B')]);
    expect(api.seedItems).toHaveLength(2);
    expect(api.seedItems[0]!.text).toBe('Edited feature A');

    // Prompt change reclassifies untouched entries & toggleAll touches all
    await render(true, [...msg('1', 'Build feature A'), ...msg('2', 'Build feature B')], 'Build feature B');
    await act(async () => {
      api.onToggleAllSeedItems(false);
    });
    expect(api.seedItems.every((x) => !x.checked)).toBe(true);

    // Losing assistant output reverts mode from 'conversation' back to 'user-only'
    await render(true, msg('3', 'User only', false));
    expect(api.seedMode).toBe('user-only');

    // Closing resets seedOpened for next open
    await render(false, []);
  });

  it('uses prebuiltItems when supplied and preserves user edits/toggles across refreshes', async () => {
    let api!: Api;
    const render = (
      open: boolean,
      sourceMessages: SeedSourceMessage[],
      prebuiltItems?: Parameters<typeof useRaceSeedController>[0]['prebuiltItems'],
    ) =>
      act(async () => {
        root.render(
          <Harness
            open={open}
            sourceMessages={sourceMessages}
            prebuiltItems={prebuiltItems}
            lang="zh"
            prompt=""
            onReady={(a) => (api = a)}
          />,
        );
      });

    const fullBatch = [
      { id: 'u1', text: '早期需求一', kind: 'normal' as const, checked: true, assistantText: '早期分析', fileCount: 1, includeAssistant: true },
      { id: 'u2', text: '近期需求二', kind: 'normal' as const, checked: true, assistantText: '近期分析', fileCount: 2, includeAssistant: true },
    ];
    await render(true, msg('2', '近期需求二'), fullBatch);
    expect(api.seedItems.map((it) => it.id)).toEqual(['u1', 'u2']);

    await act(async () => {
      api.onEditSeedItem('u1', '手改后的早期需求一');
      api.onToggleSeedItem('u2');
    });

    // 服务端刷新追加第 3 轮时，保留第 1 轮编辑与第 2 轮取消勾选
    const refreshedBatch = [
      ...fullBatch,
      { id: 'u3', text: '新增需求三', kind: 'normal' as const, checked: true },
    ];
    await render(true, msg('2', '近期需求二'), refreshedBatch);
    expect(api.seedItems.map((it) => it.id)).toEqual(['u1', 'u2', 'u3']);
    expect(api.seedItems[0]!.text).toBe('手改后的早期需求一');
    expect(api.seedItems[1]!.checked).toBe(false);
    expect(api.seedItems[2]!.checked).toBe(true);
  });

  it('staged-auto modes isolate only write-tool turns by default and keep pure discussion turns', async () => {
    let api!: Api;
    const render = (workflowMode: Parameters<typeof useRaceSeedController>[0]['workflowMode']) =>
      act(async () => {
        root.render(
          <Harness
            open
            sourceMessages={[]}
            prebuiltItems={[
              {
                id: 'disc-1',
                text: '方案 A 和方案 B 怎么选',
                kind: 'normal',
                checked: true,
                assistantText: '对比分析正文',
                includeAssistant: true,
              },
              {
                id: 'impl-2',
                text: '按方案 A 落盘',
                kind: 'normal',
                checked: true,
                assistantText: '已写入 src/pref.ts',
                hasWriteTools: true,
                writeFileCount: 1,
                includeAssistant: true,
              },
            ]}
            lang="zh"
            prompt=""
            workflowMode={workflowMode}
            onReady={(a) => (api = a)}
          />,
        );
      });

    await render('build_audit');
    expect(api.seedMode).toBe('conversation');
    expect(api.assistantPolicy).toBe('default-isolated');
    expect(api.defaultIsolatedCount).toBe(1);
    expect(api.seedItems[0]!.includeAssistant).toBe(true);
    expect(api.seedItems[0]!.assistantIsolationSource).toBeUndefined();
    expect(api.seedItems[1]!.includeAssistant).toBe(false);
    expect(api.seedItems[1]!.assistantIsolationSource).toBe('default');

    // 一键全部带上：仅解除 default 隔离并标记为 manual
    await act(async () => {
      api.onIncludeAllAssistant();
    });
    expect(api.defaultIsolatedCount).toBe(0);
    expect(api.assistantPolicy).toBe('include-all');
    expect(api.seedItems[1]!.includeAssistant).toBe(true);
    expect(api.seedItems[1]!.assistantIsolationSource).toBe('manual');

    // 手动切回 user-only → assistantPolicy 为 exclude-all
    await act(async () => {
      api.setSeedMode('user-only');
    });
    expect(api.assistantPolicy).toBe('exclude-all');

    // 切回 full 时保留用户已手动确认过的轮次
    await render('full');
    expect(api.seedItems[0]!.includeAssistant).toBe(true);
    expect(api.seedItems[1]!.includeAssistant).toBe(true);
    expect(api.seedItems[1]!.assistantIsolationSource).toBe('manual');
  });

  it('switching from build_audit back to full restores untouched default-isolated write turns', async () => {
    let api!: Api;
    const render = (workflowMode: Parameters<typeof useRaceSeedController>[0]['workflowMode']) =>
      act(async () => {
        root.render(
          <Harness
            open
            sourceMessages={[]}
            prebuiltItems={[
              {
                id: 'impl-2',
                text: '按方案 A 落盘',
                kind: 'normal',
                checked: true,
                assistantText: '已写入 src/pref.ts',
                hasWriteTools: true,
                writeFileCount: 1,
                includeAssistant: true,
              },
            ]}
            lang="zh"
            prompt=""
            workflowMode={workflowMode}
            onReady={(a) => (api = a)}
          />,
        );
      });

    await render('build_audit');
    expect(api.seedMode).toBe('conversation');
    expect(api.seedItems[0]!.includeAssistant).toBe(false);
    expect(api.seedItems[0]!.assistantIsolationSource).toBe('default');

    await render('full');
    expect(api.seedMode).toBe('user-only');
    expect(api.seedItems[0]!.includeAssistant).toBe(true);
    expect(api.seedItems[0]!.assistantIsolationSource).toBeUndefined();
  });

  it('有源方案默认不勾主对话历史，翻转来源不覆写用户手动开关', async () => {
    let api!: Api;
    const render = (hasSourcePlan: boolean) => act(async () => {
      root.render(
        <Harness
          open
          hasSourcePlan={hasSourcePlan}
          sourceMessages={msg('1', '已有方案')}
          lang="zh"
          prompt="补充要求"
          onReady={(a) => (api = a)}
        />,
      );
    });
    await render(true);
    expect(api.withContext).toBe(false);

    await act(async () => {
      api.setWithContext(true);
    });
    await render(false);
    expect(api.withContext).toBe(true);

    await act(async () => {
      api.setWithContext(false);
    });
    await render(true);
    expect(api.withContext).toBe(false);
  });
});
