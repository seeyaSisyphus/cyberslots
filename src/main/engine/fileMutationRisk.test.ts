import { describe, expect, it, vi } from 'vitest';

import {
  applyEvidence,
  applyPatchReceipt,
  attributionWindowKind,
  commandMayWrite,
  editReceiptFor,
  editReceiptsFor,
  isReadOnlySubagent,
  mayMutateWorkspaceFiles,
  mayOpenAttributionWindow,
  shellNamedPaths,
  shellPathMatches,
  trackToolUpsertAttribution,
  withSubagentAttribution,
} from './fileMutationRisk';
import type { ToolAttributionSink, ToolUpsertEvent } from './fileMutationRisk';

const toolEvent = (over: Partial<ToolUpsertEvent>): ToolUpsertEvent => ({
  type: 'tool.upsert',
  turnId: 1,
  toolCallId: 't1',
  ...over,
});

describe('mayMutateWorkspaceFiles', () => {
  it('纯浏览器/搜索/任务清单工具不开启无事件归因', () => {
    for (const toolName of [
      'mcp__cyberslots-browser__list_pages',
      'mcp__cyberslots-browser__select_page',
      'mcp__cyberslots-browser__navigate_page',
      'mcp__cyberslots-browser__snapshot',
      'mcp__cyberslots-browser__click',
      'mcp__cyberslots-browser__evaluate_script',
      'mcp__cyberslots-browser__find',
      'Read',
      'Grep',
      'WebFetch',
      'TaskCreate',
      'TaskUpdate',
    ]) {
      expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName, title: toolName }), toolName).toBe(false);
    }
    // 实测浏览器脚本工具标题虽含「执行」二字，也只是页面内脚本，不算工作区写文件。
    expect(
      mayMutateWorkspaceFiles({
        toolKind: 'other',
        toolName: 'mcp__cyberslots-browser__evaluate_script',
        title: '执行脚本（22 字符）',
      }),
    ).toBe(false);
  });

  it('shell/execute/edit/子代理工具开启无事件归因', () => {
    expect(mayMutateWorkspaceFiles({ toolKind: 'execute', toolName: 'Bash' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'shell', toolName: undefined })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: undefined, toolName: 'mcp__shell__bash' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'edit', toolName: 'Edit' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'task', toolName: 'Task' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: undefined, toolName: 'write_file' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'mcp__filesystem__apply_patch' })).toBe(true);
  });

  it('标题化编辑动作同样开启归因（旧适配器可能缺 toolKind）', () => {
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: '修改 src/a.ts' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: 'Writing file' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: '删除文件' })).toBe(true);
  });

  it('读类标题不误判为可写工具', () => {
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: '读取快照' })).toBe(false);
    expect(mayMutateWorkspaceFiles({ toolKind: 'read', toolName: 'Read', title: '读文件' })).toBe(false);
  });
});

describe('mayOpenAttributionWindow', () => {
  it('编辑类工具不打开无事件归因窗口（路径由 noteEdit 直报）', () => {
    for (const toolKind of ['edit', 'write', 'delete', 'move']) {
      expect(mayOpenAttributionWindow({ toolKind, toolName: 'x' }), toolKind).toBe(false);
    }
  });

  it('子代理父卡不打开窗口（过程流里的实际工具事件单独归因）', () => {
    expect(mayOpenAttributionWindow({ toolKind: 'task', toolName: 'Task' })).toBe(false);
  });

  it('shell/execute 与可识别的未知 toolKind 打开窗口', () => {
    expect(mayOpenAttributionWindow({ toolKind: 'execute', toolName: 'Bash' })).toBe(true);
    expect(mayOpenAttributionWindow({ toolKind: 'shell', toolName: undefined })).toBe(true);
    // toolKind 缺失但工具名是 shell 包装：仍按 shell 处理。
    expect(mayOpenAttributionWindow({ toolKind: undefined, toolName: 'mcp__shell__bash' })).toBe(true);
  });

  it('纯只读/浏览器工具不打开窗口', () => {
    expect(mayOpenAttributionWindow({ toolKind: 'other', toolName: 'mcp__cyberslots-browser__snapshot' })).toBe(false);
    expect(mayOpenAttributionWindow({ toolKind: 'read', toolName: 'Read' })).toBe(false);
  });
});

describe('attributionWindowKind', () => {
  it('未知 toolKind 但工具名/标题可识别为写类时必须归到 shell（不能落成 other）', () => {
    // 这两类在 mayOpenAttributionWindow 里已经是 true；若调用侧把它们映射成
    // 'other'，noteFileCapable 只记状态、不开窗口，写入会彻底丢失归因。
    expect(attributionWindowKind({ toolKind: undefined, toolName: 'mcp__shell__bash' })).toBe('shell');
    expect(attributionWindowKind({ toolKind: 'other', toolName: 'mcp__filesystem__apply_patch' })).toBe('shell');
    expect(attributionWindowKind({ toolKind: 'other', toolName: 'x', title: 'Writing notes' })).toBe('shell');
  });

  it('shell/execute 仍归 shell', () => {
    expect(attributionWindowKind({ toolKind: 'execute', toolName: 'Bash' })).toBe('shell');
    expect(attributionWindowKind({ toolKind: 'shell' })).toBe('shell');
  });

  it('编辑/子代理/纯读工具不开窗口', () => {
    expect(attributionWindowKind({ toolKind: 'edit', toolName: 'Edit' })).toBeNull();
    expect(attributionWindowKind({ toolKind: 'write', toolName: 'Write' })).toBeNull();
    expect(attributionWindowKind({ toolKind: 'task', toolName: 'Task' })).toBeNull();
    expect(attributionWindowKind({ toolKind: 'other', toolName: 'mcp__cyberslots-browser__snapshot' })).toBeNull();
  });
});

describe('commandMayWrite', () => {
  it('明确只读命令不触发写窗口', () => {
    for (const command of [
      'ls',
      'ls -la src',
      'dir',
      'cat README.md',
      'type foo.txt',
      'head -n 20 file.txt',
      'tail -f log.txt',
      'grep -rn todo src',
      'rg "foo bar"',
      'find . -name "*.ts"',
      'pwd',
      'which node',
      'where npm',
      'whoami',
      'echo hello',
      'printf "%s\\n" hi',
      'wc -l file.txt',
      'sort file.txt',
      'uniq file.txt',
      'diff a.txt b.txt',
      'stat file.txt',
      'file note.txt',
      'du -sh .',
      'df -h',
      'cat a.txt | grep b | head -n 3',
      'cd /repo && grep -rn todo src',
      'cd /repo && git status --short',
      'cd /repo && ls -la',
    ]) {
      expect(commandMayWrite(command), command).toBe(false);
    }
  });

  it('重定向与写类命令触发写窗口', () => {
    for (const command of [
      'echo hi > out.txt',
      'echo hi >> out.txt',
      'cat a.txt | tee b.txt',
      'sed -i "s/a/b/" file.txt',
      'perl -pi -e "s/a/b/" file.txt',
      'find . -name "*.tmp" -delete',
      'find . -name "*.ts" -exec rm {} \\;',
      'rm -rf build',
      'mv a.txt b.txt',
      'cp -r src dst',
      'install -m 644 a b',
      'ln -s a b',
      'touch marker',
      'mkdir -p dist',
      'truncate -s 0 log.txt',
      'dd if=/dev/zero of=out.bin bs=1 count=1',
      'chmod +x run.sh',
      'chown user file',
      'ls > listing.txt',
      'cd /repo && rm -f src/a.ts',
    ]) {
      expect(commandMayWrite(command), command).toBe(true);
    }
  });

  it('格式化/构建工具触发写窗口', () => {
    for (const command of [
      'prettier --write .',
      'eslint --fix src',
      'biome check --write .',
      'rustfmt src/main.rs',
      'gofmt -w main.go',
      'black src',
      'ruff format .',
      'clang-format -i main.cpp',
      'dotnet format',
      'swiftformat .',
      'npm run build',
      'pnpm test',
      'yarn build',
      'bun install',
      'npx tsc',
      'cargo build',
      'go build ./...',
      'go test ./...',
      'go generate ./...',
      'make',
      'python script.py',
      'node script.js',
      'deno run mod.ts',
    ]) {
      expect(commandMayWrite(command), command).toBe(true);
    }
  });

  it('VCS：只读子命令不触发，写子命令触发', () => {
    for (const command of [
      'git status',
      'git diff --stat',
      'git log --oneline -5',
      'git show HEAD',
      'git branch',
      'git rev-parse HEAD',
      'git ls-files',
      'git blame file.ts',
      'git describe --tags',
      'git remote -v',
      'git config --get user.name',
      'git -C /repo status',
    ]) {
      expect(commandMayWrite(command), command).toBe(false);
    }
    for (const command of [
      'git checkout main',
      'git restore file.ts',
      'git stash',
      'git apply patch.diff',
      'git merge feature',
      'git rebase main',
      'git reset --hard',
      'git clean -fd',
      'git cherry-pick abc123',
      'git revert HEAD',
      'git commit -m x',
      'git add .',
      'git config user.name x',
    ]) {
      expect(commandMayWrite(command), command).toBe(true);
    }
  });

  it('未知命令保守按可能写处理', () => {
    expect(commandMayWrite('frobnicate --all')).toBe(true);
    expect(commandMayWrite('custom-cli write output')).toBe(true);
  });
});

describe('shellNamedPaths', () => {
  it('提取重定向目标与 tee 参数（剥引号）', () => {
    expect(shellNamedPaths('echo hi > out.txt')).toEqual(['out.txt']);
    expect(shellNamedPaths('echo hi >> "logs/app log.txt"')).toEqual(['logs/app log.txt']);
    expect(shellNamedPaths('cat a.txt | tee b.txt')).toEqual(['b.txt']);
    expect(shellNamedPaths('ls 2> err.log')).toEqual(['err.log']);
  });

  it('提取 sed/perl 原地改写的文件参数（跳过脚本表达式）', () => {
    expect(shellNamedPaths('sed -i "s/a/b/" src/file.ts')).toEqual(['src/file.ts']);
    expect(shellNamedPaths('perl -pi -e "s/a/b/" lib/x.pl')).toEqual(['lib/x.pl']);
    expect(shellNamedPaths('sed "s/a/b/" file.ts')).toEqual([]); // 非 -i：不写盘
  });

  it('提取文件命令的尾随路径', () => {
    expect(shellNamedPaths('rm -rf build dist')).toEqual(['build', 'dist']);
    expect(shellNamedPaths('cp -r src dst')).toEqual(['src', 'dst']);
    expect(shellNamedPaths('mv a.txt b.txt')).toEqual(['a.txt', 'b.txt']);
    expect(shellNamedPaths('touch -d 2020-01-01 marker')).toEqual(['marker']);
    expect(shellNamedPaths('mkdir -p a/b')).toEqual(['a/b']);
    expect(shellNamedPaths('truncate -s 0 logs/app.log')).toEqual(['logs/app.log']);
  });

  it('提取格式化器的尾随路径（子命令不算路径）', () => {
    expect(shellNamedPaths('prettier --write src/a.ts')).toEqual(['src/a.ts']);
    expect(shellNamedPaths('eslint --fix .')).toEqual(['.']);
    expect(shellNamedPaths('ruff check .')).toEqual(['.']);
    expect(shellNamedPaths('dotnet format ./src')).toEqual(['./src']);
  });

  it('Python：变量赋值与后续 open 写调用绑定，重复赋值不串路径', () => {
    const command = `python3 - <<'PY'
p='src/a.ts'
s=open(p,encoding='utf-8').read()
open(p,'w',encoding='utf-8').write(s)
p='src/b.ts'
s=open(p).read()
open(p, 'a').write(s)
readonly='docs/only-read.md'
text=open(readonly).read()
PY`;
    expect(shellNamedPaths(command)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('多行 shell：heredoc 后的 rm 仍是独立写入命令', () => {
    const command = `python3 - <<'PY'
p='src/a.ts'
open(p,'w').write('x')
PY
rm -f src/legacy.test.ts
npm run typecheck`;
    expect(shellNamedPaths(command)).toEqual(['src/a.ts', 'src/legacy.test.ts']);
  });

  it('Python：直接 open 写路径；只读 open 不产证据', () => {
    expect(shellNamedPaths("python3 - <<'PY'\nopen('src/direct.ts','w').write('x')\nPY")).toEqual(['src/direct.ts']);
    expect(shellNamedPaths("python3 - <<'PY'\np='src/readonly.ts'\ns=open(p,encoding='utf-8').read()\nPY")).toEqual([]);
  });

  it('Python：自定义写函数的实参路径与字面路径循环', () => {
    const command = `python3 - <<'PY'
def edit(path, pairs):
    s=open(path,encoding='utf-8').read()
    open(path,'w',encoding='utf-8').write(s)
edit('docs/a.md', [])
edit("docs/b.md", [])
for path in ['docs/c.md', 'docs/d.md']:
    text=open(path).read()
    open(path,'w').write(text)
PY`;
    expect(shellNamedPaths(command)).toEqual(['docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/d.md']);
  });

  it('Python：列表变量与路径字典的批量写入', () => {
    const command = `python3 - <<'PY'
files=['src/a.ts', 'src/b.ts']
for path in files:
    open(path,'w').write('x')
edits = {
'src/c.ts': [],
'src/d.ts': [],
}
for path, pairs in edits.items():
    open(path,'w').write('x')
PY`;
    expect(shellNamedPaths(command)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
  });

  it('Python：Path.rglob 形成受限 glob，write_text/unlink 也算明确写入', () => {
    const command = `python3 - <<'PY'
from pathlib import Path
for path in Path('src').rglob('*.test.ts'):
    text=path.read_text()
    path.write_text(text)
for path in Path('src/legacy').glob('*.ts'):
    path.unlink()
PY`;
    expect(shellNamedPaths(command)).toEqual(['src/**/*.test.ts', 'src/legacy/*.ts']);
    expect(shellPathMatches(new Set(['src/**/*.test.ts']), 'src/a.test.ts')).toBe(true);
    expect(shellPathMatches(new Set(['src/**/*.test.ts']), 'src/nested/a.test.ts')).toBe(true);
    expect(shellPathMatches(new Set(['src/**/*.test.ts']), 'src/a.ts')).toBe(false);
  });

  it('shellPathMatches：目录后代与点号整树，精确路径不误吞 sibling；POSIX 下字面 a\\b 与目录 a/b 绝不串键', () => {
    expect(shellPathMatches(new Set(['src/legacy']), 'src/legacy/a.ts')).toBe(true);
    expect(shellPathMatches(new Set(['src/legacy']), 'src/legacy-two/a.ts')).toBe(false);
    expect(shellPathMatches(new Set(['src/a.ts']), 'src/a.ts')).toBe(true);
    expect(shellPathMatches(new Set(['src/a.ts']), 'src/b.ts')).toBe(false);
    expect(shellPathMatches(new Set(['.']), 'any/path.ts')).toBe(true);

    // P0-2：POSIX 根下反斜杠是合法文件名字符，a\b 与 a/b 绝不互相命中；Windows 根仍折叠分隔符。
    if (process.platform !== 'win32') {
      expect(shellPathMatches(new Set(['a\\b']), 'a\\b', '/repo')).toBe(true);
      expect(shellPathMatches(new Set(['a\\b']), 'a/b', '/repo')).toBe(false);
      expect(shellPathMatches(new Set(['a/b']), 'a\\b', '/repo')).toBe(false);
      expect(shellPathMatches(new Set(['a\\*.txt']), 'a\\x.txt', '/repo')).toBe(true);
      expect(shellPathMatches(new Set(['a\\*.txt']), 'a/x.txt', '/repo')).toBe(false);

      const state = { touched: new Map<string, number>(), evidence: new Map<string, string>() };
      const res = applyEvidence(state, '/repo', 'a\\b', ['a\\b', 'a/b']);
      expect(res.matched).toEqual(['/repo/a\\b']);
      expect(state.touched.has('/repo/a\\b')).toBe(true);
      expect(state.touched.has('/repo/a/b')).toBe(false);
    }
    expect(shellPathMatches(new Set(['a\\b']), 'a/b', 'C:\\repo')).toBe(true);
    expect(shellPathMatches(new Set(['Src\\App.ts']), 'src/app.ts', 'C:\\repo')).toBe(true);
    expect(shellPathMatches(new Set(['Src/*.TS']), 'src/App.ts', 'C:\\repo')).toBe(true);
    // pathOpsForPaths 以宿主平台优先：Windows 宿主即使 root 写成 POSIX 形态也按 win32
    // 折叠大小写；POSIX 宿主才保持大小写敏感。
    expect(shellPathMatches(new Set(['Src/App.ts']), 'src/app.ts', '/repo')).toBe(process.platform === 'win32');
  });

  it('没有路径形态的 token 时返回空数组（不臆造路径）', () => {
    expect(shellNamedPaths('ls -la')).toEqual([]);
    expect(shellNamedPaths('pwd')).toEqual([]);
    expect(shellNamedPaths('echo hello')).toEqual([]);
    expect(shellNamedPaths('rm -rf')).toEqual([]);
  });

  it('applyEvidence：支持跨会话避让（shouldSkip）、不重开 accepted、重复调用不覆写既有 E1/E2/E3 时间戳（含 Windows 大小写差异）', () => {
    const state = {
      touched: new Map<string, number>([
        ['C:\\repo\\Keep-E2.ts', 1000],
        ['C:\\repo\\keep-e3.ts', 2000],
      ]),
      evidence: new Map<string, string>([
        ['C:\\repo\\Keep-E2.ts', 'E2'],
        ['C:\\repo\\keep-e3.ts', 'E3'],
      ]),
      accepted: new Map<string, unknown>([['C:\\repo\\Accepted.ts', {}]]),
    };
    const res = applyEvidence(
      state,
      'C:\\repo',
      '.',
      ['keep-e2.ts', 'keep-e3.ts', 'accepted.ts', 'other-owned.html', 'mine.ts'],
      { shouldSkip: (rel) => (rel === 'other-owned.html' ? 'ledgered-by-other' : undefined) },
    );
    expect(res.added).toEqual(['C:\\repo\\mine.ts']);
    expect(res.skipped).toEqual([
      { rel: 'other-owned.html', abs: 'C:\\repo\\other-owned.html', reason: 'ledgered-by-other' },
    ]);
    expect(res.alreadyPresent.sort()).toEqual([
      'C:\\repo\\Keep-E2.ts',
      'C:\\repo\\accepted.ts',
      'C:\\repo\\keep-e3.ts',
    ]);
    expect(res.dirty).toBe(true);
    expect(state.touched.get('C:\\repo\\Keep-E2.ts')).toBe(1000);
    expect(state.evidence.get('C:\\repo\\Keep-E2.ts')).toBe('E2');
    expect(state.touched.get('C:\\repo\\keep-e3.ts')).toBe(2000);
    expect(state.touched.size).toBe(3);
    expect(state.touched.has('C:\\repo\\accepted.ts')).toBe(false);
    expect(state.touched.has('C:\\repo\\other-owned.html')).toBe(false);
    expect(state.evidence.get('C:\\repo\\mine.ts')).toBe('E3');

    const second = applyEvidence(state, 'C:\\repo', '.', ['MINE.TS']);
    expect(second.dirty).toBe(false);
    expect(second.added).toEqual([]);
    expect(state.touched.size).toBe(3);
  });
});

describe('editReceiptFor（E2 内容回执判定）', () => {
  it('Write 家族（toolName）即使只有 newText 也是 full', () => {
    for (const toolName of ['Write', 'write', 'write_file', 'writefile', 'create_file', 'createfile', 'create', 'new_file', 'newfile']) {
      const receipt = editReceiptFor(
        toolEvent({ toolKind: 'edit', toolName, content: { diff: { path: 'a.txt', newText: 'full\n' } } }),
      );
      expect(receipt, toolName).toEqual({ path: 'a.txt', toolCallId: 't1', kind: 'full', newText: 'full\n' });
    }
  });

  it('toolKind=write 且无已识别 Edit 时为 full', () => {
    expect(
      editReceiptFor(toolEvent({ toolKind: 'write', toolName: 'custom_writer', content: { diff: { path: 'a.txt', newText: 'x' } } })),
    ).toMatchObject({ kind: 'full', path: 'a.txt' });
  });

  it('Edit 只有 newText → 绝不当 Write（no-receipt）', () => {
    expect(
      editReceiptFor(toolEvent({ toolKind: 'edit', toolName: 'Edit', content: { diff: { path: 'a.txt', newText: 'x' } } })),
    ).toBeUndefined();
  });

  it('Edit + oldText/newText → replace', () => {
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'Edit',
          content: { diff: { path: 'a.txt', oldText: 'old', newText: 'new' } },
        }),
      ),
    ).toEqual({ path: 'a.txt', toolCallId: 't1', kind: 'replace', oldText: 'old', newText: 'new' });
  });

  it('MultiEdit / 无 content.diff / 空 toolCallId → no-receipt', () => {
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'MultiEdit',
          content: { diff: { path: 'a.txt', oldText: 'a', newText: 'b' } },
        }),
      ),
    ).toBeUndefined();
    expect(editReceiptFor(toolEvent({ toolKind: 'edit', toolName: 'Write', content: {} }))).toBeUndefined();
    expect(
      editReceiptFor(toolEvent({ toolCallId: '', toolKind: 'edit', toolName: 'Write', content: { diff: { path: 'a.txt', newText: 'x' } } })),
    ).toBeUndefined();
  });

  it('标题兜底只在 toolKind 与 toolName 都缺失时生效', () => {
    expect(
      editReceiptFor(toolEvent({ title: 'Writing a.txt', content: { diff: { path: 'a.txt', newText: 'x' } } })),
    ).toMatchObject({ kind: 'full' });
    // 已识别 Edit 永不被标题改判。
    expect(
      editReceiptFor(
        toolEvent({ toolKind: 'edit', toolName: 'Edit', title: 'Writing a.txt', content: { diff: { path: 'a.txt', newText: 'x' } } }),
      ),
    ).toBeUndefined();
    // toolKind/toolName 都在时，标题不得把非写类工具升级成 full。
    expect(
      editReceiptFor(
        toolEvent({ toolKind: 'other', toolName: 'Fetch', title: 'Creating report', content: { diff: { path: 'a.txt', newText: 'x' } } }),
      ),
    ).toBeUndefined();
  });
});

describe('withSubagentAttribution', () => {
  it('Kimi 子代理编辑帧还原路径与回执，结果帧复用同一命名空间 id', () => {
    const parent = toolEvent({
      toolKind: 'task',
      content: {
        progress: {
          transcript: [
            {
              kind: 'tool_call', seq: 35, ts: 1, toolCallId: 'call-edit', toolKind: 'edit', text: 'edit src/a.ts',
              input: JSON.stringify({ path: 'src/a.ts', old_string: 'old', new_string: 'new' }),
            },
            { kind: 'tool_result', seq: 36, ts: 2, toolCallId: 'call-edit', ok: true },
          ],
        },
      },
    });
    const events = withSubagentAttribution(parent);
    expect(events[0]).toBe(parent);
    expect(events).toHaveLength(3);
    expect(events[1]).toMatchObject({
      toolCallId: 't1:subagent:call-edit', status: 'in_progress', locations: ['src/a.ts'],
      content: { diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' } },
    });
    expect(events[2]).toMatchObject({ toolCallId: 't1:subagent:call-edit', status: 'completed' });
  });

  it('子代理 shell 帧保留命令与失败终态，非工具条目不展开', () => {
    const events = withSubagentAttribution(toolEvent({
      toolKind: 'task',
      content: {
        progress: {
          transcript: [
            { kind: 'text', seq: 1, ts: 1, text: '先做修改' },
            {
              kind: 'tool_call', seq: 2, ts: 2, toolCallId: 'call-shell', toolKind: 'execute',
              input: JSON.stringify({ command: 'sed -i "s/a/b/" src/a.ts' }),
            },
            { kind: 'tool_result', seq: 3, ts: 3, toolCallId: 'call-shell', ok: false },
          ],
        },
      },
    }));
    expect(events).toHaveLength(3);
    expect(events[1]).toMatchObject({
      toolCallId: 't1:subagent:call-shell', toolKind: 'execute', status: 'in_progress',
      content: { command: 'sed -i "s/a/b/" src/a.ts' },
    });
    expect(events[2]).toMatchObject({ toolCallId: 't1:subagent:call-shell', status: 'failed' });
  });

  it('空 new_string 仍保留为有效编辑内容；无过程流时不展开', () => {
    const empty = toolEvent({ toolKind: 'edit' });
    expect(withSubagentAttribution(empty)).toEqual([empty]);
    const events = withSubagentAttribution(toolEvent({
      content: {
        progress: {
          transcript: [{
            kind: 'tool_call', seq: 1, ts: 1, toolCallId: 'write', toolName: 'Write', toolKind: 'edit',
            input: JSON.stringify({ path: 'src/empty.ts', content: '' }),
          }],
        },
      },
    }));
    expect(events[1]?.content?.diff).toEqual({ path: 'src/empty.ts', newText: '' });
  });
});

describe('isReadOnlySubagent & trackToolUpsertAttribution', () => {
  const makeSink = (): ToolAttributionSink & {
    opaqueCount: number;
    edits: Array<{ sessionId: string; path: string; toolCallId?: string; kind?: string }>;
  } => {
    const sink = {
      opaqueCount: 0,
      edits: [] as Array<{ sessionId: string; path: string; toolCallId?: string; kind?: string }>,
      noteFileCapable: vi.fn(),
      noteShellPaths: vi.fn(),
      noteOpaqueWrite: vi.fn(() => {
        sink.opaqueCount += 1;
      }),
      noteEdit: vi.fn((sessionId: string, path: string, _root: string, opts?: { toolCallId?: string; receipt?: { kind?: string } }) => {
        sink.edits.push({ sessionId, path, toolCallId: opts?.toolCallId, kind: opts?.receipt?.kind });
      }),
      noteToolTerminal: vi.fn(),
    };
    return sink;
  };

  it('只读子代理（Explore/research/Plan/scout/reviewer）不触发 noteOpaqueWrite，写入/未知子代理仍触发', () => {
    for (const agentType of ['Explore', 'research', 'Plan', 'builtin:reviewer', 'code-auditor', 'read-only']) {
      expect(
        isReadOnlySubagent({ toolKind: 'task', content: { subagent: { agentType } } }),
        agentType,
      ).toBe(true);
    }
    for (const agentType of ['coder', 'builder', 'developer', 'general-purpose', '']) {
      expect(
        isReadOnlySubagent({ toolKind: 'task', content: { subagent: { agentType } } }),
        agentType,
      ).toBe(false);
    }
    expect(isReadOnlySubagent({ toolKind: 'edit', content: { subagent: { agentType: 'Explore' } } })).toBe(false);

    const roSink = makeSink();
    trackToolUpsertAttribution(
      roSink,
      's1',
      '/repo',
      toolEvent({
        toolKind: 'task',
        status: 'completed',
        content: { subagent: { agentType: 'Explore' } },
      }),
    );
    expect(roSink.opaqueCount).toBe(0);

    const rwSink = makeSink();
    trackToolUpsertAttribution(
      rwSink,
      's1',
      '/repo',
      toolEvent({
        toolKind: 'task',
        status: 'completed',
        content: { subagent: { agentType: 'coder' } },
      }),
    );
    expect(rwSink.opaqueCount).toBe(1);
  });

  it('只读子代理若过程流中真出现 edit 帧，仍记录子工具路径与回执', () => {
    const sink = makeSink();
    trackToolUpsertAttribution(
      sink,
      's1',
      '/repo',
      toolEvent({
        toolCallId: 'task-ro',
        toolKind: 'task',
        status: 'in_progress',
        content: {
          subagent: { agentType: 'research' },
          progress: {
            transcript: [
              {
                kind: 'tool_call',
                seq: 1,
                ts: 1,
                toolCallId: 'unexpected-edit',
                toolKind: 'edit',
                input: JSON.stringify({ path: 'src/oops.ts', old_string: 'a', new_string: 'b' }),
              },
            ],
          },
        },
      }),
    );
    expect(sink.opaqueCount).toBe(0);
    expect(sink.edits).toEqual([
      { sessionId: 's1', path: 'src/oops.ts', toolCallId: 'task-ro:subagent:unexpected-edit', kind: 'replace' },
    ]);
  });
});

describe('applyPatchReceipt & editReceiptsFor (apply_patch / unified diff / replaceAll)', () => {
  it('applyPatchReceipt 支持标准 unified diff 与 *** Begin Patch hunk，歧义或失配返回 null', () => {
    const unified = [
      '@@ -1,3 +1,3 @@',
      ' alpha',
      '-beta',
      '+BETA',
      ' gamma',
    ].join('\n');
    expect(applyPatchReceipt('alpha\nbeta\ngamma\n', unified)).toBe('alpha\nBETA\ngamma\n');

    const codexHunk = [
      '@@',
      ' line1',
      '-oldLine',
      '+newLine',
      ' line3',
    ].join('\n');
    expect(applyPatchReceipt('line1\noldLine\nline3\n', codexHunk)).toBe('line1\nnewLine\nline3\n');

    // 上下文多次匹配（歧义）或不存在（失配）必须返回 null
    expect(applyPatchReceipt('dup\nx\ndup\nx\n', '@@\n dup\n-x\n+y\n')).toBeNull();
    expect(applyPatchReceipt('completely different\n', codexHunk)).toBeNull();
  });

  it('editReceiptsFor 解析 *** Begin Patch 多文件/新增/删除，忽略 Move to 与截断 JSON', () => {
    const patchBody = [
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '+export const created = 1;',
      '*** Update File: src/mod.ts',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '*** Update File: src/moved.ts',
      '*** Move to: src/moved2.ts',
      '@@',
      '-x',
      '+y',
      '*** Delete File: src/old.ts',
      '*** End Patch',
    ].join('\n');

    const receipts = editReceiptsFor(
      toolEvent({
        toolKind: 'edit',
        toolName: 'apply_patch',
        content: { text: JSON.stringify({ input: patchBody }) },
      }),
    );
    expect(receipts).toHaveLength(3);
    expect(receipts[0]).toMatchObject({ path: 'src/new.ts', kind: 'full', newText: 'export const created = 1;\n', created: true });
    expect(receipts[1]).toMatchObject({ path: 'src/mod.ts', kind: 'patch', allowNoTrailingNewline: true });
    expect(receipts[1]?.created).toBeUndefined();
    expect(receipts[2]).toMatchObject({ path: 'src/old.ts', kind: 'full', newText: '' });
    expect(receipts[2]?.created).toBeUndefined();

    // 截断 JSON 不报错也不伪造回执
    expect(
      editReceiptsFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'apply_patch',
          content: { text: '{"input":"*** Begin Patch\n*** Update File: a.ts' },
        }),
      ),
    ).toEqual([]);
  });

  it('支持 content.patch unified diff，不破坏 MultiEdit 安全退化规则', () => {
    const unified = [
      '--- a/src/u.ts',
      '+++ b/src/u.ts',
      '@@ -1,2 +1,2 @@',
      '-const oldV = 1;',
      '+const newV = 2;',
      ' export {};',
    ].join('\n');
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'Edit',
          content: { patch: unified },
        }),
      ),
    ).toMatchObject({ kind: 'patch', path: 'src/u.ts', patch: expect.stringContaining('@@ -1,2 +1,2 @@') });
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'Edit',
          content: { patch: unified },
        }),
      )?.created,
    ).toBeUndefined();

    // P1-1：unified diff 旧侧 /dev/null 必须保留 created:true；普通 Write content.diff 不得置 created:true
    const unifiedNew = [
      '--- /dev/null',
      '+++ b/src/brand-new.ts',
      '@@ -0,0 +1,2 @@',
      '+export const fresh = 1;',
      '+export {};',
    ].join('\n');
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'Edit',
          content: { patch: unifiedNew },
        }),
      ),
    ).toMatchObject({ kind: 'patch', path: 'src/brand-new.ts', created: true });
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'write',
          toolName: 'Write',
          content: { diff: { path: 'src/write.ts', newText: 'x\n' } },
        }),
      )?.created,
    ).toBeUndefined();

    // MultiEdit 无结构化 patch 必须继续返回 undefined
    expect(
      editReceiptFor(
        toolEvent({
          toolKind: 'edit',
          toolName: 'MultiEdit',
          content: { diff: { path: 'src/m.ts', oldText: 'a', newText: 'b' } },
        }),
      ),
    ).toBeUndefined();
  });
});
