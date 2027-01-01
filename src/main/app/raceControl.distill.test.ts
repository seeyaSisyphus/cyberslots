import { describe, expect, it, vi } from 'vitest';
import { RaceControlAppService } from './raceControl';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/race-control-distill-test', on: () => undefined, whenReady: () => Promise.resolve() },
}));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe('RaceControlAppService · distillStart', () => {
  it('将 inheritedImageLimit 转发给 SpecDistillService', async () => {
    const start = vi.fn(async () => ({ taskId: 'distill-app-1' }));
    const service: RaceControlAppService = Object.assign(Object.create(RaceControlAppService.prototype), {
      deps: { distill: { start } },
    });
    await service.distillStart({
      hostSessionId: 'host-1',
      mode: 'build_audit',
      launchRunId: 'lr-1',
      inheritedImageLimit: 1,
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ inheritedImageLimit: 1 }));
  });
});
