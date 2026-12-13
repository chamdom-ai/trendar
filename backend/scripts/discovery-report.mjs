import { readFileSync } from 'node:fs';
import { openStore } from '../src/discovery/store.js';

const [directory, labelPath, ...extra] = process.argv.slice(2);
try {
  if (!directory || extra.length) throw new Error('usage');
  const labels = labelPath ? JSON.parse(readFileSync(labelPath, 'utf8')) : {};
  const store = openStore(directory, { readOnly: true });
  try {
    console.log(JSON.stringify(store.report(labels), null, 2));
  } finally {
    store.close();
  }
} catch {
  console.error('비교 저장소와 판정 파일을 확인하세요. 사용법: node scripts/discovery-report.mjs <절대경로> [labels.json]');
  process.exitCode = 1;
}
