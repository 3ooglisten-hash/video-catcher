// Also imported by the service worker, which serializes this self-contained
// function into a page. All titles are treated as plain text.
globalThis.__videoCatcherReadTitle = function readVideoTitle() {
  const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim().slice(0,300) : '';
  const site = clean(document.querySelector('meta[property="og:site_name"]')?.content);
  const usable = value => { const text = clean(value); return text && text !== site ? text : ''; };
  const result = (value,rank) => ({value:clean(value),rank});
  const visibleText = selector => {
    for (const node of document.querySelectorAll(selector)) {
      if (!node.getClientRects().length || node.closest('nav')) continue;
      if (node.closest('header') && !node.closest('article,main')) continue;
      const value = usable(node.getAttribute('content') || node.textContent);
      if (value) return value;
    }
    return '';
  };
  // Prefer explicitly described videos over the site's generic browser title.
  const videos = [];
  function visit(value,depth=0) {
    if (!value || typeof value !== 'object' || depth > 8 || videos.length > 20) return;
    if (Array.isArray(value)) { for (const item of value.slice(0,50)) visit(item,depth+1); return; }
    if ([value['@type']].flat().includes('VideoObject') && usable(value.name)) videos.push(value);
    for (const key of ['@graph','mainEntity','video']) visit(value[key],depth+1);
  }
  for (const node of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0,10)) {
    if (node.textContent.length > 200000) continue;
    try { visit(JSON.parse(node.textContent)); } catch {}
  }
  if (videos.length === 1) return result(videos[0].name,90);
  const specific = visibleText('[itemtype*="schema.org/VideoObject"] [itemprop="name"], #bo_v_title .bo_v_tit, #video-title, #video_title, .video-title, .video_title, .view-title, .view_title, .entry-title, .post-title, .item-title, [data-video-title]');
  if (specific) return result(specific,80);
  const heading = visibleText('main h1, article h1, [role="main"] h1, h1');
  if (heading) return result(heading,70);
  for (const selector of ['meta[property="og:video:title"]','meta[property="og:title"]','meta[name="twitter:title"]']) {
    const value = usable(document.querySelector(selector)?.content);
    if (value) return result(value,50);
  }
  return result(document.title,10);
};
