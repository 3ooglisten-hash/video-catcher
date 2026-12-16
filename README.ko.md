[English](README.md) · [기여 안내](CONTRIBUTING.md) · [보안 신고](SECURITY.md) · [다운로드 통계](docs/usage.md)

# Video Catcher — 페이지 미디어 저장 도구

현재 페이지에서 감지한 미디어 소스를 확인하고 저장하는 Chrome·Edge 확장 프로그램입니다.

[다운로드](https://github.com/3ooglisten-hash/video-catcher/releases) · [사용 안내](extension/README.ko.txt) · [문제 제보](https://github.com/3ooglisten-hash/video-catcher/issues)

스마트 MP4는 대기열과 자동 파일명을 지원하고 저장 확인 후 알림 권한으로 완료를 알립니다. 지원 플레이어에서는 브라우저를 다시 연 뒤 같은 영상에서 스마트 다운로드를 누르면 임시 보관한 완료 구간을 재사용합니다. 대기 작업은 다시 추가하세요. 기존 방식도 선택할 수 있습니다.

## 빠른 시작

Chrome·Edge **142 이상**이 필요합니다.

1. 제공된 설치 ZIP의 압축을 풉니다. 설치본과 소스·테스트 묶음은 별개입니다.
2. Chrome은 `chrome://extensions`, Edge는 `edge://extensions`를 엽니다.
3. **개발자 모드**를 켭니다.
4. **압축해제된 확장 프로그램 로드**에서 `manifest.json`이 있는 폴더를 선택합니다. 저장소 소스에서는 `extension/`입니다.
5. 이용할 페이지를 열고 확장에서 감지된 미디어를 확인한 뒤 저장합니다.

자세한 조작 방법은 [확장 사용 안내](extension/README.ko.txt)를 참고하세요.

## 주요 기능

| 기능 | 설명 |
| --- | --- |
| 미디어 감지 | 현재 페이지에서 감지한 미디어 소스 확인 |
| 직접 저장 | 원본 서버·CDN에서 파일 다운로드 |
| 이어받기 | 실패·중단 후 받은 구간을 재사용하고 일반 파일 연결 끊김 복구 |
| 대기열 | 여러 영상을 순서대로 저장 |
| 자막·별도 음성 | 자막을 SRT로 저장하고 분리된 HLS 음성을 영상과 합치기 |
| 브라우저 지원 | Chrome·Edge의 Manifest V3 확장 |
| 검사 자료 | 합성 데이터 기반 자동 검사와 보안·검증 보고서 |

## 사용 범위와 개인정보

접근 권한이 있는 미디어에 사용하세요. **DRM이나 접근 제한을 우회하지 않습니다.**

다운로드는 원본 서버·CDN으로 직접 요청합니다. 해당 서버는 브라우저의 공인 IP를 볼 수 있으며 HTTPS가 IP를 숨겨주지는 않습니다. 권한과 처리 범위는 [보안·개인정보 검토](SECURITY.ko.txt)에 정리했습니다.

## 문제 해결

| 증상 | 확인할 내용 |
| --- | --- |
| 매니페스트를 불러올 수 없음 | 압축을 풀고 `manifest.json`이 있는 폴더를 선택했는지 확인하세요. |
| 미디어가 감지되지 않음 | 해당 페이지의 미디어 제공 방식과 지원 범위를 [사용 안내](extension/README.ko.txt)에서 확인하세요. |
| 다운로드가 거절됨 | 원본 서버의 접근 권한과 제한을 확인하세요. 접근 제한 우회 기능은 없습니다. |

사이트별 동작은 달라질 수 있습니다. 자동 검사 통과가 모든 실제 사이트의 호환성을 보장하지 않습니다.

## 개발과 검사

Node.js 22 이상이 필요합니다.

```sh
npm ci
npm run check:release
npm test
npm run test:browser
```

브라우저 검사 환경은 [검증 보고서](TESTING.ko.txt)를 따릅니다. `tests/`의 합성 데이터는 사용자 미디어가 아닙니다.

현재 기능의 종단 검사 준비·실행 방법은 [종단 시험 안내](tests/e2e/README.ko.txt)를 참고하세요.
PR과 main의 CI는 버전·릴리스 노트 일치, 단위 검사, 종단 검사 및 다운로드 이름 검사를 실행합니다.
자동 릴리스도 같은 검사를 통과한 커밋만 ZIP으로 배포합니다. 확장 버전을 올릴 때는
`extension/manifest.json`, `package.json`, `package-lock.json`의 버전과
`RELEASE_NOTES.md` 맨 위 버전 제목·변경 내용을 함께 갱신하세요.

| 경로 | 내용 |
| --- | --- |
| [extension](extension) | 설치 가능한 확장 소스 |
| [tests](tests) | Node·브라우저 검사와 합성 데이터 |
| [SECURITY.ko.txt](SECURITY.ko.txt) | 보안·개인정보 검토 |
| [TESTING.ko.txt](TESTING.ko.txt) | 검증 범위와 결과 |

[기존 영문 안내](README-DETAILS.md)

이미지 자산의 [토스페이스 출처·라이선스](docs/assets/tossface/README.md)를 함께 제공합니다.

프로젝트 자체 코드의 오픈소스 라이선스 부여는 보류 중입니다. [이용 범위와 외부 자산 조건](RIGHTS.md)을 확인하세요.
