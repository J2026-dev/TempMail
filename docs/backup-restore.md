# 备份与恢复

WebDAV 默认要求 HTTPS。旧版明文 HTTP 配置在升级后需要迁移到 HTTPS；若仅在隔离测试环境临时兼容，须同时设置 `.env` 的 `WEBDAV_ALLOW_INSECURE_HTTP=1` 并开启后台的明文 HTTP 开关。

## 备份内容

备份使用 PostgreSQL 自定义格式导出（`pg_dump --format=custom --compress=9`），并包含：

- 用户、邮箱、域名和邮件数据
- 草稿、发件记录和附件元数据
- 设置、审计和任务记录
- 自包含备份头、HMAC 签名和 SHA-256 校验值

上传文件和 Caddy 证书使用 Docker 卷持久化。业务数据库恢复不会删除 `tempmail_uploads` 和 `tempmail_caddy_data` 卷，完整灾难恢复需要连同这两个卷和 `.env` 一起保存。

## V2 自包含备份格式

当前生成的文件是 Temp Mail V2 备份（`.tmbackup`），文件结构如下：

1. 魔术字 `TMBACKUP-V2`
2. 4 字节头长度和 JSON 备份头
3. PostgreSQL custom dump 数据（可选 AES-256-GCM 加密）
4. 加密时附加 16 字节 GCM 认证标签

备份头记录文件名、创建时间、原始数据大小、SHA-256、是否加密、加密参数和应用版本，并使用 `MASTER_KEY` 派生的服务端 HMAC 签名。文件名、大小、校验值或签名任一不匹配，恢复都会被拒绝。

V2 文件本身自带恢复所需元数据，不依赖单独的 `.json` 清单。为兼容旧部署仍会写出 `.json` 清单，但它不是 V2 恢复的信任来源。

## 密钥与签名

备份签名依赖 `.env` 中的 `MASTER_KEY`：

- 生成备份的实例和恢复备份的实例必须使用同一个 `MASTER_KEY`。
- 丢失或更换 `MASTER_KEY` 后，旧 V2 备份无法通过签名校验，加密备份也无法解密。
- 数据库备份、上传卷和 `.env` 应分开存放，但灾难恢复时缺一不可。
- 不要把 `MASTER_KEY` 写进备份说明、工单、聊天记录或 Git 仓库。

## 旧版 v1 备份

旧版备份（v1）继续保留只读兼容，但必须携带由同一 `MASTER_KEY` 签名的 `.json` 清单。无签名、签名错误或被篡改的 v1 清单不再允许界面自动恢复。

v1 是纯 SQL 文本，只能在确认来源可信时使用。新安装和日常备份应统一使用 V2。

## 存储位置

管理后台可选择：

- 本地：`/opt/tempmail/backups` 对应的 `tempmail_backups` 卷
- WebDAV：支持 HTTPS，可选择允许 HTTP 用于内网测试

WebDAV 请求会拒绝解析到回环、私网、链路本地、元数据和其他保留地址的目标。生产环境应使用 HTTPS 和专用应用密码。

## 自动备份

管理后台可设置：

- 是否启用
- 执行时间
- 本地备份自动清理：关闭（默认），或保留 1 / 3 / 7 天
- WebDAV 保留天数（独立设置）
- 本地或 WebDAV
- 备份加密密码

本地清理按文件最后修改时间判断，约每 15 分钟检查一次，不要求开启定时备份。启用后也会清理超过期限的手动备份、网页导出留在服务器的副本和恢复前安全快照。原先的通用保留天数继续用于 WebDAV：备份目标为 WebDAV 时，在成功备份后按远端文件名中的生成时间清理。两处都同时清理配套的 `.json` 清单。

> 验证状态（2026-12-05）：已实际创建 AES-256-GCM 加密备份并通过同一快照完成一键恢复；WebDAV 保留策略使用 2000 年时间戳的隔离测试文件实跑，确认备份与 .json 清单一并被清理，现有近期备份不受影响。

## 手动备份

进入管理后台「备份与恢复」，点击「立即导出备份」会新建一份 `.tmbackup` 并开始浏览器下载，同时在服务器保留本地副本。可从本地列表再次下载。两个列表可各自勾选文件并「清理所选」，一次最多 100 个；确认后永久删除，请先下载需要保留的文件。

```bash
cd /opt/tempmail
./scripts/manage.sh backup create local
./scripts/manage.sh backup create webdav
```

也可以查看状态：

```bash
./scripts/manage.sh backup status
./scripts/manage.sh backup list
```

命令行会安全提示输入备份密码，不会通过 `docker exec -e` 暴露密码。

## 加密格式

新建加密备份需至少 12 个字符且至少 5 个不同字符。新信封记录 scrypt 版本和参数，仍可读取旧信封。设置加密密码后，PostgreSQL custom dump 使用 AES-256-GCM 加密，密钥由 scrypt 从密码和随机盐派生。GCM 认证标签用于检测密文篡改。

请把备份密码和 `MASTER_KEY` 分别保存在密码管理器中。密码或 `MASTER_KEY` 丢失后无法解密和恢复，项目没有后门恢复方式。

## 恢复

网页恢复时，点击「上传备份并恢复」，选择 V2 `.tmbackup` 文件，填写恢复密码（也用于加密恢复前快照；未加密来源可使用后台已启用并保存的备份密码，否则也必须提供密码），再确认覆盖。只接受使用同一 `MASTER_KEY` 签名的备份。Caddy 与应用使用 `.env` 的 `MAX_RESTORE_MB`（默认 2048 MiB）限制此入口；该设置不提高普通邮件附件的上传上限。如果前面另有反代，还需检查该层的请求体限制。

先列出可用备份：

```bash
cd /opt/tempmail
./scripts/manage.sh backup list
```

本地恢复：

```bash
./scripts/manage.sh backup restore tempmail-20261202T030000Z.tmbackup
```

WebDAV 恢复：

```bash
./scripts/manage.sh backup restore tempmail-20261202T030000Z.tmbackup --remote
```

恢复流程会：

1. 校验文件名、V2 信封头、HMAC 签名和大小
2. 按需解密并校验 SHA-256 与 GCM 标签
3. 检查解压后大小上限
4. 使用 `pg_restore` 预检 custom dump
5. 自动创建一份加密的本地安全快照；快照失败则中止恢复
6. 使用固定参数 `pg_restore --no-owner --no-privileges --clean --if-exists --single-transaction --exit-on-error` 导入
7. 应用迁移后清除登录及私密站点会话、Telegram 绑定、绑定码和回收站授权，吊销已有 API Key；需要重新登录、签发 Key 和绑定 Telegram
8. 重启应用

恢复不会执行备份中任意 SQL 文本，custom dump 由 `pg_restore` 解析；固定的 `--no-owner`、`--no-privileges` 避免把源库角色和权限带入目标库，`--single-transaction` 与 `--exit-on-error` 确保失败时整体回滚。

安全快照会保留在 `tempmail_backups` 卷中，并在恢复完成提示中显示文件名。它用于恢复操作本身出错时回退，不替代异地备份。

恢复会覆盖当前数据库。命令要求输入 `RESTORE` 确认。

恢复后所有用户都需要重新登录；管理员应重新登录并检查邮件、域名、Telegram 和备份设置。建议必要时手动重启 `tempmail-app`，确认 SMTP TLS 和后台任务均已重新加载。

## 一键导入恢复

管理后台「备份与恢复」支持上传 V2 备份并一键恢复，也可从已列出的本地或 WebDAV 备份直接恢复。上传恢复只接受已签名的 V2 备份，避免把任意 SQL 文件带入数据库。

## 灾难恢复

在新 VPS 上：

1. 安装 Temp Mail，先不要开放外部邮件投递。
2. 恢复同一个 `.env`（至少保持相同的 `MASTER_KEY` 和数据库密码）。
3. 将 V2 备份复制到该机器的 `tempmail_backups` 卷。
4. 执行恢复。
5. 核对数据库、上传文件和证书。
6. 切换 DNS 的 A/AAAA 和 MX。
7. 配置 PTR/rDNS。
8. 检查 HTTPS 和 STARTTLS。
9. 最后开放 25 端口并切换 MX。

## 建议

- 至少保留一份异地备份。
- 定期做一次真实恢复演练。
- 备份密码、`MASTER_KEY` 和 `.env` 分开保存。
- 不要把备份、`.env` 或数据库密码提交到 Git。
