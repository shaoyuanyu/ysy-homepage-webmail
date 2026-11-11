import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import type { NewMeta } from "../src/imap.js";
import { ingestMessage } from "../src/message.js";
import { searchMessages } from "../src/search.js";
import { fixturesDir, workRoot } from "./dovecot.js";

let db: Db;
const dataDir = join(workRoot, "db-search");

function metaOf(uid: number, subject: string, messageId?: string): NewMeta {
  return {
    uid,
    flags: [],
    internalDate: new Date("2026-09-25T10:00:00+08:00"),
    size: 100,
    envelope: {
      date: new Date("2026-09-25T10:00:00+08:00"),
      subject,
      from: [{ name: "", address: "hr@example.com" }],
      messageId,
    },
  };
}

beforeAll(async () => {
  rmSync(dataDir, { recursive: true, force: true });
  db = openDb(":memory:");
  const seeds = [
    { uid: 1, file: "01.eml", subject: "面试通知安排", mid: "<m1@test.local>" },
    { uid: 2, file: "02.eml", subject: "Team meeting", mid: "<m2@test.local>" },
    { uid: 3, file: "03.eml", subject: "Weekly Digest", mid: undefined },
  ];
  for (const s of seeds) {
    await ingestMessage(db, dataDir, {
      accountId: "a",
      folder: "INBOX",
      meta: metaOf(s.uid, s.subject, s.mid),
      source: readFileSync(join(fixturesDir, s.file)),
    });
  }
  // 同一封邮件在账号 b 的副本：messages 不加行，copies 加一行
  await ingestMessage(db, dataDir, {
    accountId: "b",
    folder: "INBOX",
    meta: metaOf(7, "面试通知安排", "<m1@test.local>"),
    source: readFileSync(join(fixturesDir, "01.eml")),
  });
});

afterAll(() => {
  db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("trigram 模糊搜索", () => {
  it("3 字符以上子串命中", () => {
    const hits = searchMessages(db, "试的通知");
    expect(hits).toHaveLength(1);
    expect(hits[0].subject).toContain("面试通知");
  });

  it("1~2 字符走 LIKE 兜底", () => {
    expect(searchMessages(db, "面")).toHaveLength(1);
    expect(searchMessages(db, "面试")).toHaveLength(1);
  });

  it("英文词片段命中", () => {
    expect(searchMessages(db, "sync")).toHaveLength(1);
  });

  it("HTML 正文转文本后可搜", () => {
    expect(searchMessages(db, "学术动态")).toHaveLength(1);
  });

  it("无结果返回空数组", () => {
    expect(searchMessages(db, "不存在的词")).toHaveLength(0);
  });

  it("多副本聚合账号列表且消息只存一份", () => {
    expect(db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toMatchObject({ n: 3 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM copies").get()).toMatchObject({ n: 4 });
    const hits = searchMessages(db, "面试");
    expect(hits).toHaveLength(1);
    expect(hits[0].accounts.slice().sort()).toEqual(["a", "b"]);
  });
});

describe("搜索结果顺序（2026-11-11）", () => {
  it("按日期倒序、limit 取最近的 N 封（不是 FTS 的扫描序）", async () => {
    const db = openDb(":memory:");
    const datedMeta = (uid: number, iso: string, subject: string): NewMeta => ({
      uid,
      flags: [],
      internalDate: new Date(iso),
      size: 100,
      envelope: {
        date: new Date(iso),
        subject,
        from: [{ name: "", address: "hr@example.com" }],
        messageId: `<order${uid}@test.local>`,
      },
    });
    // 入库顺序刻意与日期顺序不同（FTS 的行序 = 入库序）：旧实现把它原样当作结果顺序，
    // 于是「搜索时不是按日期排序」（用户 2026-11-11 报障）。
    const seeds = [
      { uid: 1, iso: "2026-09-20T10:00:00+08:00", subject: "排序测试 早" },
      { uid: 2, iso: "2026-09-22T10:00:00+08:00", subject: "排序测试 晚" },
      { uid: 3, iso: "2026-09-21T10:00:00+08:00", subject: "排序测试 中" },
    ];
    for (const s of seeds) {
      await ingestMessage(db, dataDir, {
        accountId: "a",
        folder: "INBOX",
        meta: datedMeta(s.uid, s.iso, s.subject),
      });
    }

    const newestFirst = ["排序测试 晚", "排序测试 中", "排序测试 早"];
    // trigram 路径（≥3 字符）与列表同口径：date DESC, message_id DESC
    expect(searchMessages(db, "排序测试").map((h) => h.subject)).toEqual(newestFirst);
    // LIKE 兜底路径（1~2 字符）同一排序
    expect(searchMessages(db, "排序").map((h) => h.subject)).toEqual(newestFirst);
    // ⚠ limit 必须与 ORDER BY 在同一条 SQL 里：取「最近的一封」，而不是「入库第一封」再排
    expect(searchMessages(db, "排序测试", 1).map((h) => h.subject)).toEqual(["排序测试 晚"]);
    db.close();
  });
});
