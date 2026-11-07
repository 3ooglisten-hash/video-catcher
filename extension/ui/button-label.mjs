import {icon} from './icon.mjs';

export function buttonLabel(button, text, name) {
  const label = document.createElement('span');
  label.className = 'button-label';
  label.textContent = text;
  button.replaceChildren(...(name ? [icon(name), label] : [label]));
}
