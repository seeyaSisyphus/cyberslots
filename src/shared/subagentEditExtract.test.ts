import { describe, expect, it } from 'vitest';
import {
  extractSubagentEditMeta,
  isEditLikeTool,
  pickStructuredEditPayload,
  stripEditVerbPrefix,
} from './subagentEditExtract';

describe('subagentEditExtract', () => {
  it('显式结构化 diff / patch / locations / changeKind 优先透传且过滤虚拟路径与无正文 diff', () => {
    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        toolName: 'edit_file',
        locations: ['agent://temp', 'src/a.ts'],
        diff: { path: 'src/a.ts', oldText: 'old\n', newText: 'new\nline\n' },
        changeKind: 'modify',
        additions: 2,
        deletions: 1,
      }),
    ).toEqual({
      locations: ['src/a.ts'],
      diff: { path: 'src/a.ts', oldText: 'old\n', newText: 'new\nline\n' },
      changeKind: 'modify',
      additions: 2,
      deletions: 1,
    });

    // 无 oldText/newText 的空壳 diff 必须降级为仅 locations，并继续尝试从 input 解析 diff
    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        toolName: 'Edit',
        diff: { path: 'src/b.ts' },
        input: JSON.stringify({ file_path: 'src/b.ts', old_string: 'x', new_string: 'y' }),
      }),
    ).toEqual({
      locations: ['src/b.ts'],
      diff: { path: 'src/b.ts', oldText: 'x', newText: 'y' },
    });
  });

  it('兼容各引擎历史与实时入参 JSON（Claude / Antigravity / OMP / DSH / Kimi）且绝不伪造 changeKind', () => {
    // Claude Edit & Write
    expect(
      extractSubagentEditMeta({
        toolName: 'Edit',
        input: JSON.stringify({ file_path: 'src/c.ts', old_string: 'a', new_string: 'b' }),
      }),
    ).toEqual({
      locations: ['src/c.ts'],
      diff: { path: 'src/c.ts', oldText: 'a', newText: 'b' },
    });

    const writeMeta = extractSubagentEditMeta({
      toolName: 'Write',
      input: JSON.stringify({ file_path: 'src/new.ts', content: 'export const n = 1;\n' }),
    });
    expect(writeMeta).toEqual({
      locations: ['src/new.ts'],
      diff: { path: 'src/new.ts', newText: 'export const n = 1;\n' },
    });
    // 未显式上报 changeKind 时绝不猜 'add' 或 'modify'（去伪 'M'）。
    expect(writeMeta.changeKind).toBeUndefined();

    // Antigravity replace_file_content & multi_replace_file_content & write_to_file
    expect(
      extractSubagentEditMeta({
        toolName: 'replace_file_content',
        input: JSON.stringify({
          TargetFile: '/repo/a.ts',
          TargetContent: 'before',
          ReplacementContent: 'after',
        }),
      }),
    ).toEqual({
      locations: ['/repo/a.ts'],
      diff: { path: '/repo/a.ts', oldText: 'before', newText: 'after' },
    });

    const multi = extractSubagentEditMeta({
      toolName: 'multi_replace_file_content',
      input: JSON.stringify({
        TargetFile: '/repo/m.ts',
        ReplacementChunks: [
          { StartLine: 10, TargetContent: 'foo()', ReplacementContent: 'bar()' },
          { StartLine: 30, TargetContent: 'baz()', ReplacementContent: 'qux()' },
        ],
      }),
    });
    expect(multi.locations).toEqual(['/repo/m.ts']);
    expect(multi.patch).toContain('@@ -10 +10 @@');
    expect(multi.patch).toContain('-foo()');
    expect(multi.patch).toContain('+bar()');
    expect(multi.patch).toContain('@@ -30 +30 @@');

    expect(
      extractSubagentEditMeta({
        toolName: 'write_to_file',
        input: JSON.stringify({ TargetFile: '/repo/w.ts', CodeContent: 'hello\n' }),
      }),
    ).toEqual({
      locations: ['/repo/w.ts'],
      diff: { path: '/repo/w.ts', newText: 'hello\n' },
    });

    // DSH str_replace_editor view 命令不得当作编辑（即使历史错标 toolKind:'edit' 也不认）
    expect(
      isEditLikeTool({
        toolKind: 'edit',
        toolName: 'str_replace_editor',
        input: JSON.stringify({ command: 'view', path: 'src/v.ts' }),
      }),
    ).toBe(false);
    expect(
      extractSubagentEditMeta({
        toolName: 'str_replace_editor',
        input: JSON.stringify({ command: 'view', path: 'src/v.ts', content: 'ignored' }),
      }),
    ).toEqual({});
    expect(
      extractSubagentEditMeta({
        toolName: 'str_replace_editor',
        input: JSON.stringify({ command: 'str_replace', path: 'src/d.ts', old_str: 'o', new_str: 'n' }),
      }),
    ).toEqual({
      locations: ['src/d.ts'],
      diff: { path: 'src/d.ts', oldText: 'o', newText: 'n' },
    });

    // DSH / Codex apply_patch `*** Begin Patch` 原文（直传字符串、套在 `{ input }` 或 `{ patch }` 中）
    const patchBody = [
      '*** Begin Patch',
      '*** Update File: scripts/engine-doctor.mjs',
      '@@ -1 +1 @@',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '*** End Patch',
    ].join('\n');
    expect(
      extractSubagentEditMeta({
        toolName: 'apply_patch',
        input: patchBody,
      }),
    ).toEqual({
      locations: ['scripts/engine-doctor.mjs'],
      patch: expect.stringContaining('-const oldVal = 1;'),
    });
    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        toolName: 'apply_patch',
        input: JSON.stringify({ input: patchBody }),
      }).locations,
    ).toEqual(['scripts/engine-doctor.mjs']);
    const wrappedPatch = extractSubagentEditMeta({
      toolKind: 'edit',
      toolName: 'apply_patch',
      input: JSON.stringify({ patch: patchBody }),
    });
    expect(wrappedPatch.locations).toEqual(['scripts/engine-doctor.mjs']);
    expect(wrappedPatch.patch).not.toContain('*** Begin Patch');
    expect(wrappedPatch.patch).toContain('-const oldVal = 1;');

    // 多文件 apply_patch 在实时流同时带首文件 diff 与全量 input 时，必须保留多文件 patch 与全量 locations
    const multiFilePatch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@ -1 +1 @@',
      '-a1',
      '+a2',
      '*** Update File: src/b.ts',
      '@@ -1 +1 @@',
      '-b1',
      '+b2',
      '*** End Patch',
    ].join('\n');
    const multiApply = extractSubagentEditMeta({
      toolKind: 'edit',
      toolName: 'apply_patch',
      input: multiFilePatch,
      locations: ['src/a.ts', 'src/b.ts'],
      diff: { path: 'src/a.ts', oldText: 'a1\n', newText: 'a2\n' },
    });
    expect(multiApply.locations).toEqual(['src/a.ts', 'src/b.ts']);
    expect(multiApply.patch).toContain('@@ src/b.ts @@');
    expect(multiApply.patch).toContain('+b2');

    // 若 entry.locations 仅含 pickStructuredEditPayload 合成的单路径（即便 entry.patch 已在场），仍应升维保留多文件 input 的全部路径
    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        toolName: 'apply_patch',
        input: multiFilePatch,
        locations: ['src/a.ts'],
        diff: { path: 'src/a.ts', oldText: 'a1\n', newText: 'a2\n' },
      }).locations,
    ).toEqual(['src/a.ts', 'src/b.ts']);
    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        toolName: 'apply_patch',
        input: multiFilePatch,
        locations: ['src/a.ts'],
        patch: '@@ src/a.ts @@\n-a1\n+a2',
      }).locations,
    ).toEqual(['src/a.ts', 'src/b.ts']);

    // Claude MultiEdit 与 edit_file / write_file
    const multiEdit = extractSubagentEditMeta({
      toolName: 'MultiEdit',
      input: JSON.stringify({
        file_path: 'src/multi.ts',
        edits: [
          { old_string: 'one', new_string: 'two' },
          { old_string: 'three', new_string: 'four' },
        ],
      }),
    });
    expect(multiEdit.locations).toEqual(['src/multi.ts']);
    expect(multiEdit.patch).toContain('-one');
    expect(multiEdit.patch).toContain('+four');
    expect(
      extractSubagentEditMeta({
        toolName: 'edit_file',
        input: JSON.stringify({ file_path: 'src/ef.ts', old_string: 'x', new_string: 'y' }),
      }),
    ).toEqual({ locations: ['src/ef.ts'], diff: { path: 'src/ef.ts', oldText: 'x', newText: 'y' } });
    expect(
      extractSubagentEditMeta({
        toolName: 'write_file',
        input: JSON.stringify({ file_path: 'src/wf.ts', content: 'abc\n' }),
      }),
    ).toEqual({ locations: ['src/wf.ts'], diff: { path: 'src/wf.ts', newText: 'abc\n' } });

    // Kimi StrReplaceFile 嵌套 edit.{old,new}
    expect(
      extractSubagentEditMeta({
        toolName: 'StrReplaceFile',
        input: JSON.stringify({ path: 'src/k.ts', edit: { old: '1', new: '2' } }),
      }),
    ).toEqual({
      locations: ['src/k.ts'],
      diff: { path: 'src/k.ts', oldText: '1', newText: '2' },
    });
  });

  it('非编辑类工具（如 read）即使入参带 content 也不造 diff；stripEditVerbPrefix 拒绝叙述句但剥除过去式前缀', () => {
    expect(isEditLikeTool({ toolKind: 'read', toolName: 'read_file' })).toBe(false);
    expect(isEditLikeTool({ toolName: 'TodoWrite' })).toBe(false);
    expect(
      extractSubagentEditMeta({
        toolKind: 'read',
        toolName: 'read_file',
        input: JSON.stringify({ file_path: 'src/r.ts', content: 'secret' }),
      }),
    ).toEqual({});

    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        text: 'Edit scripts/engine-candidate-eval.mjs',
      }),
    ).toEqual({
      locations: ['scripts/engine-candidate-eval.mjs'],
    });
    expect(stripEditVerbPrefix('Edit')).toBeUndefined();
    expect(stripEditVerbPrefix('Edited scripts/engine-candidate-eval.mjs')).toBe('scripts/engine-candidate-eval.mjs');
    expect(stripEditVerbPrefix('Patch src/p.ts')).toBe('src/p.ts');
    expect(stripEditVerbPrefix('Patched src/p.ts')).toBe('src/p.ts');
    expect(stripEditVerbPrefix('Wrote src/a.ts')).toBe('src/a.ts');
    expect(stripEditVerbPrefix('Edited Makefile')).toBe('Makefile');
    expect(stripEditVerbPrefix('eval.gitignore')).toBe('eval.gitignore');
    expect(stripEditVerbPrefix('Edit failed')).toBeUndefined();
    expect(stripEditVerbPrefix('Write error')).toBeUndefined();
    expect(stripEditVerbPrefix('Editing src/a.ts failed')).toBeUndefined();
    expect(
      extractSubagentEditMeta({
        toolKind: 'edit',
        toolName: 'apply_patch',
        patch: '@@ -1 +1 @@\n-a\n+b',
        input: JSON.stringify({ file_path: 'src/patched.ts' }),
      }).locations,
    ).toEqual(['src/patched.ts']);
    expect(
      pickStructuredEditPayload({
        locations: ['agent://internal'],
        diff: { path: 'src/x.ts' },
      }),
    ).toEqual({ locations: ['src/x.ts'] });
  });
});
