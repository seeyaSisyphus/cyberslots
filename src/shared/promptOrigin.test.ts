import { describe, expect, it } from 'vitest';

import { isAutomatedPromptOrigin, promptOriginForQueuedMessage } from './types';

describe('PromptOrigin helpers', () => {
  describe('isAutomatedPromptOrigin', () => {
    it('仅 user 与 undefined 返回 false；auto 与 cron 均视为自动化来源', () => {
      expect(isAutomatedPromptOrigin(undefined)).toBe(false);
      expect(isAutomatedPromptOrigin('user')).toBe(false);
      expect(isAutomatedPromptOrigin('auto')).toBe(true);
      expect(isAutomatedPromptOrigin('cron')).toBe(true);
    });
  });

  describe('promptOriginForQueuedMessage', () => {
    it('按 source 与 unattendedAuto 归一队列项来源（旧 cron 缺字段 fail-closed 为 cron）', () => {
      expect(promptOriginForQueuedMessage({})).toBe('user');
      expect(promptOriginForQueuedMessage({ source: undefined })).toBe('user');
      expect(promptOriginForQueuedMessage({ source: 'auto' })).toBe('auto');
      expect(promptOriginForQueuedMessage({ source: 'auto', unattendedAuto: true })).toBe('auto');
      expect(promptOriginForQueuedMessage({ source: 'cron', unattendedAuto: true })).toBe('cron');
      expect(promptOriginForQueuedMessage({ source: 'cron' })).toBe('cron');
      expect(promptOriginForQueuedMessage({ source: 'cron', unattendedAuto: false })).toBe('auto');
    });
  });
});
