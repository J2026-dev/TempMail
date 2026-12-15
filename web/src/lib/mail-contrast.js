// Repair nearly invisible text in the displayed copy; never change stored MIME.
const DARK = [17, 24, 39, 1];
const LIGHT = [249, 250, 251, 1];
const previousRepairs = new WeakMap();
function rgba(value) {
  const parts = value.match(/^rgba?\(([^)]+)\)$/)?.[1].split(/[, /]+/).map(Number);
  return parts?.length >= 3 ? [...parts.slice(0, 3), parts[3] ?? 1] : null;
}
function over(front, back) {
  return front.slice(0, 3).map((channel, i) => channel * front[3] + back[i] * (1 - front[3])).concat(1);
}
function luminance(color) {
  const channels = color.slice(0, 3).map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}
function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

export function repairMailContrast(root) {
  if (!root?.isConnected) return;
  for (const { element, color, priority } of previousRepairs.get(root) || []) {
    if (root.contains(element)) {
      if (color) element.style.setProperty('color', color, priority);
      else element.style.removeProperty('color');
    }
  }
  const styles = new Map();
  const backgrounds = new Map();
  const hidden = new Map();
  const styleFor = element => {
    if (!styles.has(element)) styles.set(element, getComputedStyle(element));
    return styles.get(element);
  };
  function isHidden(element) {
    if (!element) return false;
    if (!hidden.has(element)) {
      const style = styleFor(element);
      hidden.set(element, style.display === 'none' || style.visibility === 'hidden'
        || Number(style.opacity) === 0 || Number.parseFloat(style.fontSize) === 0
        || (element !== root && isHidden(element.parentElement)));
    }
    return hidden.get(element);
  }
  function background(element) {
    if (!element) return [255, 255, 255, 1];
    if (!backgrounds.has(element)) {
      const style = styleFor(element);
      const color = rgba(style.backgroundColor);
      const parent = background(element.parentElement);
      // Unknown artwork can have varying contrast; avoid guessing its colors.
      backgrounds.set(element, style.backgroundImage !== 'none' || !parent ? null : color ? over(color, parent) : parent);
    }
    return backgrounds.get(element);
  }
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parents = new Set();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent.trim()) parents.add(node.parentElement);
  }
  const repairs = [];
  for (const element of parents) {
    if (isHidden(element)) continue;
    const color = rgba(styleFor(element).color);
    const backdrop = background(element);
    if (!color || color[3] < 0.8 || !backdrop || contrast(over(color, backdrop), backdrop) >= 2) continue;
    repairs.push({ element, color: element.style.getPropertyValue('color'), priority: element.style.getPropertyPriority('color'),
      replacement: contrast(DARK, backdrop) > contrast(LIGHT, backdrop) ? '#111827' : '#f9fafb' });
  }
  // Batch writes after all computed-style reads to avoid repeated layout work.
  for (const { element, replacement } of repairs) element.style.setProperty('color', replacement, 'important');
  previousRepairs.set(root, repairs);
}
