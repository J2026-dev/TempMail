import crypto from 'node:crypto';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const ALPHANUMERIC = `${LETTERS}${DIGITS}`;
const TELEGRAM_USER_ID = /^[1-9]\d{0,19}$/;
const PERMANENT_TOKENS = new Set(['permanent', '--permanent', 'forever', '永久', '永久邮箱']);
const TEMPORARY_TOKENS = new Set(['temporary', 'temp', '--temp', '临时', '临时邮箱']);
const DURATION_PATTERN = /^(\d+)(m|h|d|w)$/i;
const MAX_TTL_HOURS = 720;

export const TELEGRAM_COMMANDS = Object.freeze([
  { command: 'start', description: '开始使用并查看命令帮助' },
  { command: 'new', description: '按默认策略创建邮箱，可指定前缀与有效期' },
  { command: 'address', description: '查看全部已绑定邮箱和当前邮箱' },
  { command: 'bind', description: '使用网页绑定码绑定邮箱' },
  { command: 'use', description: '切换当前使用的绑定邮箱' },
  { command: 'unbind', description: '解除当前邮箱绑定或全部绑定' },
  { command: 'delete', description: '删除 Bot 创建且未归属网页账户的邮箱' },
  { command: 'mails', description: '查看指定绑定邮箱的最近邮件' },
  { command: 'code', description: '获取指定绑定邮箱的最新验证码' },
  { command: 'ai', description: '用 AI 总结指定邮件，可回复邮件通知直接调用' },
  { command: 'send', description: '从指定绑定邮箱发送邮件' },
  { command: 'status', description: '查看指定邮箱的有效期和发信额度' },
  { command: 'admin', description: '查看 Bot 管理员和全局转发状态' },
  { command: 'trash', description: '查看最近删除的邮箱与失效绑定' },
  { command: 'restore', description: '恢复回收站中的邮箱或绑定' },
  { command: 'cleaninvalidaddress', description: '清理当前 Telegram 的失效邮箱绑定' }
]);

export function normalizeTelegramUserIds(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,;]+/)
      : [];
  const result = [];
  const seen = new Set();
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!TELEGRAM_USER_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function isTelegramPrivileged({ chatId, userId, globalChatId, privilegedUserIds = [] } = {}) {
  const chat = String(chatId ?? '').trim();
  const user = String(userId ?? '').trim();
  const global = String(globalChatId ?? '').trim();
  if (global && (global === chat || global === user)) return true;
  if (!user) return false;
  return normalizeTelegramUserIds(privilegedUserIds).includes(user);
}

export function resolveTelegramMailboxSelector(mailboxes, selector = '') {
  const list = Array.isArray(mailboxes) ? mailboxes.filter(Boolean) : [];
  const total = list.length;
  if (!total) return { mailbox: null, index: 0, total, reason: 'empty' };
  const value = String(selector ?? '').trim();
  if (!value) return { mailbox: list[0], index: 1, total, reason: '' };

  const indexValue = value.startsWith('#') ? value.slice(1) : value;
  if (/^[1-9]\d*$/.test(indexValue)) {
    const index = Number(indexValue);
    if (index > total) return { mailbox: null, index, total, reason: 'index_out_of_range' };
    return { mailbox: list[index - 1], index, total, reason: '' };
  }

  const normalized = value.toLowerCase();
  const index = list.findIndex((mailbox) => String(mailbox?.address || '').toLowerCase() === normalized);
  if (index < 0) return { mailbox: null, index: 0, total, reason: 'address_not_found' };
  return { mailbox: list[index], index: index + 1, total, reason: '' };
}

function pick(alphabet, randomInt) {
  return alphabet[randomInt(0, alphabet.length)];
}

export function generateTelegramMailboxPrefix(randomInt = (min, max) => crypto.randomInt(min, max)) {
  const chars = [pick(LETTERS, randomInt), pick(DIGITS, randomInt)];
  while (chars.length < 6) chars.push(pick(ALPHANUMERIC, randomInt));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function parseTelegramDurationHours(value) {
  const match = String(value || '').trim().match(DURATION_PATTERN);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit === 'm' ? 1 / 60 : unit === 'h' ? 1 : unit === 'd' ? 24 : 24 * 7;
  const hours = amount * multiplier;
  if (!Number.isFinite(hours) || hours < 1 / 60 || hours > MAX_TTL_HOURS) return null;
  return hours;
}

export function parseTelegramNewMailboxArgs(args = '', { defaultMode = 'temporary', defaultTtlHours = 24 } = {}) {
  const initialTtl = Number(defaultTtlHours);
  let mode = defaultMode === 'permanent' ? 'permanent' : 'temporary';
  let ttlHours = Number.isFinite(initialTtl) && initialTtl >= 1
    ? Math.min(MAX_TTL_HOURS, Math.ceil(initialTtl))
    : 24;
  let prefix = '';
  let sawPermanent = false;
  let sawTemporary = false;
  let sawDuration = false;

  for (const token of String(args || '').trim().split(/\s+/).filter(Boolean)) {
    const lower = token.toLowerCase();
    if (PERMANENT_TOKENS.has(lower)) {
      sawPermanent = true;
      mode = 'permanent';
      continue;
    }
    if (TEMPORARY_TOKENS.has(lower)) {
      sawTemporary = true;
      mode = 'temporary';
      continue;
    }
    const duration = parseTelegramDurationHours(token);
    if (duration) {
      if (sawDuration) return { error: '有效期参数只能填写一次。用法：/new [前缀] [30m|12h|7d|permanent]' };
      sawDuration = true;
      mode = 'temporary';
      ttlHours = duration;
      continue;
    }
    if (prefix) {
      return { error: '参数过多。用法：/new [前缀] [时长，例如 12h / 7d / 30m] [permanent]' };
    }
    prefix = token;
  }

  if (sawPermanent && (sawTemporary || sawDuration)) {
    return { error: '永久邮箱与临时有效期不能同时设置，请只保留一种。' };
  }
  return { mode, ttlHours, prefix, permanent: mode === 'permanent' };
}
