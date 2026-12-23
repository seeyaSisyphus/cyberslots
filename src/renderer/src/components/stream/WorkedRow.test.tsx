import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { WorkedRow } from './WorkedRow';

function renderRow(stageCount?: number, open = false): string {
  return renderToStaticMarkup(
    <WorkedRow
      durationMs={3000}
      stageCount={stageCount}
      open={open}
      onOpenChange={() => undefined}
      contentClassName=""
      collapsible={() => null}
    >
      {null}
    </WorkedRow>,
  );
}

describe('WorkedRow 阶段数', () => {
  it('普通回合不显示阶段后缀', () => {
    expect(renderRow()).toContain('Worked for 3s');
    expect(renderRow()).not.toContain('stages');
  });

  it('多阶段任务链外层显示权威阶段数', () => {
    expect(renderRow(9)).toContain('Worked for 3s · 9 stages');
  });

  it('收起态箭头默认可见（不再 opacity-0 隐藏）且标明 aria-expanded', () => {
    const collapsed = renderRow(undefined, false);
    expect(collapsed).toContain('type="button"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('lucide-chevron-right');
    expect(collapsed).toContain('text-ink-faint/60');
    expect(collapsed).not.toContain('opacity-0');
    expect(renderRow(undefined, true)).toContain('aria-expanded="true"');
  });
});
