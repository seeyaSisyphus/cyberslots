/**
 * extensionRegistry 运行时校验单测 —— Phase 0 验收：
 * settings.json 可被手编 → migrate/set 逐条校验、非法条目丢弃计数、不阻塞启动。
 */

import { describe, expect, it } from 'vitest';
import {
  BUILTIN_MCP_SERVER_NAMES,
  builtinMcpEntries,
  isValidMcpName,
  isValidSkillName,
  sanitizeManagedSkillEntries,
  sanitizeMcpServerEntries,
  validateMcpEntry,
  validateSkillEntry,
} from './extensionRegistry';
import type { ManagedSkillEntry, McpServerEntry } from './types';

const HASH = 'a'.repeat(64);

function validMcp(): McpServerEntry {
  return {
    id: 'm1',
    name: 'my-server',
    transport: { type: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { KEY: 'v' } },
    engines: { codex: true, claude: true },
  };
}

function validSkill(): ManagedSkillEntry {
  return {
    id: 's1',
    name: 'my-skill',
    description: 'd',
    engines: { codex: true, generic: true },
    contentHash: HASH,
    installedAt: 1700000000000,
    projections: [{ target: 'codex', path: '/p/my-skill', method: 'symlink', hash: HASH }],
  };
}

describe('validateMcpEntry', () => {
  it('合法 stdio / sse / streamableHttp 条目通过', () => {
    expect(validateMcpEntry(validMcp())).toEqual(validMcp());
    const sse = { ...validMcp(), transport: { type: 'sse', url: 'https://x.test/sse', headers: { A: 'b' } } };
    expect(validateMcpEntry(sse)?.transport).toEqual(sse.transport);
    const http = { ...validMcp(), transport: { type: 'streamableHttp', url: 'http://127.0.0.1:9/mcp', headers: {} } };
    expect(validateMcpEntry(http)?.transport).toEqual(http.transport);
  });

  it('判别联合防线：type=stdio 缺 command / 远程缺 url 直接判非法', () => {
    expect(validateMcpEntry({ ...validMcp(), transport: { type: 'stdio', args: [] } })).toBeNull();
    expect(validateMcpEntry({ ...validMcp(), transport: { type: 'stdio', command: '  ' } })).toBeNull();
    expect(validateMcpEntry({ ...validMcp(), transport: { type: 'sse' } })).toBeNull();
    expect(validateMcpEntry({ ...validMcp(), transport: { type: 'sse', url: 'ftp://x' } })).toBeNull();
    expect(validateMcpEntry({ ...validMcp(), transport: { type: 'websocket', url: 'http://x' } })).toBeNull();
  });

  it('env/headers 非字符串值或含换行键 → 整条非法', () => {
    const badEnv = { ...validMcp(), transport: { type: 'stdio', command: 'x', args: [], env: { K: 1 } } };
    expect(validateMcpEntry(badEnv)).toBeNull();
    const nlKey = { ...validMcp(), transport: { type: 'stdio', command: 'x', args: [], env: { 'A\nB': 'v' } } };
    expect(validateMcpEntry(nlKey)).toBeNull();
  });

  it('name 违反 TOML bare key 字符集 / 缺 id → 非法', () => {
    expect(validateMcpEntry({ ...validMcp(), name: 'has space' })).toBeNull();
    expect(validateMcpEntry({ ...validMcp(), name: '.dot' })).toBeNull();
    expect(validateMcpEntry({ ...validMcp(), id: '' })).toBeNull();
  });

  it('engines 只保留已知引擎布尔位，未知键静默剔除', () => {
    const e = validateMcpEntry({ ...validMcp(), engines: { codex: true, opencode: true, kimi: 'yes' } });
    expect(e?.engines).toEqual({ codex: true });
  });
});

describe('validateSkillEntry', () => {
  it('合法条目通过', () => {
    expect(validateSkillEntry(validSkill())).toEqual(validSkill());
  });

  it('name 含路径穿越 / 分隔符 → 非法', () => {
    expect(validateSkillEntry({ ...validSkill(), name: '../evil' })).toBeNull();
    expect(validateSkillEntry({ ...validSkill(), name: 'a/b' })).toBeNull();
    expect(validateSkillEntry({ ...validSkill(), name: 'a..b' })).toBeNull();
  });

  it('contentHash 非 SHA-256 hex / projections 含非法记录 → 非法', () => {
    expect(validateSkillEntry({ ...validSkill(), contentHash: 'xyz' })).toBeNull();
    expect(
      validateSkillEntry({ ...validSkill(), projections: [{ target: 'codex', path: '/p', method: 'bind', hash: HASH }] }),
    ).toBeNull();
  });
});

describe('sanitize（手编容错：非法丢弃计数、不阻塞）', () => {
  it('mcpServers：合法保留、非法与 builtin 伪条目计入 dropped', () => {
    const r = sanitizeMcpServerEntries([
      validMcp(),
      { id: 'bad', name: 'has space', transport: { type: 'stdio' } },
      { id: 'b1', name: BUILTIN_MCP_SERVER_NAMES.browser, transport: { type: 'stdio', command: 'x' }, builtin: 'browser' },
      'garbage',
    ]);
    expect(r.entries).toEqual([validMcp()]);
    expect(r.dropped).toBe(3);
  });

  it('mcpServers：已退役的 builtin:vision 与内置 agents 伪条目必须丢弃（不能变成幽灵 server）', () => {
    const r = sanitizeMcpServerEntries([
      { id: 'v1', name: 'cyberslots-vision', transport: { type: 'stdio', command: 'x' }, builtin: 'vision' },
      { id: 'a1', name: BUILTIN_MCP_SERVER_NAMES.agents, transport: { type: 'stdio', command: 'x' }, builtin: 'agents' },
    ]);
    expect(r.entries).toEqual([]);
    expect(r.dropped).toBe(2);
    expect(BUILTIN_MCP_SERVER_NAMES.agents).toBe('cyberslots-agents');
  });

  it('skills：合法保留、非法计入 dropped', () => {
    const r = sanitizeManagedSkillEntries([validSkill(), { id: 'x' }, 42]);
    expect(r.entries).toEqual([validSkill()]);
    expect(r.dropped).toBe(2);
  });

  it('非数组输入 → 空表零丢弃（字段缺失的向后兼容路径）', () => {
    expect(sanitizeMcpServerEntries(undefined)).toEqual({ entries: [], dropped: 0 });
    expect(sanitizeManagedSkillEntries('junk')).toEqual({ entries: [], dropped: 0 });
  });
});

describe('名字公共校验与内置条目合成', () => {
  it('isValidMcpName / isValidSkillName', () => {
    expect(isValidMcpName('a-b_c1')).toBe(true);
    expect(isValidMcpName('has.dot')).toBe(false);
    expect(isValidMcpName('1st')).toBe(true);
    expect(isValidMcpName('-lead')).toBe(false);
    expect(isValidSkillName('skill.v2')).toBe(true);
    expect(isValidSkillName('..')).toBe(false);
    expect(isValidSkillName('a\\b')).toBe(false);
  });

  it('builtinMcpEntries 现合成两条只读内置条目（不落盘、不参与投影计算）', () => {
    const list = builtinMcpEntries();
    expect(list.map((e) => e.builtin)).toEqual(['browser', 'computer']);
    expect(list.map((e) => e.name)).toEqual([BUILTIN_MCP_SERVER_NAMES.browser, BUILTIN_MCP_SERVER_NAMES.computer]);
    // 视觉子系统已移除：绝不合成 cyberslots-vision（把 vision 条目加回 → 本断言必须红）。
    expect(list.map((e) => e.name)).not.toContain('cyberslots-vision');
  });
});
