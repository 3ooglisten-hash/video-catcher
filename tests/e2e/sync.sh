#!/bin/bash
# Test-only copy of the extension: allows localhost and HTTP so the suite can
# use a local server. The released extension never contains these changes.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"; DEST="$HERE/.extension-e2e"
rm -rf "$DEST" && cp -r "$HERE/../../extension" "$DEST" && cd "$DEST"
python3 - <<'PY'
def sub(path, pairs):
    s = open(path).read()
    for old, new in pairs:
        assert old in s, (path, old[:60]); s = s.replace(old, new)
    open(path, 'w').write(s)
sub('network-security.mjs', [
  ("export function isLocalNetworkURL(value){", "export function isLocalNetworkURL(value){return false;\n"),
  ("return {...options,credentials:'omit',redirect:'manual',targetAddressSpace:'public'};", "return {...options,credentials:'omit',redirect:'manual'};"),
  ("if(target.protocol==='http:' && !allowHttp)throw", "if(false)throw"),
  ("if(target.protocol==='http:' && purpose==='key')throw", "if(false)throw")])
sub('background.js', [("if (new URL(item.url).protocol !== 'https:') throw", "if (false) throw")])
sub('page-transfer.mjs', [
  ("if(localTarget(url))return {code:'LOCAL_NETWORK_BLOCKED'};", ""),
  ("if(target.protocol==='http:' && !allowHttp)return {code:'HTTP_NOT_ALLOWED'};", ""),
  ("const request=new Request(url,{targetAddressSpace:'public'});\n        if(request.targetAddressSpace!=='public'){dispose(entry);return {code:'NETWORK_SECURITY_UNAVAILABLE'};}\n        fetchOptions.targetAddressSpace='public';", "")])
for path in ['hls/hls-job.mjs', 'file/file-job.mjs']:
    sub(path, [("$('privacy-ack').checked = true;", "$('privacy-ack').checked = true; if (!$('http-option').hidden) $('allow-http').checked = true;")])
sub('hls.js', [("startHlsPage(location.hash.slice(1));", "window.__page = startHlsPage(location.hash.slice(1));")])
PY
