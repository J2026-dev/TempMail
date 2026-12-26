import { initializeRestoreGuard, withLiveAccess } from '../restore-guard.js';
import { closeDb, transaction } from '../db.js';
import { audit } from '../audit.js';
import { ApiError } from '../http.js';
import { applyPrivateSiteChange, preparePrivateSiteChange, readPrivateSite } from '../private-site.js';

async function readPassword() {
  let password = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 256) throw new ApiError(400, '站点访问密码最多 256 个字符');
  }
  if (!password || /[\r\n\0]/.test(password)) throw new ApiError(400, '请输入有效的站点访问密码');
  return password;
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (args.length || !['status', 'enable', 'disable', 'password'].includes(action)) {
    throw new ApiError(400, '用法：tempmail private-site status|enable|disable|password');
  }
  if (action === 'status') {
    const { enabled, passwordHash } = await readPrivateSite();
    console.log(`私密站点：${enabled ? '已启用' : '已关闭'} · 访问密码：${passwordHash ? '已配置' : '未配置'}`);
    return;
  }
  const change = await preparePrivateSiteChange({
    enabled: action === 'password' ? undefined : action === 'enable',
    password: action === 'password' ? await readPassword() : undefined
  });
  const siteSessionsRevoked = await transaction((client) => applyPrivateSiteChange(client, change));
  await audit(null, `ops.private_site.${action}`, { actorType: 'system', targetType: 'settings', metadata: { siteSessionsRevoked } });
  console.log({ enable: '私密站点已启用。', disable: '私密站点已关闭，已保留配置的密码。', password: '站点访问密码已更新，开关状态未改变。' }[action]);
  if (siteSessionsRevoked) console.log('已有站点访问会话已失效。');
}

try { await initializeRestoreGuard(); await withLiveAccess(main); }
catch (error) {
  console.error(error instanceof ApiError ? error.message : '私密站点操作失败，请检查应用与数据库容器状态。');
  process.exitCode = 1;
} finally { await closeDb(); }
