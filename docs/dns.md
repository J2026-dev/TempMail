# DNS 与邮件送达

这份文档把「邮箱域名」「网页域名」「SMTP 主机名」分开说明。三者可以相同，也可以在同一个主域名下使用不同子域名。

## 1. 先分清三个名字

以通用示例配置为例：

| 用途 | 示例 | 说明 |
| --- | --- | --- |
| 邮箱域名 | `example.com` | 用户收到的邮箱地址是 `name@example.com`，MX 记录必须配置在 `example.com` 上。 |
| 网页域名 | `mail.example.com` | 浏览器访问 `https://mail.example.com`，Caddy 为它申请 HTTPS 证书。 |
| SMTP 主机名 | `mail.example.com` | 接收邮件服务器的真实主机名，也是 MX 记录的目标、TLS 证书名和 PTR/rDNS 值。 |

关键区别：

- **MX 记录的“主机名”是 `@`**。在 DNS 面板中，`@` 代表邮箱域名 `example.com` 本身。
- **MX 记录的“目标/值”是 `10 mail.example.com`**。它是邮件服务器主机名，不是 VPS IP，也不是 `example.com` 自己。
- **A 记录主机是 `mail`**。在 DNS 面板中通常写 `mail`，完整名称是 `mail.example.com`。
- 网页域名可以自定义，例如 `web.example.net`；邮箱域名仍然可以是 `example.com`。只要分别填写正确的域名和 DNS 记录即可。

> 不要把 MX 的值写成 `example.com`。MX 值应指向一个能解析到本机、且带有 SMTP 服务的服务器主机名；本项目的默认 SMTP 主机名是 `mail.example.com`。

## 2. 完整示例：邮箱 `example.com`，网页 `mail.example.com`

VPS 公网 IPv4 假设为 `203.0.113.10`。推荐先配置以下记录：

| 类型 | 主机/名称 | 优先级 | 值/内容 | 用途 |
| --- | --- | --- | --- | --- |
| A | `mail` | — | `203.0.113.10` | SMTP 主机和网页域名解析 |
| MX | `@` | `10` | `mail.example.com` | 将 `example.com` 的来信交给本机 |
| TXT | `@` | — | `v=spf1 a mx ~all` | 主域 SPF 发信授权 |
| TXT | `mail` | — | `v=spf1 a -all` | HELO/EHLO SPF；`SMTP_HOSTNAME` 与邮箱域名不同时推荐添加 |
| TXT | `tempmail._domainkey` | — | `v=DKIM1; k=rsa; p=<安装后生成的公钥>` | DKIM 签名 |
| TXT | `_dmarc` | — | `v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com; adkim=s; aspf=s` | DMARC 策略 |

如果 DNS 服务商要求填完整域名，则对应写成：

```text
A     mail.example.com                       203.0.113.10
MX    example.com                            10 mail.example.com
TXT   example.com                            "v=spf1 a mx ~all"
TXT   mail.example.com                       "v=spf1 a -all"
TXT   tempmail._domainkey.example.com        "v=DKIM1; k=rsa; p=<公钥>"
TXT   _dmarc.example.com                     "v=DMARC1; ..."
```

在 PTR/rDNS 管理页面（通常在 VPS 服务商控制台）设置：

```text
203.0.113.10 -> mail.example.com
```

安装完成后的管理后台「域名与 DNS」页面会显示当前域名对应的记录。页面中的 `@` 是相对邮箱域名的写法；如果服务商要求完整名称，请按下面的方式补齐。

## 3. DNS 面板填写规则

不同服务商的界面字段不同，常见两类如下。

### Cloudflare、DNSPod 等相对名称面板

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| A | `mail` | `203.0.113.10` |
| MX | `@` | `mail.example.com`，优先级 `10` |
| TXT | `@` | `v=spf1 a mx ~all` |
| TXT | `mail` | `v=spf1 a -all` |
| TXT | `tempmail._domainkey` | `v=DKIM1; k=rsa; p=...` |
| TXT | `_dmarc` | `v=DMARC1; ...` |

### 要求完整域名的面板

把相对名称补上邮箱域名：

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| A | `mail.example.com` | `203.0.113.10` |
| MX | `example.com` | `mail.example.com`，优先级 `10` |
| TXT | `example.com` | `v=spf1 a mx ~all` |
| TXT | `mail.example.com` | `v=spf1 a -all` |
| TXT | `tempmail._domainkey.example.com` | `v=DKIM1; k=rsa; p=...` |
| TXT | `_dmarc.example.com` | `v=DMARC1; ...` |

记录值末尾的 `.` 在 DNS 中表示绝对域名。有些面板会自动补点，不需要手动添加。

### 主域 SPF 与 HELO SPF 的区别

SPF 检查可能出现两个不同名称：

```text
TXT   example.com       "v=spf1 a mx ~all"   # 主域 SPF，授权信封发件域
TXT   mail.example.com  "v=spf1 a -all"      # HELO/EHLO SPF，声明 SMTP 主机名
```

- 主域 SPF 决定 `user@example.com` 是否允许从本机发信，必须存在。
- HELO SPF 只声明 SMTP 客户端在 `EHLO mail.example.com` 时的身份。缺失时外部评分常显示 `SPF_HELO_NONE`，这**不等于主域 `SPF_PASS` 失败**。
- 两者名称不同时可以分别添加；如果 `SMTP_HOSTNAME` 与 `MAIL_DOMAIN` 相同，只能保留一条 SPF，不能在同一名称创建第二条。
- 管理后台的 DNS 检查会把 HELO SPF 标为“可选优化”，不影响主域整体是否通过。

## 4. 网页域名和邮箱域名不同

例如：

- 邮箱域名：`example.com`
- 网页域名：`web.example.net`
- SMTP 主机名：`mail.example.com`

需要同时配置：

```text
A     web.example.net      VPS 公网 IPv4       # 网页与 HTTPS
A     mail.example.com     VPS 公网 IPv4       # MX 目标、SMTP、TLS、PTR
MX    example.com          10 mail.example.com
TXT   example.com          "v=spf1 a mx ~all"
TXT   mail.example.com     "v=spf1 a -all"
TXT   tempmail._domainkey.example.com ...     # DKIM
TXT   _dmarc.example.com   "v=DMARC1; ..."
PTR   VPS IP               mail.example.com
```

安装器会分别询问 `MAIL_DOMAIN`、`WEB_DOMAIN` 和 `SMTP_HOSTNAME`。不要把网页域名误填到邮箱域名，也不要把邮箱域名填成 `mail.example.com`，除非你确实希望邮箱地址使用 `@mail.example.com`。

## 5. 端口与证书

| 方向 | 端口 | 用途 |
| --- | --- | --- |
| 入站 | 25/TCP | 接收其他邮件服务器投递 |
| 入站 | 80/TCP | ACME HTTP 验证与 HTTPS 跳转 |
| 入站 | 443/TCP | 网页、API、HTTPS |
| 入站 | 443/UDP | HTTP/3（可选） |
| 出站 | 25/TCP | 向外部邮件服务器投递 |

Caddy 会为 `WEB_DOMAIN` 和 `SMTP_HOSTNAME` 自动申请并续期证书。证书申请要求：

- `WEB_DOMAIN` 的 A/AAAA 已指向本机；
- `SMTP_HOSTNAME` 的 A/AAAA 已指向本机；
- 80/TCP 与 443/TCP 入站可访问；
- 未启用 Cloudflare Email Routing；
- MX 目标和 SMTP 主机名没有开启 CDN 代理。

如果 VPS 服务商封禁 25 端口，外部收发邮件都无法正常工作。端口解封通常需要在服务商控制台提交工单。

## 6. Cloudflare 特别说明

- 网页域名可以开启 Cloudflare 代理，但 ACME 验证、WebSocket、上传和邮件附件需要确认代理配置没有破坏它们。
- `SMTP_HOSTNAME`、MX 目标和 PTR 必须指向真实邮件服务器，**不要开启代理**。
- 必须关闭 Cloudflare Email Routing；它会把 MX 记录接管到 Cloudflare。
- 不要给 `mail` 主机设置会遮蔽 MX 的 CNAME。
- 修改 DNS 后等待 TTL 到期，再判断证书和投递结果。

## 7. 验证命令

在服务器上运行：

```bash
dig +short A mail.example.com
dig +short MX example.com
dig +short TXT example.com
dig +short TXT mail.example.com
dig +short TXT tempmail._domainkey.example.com
dig +short TXT _dmarc.example.com
dig +short -x 203.0.113.10
```

预期结果要点：

- A 记录返回 VPS 公网 IP；
- MX 返回 `10 mail.example.com.`；
- 每个 SPF 名称只有一条记录，且以 `v=spf1` 开头；主域与独立 HELO 主机名是两条不同名称的记录；
- DKIM 值与后台显示的公钥一致；
- DMARC 返回 `v=DMARC1`；
- PTR 返回 `mail.example.com.`。

也可以运行：

```bash
cd /opt/tempmail
./scripts/manage.sh diagnose
```

## 8. 常见错误

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| 邮箱地址是 `@example.com`，但 MX 填到了 `mail.example.com` | MX 的主机名应填 `@`，值才是 `mail.example.com` | 把 MX 主机改为 `@`；如果面板要求完整域名，主机填 `example.com`。 |
| MX 值为 `10 example.com` | 把邮箱域名误当成了邮件服务器主机名 | 改为 `10 mail.example.com`。 |
| MX 值为 IP 地址 | MX 目标不能是裸 IP | 改为能解析到该 IP 的主机名。 |
| 能登录页面但收不到外信 | MX 未生效、25 端口被封或 Cloudflare Email Routing 未关闭 | 检查 MX、25/TCP、Cloudflare Email Routing 和应用日志。 |
| 外发邮件进入垃圾箱 | PTR、SPF、DKIM、DMARC 或 IP 信誉不足 | 检查 PTR 是否为本机 SMTP 主机名，并先进行小量正常通信。 |
| 评分显示 `SPF_HELO_NONE` | SMTP 主机名没有独立 SPF；主域 `SPF_PASS` 仍可能完全正常 | 可添加 `TXT mail.example.com = v=spf1 a -all`；同名时不要重复添加第二条 SPF。 |
| 网页显示已发送但收件人没收到 | 目标 MX 拒收、灰名单、退信或出站 25 被封锁 | 在后台发件队列查看 `status`、`attempts` 和 `last_error`，再运行 `tempmail diagnose`。 |
| HTTPS 一直失败 | 网页域名解析错误、80/443 不可达或代理设置错误 | 检查 `WEB_DOMAIN`、A/AAAA、80/443 入站和 Caddy 日志。 |
