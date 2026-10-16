const ns='http://www.w3.org/2000/svg';
export function icon(name) {
  const svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
  svg.setAttribute('class','icon');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
  use.setAttribute('href',`icons/ui.svg#${name}`);svg.append(use);return svg;
}
export function buttonLabel(button,text,name) {
  const label=document.createElement('span');label.textContent=text;
  button.replaceChildren(...(name?[icon(name),label]:[label]));
}
