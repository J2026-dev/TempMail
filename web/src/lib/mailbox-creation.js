export function defaultMailboxHours(meta) {
  const hours = meta?.tempMailboxTtlHours;
  return Number.isInteger(hours) && hours >= 1 && hours <= 720 ? hours : 24;
}

export function temporaryPeriods(meta) {
  const hours = [...new Set([1, 24, 72, 168, 720, defaultMailboxHours(meta)])].sort((a, b) => a - b);
  return hours.map(value => [value, value > 24 && value % 24 === 0 ? `${value / 24} 天` : `${value} 小时`]);
}

export function quickCreationState({ loaded, site, meta, session }) {
  if (!loaded || site?.locked) return 'loading';
  if (session?.userId) return 'account';
  if (session?.mailboxId) return 'mailbox';
  if (typeof meta?.anonymousEnabled !== 'boolean') return 'unavailable';
  if (!meta.anonymousEnabled) return 'closed';
  return meta.anonymousPermanentEnabled === true ? 'guest' : 'temporary';
}
