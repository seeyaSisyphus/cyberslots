/**
 * @vitest-environment jsdom
 *
 * 流式输出/渐进加载期间，代码块组件必须保持同一个 <pre> DOM 节点，
 * 否则浏览器会把用户已经横向滚动的 scrollLeft 归零。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';

function msg(text: string): RemoteMessage {
  return {
    kind: 'text',
    id: 'm-code-scroll',
    turnId: 1,
    text,
    streaming: true,
    createdAt: 1_700_000_000_000,
  };
}

describe('MessageBubble 代码块横向滚动保持', () => {
  it('父级因流式文本更新重渲染时，<pre> 节点不重建、scrollLeft 不归零', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const line1 = 'const veryLongIdentifier = "这是一段足够长的代码，用来让代码块产生横向滚动";';
    const md1 = `\`\`\`ts\n${line1}\n\`\`\``;
    const md2 = `${md1}\n\`\`\`ts\nconst secondBlock = 1;\n\`\`\``;

    await act(async () => {
      root.render(<MessageBubble msg={msg(md1)} />);
    });

    const pre = host.querySelector('.md-code-block pre') as HTMLPreElement;
    expect(pre).toBeTruthy();
    pre.scrollLeft = 123;
    expect(pre.scrollLeft).toBe(123);

    await act(async () => {
      root.render(<MessageBubble msg={msg(md2)} />);
    });

    const nextPre = host.querySelector('.md-code-block pre') as HTMLPreElement;
    expect(nextPre).toBe(pre);
    expect(nextPre.scrollLeft).toBe(123);

    await act(async () => root.unmount());
    host.remove();
  });
});
