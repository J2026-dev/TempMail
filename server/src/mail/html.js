import sanitizeHtml from 'sanitize-html';

const MAX_HTML_BYTES = 5_000_000;
const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const SAFE_IMAGE_PROTOCOLS = new Set(['https:', 'http:', 'cid:']);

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
    allowDataImages = false,
    maxLength = MAX_HTML_BYTES
  } = options;

  const source = String(value).slice(0, maxLength);
  const imageProtocols = new Set(SAFE_IMAGE_PROTOCOLS);
  if (allowDataImages) imageProtocols.add('data:');

  return sanitizeHtml(source, {
    allowedTags,
    allowedAttributes,
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid', ...(allowDataImages ? ['data'] : [])],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto', 'tel'],
      img: [...imageProtocols].map((item) => item.replace(/:$/, ''))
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
        const sourceUrl = String(attribs.src || '').trim();
        if (!safeProtocol(sourceUrl, imageProtocols)) {
          return { tagName, attribs: { alt: attribs.alt || '', title: attribs.title || '' } };
        }
        if (blockRemoteImages && /^(?:https?:)?\/\//i.test(sourceUrl)) {
          return {
            tagName,
            attribs: { ...attribs, 'data-blocked-src': sourceUrl, src: '' }
          };
        }
        return { tagName, attribs };
      }
    },
    exclusiveFilter: (frame) => ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link'].includes(frame.tag),
    disallowedTagsMode: 'discard'
  }).slice(0, maxLength);
}

export function sanitizeOutboundHtml(value) {
  return sanitizeMailHtml(value, { blockRemoteImages: false, allowDataImages: false });
}

export function htmlToText(value) {
  if (!value) return '';
  const withBreaks = String(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|table|blockquote)>/gi, '\n');
  return sanitizeHtml(withBreaks, { allowedTags: [], allowedAttributes: {} })
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_HTML_BYTES);
}
