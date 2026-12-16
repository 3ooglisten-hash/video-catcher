# Video Catcher

[한국어](README.ko.md) · [Install ZIP](https://github.com/3ooglisten-hash/video-catcher/releases/latest) · [Report a bug](https://github.com/3ooglisten-hash/video-catcher/issues/new/choose) · [Security](SECURITY.md)

[![CI](https://github.com/3ooglisten-hash/video-catcher/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/3ooglisten-hash/video-catcher/actions/workflows/ci.yml)

Video Catcher is a Manifest V3 extension for Chrome and Edge 142+ with a Korean interface. Use it to save media you own or have permission to download. It supports direct files, supported HLS streams, separate audio tracks, SRT subtitles and queued downloads. Interrupted transfers can reuse completed ranges when the source supports recovery.

Smart MP4 mode queues captures, names files automatically and uses the notifications permission for confirmed downloads. On supported players, reopen the same video and start Smart again to recover completed intervals stored locally for up to three days before cleanup on next access. Queued items must be added again after restart. Legacy modes remain available.

## Install and try it

1. Extract the **installation ZIP** from Releases. In a source checkout, use the `extension/` directory instead.
2. Open `chrome://extensions` or `edge://extensions`, enable Developer mode and choose **Load unpacked**. Select the folder containing `manifest.json`.
3. Refresh your media page and start playback. Open the extension and check the detected title and format. For supported captures, choose **전체 MP4 다운로드** (full MP4) or **재생한 구간 저장** (played section). Keep the source tab open until capture completes.
4. To update, replace the extracted files in the same directory, reload the extension and refresh the source page.

Detection depends on the player. If access is denied, check your authorization with the provider. Playback access alone does not imply download rights. Do not circumvent DRM, paywalls or access controls. Downloads contact the origin or CDN directly, which can see your IP address. See [usage and third-party terms](RIGHTS.md) and the [Korean manual](extension/README.ko.txt).

## Maintenance

[Release history](RELEASE_NOTES.md) · [Download counts and methodology](docs/usage.md) · [Contributing](CONTRIBUTING.md) · [CI runs](https://github.com/3ooglisten-hash/video-catcher/actions)

With Node.js 22+, npm and Python 3, run:

```sh
npm ci
npm run check:release
npm test
```

See [browser tests](CONTRIBUTING.md) for Chromium and synthetic media setup. No live accounts or third-party videos are required. Passing fixtures does not guarantee compatibility with every site.

## Source and licensing

Source is public for inspection. No open-source license has been granted for the original project code in this release. Bundled components retain their [own terms](RIGHTS.md).
