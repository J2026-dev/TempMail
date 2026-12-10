# 从 Cloudflare Temp Email 迁移

## 支持格式

管理后台迁移页面支持：

- Cloudflare Dashboard 导出的 D1 SQL 文件（`Schema + Data`）
- Cloudflare Wrangler 导出的 D1 SQL 文件
- Cloudflare D1/SQLite 数据库文件
- 普通 SQLite SQL 导出文件
- JSON 导出文件

只迁移邮箱地址、历史收件和已发邮件。不会导入用户、管理员角色、邮箱归属、密码、密钥、有效期、发件额度或源站设置，也不会重发历史邮件或触发 Telegram 转发。

新建邮箱默认永久，使用目标站的默认收发权限并生成随机密码。管理员可在「邮箱」中重设密码或分配所有者；导入报告不会显示明文密码。已有邮箱直接复用，不改动密码或设置。缺少的域名会以「待配置」状态创建，并生成新的 DKIM 密钥；历史邮件可以先导入，正式收发邮件前仍需完成域名设置。

当前只接受单个 `.sql`、`.sqlite`、`.db` 或 `.json` 文件，最大 256 MB。暂不自动解包 `.zip` 或 `.gz`，请不要把压缩包直接改扩展名后上传。

## 迁移前准备

1. 停止向旧项目写入，或选择低峰期。
2. 导出 Cloudflare D1 数据库。
3. 在 Temp Mail 中创建一份当前数据库备份。原邮箱域名不必事先添加或启用。
4. 为导出文件创建独立的临时备份和校验值。
5. 先执行预检，确认警告和跳过项。

## Cloudflare 网页控制台导出

1. 登录 Cloudflare Dashboard。
2. 打开 **Workers & Pages → D1**，选择 Cloudflare Temp Email 使用的数据库。
3. 打开 **Export**。
4. 选择包含表结构的数据导出，即 **Schema + Data**。
5. 下载 `.sql` 文件，不要编辑或只保留其中的 INSERT 语句。
6. 在 Temp Mail 管理后台的“Cloudflare 迁移”页面直接上传这个 `.sql` 文件。

Cloudflare 官方 D1 SQL 通常以如下语句开头：

```sql
PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE ...
INSERT INTO ...
```

Temp Mail 会将这种文件识别为“Cloudflare 网页导出（D1 SQL）”。只导出 Data 的文件没有 `CREATE TABLE`，无法完成结构识别和预检。

## Wrangler 导出

也可以在可信的开发环境中使用 Wrangler：

```bash
npx wrangler d1 export <数据库名> --remote --output cloudflare-export.sql
```

具体参数和登录方式以 Cloudflare 当前文档及你的 Wrangler 版本为准。

## SQLite 数据库文件

如果你已经拥有 `cloudflare_temp_email` 的 D1/SQLite 数据库副本，可以直接上传 `.sqlite` 或 `.db` 文件。系统会以只读方式打开副本，并在临时目录中处理。

JSON 导出需包含以表名命名的数组：`address`、`raw_mails`、`sendbox`。这些数组可以位于顶层或 `data` 下。收件支持旧版 `raw` 和新版 gzip 压缩的 `raw_blob`；发件支持 Cloudflare 的新版和旧版 JSON 及 MIME 历史记录。整份导出文件仍应是未压缩的 SQL、SQLite 或 JSON。

发件的 MIME 历史记录支持解析附件。发件 JSON 只导入邮件正文等字段；当记录的 JSON 内容或 `sendbox` 行有非空的 `attachments` 字段时，预检和导入报告都会提示受影响的邮件数。请保留源导出，不要把这类发件当作完整迁移。

## 导入流程

1. 以管理员登录 Temp Mail。
2. 打开“Cloudflare 迁移”页面。
3. 上传导出文件。
4. 选择“预检”。
5. 核对源文件计数、可导入数量及失败原因。旧站有邮件但预检显示 0 封时，检查是否选对 D1 数据库，以及 `raw_mails`、`sendbox` 是否实际导出了数据。
6. 确认无误后再执行导入。
7. 对照报告分别核对新增、已存在及未导入的数量，再到「邮件管控」或邮箱的收件箱、已发邮件抽样检查正文、附件和时间。

如果此前只迁移进去了邮箱，可以用原导出文件重新预检、导入；已有邮箱不需要删除。新版重复导入时会跳过已识别的同一封邮件，不会改写已有邮件。若旧版已写入空白邮件，它们不会被自动删除。单封原始邮件上限为 32 MiB；超过 20 MiB 的附件不单独入库，收件仍可通过原始 `.eml` 保留该附件，报告会注明。

## 安全限制

迁移器会启用 SQLite 安全约束，并拒绝以下行为：

- `ATTACH`/`DETACH`
- 危险 PRAGMA（仅允许有限的 dump 兼容 PRAGMA）
- 加载扩展
- 创建触发器、视图或虚拟表
- 文件读写等危险 SQLite 函数
- SQL 中出现明确危险语句

原始导出应视为不可信输入。请勿上传来路不明、已经损坏或经过手工拼接的数据库文件。

## 迁移后检查

- 邮箱地址是否正确，是否需要重设密码或分配所有者
- 旧邮件是否在正确的邮箱中
- 发件记录和附件是否完整
- 邮件时间是否保持
- DKIM 是否已为新域名重新生成
- 旧项目若仍在线，确保 MX 已切换到新 SMTP 主机名

本次导入规则不会追溯撤销旧版曾经导入的用户、权限或密码。如曾使用旧版迁移，请检查这些记录并按需重设密码、收回权限。

## 回滚

导入前先执行一次 Temp Mail 备份。出现严重问题时可恢复该备份，但恢复会覆盖当前数据库并清除全部登录会话。
