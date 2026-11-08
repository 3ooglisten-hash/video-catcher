브라우저 종단 시험 (1.23)

실제 확장을 Chromium에 로드해 28개 검사를 실행합니다.
필요: Node 22+, Playwright Chromium(npx playwright install chromium), ffmpeg, Python 3.
아래 준비 명령은 Linux 또는 Bash 환경에서 저장소 루트를 기준으로 실행합니다.
먼저 npm ci 및 npx playwright install chromium을 실행하세요.

  ./tests/e2e/make-media.sh            합성 영상·HLS·자막·40 MB 파일 생성 (tests/e2e/media, 커밋하지 않음)
  node tests/e2e/rangeserver.cjs &     Range·연결 끊김·Range 무시·1회 404를 흉내 내는 서버 (8766)
  ./tests/e2e/sync.sh                  tests/e2e/.extension-e2e 에 시험용 사본 생성(localhost·HTTP 허용만 변경)
  LANG=C.UTF-8 node tests/e2e/suite.cjs

결과는 tests/e2e/suite-results.json 에 저장됩니다. 비 UTF-8 로캘에서는 Chromium이 한글 다운로드 이름을 거부하므로
suite.cjs가 LANG=C.UTF-8 로 브라우저를 실행합니다.
검사 항목이 하나라도 실패하거나 예외가 발생하면 종료 코드 1을 반환합니다.
저장 위치 검사는 실제 파일의 부모 폴더가 '영상 담기'인지 확인합니다.
PR CI와 자동 릴리스 검증에서 준비 과정과 종단·다운로드 이름 검사를 실행합니다.

다운로드 이름 시험(1.22.1):
  LANG=C.UTF-8 node tests/e2e/download-names.mjs
다른 확장이 downloads.onDeterminingFilename을 쓰면 Chrome이 확장이 준 이름을 무시하고 blob UUID로 저장하는 문제를
fixtures/name-override-extension 으로 재현해 확인합니다. Playwright는 다운로드를 가로채 이름을 바꾸므로 원시 CDP로 실행합니다.
