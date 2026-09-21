/**
 * net — 主进程网络小工具（全仓唯一实现）。
 *
 * `findFreePort` 此前在 browser（browserHostUtils）与 computer（ComputerService）
 * 各写一份、逐行同构（仅错误文案不同）；`src/main/engine/{dsh,opencode}` 侧另有
 * 两份同款实现，属引擎模块、由引擎侧一并收敛（见探测报告的 B3.5）。
 */

import { createServer } from 'node:net';

/** 取一个 127.0.0.1 空闲 TCP 端口（listen(0) 取号后立刻关闭）。 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}
