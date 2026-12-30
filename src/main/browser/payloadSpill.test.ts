/**
 * payloadSpill（大载荷落盘叶子模块）单测。
 *
 * 覆盖从 BrowserService 搬出的三件事：落盘判定/回执文本（spillPayloadResult）、
 * 真实写盘与目录规则（writePayloadFile / payloadDirOf）、目录剪枝
 * （prunePayloadDir / PAYLOAD_KEEP_PER_SESSION）。
 *
 * 「能红」纪律（契约 203）：每个用例注释写明变异点与预期红；时间维度用
 * `utimesSync` 显式设定 mtime（不依赖墙钟顺序，也不需要假时钟）。
 * electron 只 mock `app.getPath('userData')`，其余走真实 node:fs（tmpdir 隔离）。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userDataDir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.userDataDir } }));
vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { log } from '../log/logger';

import { BUDGET } from './policy';
import {
  PAYLOAD_KEEP_PER_SESSION,
  createPayloadSpiller,
  payloadDirOf,
  prunePayloadDir,
  writeBinaryPayloadFile,
  writePayloadFile,
} from './payloadSpill';

const MIN = BUDGET.payloadSpillMinChars;

beforeEach(() => {
  // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），产品侧落盘前必然实解析，
  // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
  state.userDataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-payload-spill-')));
  vi.clearAllMocks();
});

afterEach(() => {
  rmSync(state.userDataDir, { recursive: true, force: true });
});

describe('spillPayloadResult：阈值与回执', () => {
  it('恰好等于阈值不落盘（边界是 <=，不是 <）', async () => {
    // 变异点：把 `text.length <= BUDGET.payloadSpillMinChars` 改成 `<`
    // → 本用例 write 被调用、返回非 undefined → 预期红。
    const write = vi.fn(() => '/tmp/x.txt');
    const spiller = createPayloadSpiller({ write });
    expect(
      await spiller.spillPayloadResult('s1', 'get_console', 'x'.repeat(MIN), 4_000),
    ).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  it('超阈值：完整内容交给 writer，回执只给头部摘录 + 路径 + 总字符数 + 分页提示', async () => {
    // 变异点：`text.slice(0, headMaxChars)` 改成 `text`（回灌全量）
    // → 回执长度断言（<6k）与「开头 N 字符」文案同时红。
    const full = '正'.repeat(MIN + 1);
    const write = vi.fn(() => '/tmp/spilled.txt');
    const spiller = createPayloadSpiller({ write });
    const out = await spiller.spillPayloadResult('s1', 'get_console', full, 4_000);
    expect(write).toHaveBeenCalledWith('s1', 'get_console', full);
    expect(out).toBeTruthy();
    expect(out!.startsWith('正'.repeat(4_000))).toBe(true);
    expect(out).toContain('[已落盘]');
    expect(out).toContain(`完整内容共 ${full.length} 字符`);
    expect(out).toContain('本结果只含开头 4000 字符摘录');
    expect(out).toContain('/tmp/spilled.txt');
    expect(out).toContain('分页');
    expect(out!.length).toBeLessThan(6_000); // 绝不回灌全量
  });

  it('writer 返回 undefined（磁盘写失败）→ 返回 undefined 让调用方回落既有出口', async () => {
    // 变异点：删掉 `if (!file) return undefined`
    // → 回执里出现 "undefined" 路径 → 预期红。
    const spiller = createPayloadSpiller({ write: () => undefined });
    expect(
      await spiller.spillPayloadResult('s1', 'get_network', 'x'.repeat(MIN + 1), 100),
    ).toBeUndefined();
  });

  it('缺省 deps 走真实写盘（不注入 writer 也能落盘并可读回全量）', async () => {
    // 变异点：`deps.write ?? writePayloadFile` 的缺省分支被去掉/改成 noop
    // → 回执为 undefined、文件不存在 → 预期红。
    const spiller = createPayloadSpiller();
    const full = 'y'.repeat(MIN + 1);
    const out = await spiller.spillPayloadResult('s1', 'get_console', full, 100);
    expect(out).toContain('[已落盘]');
    const m = /已写入文件：\n(.+)\n/.exec(out!);
    expect(m, '回执应携带落盘文件路径').toBeTruthy();
    expect(readFileSync(m![1]!, 'utf8')).toBe(full);
  });
});

describe('spillBinaryPayload：原生二进制与同会话安全落盘', () => {
  it('PNG buffer 原样原子发布，artifactId/尺寸/格式/扩展名与魔数一致', async () => {
    // 变异点：writeFileSync 改为 utf8 字符串或 base64 文本 → readFileSync.equals 与 size 同时红。
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0x41]);
    const out = await createPayloadSpiller().spillBinaryPayload('s/bin space', 'take_screenshot', png, {
      ext: 'png',
      pageId: 'p/1',
    });
    expect(out).toBeDefined();
    expect(out!.filePath).toBe(join(state.userDataDir, 'browser-payloads', 's_bin_space', basename(out!.filePath)));
    expect(basename(out!.filePath)).toMatch(/^take_screenshot-p1-.+-[0-9a-f]{32}\.png$/);
    expect(out).toMatchObject({ artifactId: basename(out!.filePath), size: png.byteLength, format: 'png' });
    expect(readFileSync(out!.filePath).equals(png)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(out!.filePath).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(out!.filePath)).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(dirname(out!.filePath)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('空 buffer 不写盘', async () => {
    // 变异点：删掉 byteLength<=0  guard → writer 被调用且产生伪 artifact → 预期红。
    const writeBinary = vi.fn(() => '/tmp/empty.png');
    const spiller = createPayloadSpiller({ writeBinary });
    expect(await spiller.spillBinaryPayload('s1', 'take_screenshot', Buffer.alloc(0), { ext: 'png' })).toBeUndefined();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('writer 失败返回 undefined，不伪造 filePath/artifactId', async () => {
    // 变异点：删掉 `if (!filePath) return undefined` → 回执出现 undefined 路径 → 预期红。
    const spiller = createPayloadSpiller({ writeBinary: () => undefined });
    expect(
      await spiller.spillBinaryPayload('s1', 'take_screenshot', Buffer.from([0x89, 0x50]), { ext: 'png' }),
    ).toBeUndefined();
  });

  it('独立 writeBinaryPayloadFile 默认出口也保留原始字节', async () => {
    // 变异点：默认 binary writer 改走文本 writer → 非 UTF-8 字节 0xff/0x80 被替换 → 预期红。
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80, 0xff, 0xd9]);
    const file = await writeBinaryPayloadFile('s1', 'take_screenshot', jpeg, { ext: 'jpeg' });
    expect(file).toBeDefined();
    expect(basename(file!)).toMatch(/\.jpeg$/);
    expect(readFileSync(file!).equals(jpeg)).toBe(true);
  });
});


describe('payloadDirOf：目录名 sanitize 与 anon 兜底', () => {
  it('非 [A-Za-z0-9_-] 字符逐个替换为下划线（点号也在白名单外，防 `..` 穿越）', () => {
    // 变异点：删掉 `.replace(/[^A-Za-z0-9_-]/g, "_")`
    // → 路径带 `/` 层级错位、`..` 保留 → 预期红。
    expect(payloadDirOf('s/../a b')).toBe(
      join(state.userDataDir, 'browser-payloads', 's____a_b'),
    );
  });

  it('空 sessionId 回落 anon（绝不把 browser-payloads 根当会话目录）', () => {
    // 变异点：删掉 `|| "anon"` → 目录 = <userData>/browser-payloads
    // → 断言末尾 /anon 红；且会话间目录会互相串。
    expect(payloadDirOf('')).toBe(
      join(state.userDataDir, 'browser-payloads', 'anon'),
    );
  });
});

describe('writePayloadFile：真实写盘', () => {
  it('写进 browser-payloads/<sid>/<tool>-<时间戳>-<随机>.txt，内容为全量原文', async () => {
    // 变异点：文件名去掉 tool 前缀 → basename 断言红；
    // 变异点：writeFileSync 写 text.slice(...) → 内容断言红。
    const text = 'payload-正文';
    const file = await writePayloadFile('s1', 'get_console', text);
    expect(file).toBeTruthy();
    expect(file!.startsWith(join(state.userDataDir, 'browser-payloads', 's1') + sep)).toBe(
      true,
    );
    expect(basename(file!)).toMatch(/^get_console-.+-[0-9a-f]{32}\.txt$/);
    expect(readFileSync(file!, 'utf8')).toBe(text);
    if (process.platform !== 'win32') {
      expect(statSync(file!).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file!)).mode & 0o777).toBe(0o700);
    }
  });

  it('日志只记路径/字符数摘要，payload 正文绝不入日志（scope browser 红线）', async () => {
    // 变异点：log.info 的 data 里加 `text` → 序列化断言红（正文泄漏）。
    const text = '绝密正文-do-not-log';
    await writePayloadFile('s1', 'get_console', text);
    const info = vi.mocked(log.info);
    expect(info).toHaveBeenCalledTimes(1);
    const [scope, msg, data] = info.mock.calls[0]!;
    expect(scope).toBe('browser');
    expect(msg).toBe('payload spilled to file');
    expect(data).toMatchObject({ sessionId: 's1', tool: 'get_console', chars: text.length });
    expect(JSON.stringify(data)).not.toContain('绝密正文');
  });

  it('写盘失败（父路径被文件占位）→ 返回 undefined 且不抛错，只记 warn', async () => {
    // 变异点：去掉 try/catch（或让 catch 继续 throw）→ 本用例抛错红。
    writeFileSync(join(state.userDataDir, 'browser-payloads'), 'occupied');
    expect(await writePayloadFile('s1', 'get_console', 'x')).toBeUndefined();
    expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);
  });

  it('符号链接目录拒绝写入；剪枝跳过符号链接条目', async () => {
    const linkTarget = mkdtempSync(join(tmpdir(), 'cyberslots-spill-target-'));
    try {
      const payloadsRoot = join(state.userDataDir, 'browser-payloads');
      symlinkSync(linkTarget, payloadsRoot);
      expect(await writePayloadFile('s1', 'get_console', 'secret')).toBeUndefined();
      expect(vi.mocked(log.warn)).toHaveBeenCalled();

      const realDir = join(state.userDataDir, 'prune-symlink');
      mkdirSync(realDir, { recursive: true });
      const victim = join(linkTarget, 'outside.txt');
      writeFileSync(victim, 'keep-me');
      symlinkSync(victim, join(realDir, 'link.txt'));
      await prunePayloadDir(realDir);
      expect(readFileSync(victim, 'utf8')).toBe('keep-me');
    } finally {
      rmSync(linkTarget, { recursive: true, force: true });
    }
  });
});

describe('prunePayloadDir：按 mtime 只留最近 N 份', () => {
  it(`22 份 → 只留最近 ${PAYLOAD_KEEP_PER_SESSION} 份，淘汰最旧两份；非 .txt 不动`, async () => {
    // 变异点：`files.slice(PAYLOAD_KEEP_PER_SESSION)` 改成 `+ 1` → 留 21 份红；
    // 变异点：sort 改升序 → 删掉最新的 f21/f20 → 预期红；
    // 变异点：去掉 `.filter(f => f.endsWith(".txt"))` → keep.log 被删 → 预期红。
    const dir = join(state.userDataDir, 'prune');
    mkdirSync(dir, { recursive: true });
    const baseSec = 1_700_000_000;
    for (let i = 0; i < 22; i++) {
      const f = join(dir, `f${String(i).padStart(2, '0')}.txt`);
      writeFileSync(f, 'x');
      utimesSync(f, baseSec + i, baseSec + i);
    }
    writeFileSync(join(dir, 'keep.log'), 'x');

    await prunePayloadDir(dir);

    const left = readdirSync(dir).sort();
    expect(left.filter((f) => f.endsWith('.txt'))).toHaveLength(PAYLOAD_KEEP_PER_SESSION);
    expect(left).not.toContain('f00.txt');
    expect(left).not.toContain('f01.txt');
    expect(left).toContain('f02.txt');
    expect(left).toContain('f21.txt');
    expect(left).toContain('keep.log');
  });

  it('二进制图片与文本共享 retention，最旧 png 也会被淘汰', async () => {
    // 变异点：prune 扩展名过滤改回只认 txt/json → 21 张 png 全留，数量与最旧文件断言红。
    const dir = join(state.userDataDir, 'prune-binary');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PAYLOAD_KEEP_PER_SESSION + 1; i++) {
      const f = join(dir, `shot-${String(i).padStart(2, '0')}.png`);
      writeFileSync(f, Buffer.from([0x89, 0x50, 0x4e, 0x47, i]));
      utimesSync(f, 1_700_000_000 + i, 1_700_000_000 + i);
    }
    await prunePayloadDir(dir);
    const left = readdirSync(dir);
    expect(left).toHaveLength(PAYLOAD_KEEP_PER_SESSION);
    expect(left).not.toContain('shot-00.png');
    expect(left).toContain('shot-20.png');
  });


  it('目录不存在 → 静默跳过（best-effort，不影响主流程）', async () => {
    // 变异点：去掉 prune 的 try/catch → ENOENT 抛出 → 预期红。
    await expect(prunePayloadDir(join(state.userDataDir, 'nope'))).resolves.toBeUndefined();
  });

  it('A-m4/A-m5 tool 路径穿越消毒且 browser-payloads 为 symlink 时不在目标侧建子目录', async () => {
    const out = await writePayloadFile('sid-safe', '../../etc/passwd', 'hello payload');
    expect(out).toBeDefined();
    expect(dirname(out!)).toBe(payloadDirOf('sid-safe'));
    expect(basename(out!)).not.toContain('..');

    const outside = mkdtempSync(join(tmpdir(), 'cs-spill-sym-'));
    try {
      const symUserData = join(outside, 'ud');
      const targetBase = join(outside, 'target');
      mkdirSync(symUserData, { recursive: true });
      mkdirSync(targetBase, { recursive: true });
      symlinkSync(targetBase, join(symUserData, 'browser-payloads'));
      const prev = state.userDataDir;
      state.userDataDir = symUserData;
      try {
        expect(await writePayloadFile('sid-victim', 'get_network', 'secret')).toBeUndefined();
        expect(existsSync(join(targetBase, 'sid-victim'))).toBe(false);
      } finally {
        state.userDataDir = prev;
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
