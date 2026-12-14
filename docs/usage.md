# Release downloads / 설치 파일 다운로드

On 2026-12-14 (KST), before v1.23.12, GitHub reported **18 installation ZIP downloads** across nine published releases. These are asset download events, not unique people, active installations or evidence of external adoption. Repeat, automated and maintainer downloads may be included. No extension telemetry was added.

| Release | Downloads |
| --- | ---: |
| v1.23.11 | 2 |
| v1.23.9 | 2 |
| v1.23.7 | 3 |
| v1.23.1 | 3 |
| v1.23.0 | 4 |
| v1.22.2 | 1 |
| v1.22.0 | 1 |
| v1.20.8 | 1 |
| v1.20.6-key-snapshot-ui | 1 |

Run `node scripts/downloads.mjs` with Node.js 22+ to refresh counts from the [public releases API](https://api.github.com/repos/3ooglisten-hash/video-catcher/releases). It sums download_count for installation ZIPs, including legacy numbered filenames. Drafts, prereleases, source/test bundles and GitHub-generated archives are excluded. Deleted assets cannot be counted.

설치 ZIP 다운로드 횟수이며 실제 사용자 수가 아닙니다. 중복·자동 다운로드가 포함될 수 있습니다. 확장 프로그램은 이 집계를 위해 사용자 정보를 전송하지 않습니다.
