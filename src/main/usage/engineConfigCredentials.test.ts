import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  detectOmpCredentials,
  detectOpencodeCredentials,
  parseOmpModelsCredentials,
  parseOpencodeConfigCredentials,
} from './engineConfigCredentials';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'engine-config-credentials-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('omp models.yml 凭据', () => {
  it('只读 provider 直属字段，不被 models[] 深层同名 baseUrl/apiKey 覆盖', () => {
    const text = [
      'providers:',
      '  minimax:',
      '    baseUrl: "https://api.minimaxi.com/v1"',
      '    apiKey: "sk-omp#literal" # 行尾注释',
      '    models:',
      '      - id: MiniMax-M4',
      '        baseUrl: https://api.minimax.io/v1',
      '        apiKey: sk-nested',
      '  deepseek:',
      '    apiKey: sk-deepseek',
      '    baseUrl: https://api.deepseek.com/v1',
    ].join('\n');

    expect(parseOmpModelsCredentials(text, {})).toEqual([
      { baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'sk-omp#literal' },
      { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-deepseek' },
    ]);
  });

  it('apiKey 优先当环境变量名，变量未设或为空时回退字面值', () => {
    const text = [
      'providers:',
      '  minimax:',
      '    baseUrl: https://api.minimaxi.com/v1',
      '    apiKey: MINIMAX_TEST_KEY',
      '  deepseek:',
      '    baseUrl: https://api.deepseek.com/v1',
      '    apiKey: MISSING_TEST_KEY',
    ].join('\n');

    expect(parseOmpModelsCredentials(text, { MINIMAX_TEST_KEY: ' sk-from-env ', MISSING_TEST_KEY: '  ' })).toEqual([
      { baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'sk-from-env' },
      { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'MISSING_TEST_KEY' },
    ]);
  });

  it('命令型、文件型和空凭据全部跳过', () => {
    const text = [
      'providers:',
      '  command:',
      '    baseUrl: https://api.minimaxi.com/v1',
      '    apiKey: "!printf secret"',
      '  inlineFile:',
      '    baseUrl: https://api.minimaxi.com/v1',
      '    apiKey: "{file:/tmp/secret}"',
      '  blockFile:',
      '    baseUrl: https://api.minimaxi.com/v1',
      '    apiKey:',
      '      file: /tmp/secret',
    ].join('\n');

    expect(parseOmpModelsCredentials(text, {})).toEqual([]);
  });

  it('文件探测支持 models.yaml，并以 models.yml 优先', () => {
    const dir = makeDir();
    const yaml = [
      'providers:',
      '  minimax:',
      '    baseUrl: https://api.minimaxi.com/v1',
      '    apiKey: sk-yaml',
    ].join('\n');
    writeFileSync(join(dir, 'models.yaml'), yaml);
    expect(detectOmpCredentials(dir, {})).toEqual([
      { baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'sk-yaml' },
    ]);

    writeFileSync(join(dir, 'models.yml'), yaml.replace('sk-yaml', 'sk-yml'));
    expect(detectOmpCredentials(dir, {})).toEqual([
      { baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'sk-yml' },
    ]);
  });
});

describe('opencode json/jsonc 凭据', () => {
  it('剥注释与尾随逗号，支持 baseURL/baseUrl、字面值和 {env:NAME}', () => {
    const text = `{
      // provider 配置
      "provider": {
        "minimax": {
          "options": {
            "baseURL": "https://api.minimaxi.com/v1",
            "apiKey": "{env:MINIMAX_TEST_KEY}",
          },
        },
        "deepseek": {
          /* baseUrl 旧拼写也接受 */
          "options": {
            "baseUrl": "https://api.deepseek.com/v1",
            "apiKey": "sk-//-/*-literal-,}",
          },
        },
      },
    }`;

    expect(parseOpencodeConfigCredentials(text, { MINIMAX_TEST_KEY: ' sk-opencode ' })).toEqual([
      { baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'sk-opencode' },
      { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-//-/*-literal-,}' },
    ]);
  });

  it('未设置的环境引用、命令型和文件型凭据不返回', () => {
    const text = JSON.stringify({
      provider: {
        missingEnv: { options: { baseURL: 'https://api.minimaxi.com/v1', apiKey: '{env:MISSING_TEST_KEY}' } },
        command: { options: { baseURL: 'https://api.minimaxi.com/v1', apiKey: '!printf secret' } },
        fileTemplate: { options: { baseURL: 'https://api.minimaxi.com/v1', apiKey: '{file:/tmp/secret}' } },
        fileObject: { options: { baseURL: 'https://api.minimaxi.com/v1', apiKey: { file: '/tmp/secret' } } },
      },
    });

    expect(parseOpencodeConfigCredentials(text, {})).toEqual([]);
  });

  it('损坏 JSONC 与非对象根节点静默降级', () => {
    expect(parseOpencodeConfigCredentials('{')).toEqual([]);
    expect(parseOpencodeConfigCredentials('null')).toEqual([]);
    expect(parseOpencodeConfigCredentials('[]')).toEqual([]);
  });

  it('文件探测尊重路径解析器给出的存在性', () => {
    const dir = makeDir();
    const path = join(dir, 'opencode.json');
    writeFileSync(
      path,
      JSON.stringify({ provider: { minimax: { options: { baseURL: 'https://api.minimaxi.com/v1', apiKey: 'sk-file' } } } }),
    );
    expect(detectOpencodeCredentials(path, false, {})).toEqual([]);
    expect(detectOpencodeCredentials(path, true, {})).toEqual([
      { baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'sk-file' },
    ]);
  });
});
