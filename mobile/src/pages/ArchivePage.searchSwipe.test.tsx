// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ArchivePage from './ArchivePage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';
let root: Root;
const session: SessionSummary = { id: 'archived-search', title: 'subagent', engine: 'codex', status: 'idle', cwd: '', chatMode: 'chat', updatedAt: 1, modelId: 'default', permissionMode: 'default', planMode: false, pinned: false };
const restore = vi.fn(async () => false);
const remove = vi.fn(async () => true);
beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ activeSwipeId: null, connState: 'ready', archivedLoaded: true, archivedSessions: [session], refreshArchivedSessions: async () => {}, restoreArchivedSession: restore, deleteArchivedSession: remove });
  vi.spyOn(client, 'call').mockResolvedValue([{ sessionId: session.id, kind: 'title', snippet: session.title }]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<ArchivePage />));
  await act(async () => (document.querySelector('[aria-label="搜索归档会话"]') as HTMLButtonElement).click());
  await act(async () => {
    const input = document.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'subagent');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(400);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function searchCard(): HTMLElement {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-session-id="archived-search"]')).at(-1)!;
}
async function swipe(dx: number): Promise<void> {
  const card = searchCard();
  for (const [type, x] of [['touchstart', 200], ['touchmove', 200 + dx], ['touchend', 200 + dx]] as const) {
    await act(async () => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, 'touches', { value: [{ clientX: x, clientY: 300 }] });
      card.dispatchEvent(event);
    });
  }
  await act(async () => vi.advanceTimersByTimeAsync(500));
}
it('right deep swipe restores; failed restore leaves search card visible and reusable', async () => {
  await swipe(170);
  expect(restore).toHaveBeenCalledWith(session.id);
  expect(remove).not.toHaveBeenCalled();
  expect(searchCard().closest('.session-collapsible')?.classList.contains('open')).toBe(true);
  await swipe(170);
  expect(restore).toHaveBeenCalledTimes(2);
});
it('left deep swipe requires confirmation, cancel retains card and confirmation calls delete', async () => {
  await swipe(-170);
  expect(remove).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('永久删除该归档会话');
  await act(async () => {
    const cancel = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === '取消')!;
    cancel.click();
    await vi.advanceTimersByTimeAsync(400);
  });
  expect(searchCard().closest('.session-collapsible')?.classList.contains('open')).toBe(true);
  await swipe(-170);
  await act(async () => {
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === '删除')!;
    confirm.click();
  });
  expect(remove).toHaveBeenCalledWith(session.id);
});
it('archive membership removes stale hits and rollback restores them without clearing query', async () => {
  await act(async () => useRemoteStore.setState({ archivedSessions: [] }));
  // 直接断言「陈旧命中已消失」——不再依赖空态文案（归档页的空态是
  // archivedEmpty「暂无已归档会话」，`noSessionsFound` 只属于 SearchSheet；
  // 钉文案会让本用例在文案调整时假红，且并未真正验证「命中被移除」）。
  expect(document.body.textContent).not.toContain('subagent');
  expect(document.querySelector('input')?.value).toBe('subagent');
  await act(async () => useRemoteStore.setState({ archivedSessions: [session] }));
  expect(searchCard().textContent).toContain('subagent');
});
