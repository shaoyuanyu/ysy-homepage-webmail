import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import sanitizeHtml from "sanitize-html";
import type { Db } from "../../mail/src/db.js";
import { connectAccount } from "../../mail/src/imap.js";
import { headerValue, INTERNAL_KEY_HEADER, internalKeyMatches } from "../../mail/src/internal-key.js";
import { backfillProgress, hasPendingBackfill, syncAccount, type SyncOptions } from "../../mail/src/fetcher.js";
import { searchMessages } from "../../mail/src/search.js";
import { normalizeMessageId, pruneOrphanMessages, removeEmlFiles } from "../../mail/src/message.js";
import { threadMessageIds, threadRootKeys } from "../../mail/src/thread.js";
import type { AccountCredential } from "../../mail/src/types.js";
import type { CopyRef, FlagChange, SendInput, WebmailAccount } from "./types.js";
import {
  ContactError,
  contactNameMap,
  createContact,
  deleteContact,
  findContactByEmail,
  listContacts,
  listKnownSendersExcluding,
  suggestContacts,
  updateContact,
} from "./contacts.js";
import { AccountError, addAccount, deleteAccount, previewFolders, setRemoteImageDomains, updateAccount, type AddAccountInput, type UpdateAccountInput } from "./accounts.js";
import { resolveAttachmentHeaders } from "./attachment.js";
import { fetchDeferredAttachment } from "./source.js";
import type { AttachmentEntry } from "../../mail/src/mime.js";
import { fetchTruncatedSource, readSource } from "./source.js";
import { listAccountFolders, suggestSyncFolders } from "./folders.js";
import { deleteServerDraftCopy, readDraftServerRef } from "./draft-mirror.js";
import { readDraft, refreshDraftBox } from "./draft-store.js";
import { createDraft, deleteDraft, findDrafts, listDrafts, updateDraft, type DraftInput } from "./drafts.js";
import { withAccountLock } from "./locks.js";
import { acquireConnection, releaseConnection } from "./pool.js";
import { renderMailHtml } from "./render.js";
import { sendMessage } from "./send.js";
import { applyFlagChange, copyUid, deleteUid, isSentFolderName, JUNK_FOLDER_NAMES, moveUid, openReadWrite, purgeUid, resolveMoveTarget, SENT_FOLDER_NAMES, setFlags, setFlagsBatch, setSeenBatch, specialMoveTargetLabel } from "./write.js";

/** 前端代理前缀：cid 内联附件重写到这个前缀下（webmaild 自身只绑回环） */
const PUBLIC_PREFIX = process.env.WEBMAIL_PUBLIC_PREFIX ?? "/api/mail";
/** POST body 上限：附件 base64 会膨胀约 1/3，放宽到 40MB */
const MAX_BODY_BYTES = 40 * 1024 * 1024;

/**
 * 一次「全选全部匹配」删除的**封数**上限（2026-10-11 用户定稿：一次不超过 20 封）。
 *
 * 为什么要服务端也判：前端把删除按钮变灰只是**提示**，不是边界——按钮态、键盘、直接打接口
 * 都是绕过它的路。两个仓各持一份常量（前端 `MAX_BATCH_DELETE`，不跨包 import），改时必须同步。
 * 上限只作用于 `scope` 路径：既有按 `copies` 删的路保持原样（不改既有行为）。
 */
const MAX_SCOPE_DELETE_MESSAGES = 20;

export interface SyncState {
  lastSync: string | null;
  lastError: string | null;
  /** 上次**收件箱里真的新收到**邮件的时刻（判据见 doRunSync）；安静期保持不变 */
  lastNewMail: string | null;
}

/**
 * 「用户自己搬动过的邮件」名单（表 `moved_by_user`，见 mail/src/db.ts）。
 *
 * MOVE 之后**目标文件夹给这封信分配的是新 UID**（RFC 6851）：同步器在增量里见到它时，
 * 与「刚到的新信」长得一模一样。要把它从「收到新邮件」提醒里排除，只能由搬动的一方
 * 自己记下来——写入点只有两处，都在账号锁内、搬动成功之后立刻写：
 * - `applyCopiesOp` 的移动分支（「标为垃圾」、垃圾视图里的「移出垃圾」）；
 * - `undoJunkMove`（撤销「标为垃圾」）。
 *
 * 读的一侧只有 `doRunSync` 判定 `lastNewMail`。需要覆盖的窗口只有「搬动 → 目标文件夹
 * 被下一轮同步扫过」这几秒（前端每次搬动后都会主动催一次该账号的同步）；行本身留到
 * TTL 到期——`noteUserMove` 顺手清掉过期的，搬去了不参与同步的文件夹时不会有同步轮
 * 来消费它。
 */
const USER_MOVE_TTL_MS = 60 * 60_000;

const movedCutoff = (): string => new Date(Date.now() - USER_MOVE_TTL_MS).toISOString();

function noteUserMove(db: Db, messageId: string): void {
  db.prepare("DELETE FROM moved_by_user WHERE moved_at < ?").run(movedCutoff());
  db.prepare("INSERT OR REPLACE INTO moved_by_user (message_id, moved_at) VALUES (?, ?)").run(
    messageId,
    new Date().toISOString()
  );
}

function isUserMove(db: Db, messageId: string): boolean {
  const row = db
    .prepare("SELECT moved_at FROM moved_by_user WHERE message_id = ?")
    .get(messageId) as { moved_at: string } | undefined;
  return row !== undefined && row.moved_at >= movedCutoff();
}

export interface WebmailContext {
  db: Db;
  dataDir: string;
  accounts: Map<string, WebmailAccount>;
  credentials: Map<string, AccountCredential>;
  remoteImageDomains: string[];
  syncStates: Map<string, SyncState>;
}

interface CopyRow {
  account_id: string;
  folder: string;
  uid: number;
  flags: string;
  /** 文件夹的 RFC 6154 特殊用途（同步时写入数据库，见 mail/src/fetcher.ts 的 saveFolder）；
   *  服务端没给标志位又认不出名字时为空串。前端据此判定「是否我发出的」。 */
  special_use: string;
}

interface MessageRow {
  message_id: string;
  date: string | null;
  from_addr: string | null;
  from_name: string | null;
  to_json: string;
  cc_json: string;
  subject: string | null;
  snippet: string;
  size: number;
  truncated: number;
  eml_path: string;
  refs_json: string | null;
  has_attach: number;
  /** 精简原文的附件清单（NULL = 原文完整；见 mail/src/mime.ts） */
  attachments_json: string | null;
}

// 红线 10（同一账号的 IMAP 操作串行）的锁在 locks.ts——新增草稿镜像模块后，
// api 与 draft-mirror 都要用它，放这里会形成循环 import

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error("请求体超过 40MB 上限");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

function copiesOf(ctx: WebmailContext, messageId: string): CopyRow[] {
  return ctx.db
    .prepare(
      `SELECT c.account_id, c.folder, c.uid, c.flags,
              COALESCE(f.special_use, '') AS special_use
       FROM copies c
       LEFT JOIN folders f ON f.account_id = c.account_id AND f.path = c.folder
       WHERE c.message_id = ?`
    )
    .all(messageId) as CopyRow[];
}

function messageOf(ctx: WebmailContext, messageId: string): MessageRow | undefined {
  return ctx.db
    .prepare("SELECT * FROM messages WHERE message_id = ?")
    .get(messageId) as MessageRow | undefined;
}

function listItem(
  ctx: WebmailContext,
  row: MessageRow,
  names?: Map<string, string>,
  /** 本次查询显式给出的文件夹范围（「垃圾」tab 传它探测到的垃圾文件夹；其余视图不传），见 readCopiesOf */
  readFolders?: FolderParam[] | null,
  /** 详情页：没有视图上下文，按「收件箱优先、否则垃圾」兜底（见 readCopiesOf ③） */
  readFallbackJunk = false,
) {
  const copies = copiesOf(ctx, row.message_id);
  /**
   * `seen` = 「承载这份已读状态的副本」**全都有** `\Seen`（判据见 `readCopiesOf`，
   * 那一段同时解释了为什么不是"任一副本"、也不是"每份副本各显示各的"）。
   *
   * 于是「行显示为未读」与「能被 `filter=unseen` 筛出来」始终是**同一个判据**
   * （`unseenClause` 是它的 SQL 版），不会出现「加粗却筛不出来」的行——这是第六轮与
   * 第九轮两次都踩到的同一个坑。
   *
   * ⚠ 配套：写回（`applyFlags` / `applyFlagsBatch` / `markAllRead`）必须用**同一个**
   *   `readCopiesOf` 选目标，否则会出现「改了但界面不变」（或反过来）。
   */
  const readCopies = readCopiesOf(copies, readFolders, readFallbackJunk);
  const seen = readCopies.every((c) => c.flags.split(" ").includes("\\Seen"));
  const flagged = copies.some((c) => c.flags.split(" ").includes("\\Flagged"));
  return {
    messageId: row.message_id,
    date: row.date,
    subject: row.subject ?? "",
    fromAddr: row.from_addr ?? "",
    // 通讯录里存过该发件人时，优先显示通讯录里的名字
    fromName: names?.get((row.from_addr ?? "").toLowerCase()) ?? row.from_name ?? "",
    // 收件人列表：列表行对发件邮件显示「发给 X」（4.9），详情页的 To 行也用它
    to: JSON.parse(row.to_json) as { name?: string; address?: string }[],
    snippet: row.snippet,
    size: row.size,
    truncated: row.truncated === 1,
    seen,
    /**
     * 有没有「可承载已读状态」的副本（见 `readCopiesOf`）——前端据此决定要不要渲染
     * 「标为已读/未读」。收件 / 全部 / 搜索 = 收件箱副本；「垃圾」= 收件箱副本或垃圾副本；
     * 发件 / 归档 / 自定义文件夹 = 没有（那些位置本来就没有已读语义）。
     */
    hasReadState: readCopies.length > 0,
    flagged,
    hasAttach: row.has_attach === 1,
    /**
     * 会话键（列表聚合用）。这里先填自己——真实值由列表查询用 `threadRootKeys`
     * 批量覆盖（那里才有「一批邮件」的上下文，详情页不需要它）。
     */
    threadKey: row.message_id,
    copies: copies.map((c) => ({
      accountId: c.account_id,
      folder: c.folder,
      uid: c.uid,
      specialUse: c.special_use,
    })),
    accounts: [...new Set(copies.map((c) => c.account_id))],
  };
}

/** 标记匹配统一用「两侧补空格后整词匹配」，避免 `\Seen` 被子串误伤（与 listItem 的 split 口径一致） */
const HAS_SEEN_SQL = "instr(' ' || c.flags || ' ', ' \\Seen ') > 0";
const HAS_FLAGGED_SQL = "instr(' ' || c.flags || ' ', ' \\Flagged ') > 0";
/**
 * 「有任一副本被标记为草稿」= 这封不是邮件，是草稿（2026-10-10，阶段 0）。
 *
 * 起因：服务器草稿文件夹里的信被同步当成普通邮件索引进来，于是**「全部」列表里混着一堆
 * 草稿**——实测用户 QQ 账号有 141 封存活草稿（最早 2014-08-31），它们在站内既不是"待写"
 * 也不是"已收发"，纯属污染。草稿从此归**草稿箱**（`/drafts`，服务商草稿文件夹为唯一事实源，
 * 见 draft-store.ts），邮件侧一律不看带 `\Draft` 标记的副本。
 *
 * ⚠ 判据用**标记**而不是文件夹名：文件夹名各服务商不同（草稿/`Drafts`/`[Gmail]/Drafts`），
 *   而 `\Draft` 是 RFC 3501 的系统标记；我们 APPEND 草稿时也带它（draft-mirror.ts）。
 *   这样即使有人把 `\Drafts` 勾进同步白名单，草稿也进不了邮件列表。
 */
const NOT_DRAFT_SQL =
  "NOT EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND instr(' ' || c.flags || ' ', ' \\Draft ') > 0)";

/**
 * 缺省读取范围 = **只认收件箱**。给 `unseenClause` / `unseenCopiesClause` 不传 `folders`
 * 时就是它：收件 / 全部 / 搜索 / 发件 /「全部标为已读」都走这条。
 *
 * 「未读」在**全站只有一个数字**：账号角标（`/accounts` 的 `unread`）、大标题角标、底部
 * 状态栏、「全部标为已读」，全部只数收件箱未读。这是用户 2026-10-10 第六轮报障后定稿的
 * 口径（角标写 2、点开「未读」却列出 7 封——多出来的 5 封是垃圾箱里的未读信），
 * 第九轮「垃圾也要有已读/未读」**不动这个数字**。
 */
const DEFAULT_READ_SCOPE: FolderParam[] = [{ account: "", path: "INBOX" }];

/**
 * 「未读」的 SQL 判据（**返回片段 + 占位符参数**，调用方必须**按返回的顺序**绑参）：
 * 存在一份「承载已读状态的副本」（判据见 `readCopiesOf`）且它没有 `\Seen`。
 *
 * - 不给 `folders`（收件 / 全部 / 搜索）→ 退化成**收件箱未读**（`DEFAULT_READ_SCOPE`）；
 * - 给了 `folders`（「垃圾」tab 传它探测到的垃圾文件夹）→ **收件箱优先、否则该范围内的
 *   副本**：与行的加粗同判据，于是「垃圾」tab 里筛出来的正是那些显示为未读的行。
 *
 * ⚠ 第二分支里的「这封信没有收件箱副本」必须**同样带账号范围**：角标是逐账号数的，
 *   不做限定就会漏出「A 账号收件箱未读、这封另有 B 账号副本」这种消息（实测 0 条，
 *   但判定要写成账号内命中）。
 * ⚠ 本函数（SQL 路径）与 `matchFilter` 里的 JS 版、`readCopiesOf` 的优先级必须**逐条同口径**。
 */
function unseenClause(
  accountIds: string[],
  folders: FolderParam[] = DEFAULT_READ_SCOPE,
): { sql: string; params: unknown[] } {
  const account = accountIds.length
    ? ` AND c.account_id IN (${accountIds.map(() => "?").join(", ")})`
    : "";
  // 只认收件箱时不必绕「优先 / 否则」那一圈：直接就是今天的写法（占位符也与旧实现一致）
  if (folders.length === 1 && !folders[0].account && isInboxFolder(folders[0].path)) {
    return {
      sql: `EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id${account} AND upper(trim(c.folder)) = 'INBOX' AND NOT (${HAS_SEEN_SQL}))`,
      params: [...accountIds],
    };
  }
  const scope = folderClause(folders, "c");
  const accountCi = accountIds.length
    ? ` AND ci.account_id IN (${accountIds.map(() => "?").join(", ")})`
    : "";
  // 占位符顺序必须与下面 SQL 里出现的先后一致：c 的账号 → ci 的账号 → 范围
  return {
    sql: `EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id${account} AND NOT (${HAS_SEEN_SQL}) AND ( upper(trim(c.folder)) = 'INBOX' OR ( ${scope.sql} AND NOT EXISTS (SELECT 1 FROM copies ci WHERE ci.message_id = m.message_id${accountCi} AND upper(trim(ci.folder)) = 'INBOX') ) ))`,
    params: [...accountIds, ...accountIds, ...scope.params],
  };
}

/**
 * 同一判据的 **copies 级别**写法（`markAllRead` 直接扫 `copies` 表，没有 `messages m`
 * 可以挂）：选中的 `c` 必须是「承载已读状态的、且没有 `\Seen`」的那份副本。
 *
 * - `folders` 缺省 = 只认收件箱 → 退化成第六轮的原句（`folder = 'INBOX' AND 无 \Seen`）；
 * - 给了 `folders`（「垃圾」tab 的「全部标为已读」）→ 只动**在这范围内有副本**的邮件：
 *   其收件箱副本（收件箱优先）、或（没有收件箱副本时）其范围内的副本。
 *   ⚠ 不加「这封在范围内」这道限，垃圾 tab 里点「全部标为已读」会把整个收件箱清掉。
 *
 * ⚠ **不在这里限定账号**：账号范围由 `markAllRead` 用**消息级** EXISTS 施加，于是一封同时
 *   进了两个账号收件箱的邮件会被**一起写**（红线 8 的原始语义，`test/write.test.ts` 的
 *   「一键已读…跨账号副本一起写」锁的就是它）。列表侧的 `unseenClause` 反而刻意是
 *   **副本级**账号范围（与逐账号角标同口径）——两处不同是需求不同，不是漏改。
 */
function unseenCopiesClause(
  folders: FolderParam[] = DEFAULT_READ_SCOPE,
): { sql: string; params: unknown[] } {
  if (folders.length === 1 && !folders[0].account && isInboxFolder(folders[0].path)) {
    return {
      sql: `NOT (${HAS_SEEN_SQL}) AND upper(trim(c.folder)) = 'INBOX'`,
      params: [],
    };
  }
  const scopeC = folderClause(folders, "c");
  const scopeCf = folderClause(folders, "cf");
  return {
    sql: `NOT (${HAS_SEEN_SQL}) AND ( ( upper(trim(c.folder)) = 'INBOX' AND EXISTS (SELECT 1 FROM copies cf WHERE cf.message_id = c.message_id AND ${scopeCf.sql}) ) OR ( ${scopeC.sql} AND NOT EXISTS (SELECT 1 FROM copies ci WHERE ci.message_id = c.message_id AND upper(trim(ci.folder)) = 'INBOX') ) )`,
    params: [...scopeCf.params, ...scopeC.params],
  };
}

/**
 * 「这封是正常邮件（至少有一份非垃圾副本）」——垃圾邮件不属于「邮件」（2026-10-10 第六轮）。
 *
 * 起因（用户报障）：大标题角标与「未读」开关都写「2」，点开「未读」却列出 7 封。查证后是
 * **两套口径**：角标 = 收件箱未读（只数 INBOX 副本），而 `filter=unseen` 当时是「存在任一
 * 副本无 `\Seen`」——2026-10-08 把「垃圾邮件」放进同步白名单后，垃圾箱里的未读信也被算了
 * 进来（用户 QQ 账号 Junk 里正好 5 封未读 + 收件箱 2 封 = 7）。更糟的是这些垃圾邮件
 * **混在「全部」里、行上没有任何标记**，跟正常邮件长得一模一样，多出来的 5 封是什么完全看不出。
 *
 * 定稿（用户 2026-10-10 选「全站同一个数」方案）：
 * - **未读 = 收件箱未读**（见 `unseenClause`；第九轮「垃圾也要有已读/未读」没有动这条：
 *   垃圾箱里的未读**只**在「垃圾」tab 里被清点，不进任何未读数字）；
 * - **垃圾邮件不算「邮件」**：不进「全部」、不进搜索结果，只能在「垃圾」tab 里显式按文件夹
 *   查（那条路带 `folder` 参数，本排除**不生效**，否则垃圾 tab 会永远是空的）；
 * - 判定用**文件夹名**：`copies` 表只有路径这一个线索（special-use 要连 IMAP LIST，
 *   而列表查询不能依赖网络），故复用 write.ts 的 `JUNK_FOLDER_NAMES`——与「标为垃圾」的
 *   移动目标探测、`folders.ts` 的名字回退是**同一份名单**。
 *   ⚠ 名字不在名单里的自定义垃圾文件夹仍会漏进「全部」（「垃圾」tab 靠 special-use 标志位，
 *   不受影响）；真要根治得把探测到的路径落库，见 MAIL-AGENT.md 4.9 的说明。
 *
 * ⚠ 消息**同时**有 INBOX 与垃圾副本时仍算正常邮件（`EXISTS` 命中 INBOX 那份）——实测数据里
 * 这种组合不存在（0 条），但判定必须写成「存在非垃圾副本」而不是「不存在垃圾副本」。
 */
const JUNK_NAMES_LOWER = JUNK_FOLDER_NAMES.map((n) => n.trim().toLowerCase());

/** 副本是否在垃圾文件夹（名字口径，见上） */
function isJunkFolder(folder: string): boolean {
  return JUNK_NAMES_LOWER.includes(folder.trim().toLowerCase());
}

/**
 * 副本是否在收件箱（路径大小写不敏感）。
 * 已读/未读、`filter=unseen`、账号角标三处都以它为准（见 `readCopiesOf`）。
 */
function isInboxFolder(folder: string): boolean {
  return folder.trim().toUpperCase() === "INBOX";
}

/** 副本是否落在给定的 `(账号, 路径)` 范围内（路径大小写不敏感；账号为空 = 不限账号） */
function inFolderScope(c: CopyRow, folders: FolderParam[]): boolean {
  return folders.some(
    (f) =>
      f.path.trim().toLowerCase() === c.folder.trim().toLowerCase() &&
      (!f.account || f.account === c.account_id),
  );
}

/**
 * 「承载已读/未读状态的副本」——**已读态这一处唯一的判据**（2026-10-10 第九轮用户定稿：
 * 「如果在协议层面，垃圾邮件也有已读/未读之分，那我们还是对齐协议吧」）。
 *
 * 协议上已读是**每份副本自己**的属性（IMAP 的 `\Seen` 属于某个文件夹里的某个 UID，
 * 同一封信在收件箱与垃圾箱各有一份就可以各是一个状态）。但若照搬"每份副本各显示各的"，
 * 同一封信就会在「收件」里粗、在「垃圾」里不粗，而详情页只能改其中一份——那正是用户
 * 第七轮报过的「同一个状态存在多处、只更新一处」。故按**优先级**收敛成一封邮件一个已读态：
 *
 *  ① 有收件箱副本 → 只认收件箱副本（发件 / 归档 / 垃圾副本的 `\Seen` 不参与）；
 *  ② 否则，本次查询显式给了文件夹范围（「垃圾」tab 传它探测到的垃圾文件夹）→ 认范围内的副本；
 *  ③ 否则，详情页（`readFallbackJunk`）→ 认垃圾副本（这封信唯一可能承载已读状态的地方）；
 *  ④ 都没有（发件 / 归档 / 自定义文件夹）→ **没有已读语义**：`seen` 恒为 true、不给动作。
 *     「发件不可能有未读」是用户 2026-10-05 的定稿，第九轮没有扩大它。
 *
 * ⚠ `unseenClause`（SQL）/ `matchFilter`（搜索的 JS 路径）/ `applyFlags`（写回）必须与这里
 *   **逐条同口径**——四处任何一处漂移，就会重现「加粗却筛不出来」或「改了界面不变」。
 */
function readCopiesOf(
  copies: CopyRow[],
  folders?: FolderParam[] | null,
  readFallbackJunk = false,
): CopyRow[] {
  const inbox = copies.filter((c) => isInboxFolder(c.folder));
  if (inbox.length) return inbox;
  if (folders?.length) {
    const scoped = copies.filter((c) => inFolderScope(c, folders));
    if (scoped.length) return scoped;
  }
  return readFallbackJunk ? copies.filter((c) => isJunkFolder(c.folder)) : [];
}

/** 「至少一份非垃圾副本」；占位符与 `JUNK_NAMES_LOWER` 一一对应，绑参顺序必须与 where 拼接顺序一致 */
const NOT_JUNK_ONLY_SQL = `EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND lower(trim(c.folder)) NOT IN (${JUNK_NAMES_LOWER.map(() => "?").join(", ")}))`;

/**
 * 分页大小：缺失 / 非数字 / 非正数一律回退 50，上限 200。
 * ⚠ 必须显式拒绝非正数——SQLite 的 `LIMIT -5` 等于**无上限**，会把整表读进内存
 * （旧写法 `Math.min(Number(x) || 50, 200)` 对 `limit=-5` 原样放行，2026-10-07 修）。
 */
export function parseLimit(raw: string | null | undefined): number {
  const n = Number(raw ?? "");
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.min(Math.trunc(n), 200);
}

/**
 * 状态 / 方向筛选（4.2、4.9），两个维度互相独立、可组合：
 * - `filter`（状态）：逗号分隔多值（2026-10-04 起）——`unseen` = 存在一份**未读的、承载
 *   已读状态的副本**（判据见 `readCopiesOf` / `unseenClause`）：不给 `folder` 时就是
 *   「收件箱未读」；给了 `folder`（「垃圾」tab）时是「收件箱优先、否则该范围内的副本」，
 *   即垃圾箱里的未读**只在这个 tab 里**被清点，不进任何未读数字；
 *   `flagged` = 存在任一副本有 `\Flagged`。多值取交集（`unseen,flagged` = 未读且加星，
 *   前端「星标」视图 + 「未读」开关需要这种组合）；单值写法不变。
 * - `direction`（方向）：`received` = 存在 INBOX 副本（收到的）；`sent` = 副本**全部**在
 *   「已发送」类文件夹（我发出的）
 * - 不给 `folder` 时还排除「只躺在垃圾文件夹里」的邮件（见 `NOT_JUNK_ONLY_SQL`）；
 *   给了 `folder` 就是「垃圾」tab 那条路，不排除。
 *
 * ⚠ `sent` 的口径必须与前端 `isSentItem`（`lib/mail/kind.ts`）完全一致，
 * 否则会出现「筛出来不对」的矛盾；两边共用同一份文件夹名名单（各持一份，改动同步）。
 * ⚠ 本函数的 JS 路径（搜索）与 `listMessages` 的 SQL 路径必须**逐条同口径**：
 *   草稿 → `NOT_DRAFT_SQL` / 垃圾 → `NOT_JUNK_ONLY_SQL` / 未读 → `unseenClause`。
 */
function matchFilter(
  ctx: WebmailContext,
  messageId: string,
  filter: string | null,
  direction: string | null,
  folder?: FolderParam[] | null,
  /** 账号范围（空 = 不限）：未读判定要跟着它收窄，见 `unseenClause` */
  accountIds: string[] = [],
): boolean {
  const copies = copiesOf(ctx, messageId);
  // 草稿不是邮件（见 NOT_DRAFT_SQL）：任何视图都不出现，包括搜索结果
  if (copies.some((c) => c.flags.split(" ").includes("\\Draft"))) return false;
  // 垃圾不是邮件（见 NOT_JUNK_ONLY_SQL）：只在显式按文件夹查时（「垃圾」tab）才出现
  if (!folder?.length && !copies.some((c) => !isJunkFolder(c.folder))) return false;
  const filters = new Set((filter ?? "").split(",").filter(Boolean));
  if (!filters.size && !direction && !folder) return true;
  // 未读 = `unseenClause`（SQL）的 JS 版，判据见 readCopiesOf：账号范围内先认收件箱副本，
  // 没有收件箱副本才看本次查询的文件夹范围（「垃圾」tab 的就地筛选），两者都没有 = 不可能未读
  if (filters.has("unseen")) {
    const inScope = copies.filter((c) => !accountIds.length || accountIds.includes(c.account_id));
    const unread = readCopiesOf(inScope, folder).some((c) => !c.flags.split(" ").includes("\\Seen"));
    if (!unread) return false;
  }
  if (filters.has("flagged") && !copies.some((c) => c.flags.split(" ").includes("\\Flagged"))) return false;
  if (direction === "received" && !copies.some((c) => isInboxFolder(c.folder))) return false;
  if (direction === "sent" && !(copies.length > 0 && copies.every((c) => isSentFolderName(c.folder)))) return false;
  if (folder?.length) {
    if (
      !copies.some((c) =>
        folder.some(
          (f) =>
            f.path.trim().toLowerCase() === c.folder.trim().toLowerCase() &&
            (!f.account || f.account === c.account_id),
        ),
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * `folder` 查询参数：`<账号 id>|<文件夹路径>` 或纯文件夹路径（跨账号匹配）。
 * 路径里可能含 `|`（极少见），故只按**第一个** `|` 切分。
 *
 * 2026-10-08 起**可以给多个**（`?folder=a&folder=b`，取并集）——「垃圾」tab 要一次筛出
 * 多个账号各自的垃圾文件夹（阿里云叫「垃圾邮件」、Gmail 叫 `[Gmail]/Spam`……名字不同，
 * 靠前端逐个探测 `GET /folders` 拿到路径后一起发过来）。⚠ 不用逗号分隔：文件夹名里
 * 可以有逗号，而重复查询参数没有这个歧义。
 * ⚠ **每个参数自带账号**（不共用）：多账号下 `acc1|垃圾邮件&acc2|[Gmail]/Spam` 必须
 *   各自限定在自己的账号内，否则第二个路径会去 acc1 里找。
 */
export interface FolderParam {
  /** 空 = 不限账号（跨账号匹配同名文件夹） */
  account: string;
  path: string;
}

export function parseFolderParams(rawValues: (string | null)[]): FolderParam[] {
  const entries: FolderParam[] = [];
  for (const raw of rawValues) {
    const value = (raw ?? "").trim();
    if (!value) continue;
    const sep = value.indexOf("|");
    if (sep <= 0) entries.push({ account: "", path: value });
    else entries.push({ account: value.slice(0, sep), path: value.slice(sep + 1) });
  }
  return entries;
}

/**
 * 文件夹范围 → SQL 片段（`(账号 = ? AND 路径 = ?) OR (路径 = ?) …`，取并集），
 * 返回片段与占位符参数：**每个子句先推账号（若有）、再推路径**，与片段里的先后一致。
 * 列表的 `folder` 筛选、`unseenClause`、`unseenCopiesClause` 三处共用，故抽到这里——
 * 同一份"范围内"的定义只写一次。
 */
function folderClause(folders: FolderParam[], alias: string): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const clauses = folders.map((f) => {
    if (f.account) {
      params.push(f.account, f.path);
      return `(${alias}.account_id = ? AND lower(trim(${alias}.folder)) = lower(trim(?)))`;
    }
    params.push(f.path);
    return `lower(trim(${alias}.folder)) = lower(trim(?))`;
  });
  return { sql: `(${clauses.join(" OR ")})`, params };
}

/** 列表查询参数 —— 「视图口径」的**唯一解析点**（列表 / 计数 / 全选执行三处共用） */
interface ListQuery {
  accountIds: string[];
  q: string | undefined;
  /** 分页游标（`date|messageId`）；「全选全部匹配」不带它 */
  before: string | null;
  filter: string | null;
  direction: string | null;
  folder: FolderParam[] | undefined;
  limit: number;
}

function parseListQuery(url: URL): ListQuery {
  return {
    accountIds: (url.searchParams.get("account") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    q: url.searchParams.get("q")?.trim(),
    before: url.searchParams.get("before"),
    filter: url.searchParams.get("filter"),
    direction: url.searchParams.get("direction"),
    folder: parseFolderParams(url.searchParams.getAll("folder")),
    limit: parseLimit(url.searchParams.get("limit")),
  };
}

/**
 * 「视图口径」的 where 片段 + 占位符参数 —— **列表分页、计数、全选执行三处共用同一份**。
 *
 * 为什么必须只写一份（2026-10-11）：「全选」不再只选已加载的那几页，而是按**用户此刻看到的
 * 同一口径**在服务端全量执行。口径两处漂移 = 选中/删掉的那批与看到的不是同一批，这类不一致
 * 极难排查（本仓库已经因为「同一判据两处写法」栽过两次：加粗却筛不出来、改了界面不变）。
 *
 * ⚠ 搜索（`q`）走不到这里：它由 `searchMessages` + `matchFilter` 的 JS 路径实现，
 *   见 `matchingMessageIds`。
 */
function listWhere(query: ListQuery): { sql: string; params: unknown[] } {
  const { accountIds, before, filter, direction, folder } = query;
  const params: unknown[] = [];
  let where = `1=1 AND ${NOT_DRAFT_SQL}`;
  // 垃圾邮件不是「邮件」（见 NOT_JUNK_ONLY_SQL）：不给 folder 时排除「只躺在垃圾文件夹里」的。
  // ⚠ 本段的占位符必须**紧跟其后**绑参（params 是位置绑定的，顺序错了会静默错配）
  if (!folder?.length) {
    where += ` AND ${NOT_JUNK_ONLY_SQL}`;
    params.push(...JUNK_NAMES_LOWER);
  }
  if (accountIds.length) {
    where += ` AND EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND c.account_id IN (${accountIds.map(() => "?").join(", ")}))`;
    params.push(...accountIds);
  }
  // filter 支持逗号分隔多值（交集语义，与 matchFilter 的 JS 路径同口径）
  const filters = new Set((filter ?? "").split(",").filter(Boolean));
  if (filters.has("unseen")) {
    // 未读的判据（含「垃圾」tab 收件箱优先、否则垃圾）见 unseenClause；
    // 不给 folder 时它退化成收件箱未读（占位符只有账号那一组，与旧实现一致）
    const unseen = unseenClause(accountIds, folder?.length ? folder : undefined);
    where += ` AND ${unseen.sql}`;
    params.push(...unseen.params);
  }
  if (filters.has("flagged")) {
    where += ` AND EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND ${HAS_FLAGGED_SQL})`;
  }
  if (direction === "received") {
    where += " AND EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND upper(trim(c.folder)) = 'INBOX')";
  } else if (direction === "sent") {
    // 副本全在「已发送」类文件夹：至少有一个副本，且不存在任何不在名单内的副本
    // （⚠ 与 matchFilter 的 JS 路径同口径；SQLite 的 lower/upper 只处理 ASCII，
    //   中文文件夹名不受影响——名字本来就无大小写）
    const placeholders = SENT_FOLDER_NAMES.map(() => "?").join(", ");
    where += " AND EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id)";
    where += ` AND NOT EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND lower(trim(c.folder)) NOT IN (${placeholders}))`;
    params.push(...SENT_FOLDER_NAMES.map((n) => n.toLowerCase()));
  }
  if (before) {
    const sep = before.indexOf("|");
    if (sep <= 0) throw new Error("before 游标格式非法");
    where += " AND (m.date < ? OR (m.date = ? AND m.message_id < ?))";
    params.push(before.slice(0, sep), before.slice(0, sep), before.slice(sep + 1));
  }
  // 文件夹筛选（2026-10-07）：命中「在该文件夹里有一份副本」的邮件（路径大小写不敏感，
  // 与 matchFilter 的 JS 路径同口径）；给了账号则再限定在该账号内。
  // 2026-10-08：可给多个 folder 参数（并集），「垃圾」tab 用它一次筛出各账号的垃圾文件夹
  if (folder?.length) {
    const scope = folderClause(folder, "c");
    where += ` AND EXISTS (SELECT 1 FROM copies c WHERE c.message_id = m.message_id AND ${scope.sql})`;
    params.push(...scope.params);
  }
  return { sql: where, params };
}

/**
 * 「视图口径」下**全部匹配**的 message_id（不分页 = 不受已加载页数限制）。
 *
 * 用途：`GET /messages/count` 的计数、`POST /flags` / `POST /delete` 带 `scope` 时的目标集合。
 *
 * ⚠ 搜索路径的 `limit` 是**搜索本身的上限**（FTS 命中条数，见 `searchMessages`），不是分页
 *   大小：`/messages` 的搜索视图没有游标（`next: null`），「搜索里的全部匹配」本来就只到
 *   那一页为止 —— 这里保持一致，绝不偷偷扩大范围（否则「点了全选却动了更多」）。
 */
function matchingMessageIds(ctx: WebmailContext, query: ListQuery): string[] {
  if (query.q) {
    return searchMessages(ctx.db, query.q, query.limit)
      .map((h) => h.messageId)
      .filter((id) => {
        if (!messageOf(ctx, id)) return false;
        if (
          query.accountIds.length &&
          !copiesOf(ctx, id).some((c) => query.accountIds.includes(c.account_id))
        ) {
          return false;
        }
        return matchFilter(ctx, id, query.filter, query.direction, query.folder, query.accountIds);
      });
  }
  const { sql: where, params } = listWhere(query);
  return (
    ctx.db.prepare(`SELECT m.message_id FROM messages m WHERE ${where}`).all(...params) as {
      message_id: string;
    }[]
  ).map((r) => r.message_id);
}

/**
 * `scope` 参数（`POST /flags` / `POST /delete` 的可选字段）→ 视图口径的匹配集合。
 *
 * 传输形式就是**列表那串查询串**（`account=…&filter=…&q=…`，不带 `?`）：前端把加载列表时
 * 用的那串原样发过来，服务端用同一个 `parseListQuery` 解析 —— 口径不可能漂移，前端也不必
 * 物化几千个 messageId。
 */
function scopeMessageIds(ctx: WebmailContext, scope: string, exclude?: unknown): string[] {
  const ids = matchingMessageIds(ctx, parseListQuery(new URL(`/?${scope}`, "http://127.0.0.1")));
  // 「全部匹配」里被用户逐行取消掉的那几封（Gmail 同款：先全选、再点掉个别）。
  // ⚠ 必须在服务端减掉：否则界面写着「已选 6562 封」、实际动了 6563 封——
  //   「界面说的数」与「真正动的数」必须是同一批。
  if (!Array.isArray(exclude) || exclude.length === 0) return ids;
  const skip = new Set(exclude.filter((x): x is string => typeof x === "string" && x.length > 0));
  return skip.size === 0 ? ids : ids.filter((id) => !skip.has(id));
}

/**
 * 合并视图：跨账号按时间倒序，游标（date, messageId）分页。
 * `account` 支持逗号分隔多值（2026-10-05 起，多选账号筛选取**并集**；单值写法不变）。
 */
function listMessages(ctx: WebmailContext, url: URL) {
  const query = parseListQuery(url);
  const { filter, direction, folder, limit, accountIds } = query;
  const names = contactNameMap(ctx.db);

  if (query.q) {
    // 搜索视图没有游标（`next: null`），顺序由 `searchMessages` 保证与列表同口径：
    // `date DESC, message_id DESC`，且 `limit` 在同一条 SQL 里生效（取最近的 N 封）。
    // 2026-11-11 用户报「搜索时不是按日期排序」——旧实现原样吐 FTS 的扫描（入库）序。
    const hits = searchMessages(ctx.db, query.q, limit);
    const items = hits
      .map((h) => messageOf(ctx, h.messageId))
      .filter((r): r is MessageRow => !!r)
      .filter(
        (r) =>
          !accountIds.length ||
          copiesOf(ctx, r.message_id).some((c) => accountIds.includes(c.account_id)),
      )
      .filter((r) => matchFilter(ctx, r.message_id, filter, direction, folder, accountIds))
      .map((r) => listItem(ctx, r, names, folder));
    return { items, next: null };
  }

  const { sql: where, params } = listWhere(query);
  const rows = ctx.db
    .prepare(`SELECT m.* FROM messages m WHERE ${where} ORDER BY m.date DESC, m.message_id DESC LIMIT ?`)
    .all(...params, limit + 1) as MessageRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next = rows.length > limit && last?.date ? `${last.date}|${last.message_id}` : null;
  // ⚠ readFolders 必须传：给了 folder 的视图（「垃圾」tab）里，行的已读态要跟着那个范围走，
  //   否则行显示"已读"、`filter=unseen` 却把它筛出来（同一个判据两处写法就会这样）
  const items = page.map((r) => listItem(ctx, r, names, folder));
  // 会话键（2026-10-10「列表会话聚合」）：同一会话的邮件共用一个键，前端据此合并成一行
  // （并就地展开）。键可能指向一封**不在本地库**的老邮件——前端只当不透明字符串用。
  const roots = threadRootKeys(ctx.db, items.map((i) => i.messageId));
  for (const item of items) item.threadKey = roots.get(item.messageId) ?? item.messageId;
  return { items, next };
}

/** 附件清单（精简原文才有；NULL = 原文完整，按整封解析） */
function attachmentManifest(row: { attachments_json?: string | null }): AttachmentEntry[] | null {
  if (!row.attachments_json) return null;
  try {
    return JSON.parse(row.attachments_json) as AttachmentEntry[];
  } catch {
    return null;
  }
}

/** cid 归一：两边都可能带/不带尖括号（mailparser 去、BODYSTRUCTURE 留） */
function normCid(cid: string | null | undefined): string {
  return (cid ?? "").replace(/[<>]/g, "").trim().toLowerCase();
}

async function messageDetail(ctx: WebmailContext, messageId: string) {
  const row = messageOf(ctx, messageId);
  if (!row) return null;
  const base = {
    // 详情页没有视图上下文：已读态按「收件箱优先、否则垃圾」兜底（见 readCopiesOf ③）——
    // 垃圾邮件在站内打开时必须能标已读/未读，且与「垃圾」tab 里那一行同判据
    ...listItem(ctx, row, contactNameMap(ctx.db), null, true),
    cc: JSON.parse(row.cc_json),
    // 引用链（4.7）：回复时带上，自己发出的信才能继续挂进会话
    refs: JSON.parse(row.refs_json ?? "[]") as string[],
    // 发件人是否已在通讯录（详情页「存入通讯录」按钮态）
    fromContactId: row.from_addr ? (findContactByEmail(ctx.db, row.from_addr)?.id ?? null) : null,
  };
  if (!row.eml_path) {
    // 只有索引（超大邮件、或结构解析失败的兜底）：正文与附件都没有
    return { ...base, text: "", html: "", attachments: [], remoteBlocked: 0, partial: false };
  }
  const raw = readFileSync(join(ctx.dataDir, row.eml_path));
  // keepCidLinks：cid 引用交给 renderMailHtml 的重写管线（统一到附件端点，不内嵌 base64）
  const parsed = await simpleParser(raw, { keepCidLinks: true });
  // ⚠ 清单优先（2026-10-08）：精简原文里**没有**那些被推迟的附件，重新解析出来的序号
  //   与「补取整封后」不一致——附件列表与 cid 映射必须以同步时记下的清单为准。
  const manifest = attachmentManifest(row);
  const attachments = manifest
    ? manifest.map((m) => ({
        index: m.index,
        filename: m.filename,
        contentType: m.contentType,
        size: m.size,
        cid: m.cid,
        inline: m.inline,
        // 没留存 → 点开时才去服务器取（附件端点负责）
        deferred: m.deferred,
      }))
    : parsed.attachments.map((a, index) => ({
        index,
        filename: a.filename ?? `attachment-${index}`,
        contentType: a.contentType,
        size: a.size,
        cid: a.cid ?? null,
        inline: a.contentDisposition === "inline",
        deferred: false,
      }));
  const cidResolver = (cid: string): string | null => {
    const want = normCid(cid);
    const hit = attachments.findIndex((a) => normCid(a.cid) === want);
    if (hit < 0) return null;
    return `${PUBLIC_PREFIX}/message/${encodeURIComponent(messageId)}/attachment/${attachments[hit].index}`;
  };
  const rendered =
    typeof parsed.html === "string"
      ? renderMailHtml(parsed.html, ctx.remoteImageDomains, cidResolver)
      : { html: "", remoteBlocked: 0 };
  return {
    ...base,
    text: parsed.text ?? "",
    html: rendered.html,
    remoteBlocked: rendered.remoteBlocked,
    attachments,
    // 精简原文（正文可读、附件没下载）：前端据此把附件标成「点击取回」，
    // 并且**不再**显示「正文与附件都没下载」那块空态提示
    partial: !!manifest,
    // 原始邮件头（2026-10-07，取证用）：按邮件里的原始顺序与原始行给，**不要**用
    // parsed.headers 的 Map（顺序与折行都丢）——排查要看的就是头部原样
    headers: parsed.headerLines.map((h) => ({ key: h.key, line: h.line })),
  };
}

/**
 * 取附件内容。
 *
 * 两条路（2026-10-08）：
 * - 原文完整（没有清单）→ 读本地 .eml 按序号取（老路径）；
 * - **精简原文**（有清单）→ 以清单序号为准：
 *   · 已留存（内嵌图）→ 从本地精简原文里按 **cid** 找（不能按序号，序号是清单的）；
 *   · 被推迟的 → 向服务器**只取那一个部件**（`BODY.PEEK[n]`，不下载整封）；
 *   · 取不到（或老数据没有部件号）→ 退回整封补取一次，再按整封解析取。
 */
async function attachmentContent(
  ctx: WebmailContext,
  messageId: string,
  index: number
): Promise<{ filename: string; contentType: string; content: Buffer; inline: boolean } | null> {
  const row = messageOf(ctx, messageId);
  if (!row || !row.eml_path) return null;
  const manifest = attachmentManifest(row);
  if (manifest) {
    const entry = manifest.find((e) => e.index === index);
    if (!entry) return null;
    const raw = readFileSync(join(ctx.dataDir, row.eml_path));
    if (!entry.deferred) {
      const parsed = await simpleParser(raw);
      const want = normCid(entry.cid);
      const att = parsed.attachments.find((a) => normCid(a.cid) === want);
      if (!att) return null;
      return {
        filename: att.filename ?? entry.filename,
        contentType: att.contentType,
        content: att.content,
        inline: true,
      };
    }
    const part = await fetchDeferredAttachment(ctx, messageId, entry);
    if (part) {
      return {
        filename: entry.filename,
        contentType: entry.contentType,
        content: part,
        inline: entry.inline,
      };
    }
    // 退路：整封补取一次（会清掉清单），再走「原文完整」那条路
    await fetchTruncatedSource(ctx, messageId);
    return attachmentContent(ctx, messageId, index);
  }
  const raw = readFileSync(join(ctx.dataDir, row.eml_path));
  const parsed = await simpleParser(raw);
  const att = parsed.attachments[index];
  if (!att) return null;
  return {
    filename: att.filename ?? `attachment-${index}`,
    contentType: att.contentType,
    content: att.content,
    inline: att.contentDisposition === "inline",
  };
}

/**
 * 标记写回：对该 Message-ID 的可写副本一起写（红线 8），再更新本地索引。
 *
 * ⚠ **`seen` 只写「承载已读状态的副本」**（判据 `readCopiesOf`，收件箱优先、没有收件箱
 * 副本时才认垃圾副本）：写一份界面上根本没有已读概念的副本（发件 / 归档）等于白写，
 * 还会把别处的状态莫名改掉；反过来，垃圾邮件在「垃圾」tab 里显示为未读时**必须**能写它
 * ——否则就是"点了没反应"（第九轮用户要求垃圾也对齐协议）。一份都没有时直接返回
 * `{updated: 0}`（一次 IMAP 都不连）。
 * 「星标」不受此限——星标是用户自己的标记，垃圾邮件也能加星。
 */
async function applyFlags(ctx: WebmailContext, messageId: string, change: FlagChange) {
  const all = copiesOf(ctx, messageId);
  if (all.length === 0) throw new Error(`消息不存在：${messageId}`);
  const copies = change.seen === undefined ? all : readCopiesOf(all, null, true);
  if (copies.length === 0) return { updated: 0 };
  const byAccount = new Map<string, CopyRow[]>();
  for (const c of copies) {
    const list = byAccount.get(c.account_id) ?? [];
    list.push(c);
    byAccount.set(c.account_id, list);
  }
  for (const [accountId, rows] of byAccount) {
    const account = ctx.accounts.get(accountId);
    const cred = ctx.credentials.get(accountId);
    if (!account || !cred) throw new Error(`账号未配置：${accountId}`);
    await withAccountLock(accountId, async () => {
      const client = await acquireConnection(accountId, () => connectAccount(account, cred));
      try {
        for (const c of rows) {
          await setFlags(client, c.folder, c.uid, change);
        }
      } finally {
        releaseConnection(client);
      }
    });
    // 服务端写成功后更新本地索引（口径见 write.ts 的 applyFlagChange，与红线 2 对应）
    for (const c of rows) {
      ctx.db
        .prepare("UPDATE copies SET flags = ? WHERE account_id = ? AND folder = ? AND uid = ?")
        .run(applyFlagChange(c.flags, change), c.account_id, c.folder, c.uid);
    }
  }
  return { updated: copies.length };
}

/**
 * 多选批量标记（2026-10-07，与「全部标为已读」同风格）：对**一批 Message-ID** 的
 * **全部副本**一起写（红线 8），按账号 → 文件夹分组，每文件夹一次 STORE。
 *
 * 与 `applyFlags` 的差别只在规模：单条标记每次开一条连接，多选几十封若逐条走会开几十次
 * IMAP 登录（服务商侧登录频率压力 + 用户等两秒以上）。这里每账号一条连接、每文件夹一次
 * 命令；单账号失败只记 `skipped` 不阻断其它账号（部分成功的语义与 markAllRead 一致）。
 */
async function applyFlagsBatch(
  ctx: WebmailContext,
  messageIds: string[],
  change: FlagChange
): Promise<{
  updated: number;
  messages: number;
  skipped: { account: string; folder: string; uid: number; reason: string }[];
}> {
  const rows: (CopyRow & { message_id: string })[] = [];
  for (const id of messageIds) {
    const copies = copiesOf(ctx, id);
    // ⚠ 同 applyFlags：`seen` 只写「承载已读状态的副本」（收件箱优先、否则垃圾），
    //   星标写全部副本
    const targets = change.seen === undefined ? copies : readCopiesOf(copies, null, true);
    for (const c of targets) rows.push({ ...c, message_id: id });
  }
  const result = {
    updated: 0,
    messages: new Set(rows.map((r) => r.message_id)).size,
    skipped: [] as { account: string; folder: string; uid: number; reason: string }[],
  };

  const byAccount = new Map<string, (CopyRow & { message_id: string })[]>();
  for (const r of rows) {
    const list = byAccount.get(r.account_id) ?? [];
    list.push(r);
    byAccount.set(r.account_id, list);
  }

  for (const [accountId, list] of byAccount) {
    const account = ctx.accounts.get(accountId);
    const cred = ctx.credentials.get(accountId);
    if (!account || !cred) {
      result.skipped.push(
        ...list.map((r) => ({ account: accountId, folder: r.folder, uid: r.uid, reason: "账号或凭据缺失" })),
      );
      continue;
    }
    await withAccountLock(accountId, async () => {
      const client = await acquireConnection(accountId, () => connectAccount(account, cred));
      try {
        const byFolder = new Map<string, (CopyRow & { message_id: string })[]>();
        for (const r of list) {
          const arr = byFolder.get(r.folder) ?? [];
          arr.push(r);
          byFolder.set(r.folder, arr);
        }
        for (const [folder, group] of byFolder) {
          try {
            await setFlagsBatch(client, folder, group.map((g) => g.uid), change);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            result.skipped.push(...group.map((g) => ({ account: accountId, folder, uid: g.uid, reason })));
            continue;
          }
          const upd = ctx.db.prepare(
            "UPDATE copies SET flags = ? WHERE account_id = ? AND folder = ? AND uid = ?"
          );
          for (const g of group) {
            upd.run(applyFlagChange(g.flags, change), accountId, folder, g.uid);
            result.updated++;
          }
        }
      } finally {
        releaseConnection(client);
      }
    });
  }
  return result;
}

/**
 * 批量标已读（2026-10-05，供 /mail 的「全部标为已读」）：把这个范围内**显示为未读**的副本
 * 补上 `\Seen`，按账号分组、账号内按文件夹分组，每文件夹一次 STORE。
 *
 * ⚠ 口径（2026-10-10 第九轮，与「未读」判据 `readCopiesOf` / `unseenCopiesClause` 同源）：
 * - **不给 `folders`**（收件 / 全部 / 发件 / 搜索）→ 只清**收件箱**副本：与账号角标 /
 *   大标题角标 / 底栏统计完全同口径（第七轮定稿，未改）；
 * - **给了 `folders`**（「垃圾」tab 把自己探测到的垃圾文件夹发过来，用户第九轮定稿
 *   「跟着 tab 走」）→ 只动**在这些文件夹里有副本**的邮件：其收件箱副本（收件箱优先）、
 *   或没有收件箱副本时其范围内的副本。⚠ 少了「这封在范围内」这道限，垃圾 tab 里点
 *   「全部标为已读」会把整个收件箱清掉。
 *
 * 范围 = `accountIds`（空 = 全部账号）：只计入「至少有一个副本落在这些账号里」的消息。
 * 方向 / 搜索 / 星标不参与——「全部已读」按账号范围清最为直觉。
 *
 * 性能：所选副本按账号分组、账号内再按文件夹分组，**每文件夹一次 STORE**（见 setSeenBatch），
 * 每账号一次连接。单账号失败只记 skipped，不阻断其它账号（与批量写操作的整体风格一致）。
 */
async function markAllRead(ctx: WebmailContext, accountIds: string[], folders?: string[]) {
  const readScope = parseFolderParams(folders ?? []);
  const unseen = unseenCopiesClause(readScope.length ? readScope : undefined);
  const params: unknown[] = [...unseen.params];
  let scope = "";
  if (accountIds.length) {
    scope = ` AND EXISTS (SELECT 1 FROM copies cs WHERE cs.message_id = c.message_id AND cs.account_id IN (${accountIds.map(() => "?").join(", ")}))`;
    params.push(...accountIds);
  }
  const rows = ctx.db
    .prepare(`SELECT c.account_id, c.folder, c.uid, c.message_id FROM copies c WHERE ${unseen.sql}${scope}`)
    .all(...params) as { account_id: string; folder: string; uid: number; message_id: string }[];

  const result: { updated: number; messages: number; skipped: { account: string; folder: string; uid: number; reason: string }[] } = {
    updated: 0,
    messages: new Set(rows.map((r) => r.message_id)).size,
    skipped: [],
  };

  const byAccount = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byAccount.get(r.account_id) ?? [];
    list.push(r);
    byAccount.set(r.account_id, list);
  }

  for (const [accountId, list] of byAccount) {
    const account = ctx.accounts.get(accountId);
    const cred = ctx.credentials.get(accountId);
    if (!account || !cred) {
      result.skipped.push(...list.map((r) => ({ account: accountId, folder: r.folder, uid: r.uid, reason: "账号或凭据缺失" })));
      continue;
    }
    await withAccountLock(accountId, async () => {
      const client = await acquireConnection(accountId, () => connectAccount(account, cred));
      try {
        const byFolder = new Map<string, number[]>();
        for (const r of list) {
          const uids = byFolder.get(r.folder) ?? [];
          uids.push(r.uid);
          byFolder.set(r.folder, uids);
        }
        for (const [folder, uids] of byFolder) {
          try {
            await setSeenBatch(client, folder, uids);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            result.skipped.push(...uids.map((uid) => ({ account: accountId, folder, uid, reason })));
            continue;
          }
          // 服务端写成功后更新本地索引（与服务端一致的「加 \Seen」语义）
          const upd = ctx.db.prepare(
            "UPDATE copies SET flags = trim(flags || ' \\Seen') WHERE account_id = ? AND folder = ? AND uid = ?",
          );
          for (const uid of uids) {
            upd.run(accountId, folder, uid);
            result.updated++;
          }
        }
      } finally {
        releaseConnection(client);
      }
    });
  }
  return result;
}

/** 「(账号, 文件夹, UID) → 库键」；源副本行还在时才查得到（搬动 / 删除之后就没了） */
function copyMessageId(db: Db, c: CopyRef): string | undefined {
  const row = db
    .prepare("SELECT message_id FROM copies WHERE account_id = ? AND folder = ? AND uid = ?")
    .get(c.accountId, c.folder, c.uid) as { message_id: string } | undefined;
  return row?.message_id;
}

/** 移动 / 删除：按账号分组逐条执行，成功后本地副本行按「源位置已不存在」处理 */
async function applyCopiesOp(
  ctx: WebmailContext,
  copies: CopyRef[],
  op: "move" | "delete" | "purge",
  dest?: string
) {
  const byAccount = new Map<string, CopyRef[]>();
  for (const c of copies) {
    const list = byAccount.get(c.accountId) ?? [];
    list.push(c);
    byAccount.set(c.accountId, list);
  }
  let affected = 0;
  /** 被跳过的账号：移动目标在该账号上不存在（例如它没有垃圾邮件文件夹） */
  const skipped: { accountId: string; reason: string }[] = [];
  for (const [accountId, rows] of byAccount) {
    const account = ctx.accounts.get(accountId);
    const cred = ctx.credentials.get(accountId);
    if (!account || !cred) throw new Error(`账号未配置：${accountId}`);
    /** 本账号**真正动过**的副本——只有它们才清本地索引（被跳过的账号一行都不能清） */
    const handled: CopyRef[] = [];
    await withAccountLock(accountId, async () => {
      const client = await acquireConnection(accountId, () => connectAccount(account, cred));
      try {
        let target: string | null = null;
        if (op === "move") {
          if (!dest) throw new Error("move 缺少目标文件夹");
          // 目标可以是特殊用途记号（`\Junk`）：在本账号上探测一次，逐条复用。
          // 探测不到（该账号没这个文件夹）→ 跳过**本账号**并记 skipped，不阻断其它账号
          // （与 /flags 批量、mark-all-read 同一姿态：局部不可用不拖垮整体）。
          target = await resolveMoveTarget(client, dest);
          if (target === null) {
            skipped.push({ accountId, reason: `该账号没有「${specialMoveTargetLabel(dest) ?? dest}」文件夹` });
            return;
          }
        }
        for (const c of rows) {
          if (op === "move") {
            // 已经在目标文件夹里：不发多余的 MOVE。特殊用途记号的解析结果只有服务端知道，
            // 前端无从预判，故这道兜底必须在服务端（本地行照旧不动——信确实还在那儿）。
            if (c.folder === target) continue;
            try {
              await moveUid(client, c.folder, c.uid, target!);
            } catch (err) {
              // 服务商明确拒绝 MOVE（QQ / 阿里云在 JUNK↔INBOX / JUNK↔Deleted Messages
              // 上实测过）：退回到标准 COPY + 硬删源副本。
              console.warn(
                `[webmaild] MOVE 失败，退回 COPY + EXPUNGE：${c.folder}#${c.uid} → ${target}`,
                err instanceof Error ? err.message : err
              );
              await copyUid(client, c.folder, c.uid, target!);
              await purgeUid(client, c.folder, c.uid);
            }
            // 这封是用户自己搬的（见 noteUserMove）：目标文件夹给它配的是新 UID，同步器
            // 在增量里会当成刚到的新邮件。必须在账号锁内、搬完立刻写——锁一放，等着的那
            // 一轮同步就会先去扫目标文件夹；库键用搬动前的源副本行查。
            const movedId = copyMessageId(ctx.db, c);
            if (movedId) noteUserMove(ctx.db, movedId);
          } else if (op === "purge") {
            await purgeUid(client, c.folder, c.uid);
          } else {
            await deleteUid(client, c.folder, c.uid);
          }
          handled.push(c);
          affected++;
        }
      } finally {
        releaseConnection(client);
      }
    });
    // 源位置的副本行删除；目标文件夹由下一轮同步发现。
    // 整段放进一个事务（2026-10-07）：中途抛错时不会留下「copies 已删、messages 还在」
    // 或「messages 已删、FTS 行还在」的半截状态（FTS 是外部内容表，不受外键级联保护）。
    // ⚠ 孤儿清理走 pruneOrphanMessages（集合化，2026-10-08）：旧实现逐封 COUNT + 逐封删
    //   FTS，FTS 的 message_id 是 UNINDEXED 列 → 每封一次全表扫，批量删 500 封时就明显卡。
    const affectedMessages = new Set<string>();
    const pruned = ctx.db.transaction(() => {
      for (const c of handled) {
        const messageId = copyMessageId(ctx.db, c);
        ctx.db
          .prepare("DELETE FROM copies WHERE account_id = ? AND folder = ? AND uid = ?")
          .run(c.accountId, c.folder, c.uid);
        if (messageId) affectedMessages.add(messageId);
      }
      return pruneOrphanMessages(ctx.db, { candidates: [...affectedMessages], collectEml: true });
    })();
    // 原文文件在事务提交后再删（见 removeEmlFiles 的说明）
    removeEmlFiles(ctx.dataDir, pruned.emlPaths);
  }
  return { affected, skipped };
}

/**
 * 撤销「标为垃圾」：把刚被 `\Junk` 搬走的邮件搬回原处（2026-10-10，用户要求）。
 *
 * 为什么不由前端反向调 `/move`：MOVE 之后那封邮件在垃圾文件夹里的 **UID 是新的**
 * （RFC 6851 的目标端会分配新 UID，而 imapflow 2.0.6 不暴露 COPYUID），本地索引要等
 * 下一轮同步才知道新 UID——撤销窗口只有几秒，等不起。所以在这里**现场定位**：
 * 打开垃圾夹、`UID SEARCH HEADER Message-ID` 找到那一封，再搬回目标文件夹。
 *
 * 目标由 `target.folder` 给出；不给时缺省 `INBOX`（RFC 3501 保证存在且大小写不敏感）。
 * ⚠ 目前唯一的调用方（撤销「标为垃圾」）**总是给**：「垃圾」tab 的「移出垃圾」已改走
 *   普通的 `POST /move`——那里前端手里就是**当前**垃圾夹里那份副本，uid 有效，
 *   没必要做这个现场定位。
 *
 * ⚠ **不能用 `SEARCH HEADER Message-ID`**（2026-10-10 真实账号实测的路）：阿里云与 QQ
 *   两家个人邮箱的 IMAP 对它**一律返回空集且不报错**——裸值 / 带尖括号 / 只取 local part
 *   三种形式全试过，两家全部 `[]`，而同一封邮件的 `Message-Id:` 头明明就在那里
 *   （同一个连接 FETCH 得到）。于是「撤销」在真实邮箱上永远报「找不到这封邮件」。
 *   改为**拉整个垃圾夹的 Message-ID 头、本地比对**：只取一个头字段（实测每封约
 *   100 字节），个人邮箱的垃圾夹规模下几秒内跑完；撤销本来就是低频操作。
 *
 * ⚠ 匹配值用库键里的 normalized Message-ID（去尖括号、小写，与 `normalizeMessageId`
 *   同一套）——服务端头的写法不一（实测有 `Message-ID:` 也有 `Message-Id:`，值也有大小写），
 *   两边都过一遍同一个归一化函数才比得准。
 * ⚠ 本地索引只删「垃圾夹里那一行」（若已同步到）。**不 prune**：信仍在原文件夹里，
 *   下一轮同步会在那儿重建副本行；prune 会把 messages 行与原文文件一并清掉，
 *   于是刚恢复的邮件在本地变成没正文的空壳。
 */
async function undoJunkMove(
  ctx: WebmailContext,
  messageId: string,
  targets: { accountId: string; folder?: string }[]
) {
  const bare = messageId.startsWith("mid:") ? messageId.slice(4) : null;
  let restored = 0;
  const skipped: { accountId: string; reason: string }[] = [];

  for (const target of targets) {
    if (!bare) {
      skipped.push({ accountId: target.accountId, reason: "这封邮件没有 Message-ID，无法定位" });
      continue;
    }
    const account = ctx.accounts.get(target.accountId);
    const cred = ctx.credentials.get(target.accountId);
    if (!account || !cred) {
      skipped.push({ accountId: target.accountId, reason: `账号未配置：${target.accountId}` });
      continue;
    }
    await withAccountLock(target.accountId, async () => {
      const client = await acquireConnection(target.accountId, () => connectAccount(account, cred));
      try {
        const junk = await resolveMoveTarget(client, "\\Junk");
        if (!junk) {
          skipped.push({ accountId: target.accountId, reason: "该账号没有「垃圾邮件」文件夹" });
          return;
        }
        await openReadWrite(client, junk);
        const box = client.mailbox;
        if (box === false || box.exists === 0) {
          skipped.push({ accountId: target.accountId, reason: "垃圾邮件文件夹是空的" });
          return;
        }
        // 拉整个垃圾夹的 Message-ID 头，本地比对（为什么不用 SEARCH 见函数头注释）
        const wanted: number[] = [];
        for await (const msg of client.fetch("1:*", { headers: ["message-id"] }, { uid: true })) {
          const raw = msg.headers ? Buffer.from(msg.headers).toString("utf8") : "";
          const got = normalizeMessageId(/^message-id:\s*(.*)$/im.exec(raw)?.[1]);
          if (got !== null && got === bare) wanted.push(msg.uid);
        }
        if (wanted.length === 0) {
          skipped.push({ accountId: target.accountId, reason: "在垃圾邮件文件夹里找不到这封邮件" });
          return;
        }
        // 多个命中（同一封信重复进垃圾夹）时取最新的那个
        const uid = Math.max(...wanted);
        await moveUid(client, junk, uid, target.folder || "INBOX");
        // 这封是用户自己搬回去的（见 noteUserMove）：搬进目标文件夹后它拿的是新 UID，
        // 同步器会把它当成刚到的新邮件
        noteUserMove(ctx.db, messageId);
        ctx.db
          .prepare("DELETE FROM copies WHERE account_id = ? AND folder = ? AND uid = ?")
          .run(target.accountId, junk, uid);
        restored++;
      } finally {
        releaseConnection(client);
      }
    });
  }
  return { restored, skipped };
}

/**
 * 服务商默认签名导入（2026-10-29 用户提案的落地方案）。
 *
 * 背景：企业邮箱 / 网页端的「默认签名」没有 IMAP/SMTP 标准接口可读。用户的做法：
 * 用该账号的网页端给自己发一封邮件，服务商会在发送时自动附上默认签名；这封信会
 * 同步进 INBOX，我们从中把**签名正文**读出来。
 *
 * 安全边界：
 * - 主题必须同时包含固定标记 `[webmail-signature]` 与**客户端生成的随机校验码**；
 * - 只接受 **15 分钟内**收到的邮件；
 * - 发件人必须是**该账号自己**（否则不认，避免把别人的签名导入到你的账号）；
 * - 接口本身在站点代理层有 owner 保护（普通游客拿不到）。
 *
 * 返回 `found:false` 属于正常业务结果（还没收到 / 码不匹配 / 发件人不对）；
 * 客户端据此提示用户稍后重试。
 */
const SIGNATURE_CODE_RE = /^[A-Z0-9-]{6,40}$/;
const SIGNATURE_IMPORT_WINDOW_MS = 15 * 60 * 1000;

interface SignatureImportResult {
  found: boolean;
  signature?: string;
  /** 服务商签名的 HTML（含图片）；前端优先用它转 Markdown，保留 logo */
  html?: string;
  reason?: "not_found" | "from_mismatch" | "empty" | "no_source" | "sync_failed";
  subject?: string | null;
  from?: string | null;
  date?: string;
  syncError?: string;
}

/** 可落的图片类型 → 扩展名（只接受光栅图；SVG 可带脚本，不落盘） */
function signatureImageExt(contentType: string): string | null {
  const t = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (t === "image/png") return "png";
  if (t === "image/jpeg" || t === "image/jpg") return "jpg";
  if (t === "image/gif") return "gif";
  if (t === "image/webp") return "webp";
  return null;
}

/** 把一张签名图片写到 data/signature-assets，返回站内公开路径（前端会补上 origin） */
function saveSignatureAsset(ctx: WebmailContext, content: Buffer, contentType: string): string | null {
  const ext = signatureImageExt(contentType);
  if (!ext) return null;
  const dir = join(ctx.dataDir, "signature-assets");
  mkdirSync(dir, { recursive: true });
  const file = `${randomBytes(16).toString("hex")}.${ext}`;
  writeFileSync(join(dir, file), content);
  // 公开路由（不经 owner 守卫）：邮件收件人必须能直接加载这张图
  return `/api/mail-signature-asset/${file}`;
}

/** cid: / data: 图片 → 站内公开资源；远程图保留；解析不了的删掉整个 img */
function rewriteSignatureImages(
  html: string,
  cidMap: Map<string, { content: Buffer; contentType: string }>,
  ctx: WebmailContext
): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const m = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!m) return tag;
    const src = m[1] ?? m[2] ?? m[3] ?? "";
    let next: string | null = null;
    if (/^cid:/i.test(src)) {
      const att = cidMap.get(normCid(src.slice(4)));
      if (att) next = saveSignatureAsset(ctx, att.content, att.contentType);
    } else if (/^data:/i.test(src)) {
      const data = src.match(/^data:([^;]+);base64,(.*)$/i);
      if (data) next = saveSignatureAsset(ctx, Buffer.from(data[2], "base64"), data[1]);
    }
    if (/^(cid:|data:)/i.test(src)) {
      // 内嵌图：换成站内 URL；不支持的格式（如 SVG）直接丢掉，避免破图
      return next ? tag.replace(m[0], `src="${next}"`) : "";
    }
    return tag; // 远程图片 / 站内相对路径原样保留
  });
}

/** 签名 HTML 白名单：只留排版与图片，不给脚本 / 样式 / 事件句柄可乘之机 */
function sanitizeSignatureHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [
      "p", "br", "div", "span", "strong", "b", "em", "i", "u", "s", "a", "img",
      "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6",
      "table", "thead", "tbody", "tr", "td", "th", "hr",
    ],
    allowedAttributes: {
      a: ["href", "title"],
      img: ["src", "alt", "width", "height"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    disallowedTagsMode: "discard",
  });
}

async function importProviderSignature(
  ctx: WebmailContext,
  accountId: string,
  rawCode: string
): Promise<SignatureImportResult> {
  const account = ctx.accounts.get(accountId);
  if (!account) throw new Error(`账号未配置：${accountId}`);
  const code = rawCode.trim().toUpperCase();
  if (!SIGNATURE_CODE_RE.test(code)) throw new Error("校验码格式不正确");

  // 用户刚发完信：先拉一次这个账号，但同步失败不阻断（本地缓存里可能已经有）
  let syncError: string | undefined;
  try {
    await runSync(ctx, accountId);
  } catch (err) {
    syncError = err instanceof Error ? err.message : String(err);
  }

  const cutoff = new Date(Date.now() - SIGNATURE_IMPORT_WINDOW_MS).toISOString();
  const row = ctx.db
    .prepare(
      `SELECT m.message_id, m.subject, m.from_addr, m.date, m.eml_path
       FROM messages m JOIN copies c ON c.message_id = m.message_id
       WHERE c.account_id = ? AND upper(c.folder) = 'INBOX'
         AND m.date >= ? AND m.subject LIKE '%webmail-signature%'
         AND m.subject LIKE ?
       ORDER BY m.date DESC LIMIT 1`
    )
    .get(accountId, cutoff, `%${code}%`) as
    | {
        message_id: string;
        subject: string | null;
        from_addr: string | null;
        date: string;
        eml_path: string | null;
      }
    | undefined;
  if (!row) {
    return { found: false, reason: syncError ? "sync_failed" : "not_found", syncError };
  }
  if ((row.from_addr ?? "").toLowerCase() !== account.email.toLowerCase()) {
    return {
      found: false,
      reason: "from_mismatch",
      subject: row.subject,
      from: row.from_addr,
      date: row.date,
    };
  }

  let emlPath = row.eml_path;
  if (!emlPath) {
    try {
      await fetchTruncatedSource(ctx, row.message_id);
      emlPath = messageOf(ctx, row.message_id)?.eml_path ?? null;
    } catch {
      emlPath = null;
    }
  }
  if (!emlPath) {
    return {
      found: false,
      reason: "no_source",
      subject: row.subject,
      from: row.from_addr,
      date: row.date,
    };
  }

  let text = "";
  let html = "";
  try {
    // keepCidLinks：保留 <img src="cid:…">，下面才能把内嵌 logo 落盘
    const parsed = await simpleParser(readFileSync(join(ctx.dataDir, emlPath)), {
      keepCidLinks: true,
    });
    text = (parsed.text ?? "").trim();
    if (parsed.html) {
      // 内嵌图（cid:）先落盘成站内公开资源；远程图保留；不能落的（SVG 等）直接用掉
      const cidMap = new Map<string, { content: Buffer; contentType: string }>();
      for (const att of parsed.attachments) {
        if (att.cid) cidMap.set(normCid(att.cid), { content: att.content, contentType: att.contentType });
      }
      html = sanitizeSignatureHtml(
        rewriteSignatureImages(String(parsed.html), cidMap, ctx)
      ).slice(0, 200_000);
    }
    if (!text && html) {
      // 纯 HTML 签名：去标签前把块级元素换成换行，至少保留分行
      text = sanitizeHtml(
        html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, "\n"),
        { allowedTags: [], allowedAttributes: {} }
      ).trim();
    }
  } catch {
    return { found: false, reason: "no_source", subject: row.subject, from: row.from_addr, date: row.date };
  }

  const signature = text
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.includes(code)) return false;
      if (/^\[webmail-signature\]/i.test(t)) return false;
      if (/^(签名导入|导入签名|signature import)$/i.test(t)) return false;
      // 标准签名分隔线（`-- ` / `--`）不是签名内容；有的客户端会把它一起发过来
      if (t === "--" || t === "-- ") return false;
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!signature && !html) {
    return { found: false, reason: "empty", subject: row.subject, from: row.from_addr, date: row.date };
  }
  return {
    found: true,
    // 与偏好注册表的上限一致（5000 字符）
    signature: signature.slice(0, 5000),
    // 前端优先把 html 转 Markdown（保留图片/链接/粗体）；文本作为兜底
    ...(html ? { html } : {}),
    subject: row.subject,
    from: row.from_addr,
    date: row.date,
  };
}

/** 一轮同步的结果：成功结果与逐账号错误分开收集 */
export interface SyncRoundResult {
  results: unknown[];
  errors: { accountId: string; error: string }[];
}

/** 进行中的全量轮（见 runSync 语义 2）；只允许存在一条 */
let fullSyncInFlight: Promise<SyncRoundResult> | null = null;
/** 进行中的回填轮（见 runSync 语义 3）：与全量轮分开计数，谁在跑都不叠第二条 */
let backfillInFlight: Promise<SyncRoundResult> | null = null;

/**
 * 同步一轮（定时器、启动、`POST /sync`、回填泵共用）。
 *
 * ⚠ 三条语义：
 * 1. **单个账号失败不再中断整轮**（2026-10-07 修）。旧实现在 catch 里 rethrow：第一个坏账号
 *    会让后面的账号这一轮完全不抓（它一直坏 = 后面的账号永远排不上），且 /health 上其它
 *    账号的状态静默陈旧。现在按账号隔离，错误逐个记进 `errors` 与该账号的 `lastError`。
 * 2. **同一时刻只跑一轮全量**。定时器与页面刷新的 `/sync` 会叠加，一轮超过定时间隔时
 *    旧实现把新请求无界地排在账号锁后面。现在进行中的全量轮被复用（await 同一条
 *    promise）。指定 `accountId` 的同步不受此限（用户显式动作，且失败要抛给调用方）。
 * 3. **回填轮（`mode: "backfill"`）单独计数**（2026-10-08）：首轮历史回填由「回填泵」
 *    高频驱动（一次只吃一块，见 fetcher.ts），若与全量轮共用同一个在飞标记，常规轮
 *    会被泵的轮次顶掉——增量与标记回读就再也不跑了。故回填轮只在**没有全量轮**时开跑，
 *    且回填轮之间也不叠加。
 */
export function runSync(
  ctx: WebmailContext,
  onlyAccount?: string,
  opts: SyncOptions = {}
): Promise<SyncRoundResult> {
  // 指定账号 = 用户显式动作：串行执行、失败抛给调用方（不参与去重语义）
  if (onlyAccount) return doRunSync(ctx, onlyAccount, opts);
  if (opts.mode === "backfill") {
    if (fullSyncInFlight || backfillInFlight) return fullSyncInFlight ?? backfillInFlight!;
    const tracked: Promise<SyncRoundResult> = doRunSync(ctx, undefined, opts).finally(() => {
      if (backfillInFlight === tracked) backfillInFlight = null;
    });
    backfillInFlight = tracked;
    return tracked;
  }
  if (fullSyncInFlight) return fullSyncInFlight;
  const tracked: Promise<SyncRoundResult> = doRunSync(ctx, undefined, opts).finally(() => {
    if (fullSyncInFlight === tracked) fullSyncInFlight = null;
  });
  fullSyncInFlight = tracked;
  return tracked;
}

/** 是否有全量轮在飞（回填泵据此让路，避免把常规轮挤掉） */
export function isFullSyncInFlight(): boolean {
  return fullSyncInFlight !== null;
}

async function doRunSync(
  ctx: WebmailContext,
  onlyAccount?: string,
  opts: SyncOptions = {}
): Promise<SyncRoundResult> {
  const out: SyncRoundResult = { results: [], errors: [] };
  /**
   * 账号之间**并行**同步（2026-10-29 用户要求：刷新/定时同步不要串行）。
   *
   * 一个账号一轮的耗时主要是等 IMAP 往返（单账号 2 秒起、多账号串行十几秒），
   * 账号之间没有任何共享状态；`withAccountLock` 保证**同一账号**不会并发，
   * SQLite（better-sqlite3）是同步写、天然串行，所以跨账号并行是安全的。
   * 指定 `onlyAccount` 时数组里只有一项，行为不变。
   */
  const accounts = [...ctx.accounts.values()].filter(
    (account) => account.enabled && (!onlyAccount || account.id === onlyAccount)
  );
  await Promise.all(
    accounts.map(async (account) => {
      const cred = ctx.credentials.get(account.id);
      const state: SyncState = ctx.syncStates.get(account.id) ?? { lastSync: null, lastError: null, lastNewMail: null };
      if (!cred) {
        const message = `账号 ${account.id} 缺少凭据`;
        state.lastError = message;
        ctx.syncStates.set(account.id, state);
        out.errors.push({ accountId: account.id, error: message });
        console.error(`[webmaild] ${message}`);
        return;
      }
      try {
        const r = await withAccountLock(account.id, () =>
          syncAccount(ctx.db, ctx.dataDir, account, cred, undefined, opts)
        );
        const now = new Date().toISOString();
        state.lastSync = now;
        state.lastError = null;
        // 本轮**收件箱里真的新到了信**才刷新 lastNewMail——「上次收到新邮件」的语义，
        // 与「同步循环还活着」（lastSync，每轮都刷新）分开（5.5）。两个条件缺一不可：
        // 1. 只有收件箱算「收到邮件」：别的文件夹出现新副本全是我们自己写进去的（发信
        //    APPEND 到「已发送」、草稿镜像、「标为垃圾」搬进垃圾夹、搬到归档）；
        // 2. 那封不是用户刚刚自己搬进去的（见 noteUserMove）：「移出垃圾」「撤销标为垃圾」
        //    把信搬回收件箱，服务端给它配的是新 UID，与刚到的新信无从区分。
        // ⚠ 历史回填的旧邮件不算（`ingested` 只含增量）：否则首轮每抓一块都会把前端
        //   提醒刷成「收到 N 封新邮件」，几百封旧信被当成刚到的。
        if (
          r.some(
            (x) =>
              isInboxFolder(x.folder) &&
              x.ingested.some((m) => !isUserMove(ctx.db, m.messageId))
          )
        ) {
          state.lastNewMail = now;
        }
        // 进程重启后内存态丢失：用库里最新一封的日期兜底初始化，
        // 否则重启后要干等下一封新邮件才显示得出时间
        if (!state.lastNewMail) {
          const row = ctx.db
            .prepare(
              "SELECT MAX(m.date) AS d FROM messages m JOIN copies c ON c.message_id = m.message_id WHERE c.account_id = ?"
            )
            .get(account.id) as { d: string | null };
          state.lastNewMail = row.d ?? null;
        }
        out.results.push(r);
      } catch (err) {
        state.lastError = err instanceof Error ? err.message : String(err);
        ctx.syncStates.set(account.id, state);
        out.errors.push({ accountId: account.id, error: state.lastError });
        console.error(`[webmaild] 账号 ${account.id} 同步失败：`, state.lastError);
        return;
      }
      ctx.syncStates.set(account.id, state);
    })
  );
  if (onlyAccount && out.errors.length > 0) {
    // 指定账号的同步是用户显式动作（POST /sync {accountId}），失败要能让调用方看见
    throw new Error(out.errors[0].error);
  }
  return out;
}

export function createApiServer(
  ctx: WebmailContext,
  opts?: { internalKey?: string }
): Server {
  return createServer(async (req, res) => {
    try {
      // 内部密钥：绑非回环地址时由入口（index.ts）传入并强制要求（见 mail/src/internal-key.ts）。
      // 站点代理转发时注入 `x-internal-key`；不一致就拒绝，不再只依赖网络隔离。
      if (
        opts?.internalKey &&
        !internalKeyMatches(headerValue(req.headers, INTERNAL_KEY_HEADER), opts.internalKey)
      ) {
        return json(res, 401, { error: "unauthorized" });
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      if (req.method === "GET" && path === "/health") {
        // backfill（2026-10-08）：该账号历史回填的剩余量/总量，前端据此显示
        // 「正在抓取历史邮件 x/y」并在回填期间自动刷新列表。null = 已回填完（正常态）。
        return json(res, 200, {
          ok: true,
          accounts: [...ctx.accounts.values()].map((a) => {
            const folders = backfillProgress(ctx.db, a.id);
            const remaining = folders.reduce((sum, f) => sum + f.remaining, 0);
            const total = folders.reduce((sum, f) => sum + f.total, 0);
            return {
              id: a.id,
              enabled: a.enabled,
              ...(ctx.syncStates.get(a.id) ?? { lastSync: null, lastError: null, lastNewMail: null }),
              backfill: folders.length
                ? {
                    remaining,
                    total,
                    done: Math.max(0, total - remaining),
                    // 当前最靠前的（剩余最多的）那个文件夹名，供文案「正在抓取「收件箱」历史邮件」
                    folder: folders[0].path,
                    folders,
                  }
                : null,
            };
          }),
        });
      }

      if (req.method === "GET" && path === "/accounts") {
        // 未读数口径（4.2）：只算 INBOX 中无 \Seen 的副本——「已发送」等文件夹不计
        const unreadStmt = ctx.db.prepare(
          `SELECT COUNT(*) AS n FROM copies c WHERE c.account_id = ? AND c.folder = 'INBOX' AND NOT ${HAS_SEEN_SQL}`
        );
        // 本地副本总数（2026-10-08）：删除账号的确认弹窗要告诉用户会清掉多少本地数据。
        // 走 copies 的主键前缀（account_id, folder, uid），是索引区间计数，几千行也是毫秒级。
        const localStmt = ctx.db.prepare(
          "SELECT COUNT(*) AS n FROM copies WHERE account_id = ?"
        );
        return json(
          res,
          200,
          [...ctx.accounts.values()].map((a) => ({
            id: a.id,
            displayName: a.displayName,
            email: a.email,
            provider: a.provider,
            color: a.color,
            folders: a.folders,
            enabled: a.enabled,
            // 发件人姓名（随邮件发出的 From 显示名；与备注名 displayName 区分，2026-10-06）
            senderName: a.senderName ?? "",
            // 连接字段（账号管理弹窗的编辑表单预填；**不含密码**，密码只写不读）
            imapHost: a.imapHost,
            imapPort: a.imapPort,
            imapSecure: a.imapSecure,
            smtpHost: a.smtpHost,
            smtpPort: a.smtpPort,
            smtpSecure: a.smtpSecure,
            username: ctx.credentials.get(a.id)?.username ?? "",
            unread: (unreadStmt.get(a.id) as { n: number }).n,
            localMessages: (localStmt.get(a.id) as { n: number }).n,
          }))
        );
      }

      // 新增账号：先连接测试（IMAP 登录 + SMTP verify）通过才落盘
      if (req.method === "POST" && path === "/accounts") {
        const body = (await readBody(req)) as AddAccountInput;
        const summary = await addAccount(ctx, body);
        // 立刻为该账号起一轮同步（不等待）：新账号的首封邮件不必等下一轮定时器，
        // 而且首轮是「最新优先」的倒序回填——几秒内列表里就有最近的邮件（2026-10-08）
        void runSync(ctx, summary.id).catch((err) =>
          console.error(`[webmaild] 新账号 ${summary.id} 首次同步失败：`, err)
        );
        return json(res, 201, summary);
      }

      // 远程图片白名单（4.4）：全局设置，账号管理弹窗里维护；写后即时生效
      if (req.method === "GET" && path === "/remote-image-domains") {
        return json(res, 200, { domains: ctx.remoteImageDomains });
      }
      if (req.method === "PUT" && path === "/remote-image-domains") {
        const body = (await readBody(req)) as { domains?: unknown } | undefined;
        return json(res, 200, setRemoteImageDomains(ctx, body?.domains));
      }

      const accountMatch = path.match(/^\/accounts\/([^/]+)$/);
      if (accountMatch && req.method === "DELETE") {
        return json(res, 200, deleteAccount(ctx, decodeURIComponent(accountMatch[1])));
      }
      // 修改账号（2026-10-06）：备注名 / 发件人姓名 / 连接字段；连接字段变了先做连接测试
      if (accountMatch && req.method === "PUT") {
        const body = (await readBody(req)) as UpdateAccountInput;
        const id = decodeURIComponent(accountMatch[1]);
        const before = ctx.accounts.get(id);
        const summary = await updateAccount(ctx, id, body);
        // 同步文件夹白名单变了 → 立刻按新白名单跑一轮（新增的文件夹当场开始回填，
        // 不必等下一轮定时器；2026-10-08）
        const foldersChanged =
          !!before && before.folders.slice().sort().join("\u0000") !== summary.folders.slice().sort().join("\u0000");
        if (foldersChanged) {
          void runSync(ctx, id).catch((err) =>
            console.error(`[webmaild] 账号 ${id} 白名单变更后同步失败：`, err)
          );
        }
        return json(res, 200, summary);
      }

      if (req.method === "GET" && path === "/messages") {
        return json(res, 200, listMessages(ctx, url));
      }

      /**
       * 「全选」的范围数字（2026-10-11）：与 `/messages` **同一套筛选参数**，返回视图口径下
       * 全部匹配的封数（不分页）。前端用它把「全选」从「已加载的几十行」变成「全部匹配的 N 封」，
       * 也用它判断删除按钮要不要禁用（> 20 封）。
       * ⚠ 必须与 `/messages` 用同一个 `parseListQuery`，否则数字与列表不是同一批。
       */
      if (req.method === "GET" && path === "/messages/count") {
        return json(res, 200, { count: matchingMessageIds(ctx, parseListQuery(url)).length });
      }

      // 文件夹清单（2026-10-07）：账号管理弹窗的文件夹选择器 + 详情页「移动」的目标列表
      if (req.method === "GET" && path === "/folders") {
        const accountId = url.searchParams.get("account")?.trim() ?? "";
        const account = ctx.accounts.get(accountId);
        const cred = ctx.credentials.get(accountId);
        if (!account || !cred) {
          return json(res, 404, { error: accountId ? `账号未配置：${accountId}` : "缺少 account 参数" });
        }
        let folders;
        try {
          folders = await listAccountFolders(account, cred);
        } catch (err) {
          // 连不上 = 上游不可用（502），与账号连接测试同一语义；别落成兜底 500
          throw new AccountError(
            `IMAP 连接失败：${err instanceof Error ? err.message : String(err)}`,
            502
          );
        }
        return json(res, 200, {
          folders,
          // 推荐同步的一组（INBOX + 已发送/草稿/已删除/垃圾）与当前注册表里的白名单
          suggested: suggestSyncFolders(folders),
          synced: account.folders,
        });
      }
      // 文件夹预览（新增账号时账号还没落盘，UI 拿不到 id）：用表单里现填的连接参数登录
      if (req.method === "POST" && path === "/folders") {
        const body = (await readBody(req)) as {
          id?: string;
          email?: string;
          imapHost?: string;
          imapPort?: number;
          imapSecure?: boolean;
          username?: string;
          password?: string;
        };
        return json(res, 200, await previewFolders(ctx, body ?? {}));
      }

      const msgMatch = path.match(/^\/message\/([^/]+)$/);
      if (req.method === "GET" && msgMatch) {
        const detail = await messageDetail(ctx, decodeURIComponent(msgMatch[1]));
        if (!detail) return json(res, 404, { error: "消息不存在" });
        return json(res, 200, detail);
      }

      // 原文（2026-10-07）：
      // - GET  下载 .eml 原件（有原文时才算，否则 404）
      // - POST 按需取原文（truncated 的超大邮件：显式点击才下载一次，落盘并回填索引）
      const srcMatch = path.match(/^\/message\/([^/]+)\/source$/);
      if (srcMatch && req.method === "GET") {
        const id = decodeURIComponent(srcMatch[1]);
        const raw = readSource(ctx, id);
        if (!raw) return json(res, 404, { error: "没有原文（这封邮件只入库了索引）" });
        res.writeHead(200, {
          // 一律 octet-stream + attachment：.eml 里的 Content-Type 不受信（同附件端点的顾虑）
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${id.replace(/[^\w.-]+/g, "_").slice(0, 80)}.eml"`,
          "x-content-type-options": "nosniff",
        });
        return res.end(raw);
      }
      if (srcMatch && req.method === "POST") {
        return json(res, 200, await fetchTruncatedSource(ctx, decodeURIComponent(srcMatch[1])));
      }

      const threadMatch = path.match(/^\/message\/([^/]+)\/thread$/);
      if (req.method === "GET" && threadMatch) {
        const id = decodeURIComponent(threadMatch[1]);
        if (!messageOf(ctx, id)) return json(res, 404, { error: "消息不存在" });
        const names = contactNameMap(ctx.db);
        const items = threadMessageIds(ctx.db, id)
          .map((mid) => messageOf(ctx, mid))
          .filter((r): r is MessageRow => !!r)
          .map((r) => listItem(ctx, r, names));
        return json(res, 200, { current: id, items });
      }

      const attMatch = path.match(/^\/message\/([^/]+)\/attachment\/(\d+)$/);
      if (req.method === "GET" && attMatch) {
        const att = await attachmentContent(ctx, decodeURIComponent(attMatch[1]), Number(attMatch[2]));
        if (!att) return json(res, 404, { error: "附件不存在" });
        // 安全头决策见 attachment.ts：邮件里的 Content-Type 不受信，非白名单类型
        // 一律降级为 application/octet-stream + attachment（否则发信人可用一封
        // inline text/html 附件在站点源上执行脚本）
        const headers = resolveAttachmentHeaders(att);
        res.writeHead(200, {
          "content-type": headers.contentType,
          "content-disposition": headers.contentDisposition,
          ...headers.extraHeaders,
        });
        return res.end(att.content);
      }

      if (req.method === "POST" && path === "/send") {
        const input = (await readBody(req)) as SendInput;
        const account = ctx.accounts.get(input.accountId);
        const cred = ctx.credentials.get(input.accountId);
        if (!account || !cred) return json(res, 400, { error: `账号未配置：${input.accountId}` });
        const result = await withAccountLock(account.id, () => sendMessage(account, cred, input));
        // 来自草稿的发送：成功后删除该草稿（幂等；失败不拦——发送已成功）。
        // 服务器镜像副本同步清理（2026-10-06）：先读位置再删本地行；清理失败只记日志
        // （草稿已发出，不能因为清理失败而报错；阿里云侧最多留一个手动可删的副本）。
        if (input.draftId) {
          const ref = readDraftServerRef(ctx.db, input.draftId);
          deleteDraft(ctx.db, input.draftId);
          if (ref && ref.uid !== null) {
            deleteServerDraftCopy(ctx, ref).catch((err) =>
              console.error("[webmaild] 发送后清理服务器草稿副本失败：", err instanceof Error ? err.message : err)
            );
          }
        }
        return json(res, 200, result);
      }

      if (req.method === "POST" && path === "/flags") {
        const body = (await readBody(req)) as {
          messageId?: string;
          messageIds?: unknown;
          /** 视图口径的查询串（「全选全部匹配」）；见 `scopeMessageIds` */
          scope?: unknown;
          /** 「全部匹配」里逐行取消掉的那几封 Message-ID；见 `scopeMessageIds` */
          exclude?: unknown;
        } & FlagChange;
        if (body.seen === undefined && body.flagged === undefined) {
          return json(res, 400, { error: "缺少标记变更（seen / flagged）" });
        }
        // 批量（2026-10-07，多选）：messageIds 优先；单条仍用 messageId
        // 范围（2026-10-11「全选全部匹配」）：`scope` = 列表那串查询串，服务端自己按同一
        // 口径选行 —— 不走 messageIds（几千个 id 要物化、还要塞进一条 body）。
        // ⚠ 这条分支没有 500 封那条限：那是对**请求体**规模的上限，而这里目标集合是服务端
        //   自己算的，实际写回成本由 `setFlagsBatch` 的 UID 分块控制。
        if (typeof body.scope === "string") {
          const ids = scopeMessageIds(ctx, body.scope, body.exclude);
          if (ids.length === 0) return json(res, 200, { updated: 0, messages: 0, skipped: [] });
          return json(res, 200, await applyFlagsBatch(ctx, ids, body));
        }
        const ids = Array.isArray(body.messageIds)
          ? body.messageIds.filter((m): m is string => typeof m === "string" && m.length > 0)
          : [];
        if (ids.length > 0) {
          if (ids.length > 500) return json(res, 400, { error: "一次最多 500 封" });
          return json(res, 200, await applyFlagsBatch(ctx, ids, body));
        }
        if (!body.messageId) return json(res, 400, { error: "缺少 messageId" });
        return json(res, 200, await applyFlags(ctx, body.messageId, body));
      }

      if (req.method === "POST" && path === "/mark-all-read") {
        const body = (await readBody(req)) as { accounts?: unknown; folders?: unknown };
        const accounts = Array.isArray(body.accounts)
          ? body.accounts.filter((a): a is string => typeof a === "string" && a.length > 0)
          : [];
        // folders（2026-10-10 第九轮）：与列表查询同一个 `账号|路径` 写法，
        // 「垃圾」tab 传来它当前在看的垃圾文件夹 → 只清这些范围内的未读；
        // 不给 = 只清收件箱（收件 / 全部 / 发件 / 搜索那条路，行为与第六轮一致）
        const folders = Array.isArray(body.folders)
          ? body.folders.filter((f): f is string => typeof f === "string" && f.length > 0)
          : [];
        return json(res, 200, await markAllRead(ctx, accounts, folders));
      }

      if (req.method === "POST" && (path === "/move" || path === "/delete")) {
        const body = (await readBody(req)) as {
          copies?: CopyRef[];
          to?: string;
          scope?: unknown;
          /** 硬删除（不进回收站）：只用于「移出垃圾」里仅清理垃圾副本 */
          purge?: boolean;
          /** 「全部匹配」里逐行取消掉的那几封 Message-ID；见 `scopeMessageIds` */
          exclude?: unknown;
        };
        const op =
          path === "/move" ? "move" : body.purge === true ? "purge" : "delete";
        /**
         * 范围删除（2026-10-11「全选全部匹配」）：`scope` = 列表那串查询串，口径与列表所见一致。
         * 删的是这些邮件的**全部副本**（红线 8）。
         * ⚠ 服务端独立设一道上限（`MAX_SCOPE_DELETE_MESSAGES`）：删除不可撤销，按钮变灰只是
         *   提示，不是边界。超了直接拒，让「手滑删掉整个邮箱」在协议层就不可能发生。
         */
        if (typeof body.scope === "string") {
          if (op !== "delete") return json(res, 400, { error: "scope 只支持 delete" });
          const ids = scopeMessageIds(ctx, body.scope, body.exclude);
          if (ids.length === 0) return json(res, 200, { affected: 0 });
          if (ids.length > MAX_SCOPE_DELETE_MESSAGES) {
            return json(res, 400, {
              error: `一次最多删除 ${MAX_SCOPE_DELETE_MESSAGES} 封（当前匹配 ${ids.length} 封）`,
            });
          }
          const copies = ids.flatMap((id) =>
            copiesOf(ctx, id).map((c) => ({ accountId: c.account_id, folder: c.folder, uid: c.uid })),
          );
          return json(res, 200, await applyCopiesOp(ctx, copies, "delete"));
        }
        if (!Array.isArray(body.copies) || body.copies.length === 0) {
          return json(res, 400, { error: "缺少 copies" });
        }
        return json(res, 200, await applyCopiesOp(ctx, body.copies, op, body.to));
      }

      // 撤销「标为垃圾」/「移出垃圾」（2026-10-10）：把邮件从垃圾夹里搬走。
      // body `{ messageId, targets: [{ accountId, folder? }] }`：
      // - 撤销场景给 `folder`（搬走前那份 copies 的原文件夹）；
      // - 「垃圾」tab 的「移出垃圾」不给 → 默认搬回 INBOX（那里前端不知道原文件夹）。
      if (req.method === "POST" && path === "/unmove") {
        const body = (await readBody(req)) as { messageId?: unknown; targets?: unknown };
        if (typeof body.messageId !== "string" || body.messageId.length === 0) {
          return json(res, 400, { error: "缺少 messageId" });
        }
        const targets = Array.isArray(body.targets)
          ? (body.targets as { accountId?: unknown; folder?: unknown }[]).filter(
              (t): t is { accountId: string; folder?: string } =>
                typeof t?.accountId === "string" &&
                t.accountId.length > 0 &&
                (t.folder === undefined || typeof t.folder === "string")
            )
          : [];
        if (targets.length === 0) return json(res, 400, { error: "缺少 targets" });
        return json(res, 200, await undoJunkMove(ctx, body.messageId, targets));
      }

      if (req.method === "GET" && path === "/contacts") {
        const q = url.searchParams.get("q")?.trim() ?? "";
        return json(res, 200, { items: listContacts(ctx.db, q) });
      }

      // ---- 草稿（2026-10-06 建，2026-10-10 改为「服务商草稿文件夹 = 唯一事实源」）----
      // 列表按最近更新倒序。两种读法各有用处：
      // - `?refresh=1`：草稿箱打开时用——**去服务商那边对一遍**（手机写的新草稿由此进来、
      //   服务端删掉的从缓存清掉）。这是唯一的同步点；
      // - 不带 refresh：只读本地缓存——写信页高频调它来找回"同一原信的最新草稿"，
      //   每次登录一遍账号的代价不能压在那里。
      // `?kind=&kindRef=` 让写信页只取它关心的那一封，不必把整个草稿箱拉过去。
      if (req.method === "GET" && path === "/drafts") {
        let errors: { accountId: string; error: string }[] = [];
        if (url.searchParams.get("refresh") === "1") {
          const r = await refreshDraftBox(ctx);
          errors = r.errors;
        }
        const kind = url.searchParams.get("kind")?.trim();
        const kindRef = url.searchParams.get("kindRef")?.trim();
        const items =
          kind || kindRef ? findDrafts(ctx.db, { kind, kindRef }) : listDrafts(ctx.db);
        return json(res, 200, { items, errors });
      }
      if (req.method === "POST" && path === "/drafts") {
        const body = (await readBody(req)) as DraftInput;
        return json(res, 201, createDraft(ctx.db, body ?? {}));
      }
      const draftMatch = path.match(/^\/drafts\/([^/]+)$/);
      // 打开一封草稿：服务器草稿的正文/附件在这里**按需抓原文解析**（列表只用 envelope）
      if (draftMatch && req.method === "GET") {
        const draft = await readDraft(ctx, decodeURIComponent(draftMatch[1]));
        if (!draft) return json(res, 404, { error: "草稿不存在" });
        return json(res, 200, draft);
      }
      if (draftMatch && req.method === "PUT") {
        const body = (await readBody(req)) as DraftInput;
        const updated = updateDraft(ctx.db, decodeURIComponent(draftMatch[1]), body ?? {});
        if (!updated) return json(res, 404, { error: "草稿不存在" });
        return json(res, 200, updated);
      }
      if (draftMatch && req.method === "DELETE") {
        const id = decodeURIComponent(draftMatch[1]);
        // 服务器镜像副本先删（2026-10-06）：本地删掉后就没地方查 UID 了。
        // 真失败（网络/认证）→ 502 且**保留本地草稿**（用户可重试，两端不出现
        // 「本地没了、阿里云还在」的漂移）；uidvalidity 变化（邮箱被重建、不能按
        // 旧 UID 安全删）与从未投递过不算失败，照常删本地。
        const ref = readDraftServerRef(ctx.db, id);
        if (ref) {
          const r = await deleteServerDraftCopy(ctx, ref);
          if (!r.deleted && r.reason !== "never-mirrored" && r.reason !== "uidvalidity" && r.reason !== "account-missing") {
            return json(res, 502, { error: `服务器草稿删除失败：${r.reason ?? "未知"}` });
          }
        }
        deleteDraft(ctx.db, id);
        return json(res, 200, { ok: true });
      }

      // 自动收录：通信过但未保存进通讯录的地址（按频次排序，排除自己各账号）
      if (req.method === "GET" && path === "/contacts/known") {
        const own = new Set([...ctx.accounts.values()].map((a) => a.email.toLowerCase()));
        const items = listKnownSendersExcluding(ctx.db, own, {
          q: url.searchParams.get("q") ?? "",
          limit: parseLimit(url.searchParams.get("limit")),
        });
        return json(res, 200, { items });
      }

      // 写信自动补全：已保存联系人在前，自动收录在后
      if (req.method === "GET" && path === "/contacts/suggest") {
        const own = new Set([...ctx.accounts.values()].map((a) => a.email.toLowerCase()));
        return json(res, 200, suggestContacts(ctx.db, own, url.searchParams.get("q") ?? ""));
      }

      // 服务商默认签名导入（2026-10-29）：按校验码在收件箱找到「发给自己的那封信」，
      // 校验发件人后把正文（去掉校验行）作为签名返回。站点代理层已做 owner 保护。
      if (req.method === "POST" && path === "/signature/import") {
        const body = (await readBody(req)) as { accountId?: string; code?: string };
        if (!body.accountId?.trim() || !body.code?.trim()) {
          return json(res, 400, { error: "缺少 accountId / code" });
        }
        return json(res, 200, await importProviderSignature(ctx, body.accountId, body.code));
      }

      // 签名图片（公开资源，收件人邮件里的 <img> 要能直接加载；随机文件名不可枚举）
      if (req.method === "GET" && path.startsWith("/signature-asset/")) {
        const file = decodeURIComponent(path.slice("/signature-asset/".length));
        if (!/^[a-f0-9]{32}\.(png|jpe?g|gif|webp)$/i.test(file)) {
          return json(res, 404, { error: "not found" });
        }
        let data: Buffer;
        try {
          data = readFileSync(join(ctx.dataDir, "signature-assets", file));
        } catch {
          return json(res, 404, { error: "not found" });
        }
        const ext = file.split(".").pop()!.toLowerCase();
        const type =
          ext === "png" ? "image/png"
          : ext === "gif" ? "image/gif"
          : ext === "webp" ? "image/webp"
          : "image/jpeg";
        res.writeHead(200, {
          "content-type": type,
          "content-length": String(data.length),
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        });
        res.end(data);
        return;
      }

      if (req.method === "POST" && path === "/contacts") {
        const body = (await readBody(req)) as { name?: string; email?: string; note?: string; account?: string };
        if (!body.email?.trim()) return json(res, 400, { error: "缺少 email" });
        return json(res, 201, createContact(ctx.db, { name: body.name, email: body.email, note: body.note, account: body.account }));
      }

      const contactMatch = path.match(/^\/contacts\/([^/]+)$/);
      if (contactMatch && req.method === "PATCH") {
        const body = (await readBody(req)) as { name?: string; email?: string; note?: string; account?: string };
        const updated = updateContact(ctx.db, decodeURIComponent(contactMatch[1]), body);
        if (!updated) return json(res, 404, { error: "联系人不存在" });
        return json(res, 200, updated);
      }
      if (contactMatch && req.method === "DELETE") {
        const removed = deleteContact(ctx.db, decodeURIComponent(contactMatch[1]));
        if (!removed) return json(res, 404, { error: "联系人不存在" });
        return json(res, 200, { ok: true });
      }

      if (req.method === "POST" && path === "/sync") {
        const body = (await readBody(req)) as { accountId?: string };
        return json(res, 200, await runSync(ctx, body.accountId));
      }

      return json(res, 404, { error: `未知端点：${req.method} ${path}` });
    } catch (err) {
      if (err instanceof ContactError) return json(res, err.status, { error: err.message });
      if (err instanceof AccountError) return json(res, err.status, { error: err.message });
      const message = err instanceof Error ? err.message : String(err);
      return json(res, 500, { error: message });
    }
  });
}
