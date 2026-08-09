/**
 * probe-claude-askuser.mjs — 实测 AskUserQuestion 在 headless stream-json 模式的应答契约：
 *  can_use_tool 收到 tool_name=AskUserQuestion 时，allow + updatedInput.answers
 *  注入自定义文本（非选项 label），观察工具结果是否把原文喂回模型。
 * 用法：node scripts/probe-claude-askuser.mjs
 */

import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CWD = mkdtempSync(join(tmpdir(), 'probe-askuser-'));
console.log('[cwd]', CWD);

const child = spawn('ccode', [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--include-partial-messages', '--verbose',
  '--permission-prompt-tool', 'stdio', '--model', 'haiku',
], { cwd: CWD, shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write('[stderr] ' + d.slice(0, 300)));

const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const CUSTOM = '自定义回答探针-榴莲';

let buf = '';
let answered = false;
let sawToolResult = false;
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'control_request' && o.request?.subtype === 'can_use_tool') {
      const name = o.request.tool_name;
      console.log('[can_use_tool]', name, 'requires_user_interaction =', o.request.requires_user_interaction);
      if (name === 'AskUserQuestion' && !answered) {
        answered = true;
        const input = o.request.input;
        console.log('[input]', JSON.stringify(input).slice(0, 600));
        const q = input?.questions?.[0];
        const answers = { [q.question]: CUSTOM };
        console.log('[respond] allow + answers =', JSON.stringify(answers));
        send({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id, response: { behavior: 'allow', updatedInput: { ...input, answers } } } });
      } else {
        // 其他工具一律放行
        send({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id, response: { behavior: 'allow', updatedInput: o.request.input } } });
      }
    }
    if (o.type === 'user' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (c.type === 'tool_result') {
          const text = typeof c.content === 'string' ? c.content : JSON.stringify(c.content);
          console.log('[tool_result]', text.slice(0, 500));
          if (text.includes(CUSTOM)) sawToolResult = true;
        }
      }
    }
    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (c.type === 'text' && c.text) console.log('[assistant]', c.text.slice(0, 200));
      }
    }
    if (o.type === 'result') {
      console.log('[result] is_error =', o.is_error, 'subtype =', o.subtype);
      console.log(sawToolResult ? '✅ 工具结果包含自定义原文（answers 注入生效）' : '⚠ 未在工具结果中看到自定义原文');
      child.stdin.end();
      child.kill();
      process.exit(0);
    }
  }
});

send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '请立刻调用 AskUserQuestion 工具问我一个问题：你最喜欢的水果是什么？提供苹果、香蕉、橙子三个选项。不要做任何其他事。' }] } });

setTimeout(() => { console.log('⏱ 超时退出'); child.kill(); process.exit(1); }, 90000);
