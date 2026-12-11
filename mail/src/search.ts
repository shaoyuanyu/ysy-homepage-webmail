import type { Db } from "./db.js";

export interface SearchHit {
  messageId: string;
  subject: string;
  fromAddr: string;
  fromName: string;
  date: string | null;
  snippet: string;
  accounts: string[];
}

interface MessageRow {
  message_id: string;
  subject: string | null;
  from_addr: string | null;
  from_name: string | null;
  date: string | null;
  snippet: string;
  accounts: string | null;
}

/**
 * 模糊搜索：3 个字符以上走 trigram FTS（子串命中）；
 * 1~2 个字符的查询在 trigram 索引下静默返回空，走 LIKE 兜底（6.1 实测结论）。
 *
 * **顺序 = 与列表同一口径（`date DESC, message_id DESC`）**（2026-11-11）：用户报
 * 「邮箱页面里的邮件在搜索时似乎不是按日期排序的」——旧实现直接回 `messages_fts` 的
 * 扫描顺序（= 入库顺序），搜索视图因此既不是日期倒序、也不稳定。搜索是「在邮件里找」，
 * 用户对结果的期待与列表一致：最近的信在最上面。
 *
 * ⚠ **排序必须与 LIMIT 在同一条 SQL 里**（在 `messages` 上排完再截断）：拆成「先取
 *   limit 条、再按日期排」只能得到「任意 limit 封里最靠前的几封」——更老的信进榜、
 *   最近的信反而被挡在外面（`limit` 是搜索上限，见 MAIL-AGENT.md 4.19）。
 */
export function searchMessages(db: Db, query: string, limit = 50): SearchHit[] {
  const q = query.trim();
  if (q.length === 0) return [];

  // 列表 / 计数 / 全选执行共用同一排序列（`webmail/src/api.ts` 的 `listWhere` 路径）
  const select = `SELECT m.message_id, m.subject, m.from_addr, m.from_name, m.date, m.snippet,
            (SELECT GROUP_CONCAT(DISTINCT c.account_id) FROM copies c WHERE c.message_id = m.message_id) AS accounts
     FROM messages_fts
     JOIN messages m ON m.message_id = messages_fts.message_id`;
  const order = "ORDER BY m.date DESC, m.message_id DESC LIMIT ?";

  const rows = (
    q.length >= 3
      ? db.prepare(`${select} WHERE messages_fts MATCH ? ${order}`).all(quoteFts(q), limit)
      : db
          .prepare(
            `${select}
             WHERE messages_fts.subject LIKE ?
                OR messages_fts.from_text LIKE ?
                OR messages_fts.to_text LIKE ?
                OR messages_fts.body LIKE ?
             ${order}`
          )
          .all(like(q), like(q), like(q), like(q), limit)
  ) as MessageRow[];

  return rows.map((r) => ({
    messageId: r.message_id,
    subject: r.subject ?? "",
    fromAddr: r.from_addr ?? "",
    fromName: r.from_name ?? "",
    date: r.date,
    snippet: r.snippet,
    accounts: r.accounts ? r.accounts.split(",") : [],
  }));
}

/** 双引号包成短语查询，内部引号双写转义（trigram 下短语即连续子串） */
function quoteFts(q: string): string {
  return `"${q.replace(/"/g, '""')}"`;
}

function like(q: string): string {
  return `%${q}%`;
}
