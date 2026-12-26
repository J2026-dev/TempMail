# 入站反垃圾与防伪造

外部 SMTP 在 DATA 完成后、写入数据库前，通过内部 HTTP 接口调用 Rspamd。原始 MIME 字节保持不变，请求包含实际连接 IP、EHLO、MAIL FROM 和全部 RCPT TO。邮件内部自带的 Authentication-Results、X-Spam 等头部不能覆盖扫描结果。

## 文件与部署

- [Docker Compose](../docker-compose.yml)：官方 `rspamd/rspamd` 镜像，扫描端口 11333 仅供应用所在的专用 Docker 网络使用，不发布主机端口。控制器只监听容器回环地址，代理 worker 关闭。保留 DNS 和信誉查询所需的出站网络。
- [Rspamd 配置](../docker/rspamd/local.d/)：6 分建议添加垃圾标记，15 分建议拒绝；这些建议只用于应用归类。继承官方镜像的健康检查。
- [数据库迁移](../db/003_inbound_security.sql)：实际邮件表为 `messages`，沿用既有 `folder`，新增 `spam_score`、`security_tags` 和 `auth_summary`，以及邮箱范围内的白名单。
- [核心 HTTP 检测](../server/src/mail/inbound-security.js)、[SMTP 上下文](../server/src/mail/smtp.js)、[检测后入库](../server/src/mail/parser.js)。

更新代码后，在已有部署目录执行：

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 rspamd tempmail-app
```

应用启动时自动执行版本化数据库迁移。现有邮件保留原文件夹，风险分为 NULL、标签为空，不重新扫描历史归档。数据库升级前沿用现有备份流程。非 Docker 运行时设置 `RSPAMD_URL` 到可达的内部扫描地址；留空禁用扫描。`RSPAMD_TIMEOUT_MS` 默认 15000。

## 收件策略

管理员可在「垃圾邮件识别」开关内容自动识别、设置 1–20 的整数阈值（默认 6）。仅影响新入站邮件，不重扫历史邮件。调高阈值不会取消独立的 Rspamd action、身份或信誉判定。关闭内容自动识别后仍调用已配置的扫描器，保留分数与标签，只停用第 1 条评分和动作分流；身份、信誉和异常上下文隔离仍生效。在「邮件总览」打开单封邮件，可标记垃圾或移回收件箱；操作记入审计，不改发件人白名单、不训练模型，也不处理回收站邮件。

1. `action` 为 `reject`、`add header`、`rewrite subject`，或分数达到配置阈值，归入垃圾箱。
2. SPF FAIL、DKIM REJECT、DMARC REJECT/QUARANTINE 或已识别的正分 Spamhaus/Barracuda 黑名单规则，也归入垃圾箱。
3. 标签保留分值至少 1 的规则和身份验证失败规则。优先保留身份与信誉风险，完整 SPF/DKIM/DMARC 规则对象和 options 存入 `auth_summary`。
4. 扫描建议拒收也正常保存并回复 SMTP 250。扫描不可用、超时或返回无效数据时继续接收至收件箱，分数为 NULL，显示 `SCAN_UNAVAILABLE`，不宣称检测通过。
5. 启用扫描时，非法或无法用于扫描的 SMTP 上下文（如非 ASCII HELO、信封地址）隔离到垃圾箱，标记 `SCAN_CONTEXT_INVALID`，不同于扫描器故障。
6. 收件地址不存在、数据库不可用、邮件大小和资源限制等原有 SMTP 错误处理继续生效；上述放行指反垃圾分类结果。

收件箱查询默认只取 `folder = 'inbox'`。垃圾箱与邮件详情显示红色身份风险、橙色黑名单风险、黄色疑似垃圾/诈骗或未完成检测提示。检测结果为风险线索，身份失败不代表已确认诈骗。

**垃圾邮件仍发送 Telegram 通知**：沿用已开启的邮箱绑定及全局通知设置，附加“已接收并归入垃圾箱”和风险标签，不因垃圾分类跳过通知。

## 误判恢复与白名单

垃圾箱中的“这不是垃圾邮件”将邮件移回收件箱，并记住完整发件人地址。侧栏“发件人白名单”可添加或删除完整邮箱及 `@example.com` 域名，所有操作仅对当前邮箱生效，修改需要写权限。API 可传 `rememberSender: false` 只恢复本封邮件。

白名单不跳过扫描。只有 Rspamd 报告 `DMARC_POLICY_ALLOW` 且无所识别的 SPF/DKIM/DMARC 失败时，匹配的发件人才可覆盖垃圾分类，避免仅伪造 From 即绕过检测。覆盖后仍保留全部原始分数、风险标签和认证记录。恢复操作不进行 Bayes 学习；此部署未配置学习服务。

## 验证

自动化测试使用真实的本地 SMTP 会话与模拟 HTTP 扫描器，覆盖原始字节及上下文、多个收件人仅扫描一次、reject 仍返回 250、扫描故障放行、身份验证与白名单、跨邮箱隔离，以及垃圾邮件 Telegram 分发。测试不向外部聊天发送消息。

部署后应使用真实 SMTP 投递检查 `auth_summary.status` 为 `checked`，检查正常邮件与垃圾邮件所在文件夹及 Telegram 通知。没有 Docker/PostgreSQL 的开发环境无法替代实际容器、DNS 规则和数据库升级验证。

协议与配置依据：[Rspamd HTTP 协议](https://docs.rspamd.com/developers/protocol/)、[官方 Docker 镜像说明](https://github.com/rspamd/rspamd-docker)、[normal worker 配置](https://github.com/rspamd/rspamd/blob/master/conf/worker-normal.inc)。
