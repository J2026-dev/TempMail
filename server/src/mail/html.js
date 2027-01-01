import sanitizeHtml from 'sanitize-html';
import { inline } from '@css-inline/css-inline';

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
  div: ['data-blocked-background'],
  a: ['href', 'name', 'target', 'rel', 'title'],
  img: ['src', 'alt', 'width', 'height', 'style', 'data-blocked-src', 'title'],
  font: ['color', 'face', 'size'],
  table: ['border', 'cellpadding', 'cellspacing', 'width', 'style', 'align', 'bgcolor'],
  td: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'style', 'bgcolor'],
  th: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'style', 'bgcolor']
};

// Bound the spacing restored from newsletter templates; no functions or negative offsets.
const spacingLength = '(?:0|(?:[0-9]{1,2}|[12][0-9]{2})(?:\\.[0-9]{1,2})?px|(?:[0-5](?:\\.[0-9]{1,2})?|\\.[0-9]{1,2})(?:em|rem)|[0-9]{1,2}(?:\\.[0-9]{1,2})?%)';
const padding = new RegExp(`^${spacingLength}(?:\\s+${spacingLength}){0,3}$`, 'i');
const marginLength = `(?:${spacingLength}|auto)`;
const margin = new RegExp(`^${marginLength}(?:\\s+${marginLength}){0,3}$`, 'i');
const sidePadding = new RegExp(`^${spacingLength}$`, 'i');
const sideMargin = new RegExp(`^${marginLength}$`, 'i');
const border = /^[\d\s.#a-z-]+$/i;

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
    padding: [padding],
    'padding-top': [sidePadding], 'padding-right': [sidePadding], 'padding-bottom': [sidePadding], 'padding-left': [sidePadding],
    margin: [margin],
    'margin-top': [sideMargin], 'margin-right': [sideMargin], 'margin-bottom': [sideMargin], 'margin-left': [sideMargin],
    width: [/^(?:\d+(?:px|%)|auto|fit-content)$/i],
    'min-width': [/^\d+(?:px|%)$/],
    'max-width': [/^\d+(?:px|%)$/],
    height: [/^\d+(?:px|%)$/],
    'line-height': [/^(?:\d+(?:\.\d+)?(?:px|em|rem|%)?|normal)$/i],
    border: [border],
    'border-top': [border], 'border-right': [border], 'border-bottom': [border], 'border-left': [border],
    'border-color': [/^#(?:[0-9a-f]{3,8})$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z-]+$/i],
    'border-width': [/^\d+(?:px)?$/],
    'border-style': [/^(none|solid|dashed|dotted)$/i],
    'border-radius': [/^\d+(?:px|%)?$/],
    display: [/^(block|inline|inline-block|table|table-row|table-cell|none|flex|inline-flex|grid|inline-grid)$/i],
    'flex-direction': [/^(row|column)$/i],
    'flex-wrap': [/^(wrap|nowrap)$/i],
    'align-items': [/^(start|center|end|stretch|baseline|flex-start|flex-end)$/i],
    'justify-content': [/^(start|center|end|flex-start|flex-end|space-between|space-around|space-evenly)$/i],
    gap: [sidePadding],
    'box-sizing': [/^(?:border-box|content-box)$/i],
    'white-space': [/^(?:normal|nowrap|pre|pre-wrap|pre-line|break-spaces)$/i],
    'table-layout': [/^auto$/i],
    'border-collapse': [/^(collapse|separate)$/i],
    'border-spacing': [new RegExp(`^${spacingLength}(?:\\s+${spacingLength})?$`, 'i')],
    'vertical-align': [/^(top|middle|bottom|baseline)$/i]
  }
};

// Recognize a single inline background-image URL. Never pass the original CSS
// URL through the style allowlist or evaluate layered/shorthand declarations.
function inlineBackgroundUrl(style) {
  const pattern = /(?:^|;)\s*background-image\s*:\s*url\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s()'";]+))\s*\)\s*(?:!important\s*)?(?=;|$)/gi;
  let url = '';
  for (const match of String(style || '').matchAll(pattern)) {
    url = webImageUrl(match[1] ?? match[2] ?? match[3]);
  }
  return url;
}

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
 * the UI can display a privacy notice. Background images are likewise inert;
 * only the browser viewer can opt in to displaying signed raster images.
 * Scripts, forms, frames, event handlers and CSS url() are removed.
 */
export function sanitizeMailHtml(value, options = {}) {
  if (!value) return null;
  const {
    blockRemoteImages = true, forDisplay = false,
    inlineImageUrl, remoteImageUrl, onRemoteImage,
    maxLength = MAX_HTML_BYTES
  } = options;

  let source = String(value).slice(0, maxLength);
  if (/<style\b/i.test(source)) {
    try {
      // Inline embedded template CSS before removing styles and class names.
      // Never resolve linked stylesheets (network or filesystem) in untrusted mail.
      source = inline(source, { styleTags: 'inline', linkTags: 'remove' });
    } catch { /* Malformed templates still pass through the HTML/CSS allowlists. */ }
  }

  return sanitizeHtml(source, {
    allowedTags,
    allowedAttributes,
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto', 'tel'],
      img: ['http', 'https', 'cid']
    },
    allowedStyles,
    nonTextTags: ['script', 'style', 'textarea', 'option', 'xmp', 'title'],
    transformTags: {
      ...(forDisplay ? { '*': (tagName, { class: _class, ...attribs }) => ({ tagName, attribs }) } : {}),
      // Keep document backgrounds and spacing inside the email rather than
      // dropping their wrappers or applying them to the application document.
      html: (_tagName, attribs) => ({ tagName: 'div', attribs }),
      body: (_tagName, attribs) => ({ tagName: 'div', attribs }),
      div: (tagName, { 'data-blocked-background': blocked, ...attribs }) => {
        const remote = blockRemoteImages && (inlineBackgroundUrl(attribs.style) || webImageUrl(blocked));
        if (remote) {
          onRemoteImage?.(remote, attribs);
          attribs['data-blocked-background'] = forDisplay ? remoteImageUrl?.(remote) || 'unavailable' : remote;
        }
        return { tagName, attribs };
      },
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
        if (remote) {
          onRemoteImage?.(remote, attributes);
          return { tagName, attribs: { ...attributes, ...(blockRemoteImages ? { 'data-blocked-src': remoteImageUrl ? remoteImageUrl(remote) : remote } : { src: remote }) } };
        }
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
  return sanitizeMailHtml(value, { forDisplay: true, inlineImageUrl: (cid) => images.get(cid), remoteImageUrl });
}

export function collectRemoteImageUrls(value, limit = 8) {
  const content = new Set();
  const small = new Set();
  sanitizeMailHtml(value, { onRemoteImage: (url, attributes) => {
    const dimension = (key) => {
      const styled = attributes.style?.match(new RegExp(`(?:^|;)\\s*${key}\\s*:\\s*(\\d+)px\\s*(?:!important\\s*)?(?=;|$)`, 'i'))?.[1];
      const attr = attributes[key];
      return Number(styled ?? (/^\d+$/.test(attr || '') ? attr : NaN));
    };
    const width = dimension('width');
    const height = dimension('height');
    if (width <= 1 || height <= 1) return;
    const group = width <= 80 || height <= 80 ? small : content;
    if (group.size < limit) group.add(url);
  } });
  return [...new Set([...content, ...small])].slice(0, limit);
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
  const label = htmlAttribute(String(innerHtml || '').replace(/<[^<>]*>/g, ' '));
  if (!safeHref || !includeLinks) return label;
  const bareHref = safeHref.replace(/^mailto:/i, '');
  if (!label || label === bareHref || label === safeHref) return label || bareHref;
  return `${label} (${safeHref})`;
}

// Match individual tags, never search the entire suffix for a closing tag.
// HTML anchors cannot nest. A second opener leaves the previous label as
// ordinary text, without repeatedly copying or sanitizing nested content.
function readableAnchors(source, includeLinks) {
  const parts = [];
  let cursor = 0;
  let attributes = null;
  for (const tag of source.matchAll(/<a\b([^<>]*)>|<\/a\s*>/gi)) {
    const content = source.slice(cursor, tag.index);
    if (tag[1] === undefined && attributes !== null) {
      parts.push(readableLink(attributes, content, includeLinks));
    } else {
      parts.push(content);
    }
    attributes = tag[1] ?? null;
    cursor = tag.index + tag[0].length;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

/**
 * Convert mail HTML to readable text for Telegram previews and storage fallbacks.
 * Links, images and table cells need explicit separators: stripping tags alone
 * loses action URLs or merges adjacent columns into an unreadable sentence.
 */
export function htmlToText(value, { includeLinks = true, includeImages = true } = {}) {
  if (!value) return '';
  const withReadableBlocks = readableAnchors(String(value), includeLinks)
    .replace(/<img\b([^<>]*)>/gi, (_, attributes) => {
      if (!includeImages) return ' ';
      const alt = htmlAttributeValue(attributes, 'alt');
      return alt ? ' [图片：' + alt + '] ' : ' [图片] ';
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
