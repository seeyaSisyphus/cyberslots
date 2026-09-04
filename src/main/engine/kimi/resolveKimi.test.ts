import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { kimiSpawnEnv, resolveKimiCli } from './resolveKimi';

describe('resolveKimi', () => {
  describe('kimiSpawnEnv', () => {
    const originalElectronVersion = process.versions.electron;

    afterEach(() => {
      if (originalElectronVersion !== undefined) {
        Object.defineProperty(process.versions, 'electron', { value: originalElectronVersion, configurable: true, writable: true });
      } else {
        Reflect.deleteProperty(process.versions, 'electron');
      }
    });

    it('在 Electron 环境且 command 为 process.execPath 时设置 ELECTRON_RUN_AS_NODE=1', () => {
      Object.defineProperty(process.versions, 'electron', { value: '33.0.0', configurable: true, writable: true });
      const env = kimiSpawnEnv('some-home', process.execPath);
      expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
      expect(env.KIMI_CODE_HOME).toBe('some-home');
    });

    it('command 为外部 Node 或 PATH shim 时清除 ELECTRON_RUN_AS_NODE', () => {
      Object.defineProperty(process.versions, 'electron', { value: '33.0.0', configurable: true, writable: true });
      const env = kimiSpawnEnv(undefined, 'C:\\custom\\node.exe');
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();

      const envKimi = kimiSpawnEnv('my-home', 'kimi');
      expect(envKimi.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(envKimi.KIMI_CODE_HOME).toBe('my-home');
    });

    it('非 Electron 环境下不设 ELECTRON_RUN_AS_NODE', () => {
      Reflect.deleteProperty(process.versions, 'electron');
      const env = kimiSpawnEnv();
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    });
  });

  describe('resolveKimiCli', () => {
    it('生成合法的 SpawnSpec', () => {
      const spec = resolveKimiCli(['acp']);
      expect(spec).toBeDefined();
      expect(typeof spec.command).toBe('string');
      expect(spec.command.length).toBeGreaterThan(0);
      expect(spec.args).toContain('acp');
    });
  });
});
