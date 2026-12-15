import { htmlToText, sanitizeOutboundHtml } from './html.js';

const divider = '---------- 转发邮件 ----------';
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const asHtml = (text) => escape(text).replace(/\r\n?|\n/g, '<br>');

export function snapshotForward(original, html) {
  return snapshotQuote(original, html, divider);
}

export function snapshotReply(original, html) {
  return { ...snapshotQuote(original, html, '--- 原邮件 ---'), mode: 'reply' };
}

function snapshotQuote(original, html, headingDivider) {
  const cleanHtml = sanitizeOutboundHtml(String(html || '').replaceAll('\0', ''));
  const heading = `${headingDivider}\n发件人: ${original.from_address}\n主题: ${original.subject}`;
  return {
    quoteText: `${heading}\n\n${original.text_body || htmlToText(cleanHtml)}`,
    quoteHtml: cleanHtml ? `<div><p>${asHtml(heading)}</p>${cleanHtml}</div>` : null
  };
}

export function composeForward(snapshot, note) {
  return {
    text: [note, snapshot.quoteText].filter(Boolean).join('\n\n'),
    html: snapshot.quoteHtml ? `${note ? `<p>${asHtml(note)}</p>` : ''}${snapshot.quoteHtml}` : null
  };
}

export function legacyForwardNote(value) {
  return String(value || '').replace(/\r\n?/g, '\n').split(`\n${divider}\n`, 1)[0].trimEnd();
}

export function legacyReplyNote(value) {
  return String(value || '').replace(/\r\n?/g, '\n').split('\n--- 原邮件 ---\n', 1)[0].trimEnd();
}
