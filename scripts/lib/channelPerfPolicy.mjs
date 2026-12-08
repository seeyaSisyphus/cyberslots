import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

function property(object, name) {
  for (const entry of object.properties) {
    if (!ts.isPropertyAssignment(entry)) continue;
    const key = ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name) ? entry.name.text : undefined;
    if (key === name) return entry.initializer;
  }
  return undefined;
}

function stringValue(node) {
  return node && ts.isStringLiteral(node) ? node.text : undefined;
}

export function channelPerfOverrideProblems(root, channelsByTransport) {
  const rel = 'src/shared/channelPerfPolicy.ts';
  const file = path.join(root, rel);
  if (!existsSync(file)) return [`${rel}: 文件不存在（fail-closed）`];
  const sf = ts.createSourceFile(rel, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const problems = [];
  let declaration;
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const item of statement.declarationList.declarations) {
      if (ts.isIdentifier(item.name) && item.name.text === 'CHANNEL_PERF_OVERRIDES') declaration = item;
    }
  }
  const initializer = declaration?.initializer;
  const array = initializer && ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
  if (!array || !ts.isArrayLiteralExpression(array)) return [`${rel}: CHANNEL_PERF_OVERRIDES 必须是数组字面量（fail-closed）`];
  const counts = { ipc: 0, rpc: 0 };
  for (const element of array.elements) {
    if (!ts.isObjectLiteralExpression(element)) {
      problems.push(`${rel}: 覆写条目必须是对象字面量`);
      continue;
    }
    const channel = stringValue(property(element, 'channel'));
    const transport = stringValue(property(element, 'transport'));
    const match = stringValue(property(element, 'match')) ?? 'exact';
    if (!channel || (transport !== 'ipc' && transport !== 'rpc')) {
      problems.push(`${rel}: 覆写条目缺少有效 channel/transport`);
      continue;
    }
    counts[transport] += 1;
    const channels = channelsByTransport[transport];
    if (!channels) continue;
    const hit = match === 'prefix'
      ? [...channels].some((candidate) => candidate.startsWith(channel))
      : channels.has(channel);
    if (!hit) problems.push(`${rel}: 幽灵 ${transport} 通道覆写 ${JSON.stringify(channel)}（${match}）`);
  }
  for (const transport of ['ipc', 'rpc']) {
    if ((channelsByTransport[transport]?.size ?? 0) > 0 && counts[transport] === 0) problems.push(`${rel}: ${transport} 覆写表为空或不可解析（fail-closed）`);
  }
  return problems;
}
