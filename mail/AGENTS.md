# AGENTS.md

本仓库（`shaoyuanyu/ysy-mail-agent`）是个人主页的**邮件 agent**：`mailagentd`（邮件抓取与索引 + 受限 MCP 工具面 + worker 池），
同时也是站内邮箱后端 webmaild 运行时 import 的**邮件核心库**。2026-12-12 从 `ysy-homepage-webmail` 的 `mail/` 拆出（带历史）。

## 必读

**邮件系统的完整开发规范、设计决策与经验教训在 MAIL-AGENT.md** —— 它随主仓库 `ysy-homepage-web` 维护
（`shaoyuanyu/ysy-homepage-web/blob/main/MAIL-AGENT.md`）。改本仓库代码前先读它；包内细节见本仓库 `README.md`。
webmaild 在 `shaoyuanyu/ysy-homepage-webmail`，站点在 `shaoyuanyu/ysy-homepage-web`。

## 结构约定

- 包就在**仓库根**：`src/` `test/` `scripts/` `package.json` `pnpm-lock.yaml`（不是 workspace，也没有子目录包）。
- 根 `Dockerfile` = mail-agent 镜像（构建上下文 = 仓库根；`.dockerignore` 挡掉 node_modules / data / .test-data / .github 等）。
- `scripts/deploy-mail-agent.sh` 在 **compass-pc** 上运行（仓库里的这份是唯一事实来源，改完要 scp 同步到 `~/mail-agent/`）。
- webmaild 运行时 `import "../../mail/src/*.js"`：主仓库流水线给 webmail 仓库打标签前，会把本仓库源码快照进它的 `mail/`。

## 常用命令

```bash
pnpm install && pnpm typecheck
pnpm test                          # 部分用例会起 Dovecot 容器（CONTAINER_BIN 缺省 docker）
docker build -t mail-agent .       # 本地构建镜像
```

## 边界（勿破，audit 测试锁定）

- 对外部数据源与 `me@` **只读**：`EXAMINE` 打开、`BODY.PEEK[]` 取正文；包内写调用只有两个落点：
  `src/flags.ts`（唯一 `STORE`，只碰 `\Seen` / `\Flagged`）与 `src/send.ts`（唯一 `APPEND`/SMTP，只写 `agent@` 自己的「已发送」）。
- 全包不存在 EXPUNGE / MOVE / DELETE 类调用。
- worker 侧模块（`worker.ts` / `judge.ts` / `queue.ts` / `auth.ts` / `model.ts`）**不 import** 凭据 / IMAP / SMTP / 工具面服务端模块——
  工具调用一律经 MCP client 走 HTTP 自连（`test/audit.test.ts` 扫 import 清单）。
- 模型：DeepSeek 的 `json_object` 模式要求 prompt 含 "json" 字样，且 JSON Schema 必须自己写进 system prompt
  （AI SDK 7 不注入、也不支持 `json_schema`）；`model.reasoningEffort` 落成请求体 `reasoning_effort`。

## 部署链路（勿改）

代码推送 main → 本仓库 Deploy 工作流触发主仓库 `deploy.yml`（`DEPLOY_TRIGGER_TOKEN`；也可在主仓库 Actions 手动 Run workflow）
→ 主仓库算版本号（**本仓库**提交日期-短SHA）并推 `release-v<版本>` 标签 → **阿里云 ACR**（镜像仓库 `ysy-mail-agent`，
绑定本仓库、内置规则构建根 `Dockerfile`）→ 主仓库 `deploy.sh` 第三个参数经 frp stcp 隧道（VPS 宿主回环 2222，
受限密钥 + 强制命令）触发 compass-pc 上的 `~/mail-agent/deploy-mail-agent.sh <版本>`：拉取 + 入口校验（Cmd 含 `tsx` 且暴露 9711）
+ 换 `:current` 标签 + 重启 + 健康探测，失败自动回退上一版。回退 = 主仓库 workflow_dispatch 填 `mail_agent_version`。

⚠ 镜像内容没变时（比如只改了 workflow / 文档）脚本只更新版本记录、不重启容器——这是既定行为。
