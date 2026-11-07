// Tiny DOM helpers shared by page controllers and UI components.
export const $ = id => document.getElementById(id);

export function make(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function setHidden(node, hidden) {
  if (node) node.hidden = !!hidden;
}
