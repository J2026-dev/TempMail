import sanitizeHtml from 'sanitize-html';

// Remote logos are images, not documents. Keep only static vector geometry;
// never return the source or allow CSS, scripts, links or external resources.
const MAX_SVG_BYTES = 256 * 1024;
const geometry = ['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'];
const presentation = ['fill', 'stroke', 'fill-rule', 'stroke-linecap', 'stroke-linejoin', 'stroke-width', 'fill-opacity', 'stroke-opacity', 'opacity', 'transform'];
const dimensions = ['width', 'height', 'x', 'y', 'rx', 'ry', 'cx', 'cy', 'r', 'x1', 'x2', 'y1', 'y2'];
const allowedAttributes = {
  '*': presentation,
  svg: ['xmlns', 'width', 'height', 'viewBox', 'preserveAspectRatio'],
  path: ['d'], rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  circle: ['cx', 'cy', 'r'], ellipse: ['cx', 'cy', 'rx', 'ry'],
  line: ['x1', 'y1', 'x2', 'y2'], polyline: ['points'], polygon: ['points']
};
const numeric = /^[+-]?(?:\d{1,7}(?:\.\d{0,10})?|\.\d{1,10})(?:e[+-]?\d{1,2})?(?:px|%)?$/i;
const paint = /^(?:#[\da-f]{3,8}|[a-z]{1,24}|rgba?\([\d.,%\s]+\))$/i;

function staticAttribute(key, value) {
  if (dimensions.includes(key) || ['stroke-width', 'opacity', 'stroke-opacity', 'fill-opacity'].includes(key)) return numeric.test(value);
  if (key === 'fill' || key === 'stroke') return paint.test(value);
  if (key === 'd') return /^[\d\s.,+\-aAcCeEhHlLmMqQsStTvVzZ]+$/.test(value);
  if (key === 'points' || key === 'viewBox') return /^[\d\s.,+\-eE]+$/.test(value);
  if (key === 'transform') return /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\([\d\s.,+\-eE]+\)[\s,]*)+$/.test(value);
  return /^[A-Za-z\s]{1,40}$/.test(value);
}

export function sanitizeStaticSvg(data) {
  if (!data.length || data.length > MAX_SVG_BYTES) return null;
  const text = data.toString('utf8').trim().replace(/^<\?xml\s[^?]*\?>\s*/, '');
  if (!/^<svg(?:\s|>)/.test(text) || !/<\/svg>\s*$/.test(text)) return null;
  const svg = sanitizeHtml(text, {
    allowedTags: ['svg', 'g', ...geometry], allowedAttributes,
    parser: { lowerCaseTags: false, lowerCaseAttributeNames: false, recognizeSelfClosing: true },
    disallowedTagsMode: 'completelyDiscard', nestingLimit: 24,
    transformTags: { '*': (tagName, attribs) => {
      const attrs = Object.fromEntries(Object.entries(attribs).filter(([key, value]) => key !== 'xmlns' && staticAttribute(key, value)));
      if (tagName === 'svg') attrs.xmlns = 'http://www.w3.org/2000/svg';
      return { tagName, attribs: attrs };
    } }
  });
  return /<(?:path|rect|circle|ellipse|line|polyline|polygon)(?:\s|>)/.test(svg) ? Buffer.from(svg) : null;
}
