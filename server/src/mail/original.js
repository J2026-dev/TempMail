// Shared projections for received mail. Keep original MIME out of JSON details
// and only transfer it from PostgreSQL when the caller's byte limit permits it.
export const receivedDetailFields = `m.id,m.mailbox_id,m.message_id,m.thread_id,m.from_address,m.from_name,
  m.to_addresses,m.cc_addresses,m.subject,m.preview,m.text_body,m.html_body,m.verification_code,
  m.magic_link,m.folder,m.spam_score,m.security_tags,m.auth_summary,m.is_unread,m.is_starred,m.size_bytes,m.received_at,m.created_at`;

export const originalSize = 'coalesce(octet_length(m.raw_bytes), octet_length(m.raw))';
export const originalData = "coalesce(m.raw_bytes, convert_to(nullif(m.raw, ''), 'UTF8'))";
