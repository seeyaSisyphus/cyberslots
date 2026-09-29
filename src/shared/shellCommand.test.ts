/**
 * 命令卡展示标签清洗（@shared/shellCommand）—— 全引擎唯一实现。
 *
 * 覆盖：shell 解释器包装（codex 每条都套 / omp 部分套）、引擎自加的 cd 前缀
 * （**仅当路径等于会话 cwd** 才剥）、复合命令的引号边界、多行保原文。
 * 纯函数直测；各适配器的落点另有适配器级断言。
 */
import { describe, expect, it } from 'vitest';

import { shellCommandLabel, shellCommandTitle, stripEchoedCommand } from './shellCommand';

const PWSh = '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe"';
const CWD = 'D:\\ai-agent\\cyberslots';

describe('shellCommandLabel：剥掉 shell 包装只留命令体', () => {
  it('Windows pwsh / powershell / cmd / bash 包装 → 命令体首行', () => {
    expect(shellCommandLabel(`${PWSh} -Command 'git status --short; git diff -- src/a.ts'`)).toBe('git status --short; git diff -- src/a.ts');
    expect(shellCommandLabel(`${PWSh} -NoProfile -Command 'rg -n "compact" src'`)).toBe('rg -n "compact" src');
    expect(shellCommandLabel('powershell.exe -Command "Get-ChildItem $env:APPDATA"')).toBe('Get-ChildItem $env:APPDATA');
    expect(shellCommandLabel('cmd.exe /c dir /b')).toBe('dir /b');
    expect(shellCommandLabel('/bin/bash -lc "npm run typecheck"')).toBe('npm run typecheck');
  });

  it('非包装命令 / 命令体里提到 pwsh / 其它旗标 → 原样返回', () => {
    expect(shellCommandLabel('git status --short')).toBe('git status --short');
    expect(shellCommandLabel('rg -n pwsh src')).toBe('rg -n pwsh src');
    const file = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -File script.ps1';
    expect(shellCommandLabel(file)).toBe(file);
  });

  it('多行包装只取命令体首行（首帧标题不夹带整段脚本）', () => {
    expect(shellCommandLabel(`${PWSh} -Command '$a=1\n$a'`)).toBe('$a=1');
  });

  it('复合命令的首尾引号不成对 → 不硬剥（不把中间的真引号当边界）', () => {
    // 这些引号属于各自的参数、不构成包住整段脚本的一对：原样保留（旧实现会剥成
    // `printf a' && printf 'b` 这种半截引号）。
    expect(shellCommandLabel("bash -c 'printf a' && printf 'b'")).toBe("'printf a' && printf 'b'");
    expect(shellCommandLabel(`bash -c 'a' | grep 'b'`)).toBe("'a' | grep 'b'");
  });

  it('未包装的多行命令原样返回（不首行截断，标题是唯一展示位）', () => {
    const script = 'git status --short\ngit diff -- src/a.ts';
    expect(shellCommandLabel(script)).toBe(script);
  });
});

describe('shellCommandLabel：引擎自加的 cd <cwd> 前缀', () => {
  it('cd 路径等于会话 cwd → 剥掉（引擎包装噪声）', () => {
    // 真机形态（omp，逐字取自 store）：脚本体带 `\"` 转义的内层引号，用 `&&` 串 cd 与正文。
    const real = `${PWSh} -Command "cd D:\\\\ai-agent\\\\cyberslots && findstr /S /I /N /C:\\"theme-color\\" mobile\\\\index.html 2>nul"`;
    expect(shellCommandLabel(real, { cwd: CWD })).toBe('findstr /S /I /N /C:\\"theme-color\\" mobile\\\\index.html 2>nul');
    expect(shellCommandLabel(`${PWSh} -Command "cd ${CWD}; node -e 1"`, { cwd: CWD })).toBe('node -e 1');
    expect(shellCommandLabel(`cd ${CWD}; git status -s`, { cwd: CWD })).toBe('git status -s');
    expect(shellCommandLabel(`cd ${CWD} && npm test`, { cwd: CWD })).toBe('npm test');
    // 路径写法差异（大小写 / 正反斜杠 / 尾斜杠）仍算同一个 cwd。
    expect(shellCommandLabel('cd d:/AI-AGENT/cyberslots/; ls', { cwd: CWD })).toBe('ls');
  });

  it('内层引号未转义（引号不成对）→ 保守保留外引号，但 cd 前缀照剥', () => {
    // 引擎自身引号就残缺的样本：外引号不是「包住整段脚本」的一对（in-place 的引号未
    // 转义），不硬剥；cd 前缀仍能识别（允许开头残留引号），行照样可读。
    const messy = `${PWSh} -Command "cd ${CWD} && findstr /C:"theme" x`;
    expect(shellCommandLabel(messy, { cwd: CWD })).toBe('findstr /C:"theme" x');
  });

  it('cd 到别处 / 未给 cwd → 原样保留（换目录是命令语义）', () => {
    expect(shellCommandLabel('cd /tmp && rm -rf x', { cwd: CWD })).toBe('cd /tmp && rm -rf x');
    expect(shellCommandLabel(`cd ${CWD}; ls`)).toBe(`cd ${CWD}; ls`);
  });

  it('整条命令只有 cd（剥完为空）→ 回退原文，不给空标签', () => {
    expect(shellCommandLabel(`cd ${CWD}`, { cwd: CWD })).toBe(`cd ${CWD}`);
  });
});

describe('转义判定按连续反斜杠奇偶（m2 回归）', () => {
  it('`\\"` 是转义引号 → 照剥；`\\\\"` 是「反斜杠 + 真引号」→ 不硬剥', () => {
    // 单个反斜杠：转义的内层引号，外引号仍是一对 → 剥。
    expect(shellCommandLabel(`${PWSh} -Command "x \\"y\\" z"`, { cwd: CWD })).toBe('x \\"y\\" z');
    // 双反斜杠后跟引号：反斜杠自身被转义，该引号是**真**引号且不在末位 → 这对引号不属于
    // 整段脚本，保守保留（旧实现只看前一个字符，误判为转义后剥成 `a\\\\"b`）。
    expect(shellCommandLabel(`${PWSh} -Command "a\\\\"b"`, { cwd: CWD })).toBe('"a\\\\"b"');
  });
});

describe('非空输入恒产出非空标签（s3 不变量）', () => {
  it('空脚本 / 纯空白 / 无旗标 / 只有 cd 等边角都不得落空', () => {
    const cases = [
      'pwsh -Command ""',
      "pwsh -Command ''",
      "pwsh -Command ' '",
      'pwsh -Command',
      'cmd.exe /c ""',
      `cd ${CWD}`,
      `pwsh -Command "cd ${CWD}"`,
      '   ',
    ];
    for (const c of cases) {
      if (!c.trim()) continue;
      expect(shellCommandLabel(c, { cwd: CWD })).not.toBe('');
      expect(shellCommandTitle(c, { cwd: CWD })).not.toBe('');
    }
  });
});

describe('路径比较保留开头 //（s1 回归）', () => {
  it('`//srv/share` 与 `/srv/share` 不等价 → 不剥；同写法才剥', () => {
    expect(shellCommandLabel('cd //srv/share && ls', { cwd: '/srv/share' })).toBe('cd //srv/share && ls');
    expect(shellCommandLabel('cd //srv/share && ls', { cwd: '//srv/share' })).toBe('ls');
    // UNC（反斜杠形态归一到 //）同样保留双斜杠语义。
    expect(shellCommandLabel('cd \\\\srv\\share && dir', { cwd: '//srv/share' })).toBe('dir');
    expect(shellCommandLabel('cd \\\\srv\\share && dir', { cwd: '/srv/share' })).toBe('cd \\\\srv\\share && dir');
  });
});

describe('shell 提示符标记 `$ ` 与 MSYS 盘符形态（omp 实测残留）', () => {
  it('omp 标题 `$ cd /d/<cwd> && …` → 标记与 cd 前缀都剥掉（用户实测截图的那两条）', () => {
    expect(shellCommandTitle('$ cd /d/ai-agent/cyberslots && npx vitest run src/shared/compaction.test.ts 2>&1 | tail -25', { cwd: CWD })).toBe(
      'npx vitest run src/shared/compaction.test.ts 2>&1 | tail -25',
    );
    // 单发 node -e（多行脚本）同样只剥前缀、保留脚本全文。
    const multi = '$ cd /d/ai-agent/cyberslots && node -e "\nconst fs = require(\'fs\');\n"';
    const title = shellCommandTitle(multi, { cwd: CWD });
    expect(title.startsWith('node -e "')).toBe(true);
    expect(title).toContain("require('fs')");
  });

  it('`$ <命令>`（无 cd）→ 只剥提示符标记，命令本体不动', () => {
    expect(shellCommandTitle('$ git log -n 5 --oneline', { cwd: CWD })).toBe('git log -n 5 --oneline');
    expect(shellCommandLabel('$ rg -n "compact" src', { cwd: CWD })).toBe('rg -n "compact" src');
  });

  it('`$` 后无空白的合法命令不误剥（$HOME 展开 / 子壳）', () => {
    for (const c of ['$HOME/bin/run --flag', '$(pwd)/script.sh', '$']) {
      expect(shellCommandTitle(c, { cwd: CWD })).toBe(c);
      expect(shellCommandLabel(c, { cwd: CWD })).toBe(c);
    }
  });

  it('MSYS 形态独立生效：无提示符的 `cd /d/<cwd> && …` 也剥', () => {
    expect(shellCommandLabel('cd /d/ai-agent/cyberslots && pnpm test', { cwd: CWD })).toBe('pnpm test');
    expect(shellCommandLabel('cd "/d/ai-agent/cyberslots" && pnpm test', { cwd: CWD })).toBe('pnpm test');
    // Windows 路径不区分大小写：盘符与路径段大小写都算等价。
    expect(shellCommandLabel('cd /D/AI-Agent/CyberSlots && pnpm test', { cwd: 'D:\\ai-agent\\cyberslots' })).toBe('pnpm test');
    expect(shellCommandLabel('cd "d:/ai-agent/cyberslots" && pnpm test', { cwd: 'D:\\ai-agent\\cyberslots' })).toBe('pnpm test');
  });

  it('不同盘符 / 不同目录不剥（换目录是命令语义）', () => {
    expect(shellCommandLabel('cd /e/ai-agent/cyberslots && pnpm test', { cwd: CWD })).toBe('cd /e/ai-agent/cyberslots && pnpm test');
    expect(shellCommandLabel('cd /d/other-project && pnpm test', { cwd: CWD })).toBe('cd /d/other-project && pnpm test');
    // POSIX 下 `/d/foo` 是真实存在的「根目录下的 d 目录」—— 另一侧不是盘符路径时
    // 绝不启用盘符等价（同 `//srv` 守则的谨慎口径）。
    expect(shellCommandLabel('cd /d/ai-agent/cyberslots && pnpm test', { cwd: '/d/ai-agent/cyberslots' })).toBe('pnpm test');
    expect(shellCommandLabel('cd /d/ai-agent/cyberslots && pnpm test', { cwd: '/srv/share' })).toBe('cd /d/ai-agent/cyberslots && pnpm test');
  });

  it('提示符标记不挡解释器包装识别：`$ "…\\pwsh.exe" -Command "cd <cwd>; …"` 一并剥', () => {
    expect(shellCommandTitle(`$ ${PWSh} -Command "cd ${CWD}; findstr /s /n foo src"`, { cwd: CWD })).toBe('findstr /s /n foo src');
  });
});

describe('shellCommandTitle：主时间线标题不丢信息', () => {
  it('单行命令 → 清洗后的标签（完整内容，无信息损失）', () => {
    expect(shellCommandTitle(`${PWSh} -Command 'rg -n "compact" src'`, { cwd: CWD })).toBe('rg -n "compact" src');
    expect(shellCommandTitle(`${PWSh} -Command "cd ${CWD}; npm run typecheck"`, { cwd: CWD })).toBe('npm run typecheck');
  });

  it('多行包装 → 剥壳但保留全部行（首行可见、后文不丢，且不再是 pwsh 前缀）', () => {
    // 回归锚点（审核实测）：store 里 3203 张多行 execute 卡带可剥包装，旧实现整条跳过
    // 清洗 → 渲染层单行截断后用户看到的仍是 `"C:\…\pwsh.exe" -NoProfile -Command "@'…`。
    const multi = `${PWSh} -Command '$a=1\nWrite-Output $a'`;
    const title = shellCommandTitle(multi, { cwd: CWD });
    expect(title.startsWith('$a=1')).toBe(true);
    expect(title).not.toContain('pwsh.exe');
    expect(title).toContain('Write-Output $a'); // 后续行保留
  });

  it('多行包装 + cd 前缀 → 两者都剥，仍保留全部行', () => {
    const title = shellCommandTitle(`${PWSh} -Command "cd ${CWD}; git status -s\ngit diff"`, { cwd: CWD });
    expect(title).toBe('git status -s\ngit diff');
  });

  it('未包装多行命令原样返回（不切行、不误剥）', () => {
    expect(shellCommandTitle('echo one\necho two', { cwd: CWD })).toBe('echo one\necho two');
  });
});

describe('stripEchoedCommand：剥掉工具结果头部的命令回显段', () => {
  it('omp ACP 回显形态：`$ <命令>` + 换行 + 真实输出 → 只留输出', () => {
    const cmd = '$ cd D:/work/demo-app && echo "=== 升级前备份旧二进制 ===" && cp my-gateway.exe gateway.exe.bak-20260916-1218';
    const text = `${cmd}\n=== 升级前备份旧二进制 ===\n-rwxrwxrwx 1 somebody somegroup 11335168 Sep 23 11:53 gateway.exe.bak-20260916-1218`;
    expect(stripEchoedCommand(text, cmd)).toBe(
      '=== 升级前备份旧二进制 ===\n-rwxrwxrwx 1 somebody somegroup 11335168 Sep 23 11:53 gateway.exe.bak-20260916-1218',
    );
  });

  it('多行命令（`node -e "…"` / eval 块）整段逐字节匹配，剥完不留半截', () => {
    const cmd = '$ node -e "\nconst fs=require(\'fs\');\nconsole.log(fs.readdirSync(\'.\').length);\n"';
    expect(stripEchoedCommand(`${cmd}\n42\n\nWall time: 0.18 seconds`, cmd)).toBe('42\n\nWall time: 0.18 seconds');
    // eval 块（`[py] 标题` + 脚本体）同形态 —— 它不是命令回显，但判据只看「与引擎标题相等+换行」。
    const block = '[py] inspect line 3\nwith open("a.md") as f:\n    print(f.readlines()[2])';
    expect(stripEchoedCommand(`${block}\n954\n> 最后更新：2026-09-01`, block)).toBe('954\n> 最后更新：2026-09-01');
  });

  it('CRLF 边界同样剥（引擎在 Windows 上可能带 \\r）', () => {
    expect(stripEchoedCommand('ls -la\r\ntotal 8', 'ls -la')).toBe('total 8');
  });

  it('不是回显就不动：无换行边界 / 前缀非整段 / 空 command', () => {
    // 真实输出的首行恰好等于整条命令（`opencode debug` 这类 CLI 会回打自己的命令行）：
    // 无换行边界时按「多留一份」方向容错，绝不删。
    expect(stripEchoedCommand('ls -la', 'ls -la')).toBe('ls -la');
    expect(stripEchoedCommand('ls -la extra\nmore', 'ls -la')).toBe('ls -la extra\nmore');
    expect(stripEchoedCommand('输出正文', undefined)).toBe('输出正文');
    expect(stripEchoedCommand('', 'ls')).toBe('');
  });

  it('只剥头部一次：命令在输出中间/尾部出现时原样保留', () => {
    const cmd = 'npm test';
    const text = 'npm test\nok 1\nnpm test\nok 2';
    expect(stripEchoedCommand(text, cmd)).toBe('ok 1\nnpm test\nok 2');
  });
});
