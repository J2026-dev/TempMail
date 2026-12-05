# 从 Cloudflare Temp Email 迁移

## 支持格式

管理后台迁移页面支持：

- Cloudflare Dashboard 导出的 D1 SQL 文件（`Schema + Data`）
- Cloudflare Wrangler 导出的 D1 SQL 文件
- Cloudflare D1/SQLite 数据库文件
- 普通 SQLite SQL 导出文件
- JSON 导出文件

支持迁移用户、邮箱地址、邮箱所有者关系、收件和发件等可识别数据。源站管理员密码、JWT/密钥类设置不会导入。

当前只接受单个 `.sql`、`.sqlite`、`.db` 或 `.json` 文件，最大 256 MB。暂不自动解包 `.zip` 或 `.gz`，请不要把压缩包直接改扩展名后上传。

## 迁移前准备

1. 停止向旧项目写入，或选择低峰期。
2. 导出 Cloudflare D1 数据库。
3. 在 Temp Mail 管理后台先添加原邮箱域名。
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

JSON 导出仅在文件顶层包含可识别的 `users`、`address`、`raw_mails`、`sendbox` 等表数组时有效。

## 导入流程

1. 以管理员登录 Temp Mail。
2. 打开“Cloudflare 迁移”页面。
3. 上传导出文件。
4. 选择“预检”。
5. 检查用户、邮箱、收件、发件、跳过项和警告。
6. 确认无误后再执行导入。
7. 打开用户、邮箱、收件箱和发件箱抽样核对。
8. 检查附件、时间、已读状态和验证码识别结果。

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

- 管理员账号是否能登录
- 用户名、邮箱地址和所有权是否正确
- 旧邮件是否在正确的邮箱中
- 发件记录和附件是否完整
- 邮件时间是否保持
- DKIM 是否已为新域名重新生成
- 旧项目若仍在线，确保 MX 已切换到新 SMTP 主机名

旧项目中的发件额度、平台专属设置和部分自动回复规则不会完全等价迁移。迁移报告中的警告需要逐项处理。

## 回滚

导入前先执行一次 Temp Mail 备份。出现严重问题时可恢复该备份，但恢复会覆盖当前数据库并清除全部登录会话。
