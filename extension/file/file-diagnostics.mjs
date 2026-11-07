import {diagnostic} from '../download-utils.mjs';
import {$} from '../ui/dom.mjs';

export function buildFileReport(page) {
  return diagnostic(
    page.job,
    page.errorCode,
    page.saveMode,
    {
      requestMode: page.requestMode,
      firstAttempt: page.firstAttempt,
      ...page.sourceDiagnostics,
      ...page.failure
    }
  );
}

export async function copyFileDiagnostic(page) {
  const report = buildFileReport(page);
  $('diagnostic-text').textContent = report;
  try {
    await navigator.clipboard.writeText(report);
    $('copy-status').textContent = '진단 정보를 복사했습니다. 주소·토큰·페이지 제목은 포함하지 않습니다.';
  } catch {
    $('diagnostic-detail').hidden = false;
    $('diagnostic-detail').open = true;
    $('copy-status').textContent = '아래 진단 내용을 선택해 복사해 주세요.';
    $('diagnostic-text').focus();
  }
}
