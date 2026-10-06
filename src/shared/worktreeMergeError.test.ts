import { describe, expect, it } from 'vitest';

import { parseWorktreeErrorBody, stripCodePrefix } from './worktreeMergeError';

describe('stripCodePrefix', () => {
  it('剥机器码前缀（含后续换行内容），正文原样保留', () => {
    expect(stripCodePrefix('WORKTREE_MERGE_FAILED: 描述\nsrc/a.ts')).toEqual({
      code: 'WORKTREE_MERGE_FAILED',
      text: '描述\nsrc/a.ts',
    });
  });

  it('无前缀时 code=null、正文原样', () => {
    expect(stripCodePrefix('普通错误消息')).toEqual({ code: null, text: '普通错误消息' });
  });

  it('小写/短前缀不误判（避免把「Note: xxx」当机器码）', () => {
    expect(stripCodePrefix('Note: 只是说明')).toEqual({ code: null, text: 'Note: 只是说明' });
  });
});

describe('parseWorktreeErrorBody', () => {
  it('尾部的连续路径样行被拆成清单，描述段不含它们（行级冲突真实形态）', () => {
    const msg =
      '源目录（D:/ai-agent/cyberslots）的未提交改动与本次合流在同一文件行级冲突，合流未执行、一切已恢复原状。请在源目录提交或 stash 这些改动后重试：\n' +
      'src/main/config/settings.ts\nsrc/main/index.ts\nsrc/main/ipc.ts\nsrc/shared/types.ts';
    const { text, files } = parseWorktreeErrorBody(msg);
    expect(files).toEqual([
      'src/main/config/settings.ts',
      'src/main/index.ts',
      'src/main/ipc.ts',
      'src/shared/types.ts',
    ]);
    expect(text).toContain('行级冲突');
    expect(text).not.toContain('settings.ts'); // 清单不进描述段
  });

  it('无文件清单时 files 为空、text 原样（描述里含路径不被误吞）', () => {
    const msg = '源目录（D:/ai-agent/cyberslots）无法自动回滚，改动完整保存在 git stash。';
    expect(parseWorktreeErrorBody(msg)).toEqual({ text: msg, files: [] });
  });

  it('Windows 反斜杠路径同样识别', () => {
    const { files } = parseWorktreeErrorBody('描述：\nC:\\proj\\src\\a.ts\nC:\\proj\\b.ts');
    expect(files).toEqual(['C:\\proj\\src\\a.ts', 'C:\\proj\\b.ts']);
  });

  it('描述段内部的换行保留（多句描述不被压成一行）', () => {
    const { text } = parseWorktreeErrorBody('第一句。\n第二句。\nsrc/a.ts');
    expect(text).toBe('第一句。\n第二句。');
  });
});
