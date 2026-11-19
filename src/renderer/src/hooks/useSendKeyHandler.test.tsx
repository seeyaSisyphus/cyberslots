// @vitest-environment jsdom
import { act, type KeyboardEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSendKeyHandler } from './useSendKeyHandler';

let container: HTMLDivElement;
let root: Root;
let handler: ((e: KeyboardEvent<HTMLTextAreaElement>) => void) | null = null;

function Probe(props: Parameters<typeof useSendKeyHandler<HTMLTextAreaElement>>[0]): JSX.Element {
  handler = useSendKeyHandler<HTMLTextAreaElement>(props);
  return <textarea onKeyDown={handler} />;
}

beforeEach(() => {
  handler = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function fakeEvent(
  key: string,
  opts: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing: boolean }> = {},
) {
  const preventDefault = vi.fn();
  const event = {
    key,
    shiftKey: !!opts.shiftKey,
    ctrlKey: !!opts.ctrlKey,
    metaKey: !!opts.metaKey,
    nativeEvent: { isComposing: !!opts.isComposing },
    preventDefault,
  } as unknown as KeyboardEvent<HTMLTextAreaElement>;
  return { event, preventDefault };
}

describe('useSendKeyHandler', () => {
  it('enter 模式下按 Enter 触发发送并 preventDefault，Shift+Enter 与 IME 组词不触发', () => {
    const onSend = vi.fn();
    act(() => root.render(<Probe mode="enter" onSend={onSend} />));

    const plain = fakeEvent('Enter');
    act(() => handler!(plain.event));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(plain.preventDefault).toHaveBeenCalledTimes(1);

    const shifted = fakeEvent('Enter', { shiftKey: true });
    act(() => handler!(shifted.event));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(shifted.preventDefault).not.toHaveBeenCalled();

    const ime = fakeEvent('Enter', { isComposing: true });
    act(() => handler!(ime.event));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('ctrl-enter 模式下仅 Ctrl/Meta+Enter 触发；disabled 时静默拦截', () => {
    const onSend = vi.fn();
    act(() => root.render(<Probe mode="ctrl-enter" onSend={onSend} />));

    act(() => handler!(fakeEvent('Enter').event));
    expect(onSend).not.toHaveBeenCalled();

    const ctrl = fakeEvent('Enter', { ctrlKey: true });
    act(() => handler!(ctrl.event));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(ctrl.preventDefault).toHaveBeenCalledTimes(1);

    act(() => root.render(<Probe mode="ctrl-enter" disabled onSend={onSend} />));
    act(() => handler!(fakeEvent('Enter', { metaKey: true }).event));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('支持 Esc 回调且组词期间忽略 Esc', () => {
    const onSend = vi.fn();
    const onEscape = vi.fn();
    act(() => root.render(<Probe onSend={onSend} onEscape={onEscape} />));

    act(() => handler!(fakeEvent('Escape', { isComposing: true }).event));
    expect(onEscape).not.toHaveBeenCalled();

    const esc = fakeEvent('Escape');
    act(() => handler!(esc.event));
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });
});
