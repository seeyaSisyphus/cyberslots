import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { WorkedRow } from './WorkedRow';

function renderRow(stageCount?: number): string {
  return renderToStaticMarkup(
    <WorkedRow
      durationMs={3000}
      stageCount={stageCount}
      open={false}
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
});
