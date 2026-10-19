import { describe, expect, it } from 'vitest';

import {
  attributionWindowKind,
  commandMayWrite,
  editReceiptFor,
  mayMutateWorkspaceFiles,
  mayOpenAttributionWindow,
  shellNamedPaths,
} from './fileMutationRisk';
import type { ToolUpsertEvent } from './fileMutationRisk';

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

  it('子代理任务不打开窗口（由子会话自己的台账归因）', () => {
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

  it('没有路径形态的 token 时返回空数组（不臆造路径）', () => {
    expect(shellNamedPaths('ls -la')).toEqual([]);
    expect(shellNamedPaths('pwd')).toEqual([]);
    expect(shellNamedPaths('echo hello')).toEqual([]);
    expect(shellNamedPaths('rm -rf')).toEqual([]);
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
