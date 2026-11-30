/**
 * 变更清单中性标注 chip 单测（jsdom）：
 * - ChangeEntryChips：externalModified → 「外部已改」；formatting.only → 「纯格式」；
 *   formatting 且 only=false → 「含格式」（tooltip 带 +N/−N，U+2212 真减号）。
 *   一律无原生 title，解释全文以 sr-only 进入可访问名；无字段返回 null。
 * - ChangesBar 接线：文件名 → chip → 统计 的顺序、行容器可换行、accepted 行无 chip。
 *
 * 契约 203：任何退化实现（不渲染 chip / 用 title / 缺 sr-only / 顺序颠倒）都会红。
 */

// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionChangeEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { translate } from '../i18n';
import { en as enFiles, zh as zhFiles } from '../i18n/domains/files';
import { en as enTranscript, zh as zhTranscript } from '../i18n/domains/transcript';
import ChangesBar, { ChangeEntryChips, changeEntryTips } from './ChangesBar';

const entry = (over: Partial<SessionChangeEntry> = {}): SessionChangeEntry => ({
  path: 'src/a.ts',
  name: 'a.ts',
  adds: 4,
  dels: 1,
  status: 'modified',
  sessions: 1,
  ...over,
});

async function renderInto(node: JSX.Element): Promise<{ host: HTMLDivElement; root: ReturnType<typeof createRoot> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, root };
}

/** jsdom 无 preload 桥：窄桩只挂本组件真实会调的 sessionChangesList
 *  （回 undefined 会让下游读 .length 崩掉）；新桥依赖缺失应显式红，
 *  不用宽 Proxy 吞掉。 */
function stubCyberslotsBridge(): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionChangesList: vi.fn(async () => []),
  };
}

async function cleanup(host: HTMLDivElement, root: ReturnType<typeof createRoot>): Promise<void> {
  await act(async () => root.unmount());
  host.remove();
}

describe('变更面板中性标注 chip', () => {
  it('同一「外部已改」状态在面板 chip 与回退弹窗 chip 使用同一短语（zh/en 双端对齐）', () => {
    // 用户要能把「面板里看到的 chip」直接对应到回退确认弹窗里的同状态标记。
    // 退化实现（en 写成 "External"）必红。
    expect(enFiles.changesExternalChip).toBe(enTranscript.undoStaleChip);
    expect(zhFiles.changesExternalChip).toBe(zhTranscript.undoStaleChip);
  });

  it('externalModified=true 渲染「外部已改」，无原生 title，sr-only 含解释全文', async () => {
    const { host, root } = await renderInto(<ChangeEntryChips entry={entry({ externalModified: true })} />);
    try {
      expect(host.textContent).toContain('外部已改');
      const chip = host.firstElementChild as HTMLElement;
      expect(chip.getAttribute('title')).toBeNull();
      expect(host.querySelector('[title]')).toBeNull();
      const sr = chip.querySelector('.sr-only');
      expect(sr).not.toBeNull();
      expect(sr?.textContent).toContain(translate('changesExternalTip'));
    } finally {
      await cleanup(host, root);
    }
  });

  it('formatting.only=true 渲染「纯格式」；only=false 渲染「含格式」且说明含 +3 / −2（U+2212）', async () => {
    const only = await renderInto(
      <ChangeEntryChips entry={entry({ formatting: { adds: 3, dels: 2, only: true } })} />,
    );
    try {
      expect(only.host.textContent).toContain('纯格式');
      expect(only.host.textContent).not.toContain('含格式');
    } finally {
      await cleanup(only.host, only.root);
    }

    const mixed = await renderInto(
      <ChangeEntryChips entry={entry({ formatting: { adds: 3, dels: 2, only: false } })} />,
    );
    try {
      expect(mixed.host.textContent).toContain('含格式');
      expect(mixed.host.textContent).not.toContain('纯格式');
      const srText = mixed.host.querySelector('.sr-only')?.textContent ?? '';
      expect(srText).toContain('+3');
      expect(srText).toContain('−2');
      // 解释文本必须来自与行级 tooltip 同源的纯函数。
      const tips = changeEntryTips(entry({ formatting: { adds: 3, dels: 2, only: false } }), translate);
      expect(tips).toEqual([translate('changesFormatTip', { adds: 3, dels: 2 })]);
      expect(tips[0]).toContain('+3');
      expect(tips[0]).toContain('−2');
    } finally {
      await cleanup(mixed.host, mixed.root);
    }
  });

  it('无标注字段（含 accepted 条目）渲染空', async () => {
    const plain = await renderInto(<ChangeEntryChips entry={entry()} />);
    try {
      expect(plain.host.textContent).toBe('');
    } finally {
      await cleanup(plain.host, plain.root);
    }

    const accepted = await renderInto(<ChangeEntryChips entry={entry({ status: 'accepted' })} />);
    try {
      expect(accepted.host.textContent).toBe('');
    } finally {
      await cleanup(accepted.host, accepted.root);
    }
  });

  it('文件变更行条的隐藏按钮是 EyeOff 而非 X（用户报障截图回归）', async () => {
    stubCyberslotsBridge();
    const sessionId = 'test-session-changesbar-dismiss-icon';
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
    });

    const { host, root } = await renderInto(
      <ChangesBar sessionId={sessionId} entries={[entry({ path: 'src/a.ts', name: 'a.ts' })]} dismissKey={'src/a.ts:4:1:1'} />,
    );
    try {
      const dismiss = host.querySelector('[data-rail-dismiss]');
      expect(dismiss).not.toBeNull();
      expect(dismiss?.querySelector('[data-rail-hide-icon]')).not.toBeNull();
      expect(dismiss?.querySelector('.lucide-eye-off')).not.toBeNull();
      expect(dismiss?.querySelector('.lucide-x')).toBeNull();
      expect(dismiss?.getAttribute('aria-label')).toBe(translate('changesDismissHint'));
    } finally {
      await cleanup(host, root);
    }
  });

  it('类别图标是变更唯一真源 FileDiff（与手机端 ChangesStatusPill 同一颗）', async () => {
    stubCyberslotsBridge();
    const sessionId = 'test-session-changesbar-category-icon';
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
    });

    const { host, root } = await renderInto(
      <ChangesBar sessionId={sessionId} entries={[entry({ path: 'src/a.ts', name: 'a.ts' })]} dismissKey={'src/a.ts:4:1:1'} />,
    );
    try {
      // 行条靠类别图标认领「这是哪一类」，两端图形必须同源；换成 FileCode2 之类即红。
      expect(host.querySelector('.lucide-file-diff')).not.toBeNull();
      expect(host.querySelector('.lucide-file-code-2')).toBeNull();
    } finally {
      await cleanup(host, root);
    }
  });

  it('隐藏按钮以传入的 dismissKey 落库（所见清单与所落键同源，Composer 单实例口径）', async () => {
    stubCyberslotsBridge();
    const sessionId = 'test-session-changesbar-dismiss-key';
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
    });

    const entries = [entry({ path: 'src/a.ts', name: 'a.ts' })];
    const dismissKey = 'src/a.ts:4:1:1@17:call-1:completed';
    const { host, root } = await renderInto(
      <ChangesBar sessionId={sessionId} entries={entries} dismissKey={dismissKey} />,
    );
    try {
      const dismiss = host.querySelector('[data-rail-dismiss]') as HTMLButtonElement;
      expect(dismiss).not.toBeNull();
      dismiss.click();
      // 落库键 = 父级传入的完整键（含编辑活动段），与渲染所用清单同快照。
      await act(async () => {});
      expect(useChatStore.getState().dismissedChanges[sessionId]).toBe(dismissKey);
    } finally {
      await cleanup(host, root);
    }
  });

  it('ChangesBar 行内顺序为 文件名 → chip → 统计，行容器可换行，accepted 行无 chip', async () => {
    stubCyberslotsBridge();
    const sessionId = 'test-session-changesbar-chips';
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
    });

    const entries: SessionChangeEntry[] = [
      entry({ path: 'src/a.ts', name: 'a.ts', externalModified: true, formatting: { adds: 3, dels: 2, only: false } }),
      entry({ path: 'src/b.ts', name: 'b.ts', status: 'accepted' }),
    ];
    const { host, root } = await renderInto(<ChangesBar sessionId={sessionId} entries={entries} dismissKey={'src/a.ts:4:1:1'} />);
    try {
      // 展开文件清单（内容本就挂载，点击用于覆盖真实交互路径）。
      const toggle = host.querySelector('[data-rail-header] button') as HTMLButtonElement;
      expect(toggle).not.toBeNull();
      await act(async () => toggle.click());

      const rows = host.querySelectorAll('li');
      expect(rows.length).toBe(2);
      const first = rows[0]!;
      // 行壳由 <RailRow> 统一承担（不在行容器上换行；可换行的只有正文区）。
      expect(first.className).toContain('pl-3');
      expect(first.className).toContain('pr-3');
      expect((first.children[1] as HTMLElement).className).toContain('flex-wrap');
      expect(first.textContent).toContain('外部已改');
      const text = first.textContent ?? '';
      const nameIdx = text.indexOf('a.ts');
      const chipIdx = text.indexOf('外部已改');
      const statIdx = text.indexOf('+4');
      expect(nameIdx).toBeGreaterThanOrEqual(0);
      expect(chipIdx).toBeGreaterThan(nameIdx);
      expect(statIdx).toBeGreaterThan(chipIdx);

      const acceptedRow = rows[1]!;
      expect(acceptedRow.textContent).not.toContain('外部已改');
      expect(acceptedRow.textContent).not.toContain('纯格式');
      expect(acceptedRow.textContent).not.toContain('含格式');
      expect(acceptedRow.querySelector('.sr-only')).toBeNull();
    } finally {
      await cleanup(host, root);
    }
  });

  it('gitState 细粒度微标（staged/partial/ignored）正常渲染，uncommitted/committed 不出中性 chip', async () => {
    for (const [gitState, expectedLabel, expectedTip] of [
      ['staged', translate('changesStagedChip'), translate('changesStagedTip')],
      ['partial', translate('changesPartialChip'), translate('changesPartialTip')],
      ['ignored', translate('changesIgnoredChip'), translate('changesIgnoredTip')],
    ] as const) {
      const { host, root } = await renderInto(<ChangeEntryChips entry={entry({ gitState })} />);
      try {
        expect(host.textContent).toContain(expectedLabel);
        expect(host.querySelector('[title]')).toBeNull();
        expect(host.querySelector('.sr-only')?.textContent).toContain(expectedTip);
        expect(changeEntryTips(entry({ gitState }), translate)).toEqual([expectedTip]);
      } finally {
        await cleanup(host, root);
      }
    }
    for (const gitState of ['uncommitted', 'committed'] as const) {
      const { host, root } = await renderInto(<ChangeEntryChips entry={entry({ gitState })} />);
      try {
        expect(host.textContent).toBe('');
      } finally {
        await cleanup(host, root);
      }
    }
  });

  it('ChangesBar 部分已提交与全部已提交态（1B）渲染、统计与分组折叠正确', async () => {
    stubCyberslotsBridge();
    const sessionId = 'test-session-changesbar-committed';
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
    });

    // 部分提交：1 待提交（staged）+ 2 已提交
    const partialEntries: SessionChangeEntry[] = [
      entry({ path: '/tmp/test/a.ts', name: 'a.ts', adds: 5, dels: 2, gitState: 'staged' }),
      entry({ path: '/tmp/test/b.ts', name: 'b.ts', adds: 40, dels: 10, gitState: 'committed' }),
      entry({ path: '/tmp/test/c.ts', name: 'c.ts', adds: 20, dels: 5, gitState: 'committed' }),
    ];
    const partialView = await renderInto(
      <ChangesBar sessionId={sessionId} entries={partialEntries} dismissKey="partial-key" />,
    );
    try {
      const header = partialView.host.querySelector('[data-rail-header]')!;
      expect(header.textContent).toContain('1 个待提交');
      expect(header.textContent).toContain('2 已提交');
      // 头部统计只汇总未提交（+5 / −2），不含已提交的 +60/−15
      expect(header.textContent).toContain('+5');
      expect(header.textContent).toContain('\u22122');
      expect(header.textContent).not.toContain('+65');
      // 仍保持唯一类别图标 FileDiff
      expect(header.querySelector('.lucide-file-diff')).not.toBeNull();

      // 展开主行：露出待提交项与默认折叠的「已提交 (2)」子分组
      await act(async () => (header.querySelector('button') as HTMLButtonElement).click());
      expect(partialView.host.textContent).toContain('已暂存');
      const subToggle = partialView.host.querySelector('[data-rail-subgroup-toggle]') as HTMLButtonElement;
      expect(subToggle).not.toBeNull();
      expect(subToggle.getAttribute('aria-expanded')).toBe('false');
      expect(subToggle.textContent).toContain('已提交 (2)');
      await act(async () => subToggle.click());
      expect(subToggle.getAttribute('aria-expanded')).toBe('true');
    } finally {
      await cleanup(partialView.host, partialView.root);
    }

    // 全部已提交（方案 1B：保留弱化完成态行条，用户可手动隐藏）
    const allCommittedEntries: SessionChangeEntry[] = [
      entry({ path: '/tmp/test/b.ts', name: 'b.ts', adds: 40, dels: 10, gitState: 'committed' }),
      entry({ path: '/tmp/test/c.ts', name: 'c.ts', adds: 20, dels: 5, gitState: 'committed' }),
    ];
    const allView = await renderInto(
      <ChangesBar sessionId={sessionId} entries={allCommittedEntries} dismissKey="all-committed-key" />,
    );
    try {
      const header = allView.host.querySelector('[data-rail-header]')!;
      expect(header.textContent).toContain('2 个变更已全部提交');
      expect(header.querySelector('.lucide-file-diff')).not.toBeNull();
      expect(header.querySelector('[data-rail-dismiss]')).not.toBeNull();
      expect(allView.host.querySelector('[data-rail-subgroup-toggle]')).toBeNull();
    } finally {
      await cleanup(allView.host, allView.root);
    }
  });

  it('ChangesBar 已忽略分组（1A/2A/3A）：并存时默认折叠、不阻断全已提交态、点击 untracked 忽略行触发文件预览；全忽略时平铺无统计', async () => {
    stubCyberslotsBridge();
    const sessionId = 'test-session-changesbar-ignored';
    const requestFilePreview = vi.fn(async () => ({ ok: true as const, path: '/tmp/test/.env.local' }));
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
      requestFilePreview: requestFilePreview as unknown as ReturnType<typeof useChatStore.getState>['requestFilePreview'],
    });

    // 1. 已提交 + 已忽略：保持全已提交绿态 + 「· 1 已忽略」徽标；展开后「已忽略 (1)」默认折叠，点击行调用文件预览
    const mixedEntries: SessionChangeEntry[] = [
      entry({ path: '/tmp/test/b.ts', name: 'b.ts', adds: 12, dels: 3, gitState: 'committed' }),
      entry({ path: '/tmp/test/.env.local', name: '.env.local', adds: 0, dels: 0, tracked: false, gitState: 'ignored' }),
    ];
    const mixedView = await renderInto(
      <ChangesBar sessionId={sessionId} entries={mixedEntries} dismissKey="mixed-ignored-key" />,
    );
    try {
      const header = mixedView.host.querySelector('[data-rail-header]')!;
      expect(header.textContent).toContain('1 个变更已全部提交');
      expect(header.textContent).toContain('1 已忽略');
      await act(async () => (header.querySelector('button') as HTMLButtonElement).click());

      const toggles = Array.from(mixedView.host.querySelectorAll('[data-rail-subgroup-toggle]')) as HTMLButtonElement[];
      expect(toggles).toHaveLength(1);
      expect(toggles[0]!.textContent).toContain('已忽略 (1)');
      expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');

      await act(async () => toggles[0]!.click());
      expect(toggles[0]!.getAttribute('aria-expanded')).toBe('true');
      const envBtn = Array.from(mixedView.host.querySelectorAll('li button')).find((b) =>
        b.textContent?.includes('.env.local'),
      ) as HTMLButtonElement;
      expect(envBtn).not.toBeNull();
      await act(async () => envBtn.click());
      expect(requestFilePreview).toHaveBeenCalledWith(sessionId, '/tmp/test/.env.local', undefined);
    } finally {
      await cleanup(mixedView.host, mixedView.root);
    }

    // 2. 仅有已忽略文件（全忽略态）：标题「1 个已忽略文件变更」、无假 +0/−0、无多余折叠头
    const onlyIgnored: SessionChangeEntry[] = [
      entry({ path: '/tmp/test/.env.local', name: '.env.local', adds: 0, dels: 0, tracked: false, gitState: 'ignored' }),
    ];
    const onlyView = await renderInto(
      <ChangesBar sessionId={sessionId} entries={onlyIgnored} dismissKey="only-ignored-key" />,
    );
    try {
      const header = onlyView.host.querySelector('[data-rail-header]')!;
      expect(header.textContent).toContain('1 个已忽略文件变更');
      expect(header.textContent).not.toContain('+0');
      expect(onlyView.host.querySelector('[data-rail-subgroup-toggle]')).toBeNull();
    } finally {
      await cleanup(onlyView.host, onlyView.root);
    }

    // 3. P1-3 强跟无基线文件（tracked:false, gitState:'uncommitted'）：无伪 +0/−0，点击同样直达文件预览
    requestFilePreview.mockClear();
    const forceTracked: SessionChangeEntry[] = [
      entry({ path: '/tmp/test/.env.example', name: '.env.example', adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' }),
    ];
    const forceView = await renderInto(
      <ChangesBar sessionId={sessionId} entries={forceTracked} dismissKey="force-tracked-key" />,
    );
    try {
      const header = forceView.host.querySelector('[data-rail-header]')!;
      expect(header.textContent).not.toContain('+0');
      await act(async () => (header.querySelector('button') as HTMLButtonElement).click());
      const btn = Array.from(forceView.host.querySelectorAll('li button')).find((b) =>
        b.textContent?.includes('.env.example'),
      ) as HTMLButtonElement;
      expect(btn).not.toBeUndefined();
      await act(async () => btn.click());
      expect(requestFilePreview).toHaveBeenCalledWith(sessionId, '/tmp/test/.env.example', undefined);
    } finally {
      await cleanup(forceView.host, forceView.root);
    }
  });
});
