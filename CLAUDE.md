# CLAUDE.md

本仓库（`ysy-homepage-webmail`）是个人主页的**站内邮箱后端**：`webmail/`（webmaild，站内邮箱 API）。
它运行时依赖的邮件核心库 `mail/`（mailagentd，同时是邮件 agent）在**独立仓库 `shaoyuanyu/ysy-homepage-mail-agent`**（2026-12-12 拆出，带历史）。

## 必读

**邮件系统的完整开发规范、设计决策与经验教训在 MAIL-AGENT.md** —— 它随主仓库 `ysy-homepage-web` 维护（本仓库 README 有链接）。改本仓库代码前先读它；本地开发时它在相邻目录 `../ysy-personal-homepage/MAIL-AGENT.md`（本地目录名可能不同）。改 `mail/` 包本身要去 `ysy-homepage-mail-agent` 仓库。

## 结构约定

- `webmail/` 运行时**直接 import** `../mail/src/*.js`（相对路径，跨目录）——所以工作区里必须有 `mail/`：
  - **镜像构建**：主仓库流水线给本仓库打 `release-v*` 标签前，会把 `ysy-homepage-mail-agent` 的源码快照进本仓库的 `mail/`（标签指向那个快照提交）；
  - **本地开发**：`mail` 是指向相邻克隆的软链（`ln -s ../ysy-homepage-mail-agent mail`），已被 `.gitignore` 忽略。
- 两个子项目**各自独立**：各自的 `package.json` / `pnpm-lock.yaml`，**不是** pnpm workspace。装依赖要 `cd` 进去装。Node 按引用方所在目录解析依赖，所以两个依赖树都要装。
- 根 `Dockerfile` = webmail 镜像（构建上下文 = 仓库根，COPY `mail/` + `webmail/`）。

## 常用命令

```bash
[ -e mail ] || ln -s ../ysy-homepage-mail-agent mail   # 本地开发：把 mail 包放到工作区
cd mail    && pnpm install && pnpm typecheck            # mail 包（改它请去它自己的仓库）
cd webmail && pnpm install && pnpm test && pnpm typecheck
docker build -t webmail .                              # 本地构建 webmail 镜像
```

## 部署链路（勿改）

代码推送 main → 主仓库部署流水线给本仓库推 `release-v<提交日期>-<短SHA>` 标签（版本号取**本仓库该提交自身的日期**，不是部署日期——没改动时版本号不变，主仓库流水线会直接复用已有镜像、不重建也不重启容器）→ **阿里云 ACR**（镜像仓库 `ysy-homepage-webmail`，内置构建规则构建根 Dockerfile）产出同名版本号镜像 → VPS 上 `~/personal-homepage/deploy.sh` 按版本号拉取、校验入口 Cmd（必含 `tsx`）、重建并做健康探测。回退 = 主仓库流水线 workflow_dispatch 指定旧版本号，或 VPS 上 `bash deploy.sh <web版本> <邮件旧版本>`（不依赖 GitHub 健康）。

⚠ 镜像仓库的构建规则不需要自定义规则：**根 Dockerfile 就是 webmail 的**，ACR 内置规则天然正确（这正是本仓库独立出来的原因）。

**mail-agent 镜像**在自己的仓库 `ysy-homepage-mail-agent` 构建（ACR 镜像仓库 `ysy-homepage-mail-agent`，绑定该仓库、内置规则构建其根 `Dockerfile`），版本号取**该仓库自身**的提交日期-短SHA，与 webmail 的版本号各自独立。由主仓库 Variable `MAIL_AGENT_ENABLED=true` 启用（未启用时流水线行为不变）。部署 = 主仓库 `deploy.sh` 的第三个参数经 frp stcp 隧道（VPS 宿主回环 2222，`compass-ssh-visitor` 容器）SSH 到 compass-pc，以受限密钥（强制命令）触发 `~/mail-agent/deploy-mail-agent.sh <版本>`：拉取 + 入口校验（Cmd 含 `tsx` 且暴露 9711）+ 换 `:current` 标签 + 重启 + 健康探测，失败自动回退上一版。⚠ 改 `ysy-homepage-mail-agent/scripts/deploy-mail-agent.sh` 后要 scp 同步到 compass-pc（`~/mail-agent/deploy-mail-agent.sh`）；主仓库 `scripts/deploy.sh` 改完同步到 VPS。
