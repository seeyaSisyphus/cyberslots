/**
 * dshCredential 单测 — dsh 凭据链 DeepSeek key 只读探测（detectDshDeepseekKey）：
 * 覆盖固定优先级（启动环境 > .credentials.yaml refs > 主目录 .env）、
 * refs 分节行级解析（records 分节不串扰、注释/引号/空值）与缺失回退。
 * 临时目录构造 DSH_HOME，不涉 electron，不碰真实 ~/.dsh。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { detectDshDeepseekKey } from './dshCredential';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'dsh-cred-'));
  dirs.push(d);
  return d;
}

const NO_ENV = {}; // 无 DEEPSEEK_API_KEY 的环境快照

describe('detectDshDeepseekKey', () => {
  it('启动环境优先于存储文件与 .env', () => {
    const home = makeHome();
    writeFileSync(join(home, '.credentials.yaml'), 'version: 1\n\nrefs:\n  DEEPSEEK_API_KEY: sk-store\n');
    writeFileSync(join(home, '.env'), 'DEEPSEEK_API_KEY=sk-dotenv\n');
    expect(detectDshDeepseekKey(home, { DEEPSEEK_API_KEY: ' sk-env ' })).toBe('sk-env');
  });

  it('存储文件 refs 命中（records 分节不串扰）', () => {
    const home = makeHome();
    writeFileSync(
      join(home, '.credentials.yaml'),
      [
        'version: 1',
        '',
        'refs:',
        '  # 配置界面保存的密钥',
        '  DEEPSEEK_API_KEY: sk-store',
        '',
        'records:',
        '  llm-pi-ai/openai-codex:',
        '    kind: grant',
        '    payload: {"type":"oauth"}',
        '',
      ].join('\n'),
    );
    expect(detectDshDeepseekKey(home, NO_ENV)).toBe('sk-store');
  });

  it('refs 值剥离配对引号；空值等于没有密钥', () => {
    const home = makeHome();
    writeFileSync(join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-quoted"\n');
    expect(detectDshDeepseekKey(home, NO_ENV)).toBe('sk-quoted');

    const home2 = makeHome();
    writeFileSync(join(home2, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY:\n');
    expect(detectDshDeepseekKey(home2, NO_ENV)).toBeUndefined();
  });

  it('存储缺失时回退主目录 .env（含 export 前缀）', () => {
    const home = makeHome();
    writeFileSync(join(home, '.env'), '# comment\nexport DEEPSEEK_API_KEY=sk-dotenv\n');
    expect(detectDshDeepseekKey(home, NO_ENV)).toBe('sk-dotenv');
  });

  it('全部来源缺失返回 undefined；损坏文件不抛错', () => {
    expect(detectDshDeepseekKey(makeHome(), NO_ENV)).toBeUndefined();
    const home = makeHome();
    writeFileSync(join(home, '.credentials.yaml'), '\tnot: [valid');
    expect(detectDshDeepseekKey(home, NO_ENV)).toBeUndefined();
  });
});
