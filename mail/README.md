# mailagentd · 邮件抓取与索引 + 受限工具面

MAIL-AGENT.md 第八节第 1、3、4、5 步的实现。独立包、独立进程：agent 侧的邮件凭据只落在本进程（文档 5.3 第一条）。

> **仓库说明**：本仓库（`shaoyuanyu/ysy-mail-agent`）是 mail-agent 的**源码与镜像**仓库，2026-12-12 从 `ysy-homepage-webmail` 的 `mail/` 拆出（带历史）。站内邮箱后端 webmaild 仍在 `ysy-homepage-webmail`，它运行时 import 本包的源码——主仓库的部署流水线在给 webmail 仓库打 `release-v*` 标签前，会把本仓库的源码快照进它的 `mail/`（见主仓库 `deploy.yml`）。邮件系统的设计文档在主仓库 `ysy-homepage-web` 的 `MAIL-AGENT.md`。

**边界**：对外部数据源与 `me@` 只读——打开邮箱一律 `EXAMINE`，取正文一律 `BODY.PEEK[]`；包内写调用只有两个落点：`flags.ts`（唯一 `STORE`，3.5）与 `send.ts`（唯一 `APPEND`/SMTP，只写 `agent@` 自己的「已发送」，3.3/3.4）。`test/audit.test.ts` 把这条审查项机器化（扫源码断言落点唯一），删光实现也会红（防假绿）。

## 结构

| 文件 | 职责 |
|---|---|
| `src/config.ts` | 账号注册表与凭据加载（`accounts.json` / `credentials.json` / CalDAV 段） |
| `src/db.ts` | SQLite schema：`folders`（增量状态机）/ `messages` / `copies` / `messages_fts`（trigram）；`resolveMessageKey`（工具面 messageId 宽容归一） |
| `src/imap.ts` | IMAP 读取原语：EXAMINE 打开（**已开着同一文件夹则跳过**）、增量 meta（**不含 ENVELOPE**，见 MAIL-AGENT.md 4.17.2）、`fetchEnvelopes`（只给没有原文的超大邮件用）、PEEK 取原文、FLAGS 回读 |
| `src/mime.ts` | **精简原文**（2026-10-08 附件门控）：按原结构**剪枝**（`pruneTree`：容器类型/层次保真，拍平会让 text+html 被拼成一段纯文本）、拼一份合法 MIME（`buildTrimmedSource`）、算附件清单（`planParts`）、按传输编码解码按需取回的部件（`decodePartPayload`）。纯函数，单测 13 条 |
| `src/message.ts` | MIME 解析与入库：`messages` 按 Message-ID 单份（库键 `mid:<裸id小写>`），副本落 `copies`，幂等；`pruneOrphanMessages()` = **集合化**清理已无副本的邮件与 FTS 行（逐封删 FTS 是 O(n²)，见 webmail README 的事故记录）；`removeEmlFiles()` 在事务提交后回收原文文件 |
| `src/fetcher.ts` | 增量同步 + **首轮倒序分块回填**（2026-10-08）：新账号从最新 UID 往下逐块抓（最新优先）、逐块落游标（重启续抓）、一次 FETCH 取一批原文；UIDVALIDITY 变化重建、大小阈值、标记回读窗口 90 天 |
| `src/idle.ts` | IDLE 监听：exists 事件唤醒、3 分钟兜底轮询（**有待回填时改用 1.5 秒回填节拍**，且回填轮不重跑标记回读）、指数退避重连、AbortSignal 停机 |
| `src/search.ts` | 搜索封装：≥3 字符走 trigram `MATCH`，1~2 字符走 `LIKE` 兜底；结果按 `date DESC, message_id DESC` 排序（与列表同口径，`LIMIT` 与排序同一条 SQL） |
| `src/ledger.ts` | `agent.db`：`tool_ledger`（只追加台账，工具层写、不可绕过）+ `pending_sends`（发信闸门队列，含 MIME 字节） |
| `src/flags.ts` | **全包唯一 STORE**（3.5）：只碰 `\Seen`/`\Flagged`、`+FLAGS`/`-FLAGS`、`uid: true`、索引外消息拒绝、多副本一起写、前值/后值落台账；账号级互斥锁（`withAccountLock`） |
| `src/send.ts` | `send_as_agent` + 发信闸门（3.7）：白名单直发，白名单外进 `pending_sends`；确认/丢弃走 HTTP 端点（非 MCP 工具）；MailComposer 构造一次 MIME → SMTP 与 `APPEND` 同一份字节（红线 6）；`\Sent` 探测不到拒发（红线 5） |
| `src/events.ts` | `create_event`：写主站 CalDAV `agent-schedule` 集合（Radicale MKCOL/PUT，ICS 手工构造 + RFC 5545 转义折行） |
| `src/reader.ts` | `read_message` / `get_attachment`：本地索引 + `.eml` 组装详情（eml_path 相对 dataDir，读取必须拼） |
| `src/tools.ts` | 8 个固定工具的定义与 `callTool` 分发（每次调用先落台账，成功/失败都记） |
| `src/mcp.ts` | 工具面 HTTP 服务：`POST /mcp`（MCP streamable HTTP，无状态）+ `GET /health` `/ledger` `/pending-sends` + `POST /pending-sends/:id/confirm|discard` + `/agent/*` 只读视图（第 5 步），绑 `127.0.0.1:9711`（`MAIL_AGENT_HOST` / `MAIL_AGENT_TOOLS_PORT` 可调） |
| `src/agentview.ts` | `/agent/*` 只读视图的查询逻辑（第 5 步）：timeline / message 详情 / .eml / rfc822 展开 / judgments / reasoning——只查 mail.db + agent.db，无写路径 |
| `src/index.ts` | 入口：`--once` 单轮同步（**并把首轮回填一直泵到铺满**）；无参数进入 IDLE 常驻并挂起工具面 |

## 数据目录

`MAIL_AGENT_DATA_DIR`（缺省 `cwd/data/mail`）：

```
accounts.json      账号注册表（id/显示名/地址/服务商/颜色/IMAP 主机端口/文件夹白名单/启用；
                   agent 账号另有 isAgent + smtpHost/smtpPort/smtpSecure；顶层 caldav 段供 create_event）
credentials.json   凭据（按账号 id 索引；caldav 键存 Radicale 用户名密码；chmod 600，勿入库）
mail.db            SQLite 索引（WAL）——纯原始邮件索引
agent.db           工具层/模型产物库（台账 + 待确认队列 + tasks 任务队列 + judgment/reasoning）
eml/               原文留存（sha1(message_id).eml；超 50MB 只存元数据，MAIL_AGENT_MAX_SOURCE_BYTES 可调）
```

## 受限工具面（第 3 步）

agent 只能调这 8 个工具——**没有删除、移动、EXPUNGE 的函数**，「不能删邮件」靠没有这个函数而不是提示词：

`list_accounts`（不含凭据）/ `search_messages`（trigram 模糊）/ `read_message`（正文截断 5 万字符）/ `get_attachment`（>10MB 拒绝）/ `set_flags`（3.5 全部约束）/ `send_as_agent`（3.7 闸门）/ `get_ledger`（台账只读）/ `create_event`（CalDAV）

- **messageId 宽容归一**：库键（`mid:…`/`auto:…`）直通；裸 Message-ID（`<x@y>` 或 `x@y`，大小写不敏感）自动补 `mid:` 前缀；查不到即拒绝（3.5 的「只接受索引里已存在的值」在入口处落实）。
- **写操作的 IMAP 连接策略**：不碰抓取器的 IDLE 连接；`set_flags` 与 `APPEND` 各开短时第二条连接，账号级互斥、用完即断（红线 10 的补充，5.3）。
- **确认不 exposed 成 MCP 工具**：`/pending-sends/:id/confirm|discard` 只在 HTTP 端点上，agent 不能自己给自己的外发开闸（3.7）。
- **UID 错位防护**：`set_flags` 写每个副本前，先取服务端 envelope 核对 UID 仍指向同一 Message-ID，错位即跳过（等下轮同步重建）。

## agent worker 池与产物（第 4 步）

- **worker 池在 mailagentd 进程内**（并发缺省 3，`MAIL_AGENT_WORKER_CONCURRENCY` 可调），但**工具调用一律经 MCP client 走 HTTP 自连**（`127.0.0.1:9711`）：worker 侧模块（`worker/judge/model/queue`）不 import 凭据/IMAP/SMTP，audit 测试扫 import 清单锁定，将来拆独立容器零代码改动。
- **任务队列 = `agent.db` 的 `tasks` 表**：原子领取靠一条 `UPDATE ... WHERE id = (SELECT ... ORDER BY priority DESC, id LIMIT 1) RETURNING`（better-sqlite3 同步 API 单进程天然串行）；失败指数退避 `run_after`（2^attempts 分钟），3 次后标 `failed`。
- **触发接线（`trigger.ts`）**：入库新邮件 → 指令认证 → 投任务。**只处理 `created = true` 的邮件**（多副本重复入库不重复投，指令邮件尤其不能执行两次）。
- **指令认证（`auth.ts`，3.6）**：From 在白名单（注册表里除 agent 外的账号地址）+ SPF/DKIM **双双通过**（mailauth 自验，`trustReceived: true` 从 Received 链取第一跳验 SPF），不依赖服务商的 `Authentication-Results`；认证异常一律按普通邮件处理（宁可误判为 judge）。`resolver` 可注入 DNS 解析器，测试离线可跑。
- **judge**：`generateObject` + zod → `verdict(important|normal|noise)` + `labels[]` + `confidence` + 一句话说明；`judgment` 一封信一行（重判覆盖），`reasoning` 一次处理一行（只追加）；labels 含 `event` 时经 MCP `create_event` 写日历（写失败不影响判定落库）。
- **command**：指令正文 → `generateText` + MCP tools + `stopWhen: stepCountIs(10)` 多轮工具调用 → 回执经 `send_as_agent` 发给指令来源（白名单内直发）。
- **report**：每日 21:00（`model.reportHour` 可配）汇总当日判定分布 + 重要清单 + 待确认队列提醒，发 `me@`。
- **模型配置**：`accounts.json` 顶层 `model` 段（`baseURL`/`model`/`reasoningEffort`/`reportHour`），apiKey 在 `credentials.json` 的 `model` 键；provider 一律 `@ai-sdk/openai-compatible`（DeepSeek/Kimi/GLM 同端点形态）。`reasoningEffort`（`low`/`high`/`max`）经 `providerOptions` 落成请求体的 `reasoning_effort`，缺省不传、由服务端默认决定（DeepSeek 思考模式默认 high）。**未配置 model 段时 worker 池不启动，任务照常入库，配置后重启即消费**。
- **模型客户端可注入**：worker/judge 只认 `LanguageModel` 实例——生产 `createModel()` 走 AI SDK，测试注入 `MockLanguageModel`，模型层测试不依赖外部 API。
- **prompt_version 是代码常量**（`JUDGE_PROMPT_VERSION` 等），改提示词时递增，随判定落库（5.2「当时为什么这么判」可答）。

## `/agent/*` 只读视图（第 5 步）

`/mail/agent` 前端的数据通路（4.5：前端读 agent 导出的只读视图，不直连 agent 的库）。挂在 `mcp.ts` 的同一 HTTP 服务上，**一律 GET**（待确认队列的 confirm/discard 是人操作，仍走 POST）：

- `GET /agent/timeline`：agent 账号全部副本合并时间线（收 + 发），方向按 from 是否 agent 地址；`(date, message_id)` 游标分页（`?limit=&before=`）。
- `GET /agent/message/<key>`：原始头部块（折行保持）+ MIME 结构 + 附件列表 + text 正文 + copies + judgment 摘要 + reasoning 计数——**推理本体不在内**（5.2：只在展开单封信时才拉）。messageId 同样经 `resolveMessageKey` 宽容归一，且该信必须在 agent 账号有副本（入口 = agent 视角）。
- `GET /agent/message/<key>/eml`：原件字节下载（`content-type: message/rfc822` + content-disposition），不经二次序列化。
- `GET /agent/message/<key>/rfc822/<index>`：就地展开 `message/rfc822` 附件，返回同构的头部 + 结构 + 正文（4.3：汇报里附的原始邮件当场可核）。
- `GET /agent/judgments` / `GET /agent/reasoning?message=<key>`：判定列表（关联 subject/from/date）与该信全部推理行。
- 台账与待确认在 `/agent` 下再挂一份（`/agent/ledger` `/agent/pending-sends`）：前端只跟 `/agent/*` 一条通路打交道。
- **展示原则（4.4）**：正文只给 `text/plain` 原文；只有 HTML 时给 sanitize 后的纯文本（`allowedTags: []`），结构里标注 html part——不渲染 HTML、不加载任何远程内容。

## 命令

```bash
pnpm install --ignore-workspace   # 独立包安装（better-sqlite3 需源码编译：node-gyp + g++ + python3）
pnpm sync                         # 单轮同步（--once）
pnpm start                        # 常驻：单轮后进入 IDLE 监听 + 工具面（127.0.0.1:9711）
pnpm test                         # 测试（集成用例需要容器：CONTAINER_BIN=podman pnpm test）
pnpm typecheck
```

## 测试（132 条，test/）

集成用例对真实 Dovecot 容器断言，本机用 rootless podman（`CONTAINER_BIN=podman`），CI 用 docker：

- **PEEK 常驻断言（7.1）**：抓取前后服务端 `\Seen` 集合逐封一致——这一步不过，后面都不许走。
- 幂等（重复同步 +0）、增量（新邮件到达入库）、标记回读（服务端置 `\Seen` 同步回本地）。
- **附件门控（`test/partial-fetch.test.ts`，6 条 + `test/mime.test.ts`，13 条，2026-10-08）**：真 Dovecot 上验证——附件字节**确实没下载**（存下来的 `.eml` 里搜不到附件载荷）、正文与 cid 内嵌图照常可读、**清单序号与整封解析一致**（补取整封后不会点错文件）、只有大正文的邮件正文完整、agent 侧 `read_message`/`get_attachment` 能按需取回并**按 base64 解码**。`mime.test.ts` 是纯函数单测（保留/丢弃规则、头部过滤、拼出来的字节能被 mailparser 解析回原样、非 ASCII 文件名、**嵌套结构保真**）。真机 QQ 上还做过一次完整对照：8 封 >500KB 的邮件里清单序号 **8/8** 与整封解析一致，字节 30.4MB → 0.9MB（省 97%）。
- **超大邮件（`test/oversized.test.ts`，1 条，2026-10-08）**：把 `MAIL_AGENT_MAX_SOURCE_BYTES` 压到 1 字节，让**所有**邮件走「只存元数据」那条路（红线 12）——库里没有原文、`truncated=1`，但**主题 / 发件人 / 日期必须完整**。它锁的是性能改动引入的新路径：例行元数据遍不再取 `envelope`（真机实测 15ms/封，占满整遍），没有原文的邮件由 `fetchEnvelopes()` 单独补信封。反向验证过：去掉补信封那一步，这条用例立刻报「主题为空」。
- **首轮回填（`test/backfill.test.ts`，7 条，2026-10-08）**：`MAIL_AGENT_BACKFILL_CHUNK=1` 把块压到最小，逐块断言——第一块吃的是**最新**那封、游标逐块递减、**关库重开（模拟重启）后从游标续抓**、铺满后进度归零且再同步 0 封、回填完成后新邮件走增量（进 `ingested`）、回填途中新到的邮件当轮即入库（不等历史抓完）。最后一条是**残留同步状态的自愈**：水位线还在（`last_seen_uid = 6711`）而本地一封副本都没有（删过账号）时，必须当作从未同步过重来——否则服务端几千封全被当成「早就抓过了」，一封信都不下来（红线 22、MAIL-AGENT.md 4.17.1）。
- UIDVALIDITY 变化后重建该文件夹索引，孤儿 message 一并清理。
- IDLE 唤醒（新邮件 631ms 入库，不等兜底轮询）与优雅停机。
- trigram 模糊搜索 7 条（`test/search.test.ts`；含 2026-11-11 的结果排序：按日期倒序、`limit` 取最近 N 封）。
- **audit（5 条）**：源码扫描——STORE 只在 `flags.ts`（且无整体替换语义）、APPEND/SMTP 只在 `send.ts`、全包无 EXPUNGE/MOVE/DELETE、`flags.ts` 之外的 `mailboxOpen` 一律 readOnly、**worker 侧模块不 import 凭据/IMAP/SMTP/工具面服务端（5.3）**。
- **flags（4 条）**：多副本一起写、前值/后值落台账、`\Answered` 不受影响、索引外消息与空 change 拒绝。
- **send（7 条）**：白名单直发且 SMTP 与留底字节一致；白名单外进队列、确认原样发出、丢弃永不发出、重复处理拒绝；cc 外发同样触发闸门；找不到「已发送」拒发且 SMTP 不发出。
- **events（6 条）**：ICS 构造（UTC 化、转义、缺省 end）、MKCOL 建集合路径、PUT 失败落失败台账。
- **tools（12 条）**：MCP `tools/list` 恰好 8 个工具、无凭据字段泄漏、search→read 链路、宽容归一、失败调用落台账、`/ledger` `/pending-sends` `/health` 形状、confirm 对不存在 id 的报错、未知端点 404。
- **auth（18 条）**：白名单不含 agent 自己；SPF/DKIM 双过才是指令；From 不在白名单/SPF 伪造/缺 DKIM/签名后篡改正文都不是指令；DNS 全灭按普通邮件处理。
- **queue（5 条）**：领取顺序 command > report > judge、`run_after` 未到期不领、领取置 running 且 attempts+1、失败退避重投三次后 failed、计数汇总。
- **judge（3 条）**：结构化判定 + 推理文本 + token 数；模型不给推理时 reasoningText 为 null（两种文本分开存）；judgment 重判覆盖、reasoning 只追加。
- **model（4 条）**：model 段 + apiKey 齐备才返回配置、reportHour 缺省 21、baseURL 尾斜杠归一、`createModel` 不发请求。
- **worker（4 条，真实 Dovecot + MCP 自连 + MockLanguageModel）**：judge 全链路（read_message 经 MCP → judgment/reasoning 落库 + 台账）、judge 出 event 写 CalDAV、command 多轮工具调用 + 回执发给指令来源、report 汇总 + 待确认提醒发 reportTo。
- **agentview（8 条）**：时间线收发合并与方向、游标分页；详情的原始头部/结构/text 正文（无渲染产物）；.eml 原件字节逐字一致（CRLF 保留）；rfc822 就地展开（含 HTML 的 inner 只给纯文本、远程 <img> 不在返回里）；rfc822 越界与非 rfc822 附件 404；索引外与「只在别的账号有副本」均 404；judgments 关联 subject/from、reasoning - **thread（7 条）**：Message-ID 规范化（去尖括号/小写/补 `mid:` 前缀）、References/In-Reply-To 引用链拼合、不动点扩展、带引号精确匹配防误命中、ingest 回填 refs_json 与存量 backfill。
- **health（7 条，5.5）**：连续失败计数达阈值（默认 3，`MAIL_AGENT_ALERT_FAILURES` 可覆盖）进入告警态、成功抓取记录 lastOk 并清除 lastError、连接成功清零失败计数、任一账号告警则整体 `ok=false`。

容器约定：不挂 maildir 卷（rootless 下 userns 映射会让 dovecot 起不来），投放走 IMAP `APPEND`，重建 UIDVALIDITY 走 `exec rm -rf /srv/mail/<user>`。dovecot 的 UIDVALIDITY 是秒级时间戳，重建后须跨秒再投放。发信用例需要 `Sent` 的 special_use 标志位（`startDovecot(name, { specialUse: true })`）。SMTP 接收端用 `test/smtp-sink.ts`（smtp-server 内存桩）。**宿主端口必须预先抢占固定（`pickFreePort`），勿用 `-p 127.0.0.1::143` 的随机分配**——docker 在 restart 时会为宿主端口 0 的映射重新随机分配（podman 不会），UIDVALIDITY 用例 restart 后拿着旧端口必 ECONNREFUSED（第 4 步实测踩中，白等 90s waitReady 超时）。

## 实现经验（都是实测踩过的）

1. **imapflow 流式 `fetch` 未耗尽时，在同一连接上发新命令会死锁**（单 socket 命令串行）。`listNewMeta` / `listFlagsSince` 因此先把结果收集成数组再返回，`fetchSource` 在流外调用。
2. **IMAP `UID n:*` 永远至少命中最后一封**（RFC 3501：`*` 即最大 UID，与 n 无关）——增量必须自行 `uid > lastSeenUid` 过滤，否则每轮重抓最后一封。
3. `connectAccount` 显式 `socketTimeout: 30s`：服务端无响应时 fast-fail，无限挂起是最差的失败模式。
4. SQLite `changes()` 对值不变的 `UPDATE` 也记匹配数——「标记更新」计数加 `flags != ?` 条件才表示真实变化。
5. **库键 ≠ envelope 的 Message-ID**：`messages.message_id` 是 `mid:<裸id小写>`（去尖括号）；工具面收到的 messageId 必须经 `resolveMessageKey` 归一，`set_flags` 核对服务端 envelope 时两边都要先归一裸形态再比（第 3 步实测踩中：直查裸 id 永远落空）。
6. **eml_path 是相对 dataDir 的路径**，读原文必须 `join(dataDir, row.eml_path)`——直接 `readFileSync(eml_path)` 依赖进程 cwd，工具面与同步进程 cwd 不同就 ENOENT。
7. Dovecot 会给新投递的邮件带会话级 `\Recent` 标记——断言 flags 时只关心 `\Seen`/`\Flagged` 的有无，别逐字比对。
