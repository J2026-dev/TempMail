import net from 'node:net';

const blockedIpv4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]) blockedIpv4.addSubnet(address, prefix, 'ipv4');

const blockedIpv6 = new net.BlockList();
for (const [address, prefix] of [
  ['::', 96],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8]
]) blockedIpv6.addSubnet(address, prefix, 'ipv6');

function stripZone(address) {
  return String(address || '').trim().toLowerCase().replace(/%.+$/, '').replace(/^\[|\]$/g, '');
}

function expandIpv6(address) {
  let value = stripZone(address);
  if (!net.isIPv6(value)) return null;
  const lastColon = value.lastIndexOf(':');
  const tail = lastColon >= 0 ? value.slice(lastColon + 1) : '';
  if (net.isIPv4(tail)) {
    const octets = tail.split('.').map(Number);
    const first = ((octets[0] << 8) | octets[1]).toString(16);
    const second = ((octets[2] << 8) | octets[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${first}:${second}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups = parts.map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return Number.NaN;
    return Number.parseInt(part, 16);
  });
  return groups.every(Number.isFinite) ? groups : null;
}

function ipv4FromGroups(high, low) {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

export function ipv4MappedAddress(address) {
  const groups = expandIpv6(address);
  if (!groups) return null;
  if (groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff) {
    return ipv4FromGroups(groups[6], groups[7]);
  }
  if (groups.slice(0, 4).every((part) => part === 0) && groups[4] === 0xffff && groups[5] === 0) {
    return ipv4FromGroups(groups[6], groups[7]);
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((part) => part === 0)) {
    return ipv4FromGroups(groups[6], groups[7]);
  }
  return null;
}

export function isBlockedIp(address) {
  const value = stripZone(address);
  if (net.isIPv4(value)) return blockedIpv4.check(value, 'ipv4');
  if (!net.isIPv6(value)) return true;
  const mapped = ipv4MappedAddress(value);
  if (mapped) return blockedIpv4.check(mapped, 'ipv4');
  return blockedIpv6.check(value, 'ipv6');
}

export function assertPublicIp(address) {
  if (isBlockedIp(address)) {
    throw new Error('目标地址不允许指向内网或保留地址');
  }
}

// DNS lookup itself may not be cancellable; stop waiting and never use its late result.
export async function awaitWithSignal(promise, signal) {
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); signal.throwIfAborted(); }
  let abort;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
