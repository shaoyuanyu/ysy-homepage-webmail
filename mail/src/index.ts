import { join } from "node:path";
import { loadAccounts, loadCaldav, loadCredentials, loadModel, mailDataDir } from "./config.js";
import { openDb } from "./db.js";
import { hasPendingBackfill, syncAccount } from "./fetcher.js";
import { markSyncOk } from "./health.js";
import { watchAccount } from "./idle.js";
import { isLoopbackHost } from "./internal-key.js";
import { agentDbPath, openAgentDb, type AgentDb } from "./ledger.js";
import { createToolsServer, TOOLS_PORT } from "./mcp.js";
import { backfillRefs } from "./message.js";
import { createModel, modelProviderOptions } from "./model.js";
import { enqueueTask } from "./queue.js";
import { enqueueForIngested } from "./trigger.js";
import type { AccountConfig, SyncResult } from "./types.js";
import { WorkerPool } from "./worker.js";

const dataDir = mailDataDir();
const once = process.argv.includes("--once");

/** 监听地址：缺省回环（本机信任边界）；容器/私有网络部署时由 MAIL_AGENT_HOST 覆盖（如 0.0.0.0） */
const HOST = process.env.MAIL_AGENT_HOST ?? "127.0.0.1";
/**
 * 工具面的内部密钥（站点代理注入 `x-internal-key`）。绑非回环地址时必填：
 * 工具面包含 `send_as_agent` 与待确认队列的确认/丢弃端点，不能只靠网络隔离。
 */
const INTERNAL_KEY = process.env.MAIL_AGENT_INTERNAL_KEY ?? "";
/** worker 自连工具面的目标：监听 0.0.0.0 时回落回环（0.0.0.0 不是可连接的目标地址） */
const SELF_HOST = HOST === "0.0.0.0" ? "127.0.0.1" : HOST;

const db = openDb(join(dataDir, "mail.db"));
const agentDb = openAgentDb(agentDbPath(dataDir));

// 存量回填 refs_json / has_attach（4.7，幂等）
backfillRefs(db, dataDir).then((r) => {
  if (r.updated || r.failed) {
    console.log(`[mailagentd] refs 回填：更新 ${r.updated} 行，失败 ${r.failed} 行`);
  }
});
const accounts = loadAccounts(dataDir).filter((a) => a.enabled);
const creds = loadCredentials(dataDir);
const caldav = loadCaldav(dataDir);
const modelCfg = loadModel(dataDir);

if (accounts.length === 0) {
  console.error("accounts.json 中没有启用的账号");
  process.exit(1);
}

/** agent worker 池（5.1）：配置了 model 段 + apiKey 才启用；未配置时任务仍入库，配置后重启即消费 */
const pool = modelCfg ? buildPool(agentDb, accounts, modelCfg) : null;

function buildPool(
  adb: AgentDb,
  accts: AccountConfig[],
  cfg: { baseURL: string; model: string; apiKey: string; reasoningEffort?: "low" | "high" | "max" }
): WorkerPool {
  const reportTo = accts.find((a) => !a.isAgent)?.email;
  if (!reportTo) throw new Error("accounts.json 没有非 agent 账号作为汇报收件人（reportTo）");
  return new WorkerPool({
    agentDb: adb,
    mcpUrl: `http://${SELF_HOST}:${TOOLS_PORT}/mcp`,
    internalKey: INTERNAL_KEY,
    model: createModel(cfg),
    modelName: cfg.model,
    providerOptions: modelProviderOptions(cfg.reasoningEffort),
    reportTo,
  });
}

/** 触发接线：新邮件 → 指令认证 → 投任务（3.6 / 5.1）；投完唤醒 worker */
async function onIngested(results: SyncResult[]): Promise<void> {
  const n = await enqueueForIngested({ db, agentDb, dataDir, accounts, results });
  if (n.judge + n.command > 0) {
    console.log(
      `投任务：judge ${n.judge}、command ${n.command}${n.skipped > 0 ? `（跳过重复入库 ${n.skipped}）` : ""}`
    );
    pool?.notify();
  }
}

/** 每日汇报定时器：到点投 report 任务并唤醒 worker（3.7 的待确认提醒随汇报走） */
function startReportTimer(adb: AgentDb, p: WorkerPool, reportHour: number): void {
  const scheduleNext = (): void => {
    const now = new Date();
    const next = new Date(now);
    next.setHours(reportHour, 0, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    const timer = setTimeout(() => {
      enqueueTask(adb, "report");
      p.notify();
      scheduleNext();
    }, next.getTime() - now.getTime());
    timer.unref(); // 不单独阻止进程退出
  };
  scheduleNext();
}

for (const account of accounts) {
  const cred = creds[account.id];
  if (!cred) {
    throw new Error(`credentials.json 缺少账号 ${account.id} 的凭据`);
  }
  let results: SyncResult[];
  try {
    results = await syncAccount(db, dataDir, account, cred);
  } catch (err) {
    // 单账号首轮同步失败不能拖垮整个进程（2026-12-11 真机实测：南科大 IMAP 的一次 UID FETCH 卡住
    // 30s → imapflow socketTimeout 关连接 → 拒绝的 NoConnection 沿 await 链冒到顶层 await → 进程
    // 退出，systemd 反复重启、工具面一直起不来）。这里接住并继续：IDLE 循环（idle.ts）本来就会
    // 退避重连补抓，失败的账号下一轮自己恢复。
    console.error(
      `[${account.id}] 首轮同步失败（IDLE 循环会重试）：${err instanceof Error ? err.message : String(err)}`
    );
    continue;
  }
  markSyncOk(account.id);
  for (const r of results) {
    console.log(
      `[${r.accountId}] ${r.folder}: +${r.fetched} 封, 标记更新 ${r.flagsUpdated}${r.rebuilt ? ", 已重建" : ""}` +
        (r.backfillRemaining > 0 ? `，历史回填剩余 ${r.backfillRemaining} 封` : "")
    );
  }
  // `--once` = 把这次同步做完：首轮是倒序分块回填（一次一块，见 fetcher.ts），
  // 只跑一轮会停在「最新那几十封」。这里持续泵到铺满为止——单块很小，
  // 每块打一行进度，Ctrl-C 也能安全中断（游标已落库，下次接着来）。
  // ⚠ 回填块不算「新邮件」，不进触发接线（onIngested 只吃增量）。
  // 常驻模式下由 IDLE 循环的回填节拍负责，这里不额外泵。
  if (once) {
    let pumped = 0;
    while (hasPendingBackfill(db, account.id)) {
      const more = await syncAccount(db, dataDir, account, cred, undefined, { mode: "backfill" });
      const n = more.reduce((sum, r) => sum + r.backfilled, 0);
      const left = more.reduce((sum, r) => sum + r.backfillRemaining, 0);
      pumped += n;
      if (n === 0 && left > 0) {
        console.error(`[${account.id}] 历史回填卡住（本轮 0 封、剩余 ${left} 封），停止泵送`);
        break;
      }
      if (n > 0) {
        console.log(`[${account.id}] 历史回填 +${n} 封（累计 ${pumped}），剩余 ${left} 封`);
      }
    }
  }
  await onIngested(results);
}

if (!once) {
  if (!isLoopbackHost(HOST) && !INTERNAL_KEY) {
    throw new Error(
      `MAIL_AGENT_HOST=${HOST} 绑定的不是回环地址，但 MAIL_AGENT_INTERNAL_KEY 为空——` +
        "任何能连上该端口的人都能使用工具面（含 send_as_agent 与待确认队列）。" +
        "请在 mailagentd 与站点两侧同时配置同一个密钥。"
    );
  }
  console.log("进入 IDLE 监听（Ctrl-C 退出）");
  const toolsServer = createToolsServer(
    { db, agentDb, dataDir, accounts, creds, caldav },
    { internalKey: INTERNAL_KEY }
  );
  toolsServer.listen(TOOLS_PORT, HOST, () => {
    console.log(`受限工具面（MCP）已监听 ${HOST}:${TOOLS_PORT}`);
    if (pool && modelCfg) {
      const concurrency = Number(process.env.MAIL_AGENT_WORKER_CONCURRENCY ?? 3);
      void pool.run(concurrency);
      console.log(`agent worker 池已启动（模型 ${modelCfg.model}，并发 ${concurrency}）`);
      startReportTimer(agentDb, pool, modelCfg.reportHour);
    } else {
      console.log("未配置 model 段与 apiKey：agent worker 池不启动（任务仍会入库，配置后重启即消费）");
    }
  });
  await Promise.all([
    ...accounts.map((a) => {
      const cred = creds[a.id];
      if (!cred) throw new Error(`credentials.json 缺少账号 ${a.id} 的凭据`);
      return watchAccount(db, dataDir, a, cred, undefined, (results) =>
        void onIngested(results).catch((err) => console.error("投任务失败", err))
      );
    }),
    new Promise<void>((resolve) => toolsServer.on("close", resolve)),
  ]);
}
