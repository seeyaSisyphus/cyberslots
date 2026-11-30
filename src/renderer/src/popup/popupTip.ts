import {
  createElement,
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Tip } from '../components/Tip';

const EVENT_NAMES = {
  onPointerEnter: 'pointerenter',
  onPointerMove: 'pointermove',
  onPointerLeave: 'pointerleave',
  onPointerCancel: 'pointercancel',
  onPointerDown: 'pointerdown',
  onClick: 'click',
} as const;

type Listener = (event: PointerEvent | MouseEvent) => void;
type EventProp = keyof typeof EVENT_NAMES;
type TriggerProps = { target: HTMLElement } & Partial<Record<EventProp, Listener>>;

const ExistingElementTrigger = forwardRef<HTMLElement, TriggerProps>(function ExistingElementTrigger(props, ref) {
  const { target } = props;
  useImperativeHandle(ref, () => target, [target]);
  useLayoutEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const [prop, eventName] of Object.entries(EVENT_NAMES) as Array<[EventProp, string]>) {
      const listener = props[prop];
      if (!listener) continue;
      target.addEventListener(eventName, listener as EventListener);
      cleanups.push(() => target.removeEventListener(eventName, listener as EventListener));
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  });
  return null;
});

interface PopupTipOptions {
  onlyOverflow?: boolean;
  preserve?: boolean;
  ariaLabel?: string;
}

interface PopupTipEntry {
  target: HTMLElement;
  root: Root;
  preserve: boolean;
}

const entries = new Set<PopupTipEntry>();
const byTarget = new WeakMap<HTMLElement, PopupTipEntry>();

function renderTip(entry: PopupTipEntry, content: ReactNode, onlyOverflow = false): void {
  entry.root.render(createElement(Tip, {
    content,
    side: 'bottom',
    onlyOverflow,
    children: createElement(ExistingElementTrigger, { target: entry.target }),
  }));
}

export function setPopupTip(target: HTMLElement, content: ReactNode, options: PopupTipOptions = {}): void {
  target.removeAttribute('title');
  const ariaLabel = options.ariaLabel ?? (typeof content === 'string' ? content : undefined);
  if (ariaLabel) target.setAttribute('aria-label', ariaLabel);
  let entry = byTarget.get(target);
  if (!entry) {
    entry = {
      target,
      root: createRoot(document.createElement('div')),
      preserve: options.preserve === true,
    };
    entries.add(entry);
    byTarget.set(target, entry);
  }
  entry.preserve = options.preserve === true;
  renderTip(entry, content, options.onlyOverflow);
}

export function unmountPopupTips(parent: HTMLElement, includePreserved = false): void {
  for (const entry of Array.from(entries)) {
    if ((!includePreserved && entry.preserve) || !parent.contains(entry.target)) continue;
    entry.root.unmount();
    entries.delete(entry);
    byTarget.delete(entry.target);
  }
}

export function popupTipLines(...lines: string[]): ReactNode {
  return createElement(
    'span',
    null,
    ...lines.map((line, index) => createElement('span', { key: index, style: { display: 'block' } }, line)),
  );
}
