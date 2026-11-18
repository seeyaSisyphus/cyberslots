/**
 * HighlightText — 搜索命中词微光高亮组件（跨端共享真源）。
 *
 * 将 `text` 中所有不区分大小写命中 `query` 的片段包入 `<mark>`；
 * `query` 为空串（或纯空白）时原样返回文本。可通过 `markClassName` 按端定制高亮样式。
 */

import { Fragment } from 'react';

export interface HighlightTextProps {
  readonly text: string;
  readonly query: string;
  readonly markClassName?: string;
}

const DEFAULT_MARK_CLASS =
  'rounded-[3px] bg-accent/20 px-1 py-0.5 font-medium text-accent';

export function HighlightText({
  text,
  query,
  markClassName = DEFAULT_MARK_CLASS,
}: HighlightTextProps): JSX.Element {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;

  const parts: JSX.Element[] = [];
  const lower = text.toLowerCase();
  let pos = 0;
  let key = 0;

  while (pos < text.length) {
    const idx = lower.indexOf(q, pos);
    if (idx < 0) {
      parts.push(<span key={key++}>{text.slice(pos)}</span>);
      break;
    }
    if (idx > pos) {
      parts.push(<span key={key++}>{text.slice(pos, idx)}</span>);
    }
    parts.push(
      <mark key={key++} className={markClassName}>
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    pos = idx + q.length;
  }

  return <Fragment>{parts}</Fragment>;
}
