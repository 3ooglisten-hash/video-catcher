// Toss Face icon component. Glyphs live in CSS (styles/icons.css) so static
// markup and dynamic controls share one vocabulary and one font.
const ICON_NAMES = new Set([
  'download', 'copy', 'refresh', 'help', 'file', 'media', 'arrow', 'check',
  'info', 'alert', 'stop', 'link', 'key', 'folder', 'search', 'save', 'party',
  'shield', 'lock', 'settings', 'globe', 'sparkle', 'play', 'clock', 'external'
]);

export function iconName(name) {
  return ICON_NAMES.has(name) ? name : 'info';
}

export function icon(name) {
  const node = document.createElement('span');
  node.className = 'ui-icon';
  node.dataset.icon = iconName(name);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

export function setIcon(element, name) {
  if (!element) return;
  const target = element.classList?.contains('ui-icon') ? element : element.querySelector?.('.ui-icon') || element;
  target.dataset.icon = iconName(name);
  target.classList.add('ui-icon');
}
