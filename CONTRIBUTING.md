# Contributing / 기여 안내

Search existing issues first. Use the bug or feature form for ordinary changes. Follow [SECURITY.md](SECURITY.md) for sensitive reports and [RIGHTS.md](RIGHTS.md) for permitted use. Discuss substantial changes first. Only submit material you have the right to share. No project-wide license has been selected.

## Reproduce locally

Use Node.js 22+, npm, Python 3 and a clean checkout. If Python is not on PATH, set PYTHON_EXECUTABLE to its executable. Run from the repository root:

```sh
npm ci
npm run check:release
npm test
npx playwright install chromium
npm run test:browser
```

For the full synthetic suite on Linux with Bash and ffmpeg, run the following. Wait until the server is ready, then use a second terminal for the last two commands. Stop the server with Ctrl+C when done.

```sh
bash tests/e2e/make-media.sh
bash tests/e2e/sync.sh
node tests/e2e/rangeserver.cjs
# second terminal, repository root
npm run test:e2e
node tests/e2e/download-names.mjs
```

See [fixture setup](tests/e2e/README.ko.txt). Do not commit generated media or private browsing data.

## Review and release

- Branch from main with a focused fix or feature. Add a regression test and explain expected vs actual behavior. Check changes to permissions, network destinations, cleanup and resume behavior.
- Include the commands run and any skipped checks. Use synthetic screenshots only. Document user-visible changes in English and Korean.
- For releases, align the manifest, package files, bundled guide and latest release notes. The [release workflow](.github/workflows/release.yml) validates changes before publishing an installation ZIP on a manifest change to main. Verify the tag, ZIP and notes after publication.

버그 신고에는 확장·브라우저 버전, 재현 순서, 기대 결과와 실제 결과를 적어 주세요. 개인정보와 실제 영상 링크는 제외해 주세요. 변경 사항과 테스트 결과를 PR에 남겨 주세요.
