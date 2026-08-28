/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { UndoSheet } from './UndoSheet';
import type { RemoteUndoPreview } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

describe('UndoSheet 移动端回退确认抽屉', () => {
  it('展示受影响文件列表与回退确认流程', async () => {
    useI18nStore.getState().setLocale('zh');
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const preview: RemoteUndoPreview = {
      files: [
        {
          path: 'src/main/index.ts',
          name: 'index.ts',
          adds: 12,
          dels: 3,
          status: 'modified',
          sessions: 1,
        },
      ],
      unattributed: 0,
    };

    await act(async () => {
      root.render(
        <UndoSheet
          open={true}
          promptText="测试提问"
          preview={preview}
          onConfirm={onConfirm}
          onClose={onClose}
        />,
      );
    });

    expect(document.body.textContent).toContain('index.ts');
    expect(document.body.textContent).toContain('+12');
    expect(document.body.textContent).toContain('-3');

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认回退'),
    );
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn?.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });
});
