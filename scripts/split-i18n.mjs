// Split src/renderer/src/i18n.ts into per-domain modules.
//
// The renderer dictionary has grown to a single ~4k-line file. This script
// parses the source dictionary with the TypeScript AST, groups every zh key
// under the nearest preceding `// section` comment inside the zh object,
// emits one domain module per group, and rewrites i18n.ts as a barrel that
// merges them. Duplicate keys across domains are a hard error.
//
// Usage:
//   node scripts/split-i18n.mjs [dictionarySource.ts] [helperSource.ts]
// `dictionarySource.ts` must contain `const zh = {…}` and `const en = {…}`.
// `helperSource.ts` supplies the helper block copied verbatim into the barrel.
// The output path is always src/renderer/src/i18n.ts.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const i18nPath = path.join(root, 'src/renderer/src/i18n.ts');
const sourcePath = process.argv[2] ?? i18nPath;
const helperPath = process.argv[3] ?? i18nPath;
const domainsDir = path.join(root, 'src/renderer/src/i18n/domains');

// Comment-group label (inside the zh object) -> domain file.
const GROUP_TO_DOMAIN = new Map([
  ['sidebar sections', 'shell'],
  ['filter menu', 'shell'],
  ['search', 'shell'],
  ['settings page', 'settings'],
  ['工具分组子页导航标签', 'settings'],
  ['远程控制（docs/远程控制实施规格.md §4.9）', 'settings'],
  ['浏览器 / 桌面控制（browser use / computer use）', 'settings'],
  ['桌面萌宠（settings.pet）', 'settings'],
  ['统一扩展管理（MCP 服务器 / 技能注册表；新会话生效）', 'settings'],
  ['workspaceTrust 确认框（打开未信任目录时弹出）', 'settings'],
  ['敏感目录权限控制表（fsGuard）', 'settings'],
  ['模型页（CLI 配置只读展示 + 路由开关）', 'settings'],
  ['设置页（引擎详情 / 账号 / 诊断 / 模型展示 / 赛马默认）', 'settings'],
  ['??????????????', 'settings'],
  ['workspace dialog', 'workspace'],
  ['composer & chat', 'composer'],
  ['onboarding 新用户首启引导（04-48）', 'onboarding'],
  ['right rail', 'panels'],
  ['right dock 统一 tab 栏', 'panels'],
  ['受管浏览器面板（browser use）', 'panels'],
  ['内置浏览器面板（WebContentsView dock + 页面批注）', 'panels'],
  ['多 tab 条（V1.5 §4：tab rail）', 'panels'],
  ['网页调试抽屉（WebDebugDrawer）', 'panels'],
  ['工程环境数据外发脱敏确认（webSendGateStore + WebSendConfirmDialog）', 'panels'],
  ['验收闭环（V1.5 §5.6：webAcceptStore + 网页面板待验收区块 + 并排对比浮层）', 'panels'],
  ['来源 2：外部窗口批注（V1.5 无 CDP 降级形态：webExternalAnnotateStore + WebExternalAnnotateDialog）', 'panels'],
  ['密码管理器（V2：passwordStore + webview preload + WebPasswordSaveDialog + 设置页密码区块）', 'panels'],
  ['设置页「内置浏览器」子页（SettingsWebBrowser）', 'panels'],
  ['受管桌面面板（computer use）', 'panels'],
  ['turn rail（对话区左缘回合导航刻度）', 'transcript'],
  ['question pin（顶部钉住的当前提问胶囊）', 'transcript'],
  ['sidechat', 'transcript'],
  ['plan doc', 'transcript'],
  ['提问级回退', 'transcript'],
  ['project → workspace / session slots', 'transcript'],
  ['effort levels — 思考深度档位刻意不翻译，zh/en 同为英文（产品决定）', 'composer'],
  ['用量统计', 'usage'],
  ['—— One-Man Army ——', 'mission'],
  ['—— 赛马（Race）——', 'race'],
  ['—— 引擎简介 / 非原生工作区提示（EngineIcon）——', 'engine'],
  ['—— Antigravity 账号切换弹窗 ——', 'engine'],
  ['—— opencode 模型选择器 ——', 'engine'],
  ['—— 定时任务（ScheduledView）——', 'scheduled'],
  ['—— 工作区面板 / 文件预览 / diff / 文件树 ——', 'files'],
  ['—— i18n 补漏：此前硬编码在组件里的文案 ——', 'misc'],
]);

const source = fs.readFileSync(sourcePath, 'utf8');
const helperSource = fs.readFileSync(helperPath, 'utf8');
const sf = ts.createSourceFile('i18n-source.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const lines = source.split(/\r?\n/);

function findObjectVariable(name) {
  const stmt = sf.statements.find(
    (s) =>
      ts.isVariableStatement(s) &&
      s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name),
  );
  if (!stmt) throw new Error(`variable ${name} not found`);
  const decl = stmt.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name);
  const init = decl.initializer;
  if (!init || !ts.isObjectLiteralExpression(init)) throw new Error(`${name} is not an object literal`);
  return { stmt, init };
}

const zhInfo = findObjectVariable('zh');
const enInfo = findObjectVariable('en');

function collectProperties(init) {
  const props = [];
  for (const p of init.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const name = p.name;
    if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) continue;
    // Values may be string literals, template literals, or string-concatenation
    // expressions — keep the exact source text in every case.
    props.push({
      key: name.text,
      valueText: p.initializer.getText(sf),
      line: sf.getLineAndCharacterOfPosition(p.getStart()).line + 1,
    });
  }
  return props;
}

const zhProps = collectProperties(zhInfo.init);
const enProps = collectProperties(enInfo.init);
if (zhProps.length === 0) {
  throw new Error(
    'source dictionary contains no keys — pass the flat dictionary source, not an already-split barrel',
  );
}
if (zhProps.length !== enProps.length) {
  throw new Error(`zh/en length mismatch: ${zhProps.length} vs ${enProps.length}`);
}
const enByKey = new Map(enProps.map((p) => [p.key, p.valueText]));

// Parse section comments inside the zh object literal. Each key is assigned to
// the nearest preceding comment group; ungrouped keys go to `misc`.
const zhStartLine = sf.getLineAndCharacterOfPosition(zhInfo.init.getStart()).line + 1;
const zhEndLine = sf.getLineAndCharacterOfPosition(zhInfo.init.getEnd()).line + 1;
const markers = [];
for (let i = zhStartLine; i <= zhEndLine; i++) {
  const m = lines[i - 1].match(/^\s*\/\/\s*(.*)$/);
  if (m) markers.push({ label: m[1], line: i });
}

function domainFor(keyLine) {
  let domain = 'misc';
  for (const marker of markers) {
    if (marker.line > keyLine) break;
    const mapped = GROUP_TO_DOMAIN.get(marker.label);
    if (mapped) domain = mapped;
  }
  return domain;
}

const grouped = new Map();
const seen = new Map();
for (const p of zhProps) {
  const domain = domainFor(p.line);
  const existing = seen.get(p.key);
  if (existing && existing !== domain) {
    throw new Error(`duplicate key ${p.key} across ${existing} and ${domain}`);
  }
  seen.set(p.key, domain);
  if (!enByKey.has(p.key)) throw new Error(`en missing key ${p.key}`);
  if (!grouped.has(domain)) grouped.set(domain, []);
  grouped.get(domain).push(p);
}

const helperStart = helperSource.indexOf('// —— Race enum → dictionary key maps');
if (helperStart === -1) throw new Error('helper block not found in helper source');
const helperBlock = helperSource.slice(helperStart);

// Keep every value as written by the source AST. Property names that are not
// valid identifiers are quoted.
function keyText(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

fs.rmSync(domainsDir, { recursive: true, force: true });
fs.mkdirSync(domainsDir, { recursive: true });

const domainNames = [...grouped.keys()].sort();
const imports = domainNames
  .map(
    (domain) =>
      `import { zh as zh${cap(domain)}, en as en${cap(domain)} } from './i18n/domains/${domain}';`,
  )
  .join('\n');
const spreadZh = domainNames.map((d) => `  ...zh${cap(d)},`).join('\n');
const spreadEn = domainNames.map((d) => `  ...en${cap(d)},`).join('\n');

for (const [domain, props] of grouped) {
  const zhLines = props.map((p) => `  ${keyText(p.key)}: ${p.valueText},`).join('\n');
  const enLines = props.map((p) => `  ${keyText(p.key)}: ${enByKey.get(p.key)},`).join('\n');
  const file = `/**
 * i18n domain: ${domain}
 * Generated by scripts/split-i18n.mjs — edit domain files directly.
 */

export const zh = {
${zhLines}
};

export const en: Record<keyof typeof zh, string> = {
${enLines}
};
`;
  fs.writeFileSync(path.join(domainsDir, `${domain}.ts`), file);
}

const barrel = `/**
 * i18n — lightweight two-locale dictionary. Components call \`useT()\`
 * and look up flat keys; the active language lives in settings and
 * switches instantly (no reload).
 *
 * The dictionary is split into per-domain modules (\`./domains/*\`) and
 * merged here. Cross-domain duplicate keys throw at module load so silent
 * overrides cannot happen. Re-split layout: \`node scripts/split-i18n.mjs\`.
 */

import type { RaceAdoptStrategy, RaceRole, RaceStage } from '@shared/race';
import type { EngineId } from '@shared/types';
import { useChatStore } from './store/chatStore';

${imports}

const zh = {
${spreadZh}
};

const en: Record<MsgKey, string> = {
${spreadEn}
};

export type MsgKey = keyof typeof zh;

const DICTS = { zh, en } as const;
type Lang = keyof typeof DICTS;

export type TParams = Record<string, string | number>;

/** Fill \`{name}\` placeholders; unknown placeholders are left literal. */
function interpolate(str: string, params?: TParams): string {
  if (!params) return str;
  return str.replace(/\\{(\\w+)\\}/g, (m, k) => (k in params ? String(params[k]) : m));
}

function lookup(lang: Lang, key: MsgKey, params?: TParams): string {
  return interpolate(DICTS[lang][key] ?? zh[key], params);
}

export function useT(): (key: MsgKey, params?: TParams) => string {
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  return (key, params) => lookup(lang, key, params);
}

/**
 * Non-hook translate for use outside React (stores, event-time system
 * announcements). Reads the current language synchronously from settings;
 * generated text is NOT retro-translated when the language later changes.
 */
export function translate(key: MsgKey, params?: TParams): string {
  const lang = (useChatStore.getState().settings?.language ?? 'zh') as Lang;
  return lookup(lang, key, params);
}

const ZH_DOMAINS = [${domainNames.map((d) => `zh${cap(d)}`).join(', ')}] as const;
const zhKeys = new Set(Object.keys(zh));
for (const domain of ZH_DOMAINS) {
  for (const key of Object.keys(domain)) {
    if (!zhKeys.has(key)) throw new Error(\`i18n duplicate key across domains: \${key}\`);
    zhKeys.delete(key);
  }
}
if (zhKeys.size !== 0) throw new Error(\`i18n barrel missing keys: \${[...zhKeys].join(', ')}\`);

${helperBlock}
`;

fs.writeFileSync(i18nPath, barrel);

function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

console.log(`split ${zhProps.length} keys into ${domainNames.length} domains:`);
for (const domain of domainNames) console.log(`  ${domain}: ${grouped.get(domain).length}`);
console.log('rewrote src/renderer/src/i18n.ts');
