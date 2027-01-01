# 安装与首次配置

## 1. 前置条件

- Ubuntu 22.04/24.04 或 Debian 12 的 VPS
- 至少 2 核 CPU、2 GB 内存、20 GB 磁盘
- 一个可管理 DNS 的域名
- 公网 IPv4，且服务商允许使用 25 端口
- root 或 sudo 权限

请从可信软件源预装 Docker Engine 和 Docker Compose 插件。安装器通过系统软件源补齐必要工具，不再下载并运行外部安装脚本。

## 2. DNS 规划

安装前先分清三个名字：

| 项目 | 示例 | 作用 |
| --- | --- | --- |
| 邮箱域名 | `example.com` | 邮箱地址为 `name@example.com`，MX 记录配置在这个域名上。 |
| 网页域名 | `mail.example.com` | 浏览器访问 `https://mail.example.com`，Caddy 为它申请证书。 |
| SMTP 主机名 | `mail.example.com` | MX 目标、SMTP/STARTTLS 证书名和 PTR/rDNS 值。 |

使用 Cloudflare、DNSPod 等相对名称面板时，推荐记录如下（`203.0.113.10` 换成你的 VPS IPv4）：

| 类型 | 名称 | 优先级 | 内容 |
| --- | --- | --- | --- |
| A | `mail` | — | `203.0.113.10` |
| MX | `@` | `10` | `mail.example.com` |
| TXT | `@` | — | `v=spf1 a mx ~all` |
| TXT | `mail` | — | `v=spf1 a -all`（SMTP 主机名与邮箱域名不同时推荐） |
| TXT | `tempmail._domainkey` | — | `v=DKIM1; k=rsa; p=<安装完成后的公钥>` |
| TXT | `_dmarc` | — | `v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com; adkim=s; aspf=s` |

注意：

- MX 的**主机/名称是 `@`**，表示邮箱域名 `example.com` 本身。
- MX 的**值/目标是 `10 mail.example.com`**，不是 VPS IP，也不是 `example.com`。
- 如果面板要求完整域名，MX 主机写 `example.com`，A 记录名称写 `mail.example.com`。
- PTR/rDNS 在 VPS 服务商控制台设置：`203.0.113.10 -> mail.example.com`。
- 网页域名可以独立设置；若网页使用 `web.example.net`，需要额外给 `web.example.net` 添加指向本机的 A/AAAA 记录。
- DKIM 公钥在安装完成后的后台「域名与 DNS」或安装摘要中查看。DNS 面板通常只填相对名称 `tempmail._domainkey`。
- `@` 的主域 SPF 用于授权 `@example.com` 发信；`mail` 的 HELO SPF 是可选优化。邮件评分中的 `SPF_HELO_NONE` 不等于主域 `SPF_PASS` 失败。
- 如果 `SMTP_HOSTNAME` 与邮箱域名相同，只能保留一条 SPF，不要在同一名称重复添加。

详细的分服务商写法、完整域名写法和验证命令见 [DNS 与邮件送达](dns.md)。

## 3. 安装已验证的版本

从项目仓库取得独立、干净的源码目录，并通过可信发布渠道核对完整提交号（`git rev-parse HEAD`）。不要从有未审核改动、符号链接或本地凭据的目录安装。以 root 在该目录执行：

```bash
# 先通过可信软件源安装 Docker Engine 与 Compose 插件。
# 进入已核验完整提交的干净检出目录，不要直接执行在线脚本。
bash scripts/install.sh
```

安装器会提示输入邮箱域名、网页域名、SMTP 主机名、公网 IPv4、ACME 邮箱和管理员邮箱。管理员密码可手动输入；留空时自动生成。

默认目录：

```text
/opt/tempmail
```

安装器还会创建 root 快捷命令 `/usr/local/sbin/tempmail`。登录 VPS 后直接运行 `tempmail` 即可打开交互式运维菜单，无需先进入安装目录。

安装成功后请保存终端显示的管理员密码和 DKIM 公钥。初始密码只在首次安装时显示。

## 4. 配置页面域名与邮箱域名

两个域名可以独立设置：

```env
PUBLIC_URL=https://mail.example.com
WEB_DOMAIN=mail.example.com
MAIL_DOMAIN=example.com
DEFAULT_DOMAIN=example.com
SMTP_HOSTNAME=mail.example.com
```

如果页面使用 `web.example.net`，邮箱使用 `example.com`，则：

```env
PUBLIC_URL=https://web.example.net
WEB_DOMAIN=web.example.net
MAIL_DOMAIN=example.com
DEFAULT_DOMAIN=example.com
SMTP_HOSTNAME=mail.example.com
```

修改域名：

```bash
cd /opt/tempmail
./scripts/manage.sh domain web.example.net example.com mail.example.com
```

命令会更新 `.env` 和数据库设置，并重建 Caddy、TLS 同步器与应用容器。DNS 未生效时，证书签发需要等待。

## 5. HTTPS 自动签发与续期

Caddy 会为 `WEB_DOMAIN` 和 `SMTP_HOSTNAME` 自动申请证书：

- 首次请求自动完成 ACME HTTP-01/TLS-ALPN 验证
- 证书保存于 `tempmail_caddy_data` 卷
- Caddy 在后台自动续期
- `tempmail-tls-sync` 只同步在有效期内、与私钥匹配且覆盖 `SMTP_HOSTNAME` 的证书。修改主机名后，旧证书不满足条件时不会报告同步成功；如应用启动时检测到旧证书，会以 SMTP 421 暂停接收，等待正确证书同步并自动重启。

检查：

```bash
cd /opt/tempmail
./scripts/manage.sh https
./scripts/manage.sh diagnose
```

HTTPS 申请要求：

- `WEB_DOMAIN` 和 `SMTP_HOSTNAME` 的 A/AAAA 已指向该 VPS
- 80/TCP、443/TCP 和 443/UDP 入站可达
- Cloudflare 页面域名可以开启代理；MX 目标和 SMTP 主机名必须为 DNS-only
- 不要在 Cloudflare 启用 Email Routing

## 6. 管理员首次登录

打开 `https://$WEB_DOMAIN`，使用安装时设置的管理员邮箱和密码登录。首次登录建议：

1. 修改管理员密码。
2. 检查应用名称、默认邮箱域名和 SMTP 主机名。
3. 在域名页面核对 MX、SPF、DKIM、DMARC 和 PTR。
4. 关闭匿名邮箱或限制注册，按业务需要设置匿名创建额度。
5. 配置 Telegram Bot 和备份。

如果管理员密码遗失，且 `.env` 中 `ADMIN_PASSWORD` 已清空，可临时设置新密码和 `ADMIN_FORCE_RESET=1`，只重建一次应用，然后立即移除这两个值。此操作会重置所有管理员账户的密码并撤销它们的登录会话；普通账户和独立邮箱的会话不受影响。

## 7. 防火墙

安装器检测到 UFW 已启用时会放行：

```text
25/tcp
80/tcp
443/tcp
443/udp
```

仍然必须在 VPS 服务商安全组中放行同样的入站端口。出站 25/TCP 用于外部投递。

后台「发件队列」的**待核对**表示无法确定全部收件人的投递结果。请先按 Message-ID 核对收件方记录，再选择标记已发送、标记失败或重新投递。重新投递会跳过已有成功检查点的地址，但没有检查点的地址可能已经收过邮件。

项目直接从 VPS 连接收件域 MX 发送邮件，不依赖外部发信 API。若网页显示已排队但收件人未收到，请先运行 `tempmail diagnose`，再在后台「发件队列」查看状态、尝试次数和最后一次 SMTP 错误。常见的发信条件是：出站 25/TCP 未被封锁、PTR 与 `SMTP_HOSTNAME` 一致、主域 SPF 通过、DKIM 签名有效。

## 8. 升级与排障

示例中的 /srv/verified-tempmail 是独立于安装目录的已核验源码，请替换为实际路径。首次从旧版迁移时，请使用新版目录的更新器：

```bash
TEMPMAIL_DIR=/opt/tempmail TEMPMAIL_SOURCE_DIR="$PWD" bash scripts/update.sh update
```

新版运维菜单第 8 项（安全更新）和交互式 `tempmail update` 提供四种方式：

- **GitHub main（默认）**：从配置的 GitHub 仓库（默认 `J2026-dev/TempMail`）获取 main。回车选择后输入 `UPDATE` 确认，无需手工查提交号或摘要。更新器通过 HTTPS 校验 Git 对象，按本次获取的完整提交号检出并记录；此方式信任该仓库维护者和 GitHub HTTPS，并不等同于独立发布签名。
- **GitHub 固定提交**：输入独立可信渠道确认的完整 40 位 Git 提交号，更新器按该提交获取并核验检出版本。
- **GitHub 固定归档**：从独立可信渠道取得完整提交号及对应 GitHub codeload tar.gz 的 64 位 SHA-256，交互输入或设置 `TEMPMAIL_REF`、`TEMPMAIL_SHA256`。下载后校验摘要，不自行计算下载文件的摘要作为可信依据。
- **已验证的本地目录**：交互输入或设置 `TEMPMAIL_SOURCE_DIR`；目录必须独立于安装目录。操作者负责事先验证来源。

更新器在快照文件和校验清单完整后才发布回滚目录。`tempmail rollback latest` 会警告并跳过历史残缺或损坏的目录；回滚前请核对目标时间，防止回退到比预期更早的状态。

非交互可显式运行 `tempmail update` 更新 main，或使用 `tempmail update --git-ref <可信完整40位提交号>` 固定版本。提交不匹配、摘要不符或下载失败时中止，不自动切换到其他来源；取消确认不会创建快照或修改安装。更新失败仍自动回滚。

已安装旧版更新器的实例需要先以固定提交（旧版本若不支持该选项，请使用上面的已核验源码方式）升级一次，之后才会出现新菜单。不要将生产 .env 放进更新源。升级会保留现有 .env；内置 Caddy 单一入口使用 TRUST_PROXY=1，直接暴露应用时应设置为 0。建议设置 TRUSTED_PROXY_IPS，仅信任实际代理，并在升级后验证 ADMIN_IP_ALLOWLIST 与客户端地址。

首次升级会停用无法确认创建者的旧 Telegram 绑定及绑定码；请提前确保仍可通过网页访问邮箱，升级后重新绑定。

```bash
tempmail
TEMPMAIL_SOURCE_DIR=/srv/verified-tempmail tempmail update
tempmail status
tempmail logs
tempmail diagnose
tempmail https
```

直接运行 `tempmail` 会显示状态、启动/停止、日志、HTTPS、更新、备份恢复、修改域名、重置管理员密码和数据库命令行等菜单。等价的脚本路径是：

```bash
cd /opt/tempmail
./scripts/manage.sh status
```

升级不会删除 PostgreSQL、备份、上传文件或 Caddy 证书卷。更新器会先切换到 `/tmp` 下的独立进程，避免新版覆盖正在运行的脚本；随后创建包含源码、`.env` 和 PostgreSQL 自定义格式导出的回滚快照，再同步源码并调用安装器。

默认保留最近 5 份回滚快照及 5 个失败现场目录。非交互回滚必须显式使用 `tempmail rollback latest --yes`。快照和现场包含配置、数据库及可能有效的凭据，必须限制访问并加密存储；运维回滚不同于应用备份恢复，回滚后需人工复查并撤销旧凭据。

```bash
TEMPMAIL_SOURCE_DIR=/srv/verified-tempmail tempmail update
tempmail updates
tempmail rollback latest
tempmail rollback rollback-20261204T120000Z-1234
```

`tempmail rollback` 会覆盖源码、配置和数据库，并要求再次输入 `ROLLBACK` 确认。更新前会保留正在运行的应用镜像；安装器、迁移或健康检查失败时，更新器使用该镜像恢复更新前的版本，不依赖再次下载和构建。旧快照没有保留镜像时，会在停服前先构建回滚镜像。

回滚在停服前校验并解包快照，停服后另存当前数据库作为补偿备份。恢复数据库时，将应用 public schema 的重建和数据恢复放在同一事务中，移除新版本新增的表，并让恢复后的表归属 `tempmail` 角色。中途出错会撤销事务；回滚后的应用无法启动时，会尝试恢复操作前的源码、数据库和镜像，再检查应用健康与网页代理运行状态。失败现场和恢复日志所需文件保存在 `/opt/tempmail/.updates/failed-*`；若补偿恢复也失败，会明确报错并保留现场，需运行 `tempmail diagnose` 检查。

回滚快照位于 `/opt/tempmail/.updates`，目录权限为 `700`。它用于版本回滚，不替代 WebDAV 异地备份或灾难恢复备份。

## 入站存储配额

升级前先核对现有用量和可用磁盘，尤其是已有大量邮件或需要导入历史数据的实例。可在安装目录的 `.env` 中调整以下正整数，重建应用容器后生效。未设置或无效的值使用默认值；0 不表示无限制。

| 范围 | 字节额度（MiB） | 封数额度 |
| --- | --- | --- |
| 每个邮箱 | `INBOUND_MAILBOX_MB=1024` | `INBOUND_MAILBOX_MESSAGES=50000` |
| 整个实例 | `INBOUND_SITE_MB=10240` | `INBOUND_SITE_MESSAGES=500000` |

迁移会统计已有邮件。每个收件邮箱分别计入原始 MIME 和实际保留的解码附件，包含垃圾邮件、回收站、软删除邮箱的邮件及历史导入，不含发件和草稿。移入回收站不释放额度，永久删除才会释放。系统不会为腾出空间自动删信。

管理员概览显示全站用量。跨过任一额度的 90% 时记录告警，新增邮件会超额时 SMTP 返回 452，发送方可稍后重试。旧数据已超额时请先调高上限或人工清理。该统计不是磁盘占用量，需为解析后的正文、索引、WAL、备份与其他数据另留余量，并单独监控磁盘。
