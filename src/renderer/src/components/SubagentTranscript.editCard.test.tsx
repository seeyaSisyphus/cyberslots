/**
 * SubagentTranscript.editCard.test.tsx — 桌面端子代理过程流 / 详情弹窗的 EditCard 端到端单测：
 *   1. 进行中与已完成的 edit 工具不再落为单行 `| Edited ...`，统一复用主对话 `EditCard`；
 *   2. 修复截图回归：ACP 首帧缺 `toolName` 且文件名含 `eval`（`Edit scripts/engine-candidate-eval.mjs`）时，
 *      走 `EditCard` 展现 `engine-candidate-eval.mjs` + `Generating`，绝不误判为 `Evaluated`；
 *   3. 历史只落 `input` JSON 的条目可自动还原 `+N -N` 与可点击展开的 hunk diff / patch，且不伪造 `M` 徽章；
 *   4. `Worked for` 折叠行展开后与 `SubagentTranscriptModal` 弹窗内同样走 `EditCard`。
 *
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { SubagentTranscriptEntry } from '@shared/types';
import { SubagentTranscript, SubagentTranscriptBody, SubagentTranscriptModal } from './SubagentTranscript';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mountNode(node: JSX.Element): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  return host;
}

describe('SubagentTranscript · EditCard 复用与回归', () => {
  it('实时与历史 edit 条目均渲染 EditCard（支持 Generating / +N -N / 点击展开 diff 且不伪造 M，不误判 Evaluated）', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'edit-ag-1',
        toolName: 'replace_file_content',
        toolKind: 'edit',
        text: 'Edit src/target.ts',
        input: JSON.stringify({
          TargetFile: '/repo/src/target.ts',
          TargetContent: 'const v = 1;\n',
          ReplacementContent: 'const v = 2;\nconst extra = true;\n',
        }),
        ts: 100,
      },
      { seq: 2, kind: 'tool_result', toolCallId: 'edit-ag-1', ok: true, output: 'Edited src/target.ts', ts: 101 },
      {
        seq: 3,
        kind: 'tool_call',
        toolCallId: 'edit-eval-live',
        toolKind: 'edit',
        text: 'Edit scripts/engine-candidate-eval.mjs',
        streaming: true,
        ts: 102,
      },
    ];

    const host = await mountNode(
      <SubagentTranscriptBody entries={entries} closed={false} sessionId="sess-1" />,
    );

    const text = host.textContent ?? '';
    expect(text).toContain('target.ts');
    expect(text).toContain('engine-candidate-eval.mjs');
    expect(text).toContain('Generating');
    expect(text).toContain('+2');
    expect(text).toContain('−1');
    expect(text).not.toContain('Evaluated');
    expect(text).not.toContain('Edited target.ts');
    // 未显式上报 changeKind 时徽章位不可见，不能伪造 'M'。
    const badges = [...host.querySelectorAll('span')].filter((el) => el.textContent?.trim() === 'M');
    expect(badges.every((el) => el.className.includes('invisible'))).toBe(true);

    // 点击已完成的 EditCard 展开 diff 正文
    const editBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('target.ts'));
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn!.click();
    });
    expect(host.textContent).toContain('const extra = true;');
  });

  it('已完结段折叠成 Worked for 后，展开可看到带 patch 与显式 M 徽章的 EditCard', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'think', text: '准备修改脚本', ts: 1 },
      {
        seq: 2,
        kind: 'tool_call',
        toolCallId: 'p1',
        toolName: 'apply_patch',
        toolKind: 'edit',
        text: 'Edit scripts/engine-doctor.mjs',
        locations: ['scripts/engine-doctor.mjs'],
        patch: '@@ -1 +1 @@\n-const ok = false;\n+const ok = true;\n+const v = 2;',
        changeKind: 'modify',
        output: 'ok',
        ok: true,
        ts: 2,
      },
      { seq: 3, kind: 'text', text: '处理完成。', ts: 3 },
    ];

    const host = await mountNode(
      <SubagentTranscriptBody entries={entries} closed={true} sessionId="sess-1" />,
    );

    const workedBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Worked'));
    expect(workedBtn).toBeTruthy();
    await act(async () => {
      workedBtn!.click();
    });

    expect(host.textContent).toContain('engine-doctor.mjs');
    expect(host.textContent).toContain('+2');
    expect(host.textContent).toContain('−1');
    const visibleM = [...host.querySelectorAll('span')].filter(
      (el) => el.textContent?.trim() === 'M' && !el.className.includes('invisible'),
    );
    expect(visibleM.length).toBeGreaterThan(0);

    const cardBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('engine-doctor.mjs'));
    await act(async () => {
      cardBtn!.click();
    });
    expect(host.textContent).toContain('const ok = true;');
  });

  it('SubagentTranscriptModal 详情弹窗内同样使用 EditCard 并可展开 diff', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'm1',
        toolName: 'Edit',
        toolKind: 'edit',
        text: 'Edit src/modal.ts',
        diff: { path: 'src/modal.ts', oldText: 'beforeLine\n', newText: 'afterLine\n' },
        ok: true,
        output: 'ok',
        ts: 1,
      },
    ];

    await mountNode(
      <SubagentTranscriptModal
        open={true}
        title="coder"
        name="coder"
        status="done"
        entries={entries}
        closed={true}
        sessionId="sess-modal"
        onClose={() => undefined}
      />,
    );

    const workedBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Worked'));
    expect(workedBtn).toBeTruthy();
    await act(async () => {
      workedBtn!.click();
    });

    expect(document.body.textContent).toContain('modal.ts');
    expect(document.body.textContent).toContain('+1');
    expect(document.body.textContent).toContain('−1');
    const btn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('modal.ts'));
    await act(async () => {
      btn!.click();
    });
    expect(document.body.textContent).toContain('afterLine');
  });

  it('past-tense Edited 标题剥除前缀、MultiEdit 多块 patch 与 DSH str_replace_editor view 各自路由正确', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'ed-past',
        toolKind: 'edit',
        text: 'Edited Makefile',
        ok: true,
        output: 'ok',
        ts: 1,
      },
      {
        seq: 2,
        kind: 'tool_call',
        toolCallId: 'ed-multi',
        toolKind: 'other',
        toolName: 'MultiEdit',
        text: 'MultiEdit src/multi.ts',
        input: JSON.stringify({
          file_path: 'src/multi.ts',
          edits: [
            { old_string: 'a1', new_string: 'a2' },
            { old_string: 'b1', new_string: 'b2' },
          ],
        }),
        ok: true,
        output: 'ok',
        ts: 2,
      },
      {
        seq: 3,
        kind: 'tool_call',
        toolCallId: 'ed-view',
        toolKind: 'read',
        toolName: 'str_replace_editor',
        text: 'str_replace_editor',
        locations: ['src/readme.md'],
        input: JSON.stringify({ command: 'view', path: 'src/readme.md' }),
        ok: true,
        output: 'contents',
        ts: 3,
      },
      { seq: 4, kind: 'text', text: '查看完毕', ts: 4 },
    ];
    const host = await mountNode(
      <SubagentTranscriptBody entries={entries} closed={false} sessionId="sess-2" />,
    );
    const txt = host.textContent ?? '';
    expect(txt).toContain('Makefile');
    expect(txt).not.toContain('Edited Makefile');
    expect(txt).toContain('multi.ts');
    expect(txt).toContain('+2');
    expect(txt).toContain('−2');
    // str_replace_editor view 归入只读组，不走 EditCard，也不误标 Edited
    expect(txt).toContain('Read 1 file');
    expect(txt).not.toContain('Edited');
  });

  it('SubagentTranscriptModal 无显式 summary 时于底部「结果」段展示最后一次成功的 structured_output JSON，展开工具行也能看到入参', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'text', text: 'I will start reading.', ts: 1 },
      {
        seq: 2,
        kind: 'tool_call',
        toolCallId: 'so-fail',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ verdict: 'bad' }),
        ts: 2,
      },
      { seq: 3, kind: 'tool_result', toolCallId: 'so-fail', ok: false, output: 'schema error', ts: 3 },
      {
        seq: 4,
        kind: 'tool_call',
        toolCallId: 'so-ok',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ verdict: 'approve', summary: 'FINAL_STRUCTURED_VERDICT', findings: [] }),
        ts: 4,
      },
      { seq: 5, kind: 'tool_result', toolCallId: 'so-ok', ok: true, output: 'Structured output recorded.', ts: 5 },
    ];

    await mountNode(
      <SubagentTranscriptModal
        open={true}
        title="a6c7dca/compat"
        status="done"
        entries={entries}
        closed={true}
        sessionId="sess-structured"
        onClose={() => undefined}
      />,
    );

    // 不展开 Worked for，底部「结果」段即直接展示成功 structured_output JSON；失败调用不出现。
    const textBefore = document.body.textContent ?? '';
    expect(textBefore).toContain('FINAL_STRUCTURED_VERDICT');
    expect(textBefore).not.toContain('"bad"');

    // 展开 Worked for → 工具组 → structured_output 行，严格限定在该行容器内验证两个 <pre>（入参 + 结果）。
    const workedBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Worked'));
    await act(async () => {
      workedBtn!.click();
    });
    const groupBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Used 2 tools'));
    await act(async () => {
      groupBtn!.click();
    });
    const soButtons = [...document.body.querySelectorAll('button')].filter((b) => b.textContent?.includes('structured_output'));
    expect(soButtons).toHaveLength(2);
    await act(async () => {
      soButtons[1]!.click();
    });
    expect(soButtons[1]!.getAttribute('aria-expanded')).toBe('true');
    const soPres = [...soButtons[1]!.parentElement!.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(soPres).toHaveLength(2);
    expect(soPres[0]).toContain('FINAL_STRUCTURED_VERDICT');
    expect(soPres[1]).toContain('Structured output recorded.');
  });

  it('内嵌 SubagentTranscript 默认不回落 structured_output（避免与 TaskCard 兄弟结果段重复）；显式 summary 优先', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'so-ok',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ summary: 'INLINE_STRUCTURED' }),
        ok: true,
        output: 'Structured output recorded.',
        ts: 1,
      },
    ];
    const inlineHost = await mountNode(
      <SubagentTranscript entries={entries} closed={true} sessionId="sess-inline" />,
    );
    expect(inlineHost.textContent).not.toContain('INLINE_STRUCTURED');

    const modalExplicit = await mountNode(
      <SubagentTranscriptModal
        open={true}
        title="explicit"
        entries={entries}
        closed={true}
        summary="EXPLICIT_WINS"
        sessionId="sess-explicit"
        onClose={() => undefined}
      />,
    );
    expect(modalExplicit.textContent).toContain('EXPLICIT_WINS');
    expect(modalExplicit.textContent).not.toContain('INLINE_STRUCTURED');
  });
});
