// 릴스 후보의 고정 커밋 README를 운영 판정 엔진으로 본다(읽기 전용, 네트워크 없음).
// 운영 스캔과 같은 옵션(다국어 규칙 포함)을 쓰고, 운영이 계정 나이까지 보고 판단하는 파일호스팅 압축 링크는
// 여기서 있기만 해도 걸러 낸다(더 엄격).
// reel_make.py가 부른다: node frontend/scripts/reel_security.mjs <sec-input.json> → 표준 출력에 JSON 한 줄.
import { readFileSync } from 'node:fs';
import { analyzeReadme, engineInfo, hasArchiveExtension } from '../../backend/src/services/security-engine.js';

const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const m = input.meta;
const [owner, name] = input.fullName.split('/');
const meta = { owner, name, language: m.language, forks: m.forks_count, size: m.size, homepage: m.homepage, description: m.description, stars: m.stargazers_count };
const result = analyzeReadme(input.readme, meta, { enableMultilingual: true, enableMetadataScoring: true });
const releaseLure = meta.size <= 100 && input.releaseAssets.some(hasArchiveExtension);
console.log(JSON.stringify({
  ruleVersion: engineInfo().ruleVersion,
  verdict: result.verdict,
  signals: (result.signals ?? []).map((s) => s.id ?? s),
  releaseLure,
  baitLink: result.traits?.archiveFilehostUrl ?? null,
}));
