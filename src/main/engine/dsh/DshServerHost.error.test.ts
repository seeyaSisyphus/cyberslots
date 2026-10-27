import { describe, expect, it } from 'vitest';

import { formatDshStderrTail } from './DshServerHost';

describe('DSH stderr 首尾保留', () => {
  it('长 Node stack 必须保留根因首行，而不是只剩栈尾', () => {
    const lines = [
      'node:internal/process/esm_loader:40',
      "Error: dsh: failed to parse overlay /tmp/x/cordis.patch.yml: YAMLException: unexpected end of the stream within a flow collection (2:1)",
      '    at parsePatchList (file:///app-boot/index.js:3564:9)',
      '    at loadOverlayPatches (file:///app-boot/index.js:3534:17)',
      '    at collectConfigDumpLayers (file:///dsh/dump-config.js:56:14)',
      '    at runDumpConfig (file:///dsh/dump-config.js:26:17)',
      '    at runCli (file:///dsh/bin.js:241:4)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
      'Node.js v24.20.0',
    ];
    const out = formatDshStderrTail(lines);
    expect(out).toContain('failed to parse overlay');
    expect(out).toContain('YAMLException');
    expect(out).toContain('Node.js v24.20.0');
  });

  it('没有根因行时退化为末 6 行', () => {
    const out = formatDshStderrTail(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(out.split('\n')).toEqual(['b', 'c', 'd', 'e', 'f', 'g']);
  });
});
