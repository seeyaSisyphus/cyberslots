import { describe, expect, it } from 'vitest';
import { isStaleSearch, searchEnterIntent } from './searchIntent';

describe('searchIntent', () => {
  describe('isStaleSearch', () => {
    it('returns false when input matches committed', () => {
      expect(isStaleSearch('hello', 'hello')).toBe(false);
    });

    it('returns false when input is empty', () => {
      expect(isStaleSearch('', 'hello')).toBe(false);
      expect(isStaleSearch('   ', 'hello')).toBe(false);
    });

    it('returns true when input differs from committed', () => {
      expect(isStaleSearch('world', 'hello')).toBe(true);
    });

    it('handles trim correctly', () => {
      expect(isStaleSearch(' hello ', 'hello')).toBe(false); // trimmed equals committed
      expect(isStaleSearch(' hello world', 'hello')).toBe(true);
    });

    it('removes stale flag on empty input (auto-clear)', () => {
      expect(isStaleSearch('', '')).toBe(false);
      expect(isStaleSearch('   ', '')).toBe(false);
    });
  });

  describe('searchEnterIntent', () => {
    it('returns open when input matches committed', () => {
      expect(searchEnterIntent('hello', 'hello')).toBe('open');
      expect(searchEnterIntent(' hello ', 'hello')).toBe('open'); // trim handles whitespace
    });

    it('returns run when input differs from committed', () => {
      expect(searchEnterIntent('world', 'hello')).toBe('run');
    });

    it('handles empty input', () => {
      expect(searchEnterIntent('', '')).toBe('open');
      expect(searchEnterIntent('', 'hello')).toBe('run');
    });

    it('handles trim differences', () => {
      expect(searchEnterIntent(' hello ', 'hello')).toBe('open');
      expect(searchEnterIntent('hello  ', 'hello')).toBe('open'); // trim 后与 committed 相等
    });
  });
});