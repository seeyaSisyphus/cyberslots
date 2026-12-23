import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';

import { sleep } from './common.mjs';

function tcpListening(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (ready) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ready);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

export async function waitForRemoteReady(instance, paths, timeoutMs = 60_000) {
  const { withCdp, callApi } = await import('./cdp.mjs');
  const deadline = Date.now() + timeoutMs;
  let detail = 'LAN relay is starting';
  const { value: ready, errors } = await withCdp(instance, async (page) => {
    while (Date.now() < deadline) {
      const status = await callApi(page, 'remoteGetStatus');
      if (status?.lanRelay?.running && status?.canGeneratePairing) {
        try {
          await readFile(join(paths.userdata, 'remote-lan', 'cert.pem'), 'utf8');
          const port = Number(new URL(status.lanRelay.url).port);
          if (await tcpListening(port)) return true;
          detail = 'LAN relay has spawned but is not listening yet';
        } catch {
          detail = 'LAN certificate is not persisted yet';
        }
      } else {
        detail = status?.lanRelay?.error ?? 'LAN relay is not ready for pairing';
      }
      await sleep(250);
    }
    return false;
  });
  if (errors.length > 0) throw new AggregateError(errors.map((entry) => entry.error), 'Desktop renderer failed while waiting for LAN relay');
  if (!ready) throw new Error(`Harness LAN relay did not become ready: ${detail}`);
}
