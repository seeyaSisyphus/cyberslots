/**
 * dshCredential — dsh 引擎的 DeepSeek API key 只读探测，对齐
 * dsh-credentials-local 的固定解析优先级（取其子集）：
 *   1. 启动环境 DEEPSEEK_API_KEY（本进程继承环境 ≈ dsh 的启动环境快照层）；
 *   2. 存储文件 <DSH_HOME>/.credentials.yaml 的 refs.DEEPSEEK_API_KEY（主探测面，
 *      配置界面保存的密钥就在这里）；
 *   3. 主目录 .env（$DSH_HOME/.env）。
 * 项目 .env 层（<invocation cwd>/.env）不复制——本程序托管 spawn 的 cwd 语义与
 * dsh CLI 自行启动不同，猜了只会误读。自定义 apiKeyEnv 引用名不探测（内置
 * deepseek 提供方固定引用 DEEPSEEK_API_KEY）。
 * 本模块全程只读：绝不写 DSH_HOME 的任何凭据/配置文件（本程序对 DSH_HOME 唯一的
 * 写入点是跨引擎交接合成的本会话新会话文件，见 src/main/engine/codec/dshCodec）；
 * 值只在主进程内用于余额查询，不进 renderer/日志。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 去 BOM（外部工具重写过文件时可能带 UTF-8 BOM）。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** .credentials.yaml 的 refs 分节行级解析（存储为严格版本化 YAML，密钥值恒为
 *  单行标量；不引 YAML 依赖，只取 refs 下 `NAME: value` 行）。 */
function parseCredentialRefs(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  let inRefs = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indented = /^\s/.test(line);
    if (!indented) {
      // 顶层分节头（`refs:` / `records:`）；`refs: {}` 之类内联形态视为空分节。
      const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*$/.exec(line);
      inRefs = m?.[1] === 'refs';
      continue;
    }
    if (!inRefs) continue;
    const m = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m?.[2]) continue;
    let v = m[2];
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    if (v.trim()) refs.set(m[1]!, v);
  }
  return refs;
}

/** .env 行级解析：`NAME=value` / `export NAME=value`，值可带配对引号。 */
function parseDotenv(text: string, name: string): string | undefined {
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*?)\\s*$`, 'm');
  const m = re.exec(text);
  if (!m?.[1]) return undefined;
  let v = m[1];
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v.trim() || undefined;
}

/** 按 dsh 凭据优先级探测 DeepSeek key；任一环节文件损坏跳过该层，不阻断探测。 */
export function detectDshDeepseekKey(home: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.DEEPSEEK_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  try {
    const file = join(home, '.credentials.yaml');
    if (existsSync(file)) {
      const v = parseCredentialRefs(stripBom(readFileSync(file, 'utf8'))).get('DEEPSEEK_API_KEY')?.trim();
      if (v) return v;
    }
  } catch {
    /* 存储损坏不阻断（dsh 自己启动时会报错） */
  }

  try {
    const envFile = join(home, '.env');
    if (existsSync(envFile)) {
      const v = parseDotenv(stripBom(readFileSync(envFile, 'utf8')), 'DEEPSEEK_API_KEY');
      if (v) return v;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}
