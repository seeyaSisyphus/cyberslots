/**
 * cronTaskId 形态真源的回归锚点（2026-10-01 审核 M1 修复）。
 *
 * 背景：任务 id 来自客户端并被拼进托管目录路径，而删除侧是 `rmSync(recursive)`。
 * 两类真实危害：
 *   · 越界（`../x`）—— 逃出托管根；
 *   · **根坍缩**（`'.'` / `'./'` / `'x/..'`）—— `path.join` 规范化成根自身，
 *     而「是否在根内」判定（`isUnder` 的 `c === r`）恰好放行根 → 连根删掉
 *     全部任务的附件。单靠 isUnder 拦不住这一类，故必须在**写入侧**把 id
 *     归一成安全单段名。
 */

import { describe, expect, it } from 'vitest';

import { isSafeCronTaskId, safeCronTaskIdOrNull, sanitizeCronTaskId } from './cronTaskId';

describe('sanitizeCronTaskId', () => {
  it('标准 UUID 原样保留（存量形态不动）', () => {
    const id = '731c3ac5-7618-497d-a562-b16e94cf0321';
    expect(sanitizeCronTaskId(id)).toBe(id);
  });

  it('★ 根坍缩输入被归一（不再等于根）', () => {
    for (const raw of ['.', './', 'x/..', 'a/b/../..', '..']) {
      const out = sanitizeCronTaskId(raw);
      expect(out).not.toBe(raw);
      expect(out).toMatch(/^[a-zA-Z0-9_-]+$/);
    }
    expect(sanitizeCronTaskId('.')).toBe('_');
    expect(sanitizeCronTaskId('x/..')).toBe('x___'); // '/' 与两个 '.' 各归一个 '_'
  });

  it('★ 路径分隔符被归一（不再能越界）', () => {
    expect(sanitizeCronTaskId('../outside')).not.toContain('/');
    expect(sanitizeCronTaskId('a\\b')).not.toContain('\\');
    expect(sanitizeCronTaskId('../../etc/passwd')).not.toMatch(/[/\\]/);
  });

  it('空 / 全非法输入回退 new（与 rpcHandler 既有兜底同字面量）', () => {
    expect(sanitizeCronTaskId('')).toBe('new');
    expect(sanitizeCronTaskId(undefined)).toBe('new');
    expect(sanitizeCronTaskId(null)).toBe('new');
    expect(sanitizeCronTaskId('///')).toBe('___');
  });

  it('幂等（二次 sanitize 不变）—— 读取侧可安全反复判形', () => {
    for (const raw of ['.', 'x/..', 'a b', 'normal-id', 'new', '']) {
      const once = sanitizeCronTaskId(raw);
      expect(sanitizeCronTaskId(once)).toBe(once);
    }
  });
});

describe('isSafeCronTaskId', () => {
  it('标准 UUID 与非空安全串为真', () => {
    expect(isSafeCronTaskId('731c3ac5-7618-497d-a562-b16e94cf0321')).toBe(true);
    expect(isSafeCronTaskId('normal_id-1')).toBe(true);
    expect(isSafeCronTaskId('new')).toBe(true);
    expect(isSafeCronTaskId('')).toBe(true); // 尚无 id 的合法瞬态
  });

  it('★ 根坍缩与越界形态为假', () => {
    for (const raw of ['.', './', '..', 'x/..', '../outside', 'a/b', 'a\\b', 'a b']) {
      expect(isSafeCronTaskId(raw)).toBe(false);
    }
  });

  it('非字符串为假（含 undefined / null / 数字）', () => {
    expect(isSafeCronTaskId(undefined)).toBe(false);
    expect(isSafeCronTaskId(null)).toBe(false);
    expect(isSafeCronTaskId(42)).toBe(false);
  });

  it('★ 判据无状态：重复调用同一输入结果恒定（不带 g 标志的陷阱）', () => {
    // 若 UNSAFE_CHARS 带 g 标志，.test() 会因 lastIndex 残留交替返回真假 ——
    // 本用例专门锁住这条（同一输入连续判 10 次必须恒同）。
    for (const raw of ['safe-id', 'a b', 'x/..']) {
      const first = isSafeCronTaskId(raw);
      for (let i = 0; i < 10; i++) expect(isSafeCronTaskId(raw)).toBe(first);
    }
  });

  it('isSafe(x) === (sanitize(x) === x)（除空串与保留名外的不动点一致性）', () => {
    // ⚠️ 本条是**同源自证**（isSafe 的实现就是这个等式），对非空输入近乎恒真，
    //    判别力低 —— 它是**文档**不是闸（2026-10-02 审核次要③指出）。
    //    真正的守卫是上面的具体值断言（`.`/`x/..`/`new` 等各自的期望）。
    for (const raw of ['normal-id', '.', 'x/..', 'a b', 'new', '_']) {
      expect(isSafeCronTaskId(raw)).toBe(sanitizeCronTaskId(raw) === raw);
    }
  });

  it('★ 保留名 _unsafe 被判不安全（避免撞上隔离命名空间父目录）', () => {
    expect(isSafeCronTaskId('_unsafe')).toBe(false);
    expect(safeCronTaskIdOrNull('_unsafe')).toBeNull(); // 写入侧会换新 UUID
    // 注意：sanitize 对它是恒等变换，故上面那条一致性等式对它**刻意不成立**。
    expect(sanitizeCronTaskId('_unsafe')).toBe('_unsafe');
  });
});

describe('safeCronTaskIdOrNull（写入侧策略：安全保留 / 不安全换新）', () => {
  it('安全 id 原样返回', () => {
    expect(safeCronTaskIdOrNull('731c3ac5-7618-497d-a562-b16e94cf0321')).toBe('731c3ac5-7618-497d-a562-b16e94cf0321');
    expect(safeCronTaskIdOrNull('normal_id-1')).toBe('normal_id-1');
    expect(safeCronTaskIdOrNull('new')).toBe('new');
  });

  it('★ 空 / 不安全 id 返回 null（调用方据此生成 UUID，而非 sanitize 撞名）', () => {
    expect(safeCronTaskIdOrNull('')).toBeNull();
    expect(safeCronTaskIdOrNull(undefined)).toBeNull();
    expect(safeCronTaskIdOrNull(null)).toBeNull();
    for (const raw of ['.', 'x/..', 'a/b', '../outside', 'a b']) {
      expect(safeCronTaskIdOrNull(raw)).toBeNull();
    }
  });

  it('★ 关键区分：`.` 与 `_` 不再归一到同一值（sanitize 会，本策略不会）', () => {
    // 若用 sanitize 落库，二者都得 '_' → upsert 按 id findIndex 会覆盖另一个任务。
    expect(sanitizeCronTaskId('.')).toBe(sanitizeCronTaskId('_'));
    expect(safeCronTaskIdOrNull('.')).toBeNull();
    expect(safeCronTaskIdOrNull('_')).toBe('_');
  });
});
