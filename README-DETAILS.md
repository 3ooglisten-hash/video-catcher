> 이 문서는 README 개편 전의 상세 안내와 변경 이력을 보존한 자료입니다. 과거 버전 설명이 포함됩니다. 현재 개요는 [README](README.md), 설치·업데이트는 해당 버전의 배포 안내를 확인하세요.

# Video Catcher 1.22.0

Chrome and Edge Manifest V3 extension for saving media sources detected on the current page. This repository contains the extension source, automated tests, synthetic test fixtures, and the security and test reports for v1.22.0.

## Install

1. Extract the supplied Video-Catcher-v1.22.0.zip installation archive.
2. Open chrome://extensions in Chrome or edge://extensions in Edge.
3. Turn on Developer mode, choose Load unpacked, and select the extracted folder containing manifest.json.

The install archive is separate from this source-and-test bundle. The extension downloads media directly from the page's server/CDN; those servers can see the browser's public IP address. HTTPS does not hide that address. The extension does not bypass DRM or access restrictions.

## Source layout

- extension/ — installable extension source.
- tests/ — Node and browser tests with synthetic fixtures.
- SECURITY.ko.txt — security and privacy review.
- TESTING.ko.txt — v1.22.0 verification scope and results.

## Run tests

Requires Node.js 22 or later. From this directory:

    npm install
    npm test
    npm run test:browser
    # 1.22 end-to-end suite: see tests/e2e/README.ko.txt

Browser tests require the supported test browser setup described in TESTING.ko.txt. Synthetic fixtures are test data, not user media.
