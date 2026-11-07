// Shared page header web component. The visible chrome is one small piece of
// markup reused by the popup, save pages and help page.
const HELP_LINK = `href="help.html" target="_blank" rel="noopener" aria-label="사용 안내 · 새 탭"`;

class AppHeader extends HTMLElement {
  connectedCallback() {
    if (this.dataset.ready) return;
    const version = globalThis.chrome?.runtime?.getManifest?.()?.version || '';
    const mode = this.getAttribute('help') || 'link';
    const help = mode === 'none' ? ''
      : mode === 'button'
        ? `<button id="help" class="text-button icon-button help-button" type="button" aria-label="사용 안내"><span class="ui-icon" data-icon="help" aria-hidden="true"></span></button>`
        : `<a class="text-button button-link help-button" ${HELP_LINK}><span class="ui-icon" data-icon="help" aria-hidden="true"></span><span class="help-label">사용 안내</span></a>`;
    this.innerHTML = `<header class="app-header">
      <div class="brand"><span class="ui-icon brand-mark" data-icon="media" aria-hidden="true"></span><div><h1>영상 담기</h1><p class="brand-caption">Video Catcher</p></div></div>
      <div class="header-tools">${version ? `<span class="version">v${version}</span>` : ''}${help}</div>
    </header>`;
    this.dataset.ready = 'true';
  }
}

if (!customElements.get('vc-app-header')) customElements.define('vc-app-header', AppHeader);
