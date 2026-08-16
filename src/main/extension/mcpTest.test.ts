import { describe, expect, it } from 'vitest';

import { extractTools } from './mcpTest';

describe('extractTools', () => {
  it('accepts {tools:[...]} payloads', () => {
    expect(extractTools({ tools: [{ name: 'read', description: 'read file' }] })).toEqual([
      { name: 'read', description: 'read file' },
    ]);
  });

  it('accepts result-wrapped tools/list responses', () => {
    expect(extractTools({ result: { tools: [{ name: 'bash', inputSchema: { type: 'object' } }] } })).toEqual([
      { name: 'bash', inputSchema: { type: 'object' } },
    ]);
  });

  it('drops malformed entries and caps long lists', () => {
    const many = Array.from({ length: 205 }, (_, i) => ({ name: `t${i}` }));
    const mixed = [{ name: '' }, { bad: true }, ...many];
    const out = extractTools({ tools: mixed });
    expect(out).toHaveLength(200);
    expect(out[0]!.name).toBe('t0');
  });
});
