import { describe, expect, it } from 'vitest';
import { commandMayWrite, isReadOnlySubagentRole } from './shellMutationRisk';

describe('shellMutationRisk', () => {
  it('treats eslint / oxlint / prettier without write flags as read-only', () => {
    expect(commandMayWrite('eslint src')).toBe(false);
    expect(commandMayWrite('oxlint src/shared')).toBe(false);
    expect(commandMayWrite('prettier --check .')).toBe(false);
    expect(commandMayWrite('eslint --fix src')).toBe(true);
    expect(commandMayWrite('oxlint --fix src')).toBe(true);
    expect(commandMayWrite('prettier --write .')).toBe(true);
    expect(commandMayWrite('prettier -w src/a.ts')).toBe(true);
  });

  it('keeps git -C / sed -i / find -delete / redirection detection intact', () => {
    expect(commandMayWrite('git -C /repo status')).toBe(false);
    expect(commandMayWrite('git -C /repo commit -m x')).toBe(true);
    expect(commandMayWrite('sed -n 1,5p a.ts')).toBe(false);
    expect(commandMayWrite('sed -i s/a/b/ a.ts')).toBe(true);
    expect(commandMayWrite('find . -name "*.ts"')).toBe(false);
    expect(commandMayWrite('find . -delete')).toBe(true);
    expect(commandMayWrite('find . -fprint out.txt')).toBe(true);
    expect(commandMayWrite('find . -fprintf out.txt "%p\\n"')).toBe(true);
    expect(commandMayWrite('find . -fls out.txt')).toBe(true);
    expect(commandMayWrite('sort -o out.txt in.txt')).toBe(true);
    expect(commandMayWrite('sort --output=out.txt in.txt')).toBe(true);
    expect(commandMayWrite('git diff --output=out.txt')).toBe(true);
    expect(commandMayWrite('echo hi > out.txt')).toBe(true);
  });

  it('detects read-only subagent roles with namespace stripping', () => {
    expect(isReadOnlySubagentRole('research')).toBe(true);
    expect(isReadOnlySubagentRole('custom:code-reviewer')).toBe(true);
    expect(isReadOnlySubagentRole('Explore')).toBe(true);
    expect(isReadOnlySubagentRole('builder')).toBe(false);
    expect(isReadOnlySubagentRole(undefined)).toBe(false);
  });

  it('treats pure read-only PowerShell cmdlets and bare .exe read commands as read-only while blocking scriptblocks and writes', () => {
    expect(commandMayWrite('Get-ChildItem -Path src -Recurse | Select-Object FullName')).toBe(false);
    expect(commandMayWrite('Get-Content src/a.ts | Select-String "foo"')).toBe(false);
    expect(commandMayWrite('Get-CimInstance Win32_Process | Select-Object ProcessId,Name')).toBe(false);
    expect(commandMayWrite('Get-Command rg -ErrorAction SilentlyContinue')).toBe(false);
    expect(commandMayWrite('Test-Path .dev/scope.json')).toBe(false);
    expect(commandMayWrite('git.exe status --short')).toBe(false);
    expect(commandMayWrite('rg.exe "foo" src')).toBe(false);
    // 含脚本块/子表达式/括号/数组/静态方法/别名动态调用/写 cmdlet/重定向/Where-Object 一律保守判写
    expect(commandMayWrite('Get-Content a.txt | Out-File b.txt')).toBe(true);
    expect(commandMayWrite('Get-Content a.txt | Set-Content b.txt')).toBe(true);
    expect(commandMayWrite('Get-ChildItem src | ForEach-Object { Remove-Item $_ }')).toBe(true);
    expect(commandMayWrite('Get-ChildItem src | Where-Object { $_.Length -gt 0 }')).toBe(true);
    expect(commandMayWrite('Select-Object @{n="x";e={Remove-Item a}}')).toBe(true);
    expect(commandMayWrite('Get-Content $(Remove-Item a)')).toBe(true);
    expect(commandMayWrite('Get-Content -Path (Set-Content -Path pwned.txt -Value x)')).toBe(true);
    expect(commandMayWrite('Get-Content -Path ([System.IO.File]::WriteAllText("pwned.txt","x"))')).toBe(true);
    expect(commandMayWrite('Get-ChildItem (Remove-Item a.txt)')).toBe(true);
    expect(commandMayWrite('Get-ChildItem @(Set-Content a b)')).toBe(true);
    expect(commandMayWrite('Get-ChildItem [System.IO.File]::WriteAllText(\'x\',\'y\')')).toBe(true);
    expect(commandMayWrite('Get-ChildItem | where { Remove-Item a.txt }')).toBe(true);
    expect(commandMayWrite('Get-ChildItem | sort { Remove-Item a.txt }')).toBe(true);
    expect(commandMayWrite('diff (rm a) (rm b)')).toBe(true);
    expect(commandMayWrite('sort.exe /O out.txt in.txt')).toBe(true);
    expect(commandMayWrite('sort /O out.txt in.txt')).toBe(true);
    expect(commandMayWrite('sort /opt/list.txt')).toBe(false);
    expect(commandMayWrite('Get-ChildItem > listing.txt')).toBe(true);
    expect(commandMayWrite('Measure-Command { Get-Date }')).toBe(true);
    expect(commandMayWrite('Set-Content a.txt hi')).toBe(true);
  });
});
