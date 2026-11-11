# webmaild · 站内 webmail 后端

MAIL-AGENT.md 第八节第 2 步的后端部分（架构见文档 4.6）。独立包、独立进程：正常 webmail 的写操作（任意 `STORE` / `MOVE` / `EXPUNGE` / `APPEND` / SMTP）全部只存在于本包；`mail/` 包保持只读，本包 import 它的纯读取模块。

## 结构

| 文件 | 职责 |
|---|---|
| `src/types.ts` | `WebmailAccount`（共享注册表结构 + SMTP 字段）、`SendInput` 等 |
| `src/config.ts` | 账号注册表与凭据加载（`accounts.json` / `credentials.json`） |
| `src/write.ts` | IMAP 写操作：`setFlags` / `setFlagsBatch`（`+FLAGS`/`-FLAGS`，批量时一个文件夹一次 `STORE`）、`applyFlagChange`（本地索引重算的纯函数）、`detectSentFolder` / `detectTrashFolder` / `detectDraftsFolder` / `detectJunkFolder`、`appendRaw`、`moveUid`、`deleteUid` |
| `src/send.ts` | 发信：MailComposer 构造一次 → SMTP 与 `APPEND` 用同一份字节（红线 6）；先探测「已发送」再发信 |
| `src/render.ts` | HTML 邮件渲染管线：sanitize-html + 远程内容白名单 + cid 重写 + style 里的 url() 剥除（4.4） |
| `src/api.ts` | HTTP API（node:http，绑 `127.0.0.1:9710`，`WEBMAIL_HOST` / `WEBMAIL_PORT` 可调）；账号级互斥锁（红线 10：每账号同一时刻一条 IMAP 连接）；同步轮 `runSync` 与「收到新邮件」的判据（`lastNewMail`：只认收件箱的增量，并排除用户自己搬动的信） |
| `src/accounts.ts` | 账号增删（4.11）：`normalizeAccountInput` 纯校验/归一 + `testAccountConnection`（IMAP 登录 + SMTP verify）+ `addAccount` / `deleteAccount`（原子落盘、失败回滚） |
| `src/contacts.ts` | 通讯录 CRUD + 自动收录（4.10）|
| `src/folders.ts` | 文件夹清单（4.15）：IMAP `LIST` → `{path,name,specialUse,selectable}`；`suggestSyncFolders`（INBOX + 已发送/垃圾/归档；⚠ 刻意不含草稿与已删除，见 `SUGGESTED_USES` 注记）供新增账号预填 |
| `src/attachment.ts` | 附件响应头决策（4.15 安全）：类型白名单（图片不含 SVG + text/plain）才可原样 inline，其余降级 octet-stream + attachment；附 nosniff / CSP |
| `src/source.ts` | 原文按需补取（4.15）：truncated 的超大邮件显式取回并回填索引；`readSource` 供 .eml 下载 |
| `src/backup.ts` | 邮件数据快照（4.15）：SQLite 在线备份 + `eml/` 硬链 + 凭据 600 + 保留 N 份；`tsx src/backup.ts` 可直接跑 |
| `src/drafts.ts` / `src/draft-mirror.ts` | 服务端草稿（4.9）+ 镜像到账号服务商「草稿」文件夹（单向） |
| `src/locks.ts` | 账号级 IMAP 互斥锁（红线 10）；同步 / 标记 / 移动 / 发信 / 草稿镜像共用 |
| `src/index.ts` | 入口：启动同步一轮 + 5 秒定时轮询 + **1.5 秒回填泵**（有待回填的历史时才真干活，见 `mail/src/fetcher.ts` 的倒序分块回填）+ 草稿镜像扫描（4s）+ API 常驻 |

## 数据目录

`WEBMAIL_DATA_DIR`（缺省 `cwd/data/webmail`）：

```
accounts.json      账号注册表 + remoteImageDomains（远程图片白名单域名）
credentials.json   凭据（IMAP + SMTP 同一组口令；chmod 600，勿入库）
webmail.db         SQLite 索引（schema 复用 mail 包）
eml/               原文留存
```

## 命令

```bash
pnpm install --ignore-workspace
pnpm start                        # 常驻（API + 定时同步）
pnpm test                         # 测试（CONTAINER_BIN=podman pnpm test）
pnpm typecheck
```

## 测试（test/）

**不依赖容器**的部分（`pnpm exec vitest run test/attachment.test.ts test/folders.test.ts test/robustness.test.ts test/source.test.ts test/backup.test.ts`）：
附件类型白名单/文件名净化、文件夹清单排序与特殊用途识别、推荐同步集、`folder` 参数解析与列表筛选（HTTP + 内存库）、
`parseLimit` 负数钳制、单账号同步失败隔离、账号锁串行与释放、草稿镜像并发去重、原文读取与补取的错误分支、备份快照语义（硬链/600/保留份数）。

其余为集成用例：对真实 Dovecot 容器断言，SMTP 侧用 `smtp-server` 起内存接收端：

- **发信**：SMTP 接收端收到的字节与 IMAP「已发送」里留底的字节**逐字节一致**（Message-ID 相同）；找不到「已发送」文件夹时拒发且 SMTP 不发出；非法地址被拒。
- **写操作**：标已读对两个账号的副本**一起写**（服务端 flags 读回验证 + 本地索引同步）；星标往返不触碰 `\Seen`；移动单副本到回收站不影响另一个副本；最后一个副本删除后消息从索引清理。
- **API**：合并视图倒序 + 跨账号副本聚合、账号筛选、**状态 / 方向筛选（unseen / flagged / received / sent，方向口径与前端「已发送」徽章一致，见 src/write.ts 的 `SENT_FOLDER_NAMES`）**、trigram / LIKE 搜索（结果与列表同按时间倒序，2026-11-11）、游标分页、远程图片白名单（剥除 / 保留 / cid 重写 / style url() 剥除）、附件端点、健康检查。
- **通讯录**：CRUD + 邮箱唯一（`COLLATE NOCASE`）、自动收录（按通信次数聚合、排除自身账号与已保存地址）、`suggest` 顺序（已保存在前）、列表发件人名字被通讯录覆盖。
- **账号管理**：校验分支（缺字段 / 邮箱非法 / 端口越界 / id 冲突 409 / folders 全空）、连接失败（密码错 / 不可达端口）**不落盘且进程不挂**、HTTP 400/502/201/DELETE、落盘后 `credentials.json` 为 600 且顶层字段不被覆盖、删除清理副本与孤儿消息、至少保留一个账号 409。
- **文件夹（2026-10-07）**：`GET /folders`（清单 + `suggested` + 当前白名单、未知账号 404）、`POST /folders` 预览（不落盘、密码错 502）、新增账号不传 `folders` 时按服务端清单自动预填。
- **批量标记（多选，2026-10-07）**：`POST /flags {messageIds:[…]}` —— 一批消息的**全部副本**一起写（红线 8）、每账号一条连接、每文件夹一次 STORE；单账号失败进 `skipped` 不阻断；>500 条 400；混入不存在的 id 不报错（`updated/messages` 为 0）。
- **孤儿清理（2026-10-08，`test/orphan-prune.test.ts`）**：源码扫描锁住「不许按 `message_id` 逐条删 FTS」（只允许 `source.ts` 的单封替换）；并在 5000 封规模的合成库上跑真实 `deleteAccount`——断言无孤儿、`messages` 与 `messages_fts` 行数一致、共有邮件保留，且耗时 < 10s（**旧实现 41.3 秒 → 670ms**；根因是 FTS 的 `message_id` 是 UNINDEXED 列，逐封删 = 每封一次全表扫）。另有一条：删账号要把原文 `.eml` 一起回收（只动本事务清理出的文件，孤立老文件不碰）——旧实现留下 **6707 个文件 / 438MB** 永不引用的原文。
- **附件门控（2026-10-08，`test/partial-attachment.test.ts`）**：精简原文（正文可读、附件未下载）的完整服务端链路——详情以**清单**给附件（`deferred: true`）与 `partial: true`；内嵌图从本地按 cid 取；被推迟的附件点击时 `BODY.PEEK[part]` **只取那一个部件**并**按传输编码解码**（不下载整封）；**精简原文不算 `.eml` 原件，`GET /source` 一律 404**，`POST /source` 补取后才可下载（补取同时清空清单）。
- **账号同步状态的归属（2026-10-08，`test/account-state.test.ts`）**：`deleteAccount` 必须把该账号的 `folders` 行（水位线 + 回填游标）与副本一起清掉、并回收孤儿 messages/FTS/原文；`addAccount` 在连接测试通过后、落盘前再清一次同 id 的残留（给已被污染的库兜底）。⚠ 账号 id 由邮箱地址推导，`folders` 行不清 = 「删掉再重加同一个邮箱」继承旧水位线 → 一封信都下不来且无报错（红线 22）。
- **首轮回填进度（2026-10-08，`test/backfill-progress.test.ts`）**：`GET /health` 每账号带 `backfill`（`remaining/total/done/folder/folders`）——回填未完成时报告剩余量与总量、**不推进 `lastNewMail`**（回填的旧邮件不是新邮件），回填泵跑到铺满后回到 `null`，之后到达的新邮件才把 `lastNewMail` 推到当前时刻。
- **「收到新邮件」的口径（2026-10-11，`test/new-mail.test.ts`）**：`lastNewMail` 只认**收件箱**里增量入库的信——用户自己的搬动（「标为垃圾」搬进垃圾夹、「移出垃圾」与撤销搬回收件箱）与垃圾夹自己收到的新信都不推进（MOVE 之后目标文件夹给的是新 UID，与刚到的新信无从区分，靠 `moved_by_user` 表排除）。每条「不推进」都与「这封确实走的是增量」一起断言（看 `SyncResult.ingested`）。
- **原文与取证（2026-10-07）**：把已同步邮件改造成 truncated（删原文 + 清 `eml_path`）后，`GET /source` 404 → `POST /source` 取回并回填（正文/附件/truncated 复位）→ 再 POST 幂等 → `GET /source` 拿到 .eml 字节；详情返回按原文顺序的 `headers`。

## 备份

`pnpm backup`（容器内 `./node_modules/.bin/tsx src/backup.ts`，VPS 侧入口是主仓库的
`scripts/backup-webmail.sh`）→ `$WEBMAIL_DATA_DIR/backups/<时间戳>/`。
⚠ 同一块盘上：防误删/误改，不防磁盘损坏（异地仍待 OSS，MAIL-AGENT.md 第十节）。

## 容器镜像（根 `Dockerfile`，镜像名 `webmail`）

- **构建上下文 = 仓库根**：webmail 运行时 import `mail/` 的共享模块，且 Node 按「引用方所在目录」解析依赖——镜像里同时装两棵树：`webmail/node_modules`（全量，tsx 在 devDependencies、是运行时启动器）与 `mail/node_modules`（`--prod`）。
- 构建：`docker build -t webmail .`（better-sqlite3 在 alpine 上源码编译，python3/make/g++ 仅存在于 builder 阶段）。
- 运行形态：运行身份由 compose 的 `user:` 指定（`WEBMAIL_UID`/`WEBMAIL_GID`，与宿主站点属主一致——VPS 上为 1002=ysy、本地缺省 1000；镜像内建用户 1001 仅是不覆盖时的缺省）；烘焙 `WEBMAIL_DATA_DIR=/data`、`WEBMAIL_HOST=0.0.0.0`；**不发布任何宿主端口**——只在 compose 网络内可达（信任边界 = 网络隔离 + 站点代理的 `isOwner` 守卫 + `x-internal-key` 共享密钥：代理注入、后端比对，绑非回环地址时 `WEBMAIL_INTERNAL_KEY` 必填）。
- 部署：compose 服务 `webmail`（`./webmail-data:/data`）；`deploy.yml` 每次构建推送 `ghcr.io/shaoyuanyu/webmail:latest`，VPS 拉取后 `docker compose up -d --no-deps web webmail`。

## 实现经验（实测踩过的）

1. **imapflow `messageDelete(range, {uid:true})` = 置 `\Deleted` + `UID EXPUNGE`**（UIDPLUS 时只清指定 UID）；`messageMove` 内置 MOVE 扩展探测与 COPY+EXPUNGE 回退。不要自己拼这两个流程。
2. **mailparser 默认把 cid: 附件转成 data: URI 内嵌进 HTML**——要自己的 cid 重写管线必须传 `keepCidLinks: true`。
3. **sanitize-html 会把 style 重序列化为紧凑形式**（`color: red` → `color:red`），断言样式文本时用紧凑形式。
4. **`smtp-server` 测试接收端两个坑**：缺 `onAuth` 处理器时对 AUTH 直接回 535；默认宣告 STARTTLS 且内置证书已过期，nodemailer 机会性 STARTTLS 会因此失败——测试端加 `hideSTARTTLS: true`。
5. 断言 HTML 里「不存在某 src」时注意 `data-remote-src` 属性名包含子串 `src=`，要用带前导空格的 ` src="` 匹配。
