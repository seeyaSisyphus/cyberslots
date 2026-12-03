/**
 * PageLedger 单测（P0-2，spec §5.3）。
 *
 * 契约 203「能红」：每个用例注释都写明**变异点**（把实现改坏哪里）与**预期红**
 * 的断言；不含任何墙钟/超时断言（纯同步数据结构）。
 */

import { describe, expect, it } from "vitest";

import { PageLedger, newPageLedger, pageIdSeq } from "./pageIdentity";

const page = (tag: string): object => ({ tag });

describe("pageId 生成（I4）", () => {
  it("pageid.monotonic：进程内单调、关页后不复用（变异点：release/reset 里重置 seq → 本用例红）", () => {
    const ledger = newPageLedger("a1b2");
    const a = ledger.bind(page("A"), { origin: "browser", ownsPage: true, owner: "s1" });
    const b = ledger.bind(page("B"), { origin: "browser", ownsPage: true, owner: "s1" });
    expect(pageIdSeq(b.id)).toBe(pageIdSeq(a.id) + 1);

    ledger.release(page("A"));
    const c = ledger.bind(page("C"), { origin: "browser", ownsPage: true, owner: "s1" });
    expect(c.id).not.toBe(a.id);
    expect(pageIdSeq(c.id)).toBe(pageIdSeq(b.id) + 1);
  });

  it("pageid.boot-prefix：不同进程代（不同 boot）生成的 id 不相等（变异点：去掉 boot 前缀 → 本用例红）", () => {
    const l1 = newPageLedger("aaaa");
    const l2 = newPageLedger("bbbb");
    const r1 = l1.bind(page("A"), { origin: "browser", ownsPage: false });
    const r2 = l2.bind(page("A"), { origin: "browser", ownsPage: false });
    expect(r1.id).toBe("paaaa-1");
    expect(r2.id).toBe("pbbbb-1");
    expect(r1.id).not.toBe(r2.id);
  });

  it("pageIdSeq 按数值后缀排序，不被字符串序带偏（变异点：改回 localeCompare → 10 排在 2 前）", () => {
    const ids = ["pab-10", "pab-2", "pab-1"];
    expect(ids.sort((a, b) => pageIdSeq(a) - pageIdSeq(b))).toEqual([
      "pab-1",
      "pab-2",
      "pab-10",
    ]);
  });
});

describe("bind / claim / owner（I3/I6/I7）", () => {
  it("bind 幂等且绝不改 owner（变异点：重复 bind 用新 meta 覆写 owner → 本用例红）", () => {
    const ledger = newPageLedger("a1b2");
    const p = page("A");
    const first = ledger.bind(p, { origin: "browser", ownsPage: false, owner: "s1" });
    const again = ledger.bind(p, { origin: "app", ownsPage: true, owner: "s2" });
    expect(again).toBe(first);
    expect(again.owner).toBe("s1");
    expect(again.origin).toBe("browser");
    expect(ledger.idOf(p)).toBe(first.id);
    expect(ledger.recordOf(p)).toBe(first);
    expect(ledger.ownerOf(p)).toBe("s1");
  });

  it("claim 原子语义：未归属/本会话成功，其他会话与 stale 失败（变异点：去掉 owner 判断 → 跨会话用例红）", () => {
    const ledger = newPageLedger("a1b2");
    const p = page("A");
    const rec = ledger.bind(p, { origin: "browser", ownsPage: false });
    expect(ledger.claim(rec.id, "s1")).toBe(true);
    expect(ledger.claim(rec.id, "s1")).toBe(true);
    expect(ledger.claim(rec.id, "s2")).toBe(false);
    expect(ledger.ownerOf(p)).toBe("s1");
    expect(ledger.claim("p-no-such", "s1")).toBe(false);

    ledger.markStale(rec.id, "页面已关闭");
    expect(ledger.claim(rec.id, "s1")).toBe(false); // stale 不可再认领
  });

  it("pageid.release-reclaim：release 摘除活记录，旧 id 不命中（变异点：release 保留 byId → get(old) 有值 → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const p = page("A");
    const rec = ledger.bind(p, { origin: "browser", ownsPage: false });
    ledger.claim(rec.id, "s1");
    ledger.release(p);
    expect(ledger.recordOf(p)).toBeUndefined();
    expect(ledger.idOf(p)).toBeUndefined();
    expect(ledger.get(rec.id)).toBeUndefined();
    // 重新绑定 = 新 id（不是复用旧 id）
    const again = ledger.bind(p, { origin: "browser", ownsPage: false });
    expect(again.id).not.toBe(rec.id);
  });
});

describe("stale 记录（I7）", () => {
  it("pageid.stale：失效页退出 live 集合但保留归属文案（变异点：markStale 不删 byPage → liveRecords 仍含它 → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const p = page("A");
    const rec = ledger.bind(p, { origin: "browser", ownsPage: true, owner: "s1" });
    ledger.markStale(rec.id, "页面已关闭");
    expect(ledger.liveRecords()).toHaveLength(0);
    expect(ledger.recordOf(p)).toBeUndefined();
    expect(ledger.idOf(p)).toBeUndefined();
    expect(ledger.get(rec.id)?.owner).toBe("s1"); // 归属保留 → 他人拿旧 id 走同一「不可用」文案
    expect(ledger.staleReason(rec.id)).toBe("页面已关闭");
    expect(ledger.staleReason("p-no-such")).toBeUndefined();
  });

  it("stale 记录有界（cap 256，变异点：去掉 while 淘汰 → 最旧仍可查 → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) {
      const rec = ledger.bind(page(`P${i}`), { origin: "browser", ownsPage: true, owner: "s1" });
      ids.push(rec.id);
      ledger.markStale(rec.id, "关闭");
    }
    expect(ledger.staleReason(ids[0]!)).toBeUndefined();
    expect(ledger.staleReason(ids[299]!)).toBe("关闭");
  });
});

describe("builtin 稳定身份（B8）", () => {
  it("pageid.builtin-rebind：同一 (epoch,tabId) 的新 Page 复用 pageId（变异点：按 Page 对象分配 id → 两个 id → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const first = page("tab-1-p1");
    const rec = ledger.bind(first, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 7, tabId: "tab-1" },
    });
    ledger.release(first); // 跨进程导航：旧 Page 销毁，但 tab 还在（id 休眠）
    const second = page("tab-1-p2");
    const reborn = ledger.bind(second, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 7, tabId: "tab-1" },
    });
    expect(reborn.id).toBe(rec.id);
    expect(ledger.idOf(second)).toBe(rec.id);
    expect(ledger.staleReason(rec.id)).toBeUndefined();

    // 不同 epoch（组重建）→ 新 id
    const other = ledger.bind(page("tab-1-p3"), {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 8, tabId: "tab-1" },
    });
    expect(other.id).not.toBe(rec.id);
  });

  it("rebind 显式别名迁移记录（变异点：只改 page 字段不重挂 byPage → idOf(new) undefined → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const oldPage = page("old");
    const newPage = page("new");
    const rec = ledger.bind(oldPage, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    expect(ledger.rebind(oldPage, newPage)).toBe(rec);
    expect(ledger.idOf(newPage)).toBe(rec.id);
    expect(ledger.idOf(oldPage)).toBeUndefined();
  });

  it("pageid.builtin-dormant：release 后旧 pageId 可反查身份键，且不转让给其他会话", () => {
    const ledger = newPageLedger("a1b2");
    const first = page("p1");
    const rec = ledger.bind(first, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    ledger.release(first);
    expect(ledger.get(rec.id)).toBeUndefined(); // 休眠：对外「不可用」
    expect(ledger.builtinKeyOf(rec.id)).toEqual({ epoch: 1, tabId: "t" });
    expect(ledger.ownerOfId(rec.id)).toBe("s1");
    // 他人拿同一 builtin 键 bind：休眠 id 归属他人，绝不转让（变异点：无 owner 校验 → id 复用 → 红）
    const other = ledger.bind(page("p2"), {
      origin: "builtin",
      ownsPage: true,
      owner: "s2",
      builtin: { epoch: 1, tabId: "t" },
    });
    expect(other.id).not.toBe(rec.id);
  });

  it("clearDormantBuiltin：断连/换代丢弃休眠 id，同键不会复活旧 id（变异点：不清 dormant → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const first = page("p1");
    const rec = ledger.bind(first, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    ledger.release(first);
    expect(ledger.builtinKeyOf(rec.id)).toBeDefined();
    ledger.clearDormantBuiltin("s2"); // 他人会话的休眠 id 不受影响
    expect(ledger.builtinKeyOf(rec.id)).toBeDefined();
    ledger.clearDormantBuiltin("s1");
    expect(ledger.builtinKeyOf(rec.id)).toBeUndefined();
    const reborn = ledger.bind(page("p2"), {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    expect(reborn.id).not.toBe(rec.id);
  });

  it("dormant 记录有界（cap 256，变异点：release 不淘汰 → 300 条仍全部残留）", () => {
    const ledger = newPageLedger("a1b2");
    let oldestId = "";
    for (let index = 0; index < 300; index++) {
      const rec = ledger.bind(page(`P${index}`), {
        origin: "builtin",
        ownsPage: false,
        owner: "s1",
        builtin: { epoch: 1, tabId: `t${index}` },
      });
      if (index === 0) oldestId = rec.id;
      ledger.release(ledger.get(rec.id)!.page);
    }
    expect(ledger.dormantRecords()).toHaveLength(256);
    expect(ledger.builtinKeyOf(oldestId)).toBeUndefined();
  });

  it("dormant 也可最终退休：tab 消失后清身份键且同键分配新 id（变异点：markStale 只认 byId → dormant 残留并复活旧 id）", () => {
    const ledger = newPageLedger("a1b2");
    const first = page("p1");
    const rec = ledger.bind(first, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    ledger.release(first);
    expect(ledger.get(rec.id)).toBeUndefined();
    expect(ledger.builtinKeyOf(rec.id)).toBeDefined();

    ledger.markStale(rec.id, "标签页已关闭");
    expect(ledger.staleReason(rec.id)).toBe("标签页已关闭");
    expect(ledger.builtinKeyOf(rec.id)).toBeUndefined();
    expect(ledger.ownerOfId(rec.id)).toBeUndefined();

    const reborn = ledger.bind(page("p2"), {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    expect(reborn.id).not.toBe(rec.id);
  });

  it("markStale 一并删除 builtin 键：tab 消失后同键不再复用旧 id（变异点：不删 byBuiltin → 复活 stale id → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const first = page("p1");
    const rec = ledger.bind(first, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    ledger.markStale(rec.id, "标签页已关闭");
    const reborn = ledger.bind(page("p2"), {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "t" },
    });
    expect(reborn.id).not.toBe(rec.id);
  });

  it("clearDormantBuiltin 传 reason/onlyOwned 时为休眠 agent id 保留 staleReason+staleOwner，且不误伤 user 休眠 id", () => {
    const ledger = newPageLedger("a1b2");
    const agentP = page("ag");
    const userP = page("usr");
    const agentRec = ledger.bind(agentP, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "tab-agent" },
    });
    const userRec = ledger.bind(userP, {
      origin: "builtin",
      ownsPage: false,
      owner: "s1",
      builtin: { epoch: 1, tabId: "tab-user" },
    });
    ledger.release(agentP);
    ledger.release(userP);

    ledger.clearDormantBuiltin("s1", "回合结束，agent 标签页已回收", { onlyOwned: true });
    expect(ledger.builtinKeyOf(agentRec.id)).toBeUndefined();
    expect(ledger.staleReason(agentRec.id)).toBe("回合结束，agent 标签页已回收");
    expect(ledger.staleOwner(agentRec.id)).toBe("s1");
    expect(ledger.builtinKeyOf(userRec.id)).toEqual({ epoch: 1, tabId: "tab-user" });
    expect(ledger.staleReason(userRec.id)).toBeUndefined();
  });
});

describe("批量失效（I9/C7）", () => {
  it("clearWhere 按谓词失效：app 记录不受主连接清场影响（变异点：忽略谓词全清 → app 也 stale → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const browser = ledger.bind(page("B"), { origin: "browser", ownsPage: true, owner: "s1" });
    const app = ledger.bind(page("A"), { origin: "app", ownsPage: false, owner: "s2" });
    ledger.clearWhere((r) => r.origin !== "app", "连接已断开");
    expect(ledger.staleReason(browser.id)).toBe("连接已断开");
    expect(ledger.staleReason(app.id)).toBeUndefined();
    expect(ledger.liveRecords().map((r) => r.id)).toEqual([app.id]);
  });

  it("sweepClosed 清掉已关未发事件的页（变异点：不 sweep → staleReason undefined → 红）", () => {
    const ledger = newPageLedger("a1b2");
    const closed = page("closed");
    const live = page("live");
    const closedRec = ledger.bind(closed, { origin: "browser", ownsPage: false });
    const liveRec = ledger.bind(live, { origin: "browser", ownsPage: false });
    ledger.sweepClosed((p) => p === closed);
    expect(ledger.staleReason(closedRec.id)).toBe("页面已关闭");
    expect(ledger.staleReason(liveRec.id)).toBeUndefined();
  });
});

describe("测试复位", () => {
  it("resetForTest 清空记录并重置 seq（生产 stop 不得调用；变异点：不重置 seq → 本用例红）", () => {
    const ledger = newPageLedger("a1b2");
    ledger.bind(page("A"), { origin: "browser", ownsPage: true, owner: "s1" });
    ledger.resetForTest();
    expect(ledger.liveRecords()).toHaveLength(0);
    const again = ledger.bind(page("B"), { origin: "browser", ownsPage: true, owner: "s1" });
    expect(again.id).toBe("pa1b2-1");
  });

  it("PageLedger 可显式构造（boot 注入）", () => {
    const ledger = new PageLedger("ffff");
    expect(ledger.bind(page("A"), { origin: "browser", ownsPage: false }).id).toBe("pffff-1");
  });
});
