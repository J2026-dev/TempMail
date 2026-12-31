# Temp Mail

一个面向 VPS 自托管场景的临时邮箱与轻量邮局。项目使用 Node.js、Vue、PostgreSQL、SMTP 网关和 Caddy，支持网页收发信、Telegram Bot、管理员后台、Cloudflare Temp Email 迁移、定时备份和一键部署。

> 仓库：<https://github.com/J2026-dev/TempMail>
> 文档站：<https://j2026-dev.github.io/TempMail/>

## 功能

- 临时邮箱：匿名创建、账户创建、自定义前缀、有效期、密码登录、别名和成员协作。
- 邮件：收件箱、搜索、星标、附件、回复、转发、草稿、发件箱和本地/外部投递。
- 邮局：自有 SMTP 出站投递、DKIM 签名、STARTTLS、SPF/DMARC 指引、入站 25 端口。
- Telegram：绑定邮箱、新建临时/永久邮箱、查看收件箱和验证码、发送邮件、AI 邮件摘要、管理员全局转发与去重。
- 管理后台：域名、DNS 检查、创建用户和邮箱、收发权限、垃圾邮件识别策略、邮件总览手动标记垃圾/正常及批量 ZIP 下载、队列、审计日志、AI 配置和私密站点门禁。邮箱内可单封下载 `.eml`。
- 安全性：scrypt 密码哈希、CSRF/Origin 校验、限流、CSP、上传限制、审计日志、邮件 HTML 清洗和 AI/WebDAV 出站地址校验。
- 备份：本地或 WebDAV、定时备份、网页导出与上传恢复、批量清理、本地保留 1 / 3 / 7 天、可选 AES-256-GCM 加密。
- 迁移：支持 Cloudflare Temp Email 的 SQLite、SQL 和 JSON 导出，包括 Dashboard 的 D1“Schema + Data”网页导出；先预检再导入。
- 部署：Docker Compose、PostgreSQL、Caddy 自动 HTTPS、UFW 检测、`tempmail-*` 资源前缀。

## 架构

| 服务 | 作用 |
| --- | --- |
| `tempmail-caddy` | 反向代理、自动申请和续期 HTTPS 证书 |
| `tempmail-app` | Web/API、SMTP 收信和发件队列 |
| `tempmail-db` | PostgreSQL 数据库 |
| `tempmail-tls-sync` | 将 Caddy 证书同步给 SMTP STARTTLS |

所有容器、网络和卷均使用 `tempmail` 前缀。

## 一键安装

仅支持 Ubuntu/Debian，使用 root 执行：

```bash
# 先通过可信软件源安装 Docker Engine 与 Compose 插件。
# 进入已核验完整提交的干净检出目录，不要直接执行在线脚本。
bash scripts/install.sh
```

从 [项目仓库](https://github.com/J2026-dev/TempMail) 取得源码。默认远程升级使用该 GitHub 仓库的 main；需要可复现的版本时仍可指定完整提交号，使用归档时须同时提供可信的 SHA-256。

安装器会引导填写：

- 邮箱域名，例如 `example.com`
- 网页域名，例如 `mail.example.com`
- SMTP/证书主机名，例如 `mail.example.com`
- VPS 公网 IPv4
- 证书通知邮箱和管理员登录邮箱

默认安装目录为 `/opt/tempmail`。安装完成后会显示 DKIM 公钥、管理员账号和 DNS 配置。首次登录后请立即在管理后台完成域名与邮件设置。

完整的 DNS、端口、Cloudflare 和首次安装说明见 [部署文档](docs/install.md)。

## 域名说明

- `WEB_DOMAIN`：浏览器访问地址，例如 `mail.example.com`。
- `MAIL_DOMAIN`：可创建临时邮箱的邮件域名，例如 `example.com`。
- `DEFAULT_DOMAIN`：新邮箱默认使用的邮件域名，通常与 `MAIL_DOMAIN` 相同。
- `SMTP_HOSTNAME`：MX 指向、STARTTLS 证书和 HELO 使用的主机名，例如 `mail.example.com`。
- `PUBLIC_URL`：应用的 HTTPS 公网地址，通常为 `https://$WEB_DOMAIN`。

网页域名和邮箱域名可以完全不同。修改域名可运行：

```bash
cd /opt/tempmail
./scripts/manage.sh domain mail.example.com example.com mail.example.com
```

## 访客权限与升级

在「系统设置 → 基础与注册」核对以下开关。网页访客和普通 Telegram 用户遵循相同的规则。账户注册需单独开启。公网测试站建议关闭不需要的入口并设置发信额度。

| 开关 | 关闭后的效果 |
| --- | --- |
| 允许匿名创建邮箱 | 访客不能建箱。已登录账户和 Telegram 特权名单中的用户仍可创建。 |
| 允许匿名永久邮箱 | 访客只能创建临时邮箱。仅凭邮箱密码登录时，不能延长临时邮箱期限或改成永久。已有永久邮箱不变。有管理权限的账户仍可调整有效期。 |
| 新建匿名邮箱允许发信 | 新建的匿名邮箱只按全局默认设置获得收信权限。开启后仍须满足默认发信权限、发件开关和额度。已有邮箱和排队任务保持原状。 |

新安装默认允许匿名创建临时收信邮箱，关闭后两项。迁移 007 保留旧站的匿名建箱开关。此前开放匿名的已配置站点会保留永久建箱能力，匿名发信沿用旧的默认发信权限。此前关闭匿名的站点仍关闭匿名建箱和新匿名邮箱发信。如果旧站已有邮箱，为保留邮箱密码续期能力，「允许匿名永久邮箱」会保持开启。重新开放匿名建箱前请一并检查该选项。重复迁移不会覆盖已保存的选项。

Telegram 特权用户仍受默认收发权限约束。普通用户无永久权限时，即使 Bot 默认创建永久邮箱，`/new` 也会使用临时有效期，显式指定 `permanent` 会收到拒绝提示。

安装向导只向管理员展示主机、IP 和 DNS 配置。保存向导会保留未修改的访问开关。停用或待启用的域名需要先在域名管理中手动启用。

绑定单个邮箱的 Agent API Key 只能用于本人可用的邮箱。域暂停时返回 `403 mailbox_unavailable`。域恢复后，仍在有效期内且未撤销的 Key 可以继续使用。要永久停止授权，请另行撤销密钥。未绑定邮箱的账户 Key 仍按权限访问本人和共享邮箱。

## 发件控制与升级

- 在「系统设置」关闭「允许新建发送任务」仅禁止新发送任务；「发件队列 → 暂停队列」只停止后续领取，包括重试和超时任务。应急停发时同时使用两者。已领取或在途的投递可能完成；恢复队列前请检查积压任务，必要时取消。
- 「全站每日发信额度」默认为 0（不设全站上限），与每邮箱额度同时生效。按数据库日期统计 Web、Agent API 和 Telegram 成功创建的发送任务，每次一份，含回复、转发、提交草稿和重新发送，不按收件人数计。保存草稿和原任务重试不计，失败、取消或删除邮箱不退还全站额度。未启用上限时也记录当日用量，调低上限不会撤销已创建任务。
- 升级自动执行迁移 006，首次按仍存在的当日邮箱用量初始化。请统一更新所有应用及 worker，避免新旧版本混跑。恢复数据库快照会回退设置和计数，恢复后需复核开关和剩余额度。
- 完整 MIME（含编码后的附件及出站签名）受后台单封上限和 `SMTP_MAX_MESSAGE_MB` 二者较小值约束；环境值缺省为 25 MiB，整数限制在 1–100 MiB，0 按 1 MiB 生效。`MAX_UPLOAD_MB` 另限出站附件解码后合计大小，上传成功不保证最终 MIME 能投递。

## 邮件传输与升级注意事项

- 外部投递使用 25 端口的 STARTTLS，必须协商 TLS 1.2 或更高版本，并通过目标 MX 主机名和证书链校验。旧的 `SMTP_TLS_REJECT_UNAUTHORIZED=false` 不再生效。对端不支持 STARTTLS 或证书不匹配时会尝试其他可用地址，全部失败则按队列策略重试，不回退到明文。升级后请关注发件队列的失败原因。
- 公网入站 MX 仍兼容未启用 TLS 的发送方；证书同步完成后才提供 STARTTLS。请用 `tempmail diagnose` 确认证书。传输保护只覆盖当前连接，不保证 DNS 返回的 MX 一定可信，也不是邮件内容的端到端加密。
- 生产应用禁止全局关闭 Node 的 TLS 证书校验。WebDAV 请使用 HTTPS；即使备份文件本身已加密，明文 HTTP 也不保护登录凭据。保留 HTTP 兼容模式时，部署开关和后台开关必须同时明确启用。

## 常用命令

安装器会创建 root 快捷命令 `tempmail`。直接运行会打开交互式运维菜单：

```bash
tempmail
tempmail status
tempmail logs
tempmail diagnose
tempmail https
TEMPMAIL_SOURCE_DIR=/srv/verified-tempmail tempmail update
tempmail backup create local
tempmail backup create webdav
tempmail backup restore tempmail-20261202T030000Z.tmbackup
```

`tempmail update` 或菜单第 8 项默认从配置的 GitHub 仓库（默认 J2026-dev/TempMail）的 main 获取最新提交，交互终端确认一次即可；显式非交互执行 `tempmail update` 也可更新。更新器仍校验 HTTPS 和 Git 对象，单次获取后以实际提交号检出并记录，不在执行过程中再次跟随分支。需要固定版本时使用 `tempmail update --git-ref <完整40位提交号>`；归档摘要、本地已验证目录和自动回滚均保留。默认模式信任仓库维护者及 GitHub HTTPS，不代替独立的发布签名。旧版更新器需要先使用固定提交或已核验源码升级一次。

也可以进入安装目录后运行 `./scripts/manage.sh`：

```bash
cd /opt/tempmail
./scripts/manage.sh status
```

私密站点也可以在 `tempmail` 菜单的「私密站点访问保护」中管理，或直接运行：

```bash
tempmail private-site status    # 查看开关和密码配置状态
tempmail private-site password  # 隐藏输入并确认新密码
tempmail private-site enable    # 启用，须先设置访问密码
tempmail private-site disable   # 关闭，保留密码供下次启用
```

与网页后台共用设置，无需重启。更换密码或关闭保护会清除站点访问会话，不会修改管理员或邮箱的登录密码。

## 必要端口

- 入站：`25/TCP`、`80/TCP`、`443/TCP`、`443/UDP`
- 出站：`25/TCP`

多数云厂商默认封禁入站或出站 25 端口，需要先在服务商控制台申请解封。PTR/rDNS 也必须在 VPS 服务商处设置。

## 文档

在线文档：<https://j2026-dev.github.io/TempMail/>

- [安装、HTTPS 与首次配置](docs/install.md)
- [DNS 与邮件送达](docs/dns.md)
- [Cloudflare Temp Email 迁移](docs/migration-cloudflare.md)
- [备份与恢复](docs/backup-restore.md)
- [Telegram Bot](docs/telegram.md)
- [安全审计与残余风险](docs/security.md)
- [后续路线图](docs/roadmap.md)

## 开发

```bash
npm ci
npm test
npm run check:modules
npm run build
```

本地开发需要 PostgreSQL。生产环境必须使用 HTTPS、随机密钥和受限防火墙。

## 许可与使用边界

本项目用于个人或组织自建的临时邮件服务。部署者需要自行承担域名信誉、垃圾邮件治理、数据合规、日志留存和所在地区法律法规要求。请勿用于群发垃圾邮件、钓鱼、欺诈或规避平台规则。
