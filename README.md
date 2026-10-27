<div align="center">
  <img src="docs/assets/tossface/u1F3AC.svg" width="76" alt="">
  <h1>Video Catcher</h1>
  <p><strong>현재 페이지의 미디어를 찾아, 내 PC에 저장하세요.</strong></p>
  <p>
  <img alt="Version 1.20.8" src="https://img.shields.io/badge/Version-1.20.8-3182F6?style=flat-square">
  <img alt="Platform Chrome · Edge" src="https://img.shields.io/badge/Platform-Chrome%20%C2%B7%20Edge-3182F6?style=flat-square">
  <img alt="Extension Manifest V3" src="https://img.shields.io/badge/Extension-Manifest%20V3-3182F6?style=flat-square">
  </p>
  <p><a href="https://github.com/3ooglisten-hash/video-catcher/releases">다운로드</a> · <a href="README-DETAILS.md">상세 안내</a> · <a href="https://github.com/3ooglisten-hash/video-catcher/issues">문제 제보</a></p>
</div>

---

현재 페이지에서 감지한 미디어 소스를 확인하고 저장하는 Chrome·Edge 확장 프로그램입니다. 확장 소스와 자동 검사, 합성 테스트 데이터, 보안·검증 보고서를 함께 관리합니다.

<table>
  <tr>
    <td width="33%" align="center"><img src="docs/assets/tossface/u1F50D.svg" width="36" alt=""><br><strong>미디어 찾기</strong><br>현재 페이지에서 감지한 미디어 소스를 확인합니다.</td>
    <td width="33%" align="center"><img src="docs/assets/tossface/u1F3AC.svg" width="36" alt=""><br><strong>직접 저장</strong><br>페이지의 서버·CDN에서 미디어를 내려받습니다.</td>
    <td width="33%" align="center"><img src="docs/assets/tossface/u1F512.svg" width="36" alt=""><br><strong>범위가 분명한 도구</strong><br>DRM이나 접근 제한을 우회하지 않습니다.</td>
  </tr>
</table>

## 설치하기

1. 제공된 `Video-Catcher-v1.20.8.zip` 설치본의 압축을 풉니다. 소스·테스트 묶음과 설치 ZIP은 별개입니다.
2. Chrome은 `chrome://extensions`, Edge는 `edge://extensions`를 엽니다.
3. 개발자 모드를 켜고 **압축해제된 확장 프로그램 로드**에서 `manifest.json`이 있는 폴더를 선택합니다.

소스 체크아웃에서는 `extension/` 폴더가 설치 가능한 확장 프로그램입니다. 자세한 사용법은 [확장 안내](extension/README.ko.txt)를 참고하세요.

## 개인정보와 다운로드

다운로드는 원본 서버·CDN으로 직접 요청합니다. 해당 서버는 브라우저의 공인 IP를 볼 수 있으며 HTTPS가 IP를 숨겨주지는 않습니다. 접근 권한이 있는 미디어에 사용하세요.

[보안·개인정보 검토](SECURITY.ko.txt)에서 권한과 처리 범위를 확인할 수 있습니다.

## 개발과 검사

Node.js 22 이상이 필요합니다.

```sh
npm install
npm test
npm run test:browser
```

브라우저 검사 환경은 [검증 보고서](TESTING.ko.txt)를 따릅니다. `tests/`의 합성 데이터는 사용자 미디어가 아닙니다. 자동 검사 결과와 실제 사이트 호환성은 구분해서 확인하세요.

| 경로 | 내용 |
| --- | --- |
| `extension/` | 설치 가능한 확장 소스 |
| `tests/` | Node·브라우저 검사와 합성 데이터 |
| `SECURITY.ko.txt` | 보안·개인정보 검토 |
| `TESTING.ko.txt` | 검증 범위와 결과 |

[기존 영문 안내](README-DETAILS.md)

---

README의 이모지는 토스페이스입니다. [저작권 안내와 라이선스](docs/assets/tossface/README.md)를 함께 제공합니다.
