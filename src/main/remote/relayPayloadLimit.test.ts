/**
 * 中继单帧上限的**同口径**守卫（relay ⇄ host 两处必须一致）。
 *
 * 为什么只能这样测：`resources/relay-server/relay.js` 是**独立 CJS 脚本**，import 即
 * `require('ws')` + `WebSocketServer` + `server.listen`（还要 `RELAY_HOST_SECRET` ≥ 24 位，
 * 否则 `process.exit(1)`）—— 它不是可导入的模块，单元测试里跑不起来；而它的真实行为
 * （解压后校验、超限即 1009 断连）由 `ws` 库保证，我们自己的代码只有**两个常量**。
 * 于是「该测的东西」不是 ws 的行为，而是**我们自己会不会把两处改歪**：
 *   · 只改 relay 不改 relayLeg（或反之）⇒ 一端卡 8MiB、一端卡 32MiB，
 *     表现为「大帧在 host 侧就发不出去 / 在 relay 侧被拒」，且两边日志各说各话；
 *   · 软阈值告警被顺手删掉、或抬到硬闸之上 ⇒ 观察窗消失（等于没装）。
 * 这两条是源码常量级的**不变量**，静态读取即可真判，不必把 relay 跑起来。
 *
 * **本用例不覆盖**（别误以为它能防更多）：解压后校验的语义、permessage-deflate 协商、
 * 慢消费者清场阈值 —— 那些在 ws / relay 运行期，没有可导入的纯函数可测。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { RELAY_MAX_PAYLOAD_MIB } from '@shared/remote';
import { buildRemoteSetupPrompt } from '@shared/remoteSetupPrompt';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const relaySrc = readFileSync(join(ROOT, 'resources', 'relay-server', 'relay.js'), 'utf8');
const standaloneRelaySrc = readFileSync(join(ROOT, 'resources', 'relay-server', 'deploy-standalone.sh'), 'utf8');
const legSrc = readFileSync(join(ROOT, 'src', 'main', 'remote', 'relayLeg.ts'), 'utf8');

/** 从源码里取 `NAME = a * b * c;` / `name: a * b * c,` 的字面量并求值。
 *  只认**乘法串**（本项目所有这类上限都写成 `N * 1024 * 1024`）——不引入 eval/Function，
 *  也不给正则留出把注释里的散文当表达式的余地（拿不到乘法串就抛，宁可红也不静默放过）。 */
function constOf(src: string, name: string, where: string): number {
  const m = new RegExp(`${name}\\s*[:=]\\s*([0-9_]+(?:\\s*\\*\\s*[0-9_]+)*)\\s*[,;\\n]`).exec(src);
  if (!m) throw new Error(`${where} 里找不到常量 ${name}`);
  return m[1]!
    .split('*')
    .map((part) => Number(part.replace(/_/g, '').trim()))
    .reduce((a, b) => a * b, 1);
}

const MIB = 1024 * 1024;

describe('中继单帧上限：relay ⇄ host 同口径', () => {
  it('relay、deploy-standalone.sh 与 relayLeg 的 maxPayload 都是 32MiB（只改一处必红）', () => {
    expect(constOf(relaySrc, 'MAX_PAYLOAD', 'relay.js')).toBe(32 * MIB);
    expect(constOf(standaloneRelaySrc, 'MAX_PAYLOAD', 'deploy-standalone.sh')).toBe(32 * MIB);
    expect(constOf(legSrc, 'maxPayload', 'relayLeg.ts')).toBe(32 * MIB);
  });

  it('软阈值告警在 relay.js 与 deploy-standalone.sh 均存在、严格低于硬闸，且真的挂在 message 处理链上', () => {
    for (const [label, src] of [
      ['relay.js', relaySrc],
      ['deploy-standalone.sh', standaloneRelaySrc],
    ] as const) {
      const hard = constOf(src, 'MAX_PAYLOAD', label);
      const soft = constOf(src, 'SOFT_PAYLOAD_WARN', label);
      expect(soft).toBe(8 * MIB);
      expect(soft).toBeLessThan(hard);
      // 只声明不接线 = 空转；判定式与日志字段都要在，否则「看见增长趋势」这个目的落空
      expect(src).toMatch(/data\.length\s*>\s*SOFT_PAYLOAD_WARN/);
      expect(src).toMatch(/bytes:\s*data\.length/);
    }
  });

  it('VPS 配置提示词提及的 RELAY_* 环境变量与单帧上限与 relay.js 源码完全一致', () => {
    const prompt = buildRemoteSetupPrompt({ channel: 'vps', lang: 'zh', platform: 'linux' });
    for (const envName of ['RELAY_HOST', 'RELAY_PORT', 'RELAY_TRUST_PROXY_IP', 'RELAY_STATIC_DIR', 'RELAY_HOST_SECRET']) {
      expect(relaySrc).toContain(envName);
      expect(prompt).toContain(envName);
    }
    expect(constOf(relaySrc, 'MAX_PAYLOAD', 'relay.js')).toBe(RELAY_MAX_PAYLOAD_MIB * MIB);
  });
});
