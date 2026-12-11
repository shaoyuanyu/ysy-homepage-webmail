# ysy-homepage-webmail

个人主页「站内邮箱」的**后端**：webmaild（浏览器端邮箱 API 服务）。
它运行时依赖的邮件核心库 `mail/`（同时是邮件 agent，mailagentd）在独立仓库 [ysy-homepage-mail-agent](https://github.com/shaoyuanyu/ysy-homepage-mail-agent)。

## 仓库族

| 仓库 | 内容 |
|---|---|
| [ysy-homepage-web](https://github.com/shaoyuanyu/ysy-homepage-web) | 网站主体（Next.js，含 `/mail` 页面与代理） |
| **ysy-homepage-webmail**（本仓库） | 站内邮箱后端：`webmail/`（webmaild，:9710） |
| [ysy-homepage-mail-agent](https://github.com/shaoyuanyu/ysy-homepage-mail-agent) | 邮件 AI agent（mailagentd，:9711）+ 共享邮件核心库：源码与镜像（根 `Dockerfile`），部署到 compass-pc |

- **开发规范与完整设计文档**：见主仓库 [MAIL-AGENT.md](https://github.com/shaoyuanyu/ysy-homepage-web/blob/main/MAIL-AGENT.md)
- 镜像由阿里云 ACR 构建（**根 `Dockerfile`**，构建上下文 = 仓库根）；部署流水线在主仓库，推 `release-v*` 标签到本仓库触发构建。标签指向的是**含 `mail/` 快照**的提交——流水线先把 mail-agent 仓库的源码放进 `mail/` 再打标签。

## 结构

```
Dockerfile     # webmail 镜像（webmaild）。构建上下文必须同时包含 mail/ 与 webmail/
webmail/       # webmaild：站内邮箱的同步与读写 API（IMAP/SMTP + SQLite）
mail/          # 不在本仓库：源码在 ysy-homepage-mail-agent
               #   镜像构建时由流水线快照进来；本地开发是软链 mail -> ../ysy-homepage-mail-agent
```

## 开发

需要 Node.js 26 + pnpm 10（仓库根 `.nvmrc` 已提供；`pnpm install` 前先 `nvm use`）。
Node 26 起官方安装包不再内置 corepack，首次需自行安装 pnpm：

```bash
nvm use
npm install -g pnpm@10.33.0
```

两个子项目**各自独立**（各自的 `package.json` / `pnpm-lock.yaml`，不是 workspace）。本地先把 mail 包放进工作区（软链，已 gitignore）：

```bash
[ -e mail ] || ln -s ../ysy-homepage-mail-agent mail
cd mail    && pnpm install && pnpm test && pnpm typecheck
cd webmail && pnpm install && pnpm test && pnpm typecheck
```

## 构建镜像

```bash
docker build -t webmail .   # 需要工作区里有 mail/（软链即可）
```

⚠ 运行时数据（`accounts.json` / `credentials.json` / `webmail.db` / `eml/`）经
`WEBMAIL_DATA_DIR`（默认 `/data`）挂载，不在镜像内。
