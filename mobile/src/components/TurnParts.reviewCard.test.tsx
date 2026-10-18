/**
 * @vitest-environment jsdom
 *
 * 手机端代码评审卡（ReviewCard）接线与交互回归锚点：
 *  ① `toolKind='review'` 必须分派到 ReviewCard（删掉分派会落回 ToolLine）；
 *  ② 卡头/条数/level/验证计数可见；
 *  ③ 点摘要展开 failure_scenario；默认 3 条 + 「还有 N 条」；
 *  ④ 空清单如实显示「未发现问题」。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolStandalone } from './TurnParts';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

vi.mock('../services/haptics', () => ({ haptics: { impact: vi.fn(), notify: vi.fn() } }));

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const BASE = {
  kind: 'tool_call' as const,
  id: 'm-review',
  turnId: 1,
  title: '2 findings',
  toolName: 'ReportFindings',
  toolKind: 'review',
  createdAt: 1,
  status: 'completed' as const,
};

const FINDINGS: ToolCallMsg['findings'] = {
  level: 'high',
  items: [
    {
      file: 'src/main/foo.ts',
      line: 42,
      summary: '并发 flush 时 map 未加锁',
      shortSummary: '并发竞态',
      failureScenario: '两个会话同时 flush → 后者覆盖前者',
      category: 'correctness',
      verdict: 'CONFIRMED',
    },
    {
      file: 'src/main/bar.ts',
      line: 7,
      summary: '空数组 reduce 初值缺失',
      failureScenario: '空列表触发 TypeError',
      verdict: 'PLAUSIBLE',
    },
  ],
};

let host: HTMLDivElement;
let root: Root;

async function render(msg: ToolCallMsg): Promise<HTMLElement> {
  await act(async () => {
    root.render(<ToolStandalone msg={msg} />);
  });
  return host;
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('手机端代码评审卡', () => {
  it('toolKind=review 渲染 ReviewCard：卡头/条数/level/验证计数可见', async () => {
    const el = await render({ ...BASE, findings: FINDINGS });
    const text = el.textContent ?? '';
    expect(text).toContain('代码评审');
    expect(text).toContain('2 条发现');
    expect(text).toContain('high');
    expect(text).toContain('1 已确认');
    expect(text).toContain('1 待确认');
    expect(text).toContain('src/main/foo.ts:42');
  });

  it('点摘要展开失败场景全文', async () => {
    const el = await render({ ...BASE, findings: FINDINGS });
    expect(el.textContent).not.toContain('两个会话同时 flush');
    const summary = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('并发竞态'));
    expect(summary).toBeTruthy();
    await act(async () => summary!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(el.textContent).toContain('两个会话同时 flush');
  });

  it('默认只展示 3 条，其余走「还有 N 条」', async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      file: `src/f${i}.ts`,
      line: i + 1,
      summary: `问题 ${i}`,
      failureScenario: `场景 ${i}`,
    }));
    const el = await render({ ...BASE, findings: { items } });
    expect(el.textContent).toContain('src/f2.ts:3');
    expect(el.textContent).not.toContain('src/f3.ts:4');
    expect(el.textContent).toContain('还有 2 条');
    const more = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('还有 2 条'));
    await act(async () => more!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(el.textContent).toContain('src/f3.ts:4');
  });

  it('空清单如实显示「未发现问题」', async () => {
    const el = await render({ ...BASE, findings: { items: [] } });
    expect(el.textContent).toContain('未发现问题');
    expect(el.textContent).toContain('0 条发现');
  });
});
