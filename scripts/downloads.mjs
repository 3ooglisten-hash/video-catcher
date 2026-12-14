import { pathToFileURL } from 'node:url';

export function counts(releases) {
  return releases.filter(r => !r.draft && !r.prerelease).map(r => {
    const name = 'Video-Catcher-' + r.tag_name;
    const assets = r.assets.filter(a => a.name.startsWith(name) &&
      /^(?:_\d+)?\.zip$/.test(a.name.slice(name.length)));
    return { release: r.tag_name, downloads: assets.reduce((sum, a) => sum + a.download_count, 0) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = [];
  for (let page = 1; ; page++) {
    const response = await fetch('https://api.github.com/repos/3ooglisten-hash/video-catcher/releases?per_page=100&page=' + page,
      {signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('GitHub releases HTTP ' + response.status);
    const releases = await response.json();
    rows.push(...counts(releases));
    if (releases.length < 100) break;
  }
  console.table(rows);
  console.log(new Date().toISOString(), 'Install ZIP downloads (not users):', rows.reduce((sum, r) => sum + r.downloads, 0));
}
