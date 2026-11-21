/**
 * 中继域名解析体检 —— 把「连不上」里属于 DNS 的那一类说清楚。
 *
 * 线上实证（2026-09-24，日志里 97 次握手超时，全是同一个形态）：代理软件跑 fake-ip
 * DNS 时，中继域名在**客户端**就已被换成 198.18.x.x 假地址；真实解析被推给代理内核，
 * 而内核要等 fallback DoH 返回才敢用结果（实测 5.3s/个），正好越过 ws 的 10s 握手超时。
 * 现象是「中继随机掉线」，但应用侧能看到的错误只有一句「TLS 连接建立前 socket 就断了」，
 * 看不出半点 DNS 的影子 —— 为此排查了几小时。
 *
 * 所以这里做一次廉价补测：连接失败时探一下域名解析结果，命中可行动的结论就交给
 * RelayLeg 顶到设置页，把「环境问题」和「配置问题」在界面上分开。
 */
import { lookup } from 'node:dns/promises';
import { L } from '../i18n';

export interface RelayDnsVerdict {
  kind: 'fake-ip' | 'unresolved' | 'ok';
  /** 设置页可直接展示的一句人话；kind==='ok' 时不给，免得盖掉原始连接错误。 */
  message?: string;
}

/** 解析器抽象（单测注入用）。默认走系统解析 —— 与 ws 建连是同一条路径，
 *  否则体检结论会和真正失败的环节对不上。 */
export type HostLookup = (hostname: string) => Promise<string>;

/** mihomo / clash 的 IPv4 fake-ip 默认段（198.18.0.1/16，属 RFC 2544 基准测试段
 *  198.18.0.0/15）：真实主机不会落在这一段，出现即说明解析被代理内核换掉了。
 *  IPv6 的 fake-ip 段不在覆盖内 —— 中继地址解析实际走 IPv4（配置里 ipv6 亦为关）。 */
export function isFakeIpAddress(address: string): boolean {
  const parts = address.trim().split('.');
  if (parts.length !== 4) return false;
  return parts[0] === '198' && (parts[1] === '18' || parts[1] === '19');
}

export function classifyRelayAddress(hostname: string, address: string): RelayDnsVerdict {
  if (!isFakeIpAddress(address)) return { kind: 'ok' };
  return {
    kind: 'fake-ip',
    message: L(
      `中继域名解析到 fake-ip（${address}）—— 代理软件的 DNS 劫持了 ${hostname}，连接发不到中继。给这个域名配一条 hosts 静态映射（指向真实 IP）即可恢复。`,
      `The relay hostname resolves to fake-ip (${address}); the proxy's DNS hijacked ${hostname}, so the connection cannot reach the relay. Add a static hosts entry for this domain pointing to the real IP to recover.`,
    ),
  };
}

export function classifyRelayLookupError(hostname: string, code: string): RelayDnsVerdict {
  return {
    kind: 'unresolved',
    message: L(
      `中继域名解析失败（${code}）—— 本机 DNS 查不到 ${hostname}，先确认网络与 DNS 设置。`,
      `Relay DNS resolution failed (${code}); this machine cannot resolve ${hostname}. Check the network and DNS settings first.`,
    ),
  };
}

/** 单次解析的超时预算（ms）：系统解析器黑洞时（fake-ip 故障的邻居形态），一个永不
 *  settle 的 lookup 会长期占着 libuv 线程池 —— 而它挂在每次连接失败上（8s 重连节奏）。
 *  超时按「无结论」处理：宁可不说，也不拿一条无限挂起的 Promise 去换一句可能过期的提示。 */
export const LOOKUP_TIMEOUT_MS = 5_000;

class LookupTimeout extends Error {}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LookupTimeout('lookup timeout')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 探一次解析结果。任何异常都收敛成 verdict，绝不向调用方抛 ——
 *  体检本身不该成为新的失败源（调用点在 ws 的 error 处理里）。 */
export async function diagnoseRelayDns(
  hostname: string,
  hostLookup: HostLookup = defaultLookup,
  timeoutMs: number = LOOKUP_TIMEOUT_MS,
): Promise<RelayDnsVerdict> {
  try {
    return classifyRelayAddress(hostname, await withTimeout(hostLookup(hostname), timeoutMs));
  } catch (err) {
    // 超时不算「解析失败」：那会把人往 DNS 上引，而这里要表达的是「这次没结论」。
    if (err instanceof LookupTimeout) return { kind: 'ok' };
    return classifyRelayLookupError(hostname, errnoCode(err));
  }
}

const defaultLookup: HostLookup = async (hostname) => (await lookup(hostname)).address;

function errnoCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : 'lookup failed';
}
