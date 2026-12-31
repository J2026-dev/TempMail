export function toLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// datetime-local displays minutes. Sending an untouched date back would
// truncate seconds and revoke mailbox sessions and API keys on the server.
export function mailboxEdits(box, draft) {
  const body = {};
  const label = draft.label.trim();
  if (label !== (box.label || '').trim()) body.label = label;
  if (draft.disabled !== Boolean(box.disabled)) body.disabled = draft.disabled;
  if (draft.permanent && box.expires_at) body.permanent = true;
  else if (!draft.permanent && draft.expiresAt !== toLocalInput(box.expires_at)) {
    body.expiresAt = new Date(draft.expiresAt).toISOString();
  }
  return body;
}
