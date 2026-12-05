import sanitizeHtml from 'sanitize-html';

const MAX_HTML_BYTES = 5_000_000;
const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon']);

export function inlineImageType(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  return INLINE_IMAGE_TYPES.has(type) ? type : '';
}

export function sendInlineImage(res, attachment) {
  const type = inlineImageType(attachment.content_type);
  if (!attachment.content_id || !type) return res.sendStatus(404);
  res.set({ 'Content-Type': type, 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  return res.send(attachment.data);
}

export function webImageUrl(value) {
  const source = String(value || '').trim();
  try {
    const url = new URL(source.startsWith('//') ? 'https:' + source : source);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

function contentId(value) {
  const id = String(value || '').trim().replace(/^<|>$/g, '');
  try { return decodeURIComponent(id); } catch { return id; }
}

const allowedTags = sanitizeHtml.defaults.allowedTags.concat([
  'img', 'center', 'font', 'u', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th'
]);

const allowedAttributes = {
  '*': ['style', 'class', 'width', 'height', 'align', 'valign', 'bgcolor', 'color', 'title'],
  a: ['href', 'name', 'target', 'rel', 'title'],
  img: ['src', 'alt', 'width', 'height', 'style', 'data-blocked-src', 'title'],
  font: ['color', 'face', 'size'],
  table: ['border', 'cellpadding', 'cellspacing', 'width', 'style', 'align', 'bgcolor'],
  td: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'style', 'bgcolor'],
  th: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'style', 'bgcolor']
};

const allowedStyles = {
  '*': {
    color: [/^#(?:[0-9a-f]{3,8})$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z-]+$/i],
    // Many newsletters use the shorthand even for a solid color. Do not allow URLs or layers.
    background: [/^#(?:[0-9a-f]{3,8})$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z-]+$/i],
    'background-color': [/^#(?:[0-9a-f]{3,8})$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z-]+$/i],
    'font-size': [/^\d+(?:\.\d+)?(?:px|em|rem|%)$/],
    'font-family': [/^[\w\s,"'.-]{1,120}$/],
    'font-weight': [/^\d+$/, /^(normal|bold|bolder|lighter)$/i],
    'font-style': [/^(normal|italic|oblique)$/i],
    'text-align': [/^(left|right|center|justify)$/i],
    'text-decoration': [/^(none|underline|line-through)$/i],
    padding: [/^[\d\s.]+(?:px|em|rem|%)?$/],
    margin: [/^[\d\s.]+(?:px|em|rem|%)?$/],
    width: [/^\d+(?:px|%)$/],
    'max-width': [/^\d+(?:px|%)$/],
    height: [/^\d+(?:px|%)$/],
    'line-height': [/^\d+(?:\.\d+)?(?:px|em|rem|%)?$/],
    border: [/^[\d\s.#a-z-]+$/i],
    'border-color': [/^#(?:[0-9a-f]{3,8})$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z-]+$/i],
    'border-width': [/^\d+(?:px)?$/],
    'border-style': [/^(none|solid|dashed|dotted)$/i],
    'border-radius': [/^\d+(?:px|%)?$/],
    display: [/^(block|inline|inline-block|table|table-row|table-cell|none)$/i],
    'vertical-align': [/^(top|middle|bottom|baseline)$/i]
  }
};

function safeProtocol(value, protocols) {
  const input = String(value || '').trim();
  if (!input) return false;
  if (input.startsWith('#') || input.startsWith('//')) return input.startsWith('#');
  try {
    return protocols.has(new URL(input, 'https://tempmail.invalid').protocol);
  } catch {
    return false;
  }
}

/**
 * Sanitize email HTML for browser rendering.
 *
 * Remote images are blocked by default and retained only as data-blocked-src so
 * the UI can display a privacy notice. Scripts, forms, frames, event handlers,
 * unsafe URLs, and CSS constructs such as url() are removed.
 */
export function sanitizeMailHtml(value, options = {}) {
  if (!value) return null;
  const {
    blockRemoteImages = true,
    inlineImageUrl, remoteImageUrl,
    maxLength = MAX_HTML_BYTES
  } = options;

  const source = String(value).slice(0, maxLength);

  return sanitizeHtml(source, {
    allowedTags,
    allowedAttributes,
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto', 'tel'],
      img: ['http', 'https', 'cid']
    },
    allowedStyles,
    transformTags: {
      a: (tagName, attribs) => {
        const safe = safeProtocol(attribs.href, SAFE_LINK_PROTOCOLS);
        return {
          tagName,
          attribs: safe
            ? { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' }
            : { ...attribs, href: '', target: '_blank', rel: 'noopener noreferrer nofollow' }
        };
      },
      img: (tagName, attribs) => {
        const { src, 'data-blocked-src': blocked, ...attributes } = attribs;
        const sourceUrl = String(src || '').trim();
        const remote = webImageUrl(sourceUrl || blocked);
        if (remote) return { tagName, attribs: { ...attributes, ...(blockRemoteImages ? { 'data-blocked-src': remoteImageUrl ? remoteImageUrl(remote) : remote } : { src: remote }) } };
        if (/^cid:/i.test(sourceUrl)) {
          const resolved = inlineImageUrl ? inlineImageUrl(contentId(sourceUrl.slice(4))) : sourceUrl;
          if (resolved) return { tagName, attribs: { ...attributes, src: resolved } };
        }
        return { tagName, attribs: attributes };
      }
    },
    exclusiveFilter: (frame) => ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link'].includes(frame.tag),
    disallowedTagsMode: 'discard'
  }).slice(0, maxLength);
}

export function renderMailHtml(value, attachments, attachmentPath, remoteImageUrl) {
  const images = new Map((attachments || [])
    .filter((item) => item.content_id && inlineImageType(item.content_type))
    .map((item) => [contentId(item.content_id), attachmentPath(item.id)]));
  return sanitizeMailHtml(value, { inlineImageUrl: (cid) => images.get(cid), remoteImageUrl });
}

export function collectRemoteImageUrls(value, limit = 8) {
  const urls = new Set();
  sanitizeMailHtml(value, { remoteImageUrl: (url) => {
    if (urls.size < limit) urls.add(url);
    return '';
  } });
  return [...urls];
}

export function sanitizeOutboundHtml(value) {
  return sanitizeMailHtml(value, { blockRemoteImages: false });
}

function htmlAttribute(value) {
  return sanitizeHtml(String(value || ''), { allowedTags: [], allowedAttributes: {} })
    .replace(/\s+/g, ' ')
    .trim();
}

function htmlAttributeValue(attributes, name) {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const match = String(attributes || '').match(pattern);
  return htmlAttribute(match?.[1] ?? match?.[2] ?? match?.[3] ?? '');
}

function readableLink(attributes, innerHtml, includeLinks) {
  const href = htmlAttributeValue(attributes, 'href');
  let safeHref = '';
  try {
    if (SAFE_LINK_PROTOCOLS.has(new URL(href, 'https://tempmail.invalid').protocol)) safeHref = href;
  } catch {}
  const label = htmlAttribute(String(innerHtml || '').replace(/<[^>]*>/g, ' '));
  if (!safeHref || !includeLinks) return label;
  const bareHref = safeHref.replace(/^mailto:/i, '');
  if (!label || label === bareHref || label === safeHref) return label || bareHref;
  return `${label} (${safeHref})`;
}

/**
 * Convert mail HTML to readable text for Telegram previews and storage fallbacks.
 * Links, images and table cells need explicit separators: stripping tags alone
 * loses action URLs or merges adjacent columns into an unreadable sentence.
 */
export function htmlToText(value, { includeLinks = true, includeImages = true } = {}) {
  if (!value) return '';
  const withReadableBlocks = String(value)
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_, attributes, innerHtml) => readableLink(attributes, innerHtml, includeLinks))
    .replace(/<img\b([^>]*?)\/?\s*>/gi, (_, attributes) => {
      if (!includeImages) return ' ';
      const alt = htmlAttributeValue(attributes, 'alt');
      return alt ? ` [图片：${alt}] ` : ' [图片] ';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' · ')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|table|blockquote|pre)>/gi, '\n');
  return sanitizeHtml(withReadableBlocks, { allowedTags: [], allowedAttributes: {} })
    .replace(/\r/g, '')
    .replace(/[ \t]*·[ \t]*(?=\n|$)/g, '')
    .replace(/(?:[ \t]*·[ \t]*){2,}/g, ' · ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_HTML_BYTES);
}
