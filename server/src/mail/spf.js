// Check the patterns emitted by our DNS setup guide. This is deliberately not
// a full RFC 7208 evaluator; policies with includes, CIDRs, etc. need review.
export function checkSetupSpf(records, { host, domain, expectedIp, mxMatches, hostMatches }) {
  if (!records?.length) return 'missing';
  if (records.length !== 1) return 'multiple';
  if (!expectedIp) return 'manual';
  const terms = records[0].trim().toLowerCase().split(/\s+/);
  if (terms.shift() !== 'v=spf1') return 'manual';
  if (!terms.length || terms.some((term) => !/^(?:\+?(?:a|mx)|[-~?]all)$/.test(term))) return 'manual';
  for (const term of terms) {
    if ((term === 'a' || term === '+a') && host === domain && hostMatches) return 'matched';
    if ((term === 'mx' || term === '+mx') && mxMatches && hostMatches) return 'matched';
    if (term === '-all' || term === '~all' || term === '?all') return 'unmatched';
  }
  return 'unmatched';
}
