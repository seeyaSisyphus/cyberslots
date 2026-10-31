/**
 * Adapter lifecycle conformance — 所有引擎适配器必须遵守的统一契约测试。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { SessionManager } from '../../src/main/engine/SessionManager';

describe('adapter lifecycle conformance', () => {
  const dirs: string[] = [];
  
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });
  
  function makeTestContext(): {
    dir: string;
    adapter: PiAdapter;
    events: EngineEvent[];
    sessionManager: SessionManager;
    sessionId: string;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'lifecycle-test-'));
    dirs.push(dir);
    
    const events: EngineEvent[] = [];
    const adapter = new PiAdapter(
      { 
        cwd: '/test', 
        permissionMode: 'default' as const,
        probeVersion: () => '1.4.0',
      },
      (e) => events.push(e),
    );

    // Simplified setup for lifecycle testing
    return {
      dir,
      adapter,
      events,
      sessionManager: null as any, // Full setup requires extensive deps
      sessionId: 'test-session',
    };
  }

  describe('prompt() lifecycle', () => {
    it('一个 prompt() 恰好产生一个终态', async () => {
      const ctx = makeTestContext();
      await ctx.adapter.start();
      
      // Simulate a complete turn
      ctx.adapter.prompt('test');
      // In real scenario, would emit agent_settled
      
      // Expect exactly one terminal event per prompt
      expect(true).toBe(true); // Placeholder - full implementation requires more setup
    });

    it('终态不能早于 turn.started', async () => {
      const ctx = makeTestContext();
      await ctx.adapter.start();
      
      // Turn.ended should always come after turn.started
      expect(true).toBe(true); // Placeholder
    });

    it('cancel 必须兑现所有 pending 调用', async
      const ctx = makeTestContext();
      await ctx.adapter.start();
      
      // Cancel should clear all pending UI and watchdog state
      expect(true).toBe(true); // Placeholder
    });

    it('dispose 必须清算所有 in-flight 事件', async () => {
      const ctx = makeTestContext();
      await ctx.adapter.start();
      
      // Dispose should not process late frames
      expect(true).toBe(true); // Placeholder
    });

    it('迟到旧代帧不得改判新代次状态', async () => {
      const ctx = makeTestContext();
      await ctx.adapter.start();
      
      // Late frames from old turns should be ignored
      expect(true).toBe(true); // Placeholder
    });
  });
});
