/**
 * orphanSweep.parseSweepOutcome 单测：把「清扫没跑成」与「跑完了没清到」分开。
 *
 * 回归背景（2026-09-28 对抗评审发现的阻断项）：旧实现只判断「stdout 能否解析成
 * 数字」，并用 `lines[0] ?? '0'` 兜底。实测 spawnSync 的三种失败形态**全部**产出
 * 空 stdout / undefined：
 *
 *   ENOENT（powershell 不可用） → stdout undefined
 *   10s 超时                    → stdout ''
 *   脚本 exit 1                 → stdout ''
 *
 * 于是空串被兜成 0、`Number.isFinite(0)` 为真 → 返回 `ran: true`。调用方
 * （`decideLockFailureAction`）据此判定「锁被活实例持有」并**放弃 relaunch 自救** ——
 * 而那时可能压根没有活实例，用户双击后没有任何窗口出现。
 *
 * 下面的用例把三种真实形态固化为锚点，防止判据再退回「只看 stdout 能否解析」。
 */

import { describe, expect, it } from 'vitest';

import { parseDarwinPsOrphanRows, parseSweepOutcome, PS_SCRIPT, selectDarwinOrphanRows } from './orphanSweep';

describe('PS_SCRIPT — 关键写法必须被锚住（删掉就静默回归）', () => {
  /**
   * 对抗评审发现的盲区：`parseSweepOutcome` 的判据与脚本里**有没有** `2>$null`
   * 无关 —— 有人删掉它，解析层的用例照样全绿，但每次良性竞态（taskkill 目标
   * 已自行退出）都会把本地化错误写进 stderr → ran:false → 每次锁失败都 relaunch，
   * 启动风暴静默回归。故必须直接断言脚本文本。
   */
  it('taskkill 带 2>$null：良性竞态的错误不得污染 stderr', () => {
    expect(PS_SCRIPT).toContain('2>$null');
  });

  it('击杀计数用真实退出码（$LASTEXITCODE），不无条件记为已杀', () => {
    expect(PS_SCRIPT).toContain('$LASTEXITCODE');
  });
});

describe('parseSweepOutcome — 失败形态必须判为未可信执行（ran:false）', () => {
  it('ENOENT / spawn 失败：error 置位且 stdout 为 undefined → ran:false', () => {
    // 实测形态：spawnSync('powershell-nonexistent', ...) → { error: ENOENT, stdout: undefined, status: null }
    const r = parseSweepOutcome({ error: new Error('spawn powershell ENOENT'), stdout: undefined, status: null });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('超时：error 置位且 stdout 为空串 → ran:false（不能兜成 0）', () => {
    // 实测形态：timeout 触发 → { error: Error(TIMEOUT), signal:'SIGTERM', stdout: '' }
    const r = parseSweepOutcome({ error: new Error('spawnSync ETIMEDOUT'), stdout: '', stderr: '', status: null });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('脚本非零退出：status !== 0 → ran:false', () => {
    const r = parseSweepOutcome({ stdout: '', stderr: '', status: 1 });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('stdout 为空（无输出）→ ran:false：空输出不可当作「跑了且清到 0 个」', () => {
    expect(parseSweepOutcome({ stdout: '', stderr: '', status: 0 })).toEqual({ ran: false, killed: 0 });
    expect(parseSweepOutcome({ stdout: undefined, stderr: '', status: 0 })).toEqual({ ran: false, killed: 0 });
    expect(parseSweepOutcome({ stdout: '\r\n  \r\n', stderr: '', status: 0 })).toEqual({ ran: false, killed: 0 });
  });

  it('CIM 枚举中途失败属非终止错误：脚本仍输出 0 且退出码 0，但 stderr 非空 → ran:false', () => {
    // 这类失败脚本不会崩，仍会 Write-Output 0；只能靠 stderr 识别。
    const r = parseSweepOutcome({
      stdout: '0\r\n',
      stderr: 'Get-CimInstance : The RPC server is unavailable.\r\n',
      status: 0,
    });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('良性竞态（taskkill 目标已自行退出）不得判为未执行 —— 靠脚本内 2>$null 保证', () => {
    // 实测：taskkill 对已消失的 PID 会把错误写进 stderr（本地化中文），
    // 那是「枚举到击杀之间进程自己退了」的正常竞态，不是脚本失败。
    // PS_SCRIPT 里已用 `taskkill ... 2>$null` 抑制，故正常路径 stderr 为空。
    // （脚本文本本身由上面的 PS_SCRIPT 断言直接锚住 —— 解析层看不出这个差异。）
    expect(parseSweepOutcome({ stdout: '1\r\n', stderr: '', status: 0 })).toEqual({ ran: true, killed: 1 });
  });

  it('error 优先于 stdout：error 置位时即使 stdout 合法也判 ran:false', () => {
    // 固化检查顺序：error 必须最先判，否则「超时但 stdout 已有残留输出」会被误判成功。
    expect(parseSweepOutcome({ error: new Error('boom'), status: 0, stdout: '0\r\n' })).toEqual({ ran: false, killed: 0 });
  });

  it('status 为 null/undefined（非正常结束）→ ran:false，不可当作成功', () => {
    expect(parseSweepOutcome({ status: null, stdout: '0\r\n' })).toEqual({ ran: false, killed: 0 });
    expect(parseSweepOutcome({ stdout: '0\r\n' })).toEqual({ ran: false, killed: 0 });
  });

  it('首行不是合法非负整数 → ran:false（防 NaN / 负数 / 脏输出）', () => {
    expect(parseSweepOutcome({ stdout: 'abc\r\n', status: 0 }).ran).toBe(false);
    expect(parseSweepOutcome({ stdout: '-3\r\n', status: 0 }).ran).toBe(false);
    expect(parseSweepOutcome({ stdout: '1.5\r\n', status: 0 }).ran).toBe(false);
  });
});

describe('parseSweepOutcome — 正常形态', () => {
  it('跑完且清到 0 个孤儿 → ran:true, killed:0（这才是「锁被活实例持有」的判据输入）', () => {
    expect(parseSweepOutcome({ stdout: '0\r\n', stderr: '', status: 0 })).toEqual({ ran: true, killed: 0 });
  });

  it('跑完且清到 N 个孤儿 → ran:true, killed:N（后续行为被杀进程明细）', () => {
    const r = parseSweepOutcome({ stdout: '2\r\n59872:node browser-mcp/server.mjs\r\n63136:node computer-mcp/server.mjs\r\n', status: 0 });
    expect(r).toEqual({ ran: true, killed: 2 });
  });

  it('CRLF 与首尾空白不影响解析', () => {
    expect(parseSweepOutcome({ stdout: '  3  \r\n', status: 0 })).toEqual({ ran: true, killed: 3 });
  });
});

describe('darwin orphan ps 解析与挑选', () => {
  it('按 parent 是否存活过滤，不误伤活实例或交互式 CLI，且覆盖 Brave/Chromium 与迁移目录', () => {
    const sample = [
      '  100   1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
      '  201 100 501 /usr/local/bin/node /app/codex/app-server',
      '  202   1 501 /usr/local/bin/node /Users/u/.npm/kimi-code/main.mjs --acp',
      '  203 999 501 /Applications/Brave Browser.app/Contents/MacOS/Brave Browser --remote-debugging-port=9222 --user-data-dir=/Volumes/Work/cs-data/browser-profile',
      '  204   1 501 /Applications/Chromium.app/Contents/MacOS/Chromium --remote-debugging-port=9223 --user-data-dir=/Users/u/Library/Application Support/CyberSlots/browser-profile',
      '  205   1 501 /usr/local/bin/node /Users/u/.npm/kimi-code/main.mjs',
      '  206   1 502 /usr/local/bin/node /app/codex/app-server',
    ].join('\n');

    const rows = parseDarwinPsOrphanRows(sample);
    const victims = selectDarwinOrphanRows(rows, 100, 501);
    expect(victims.map((v) => v.pid)).toEqual([202, 203, 204]);
  });
});
