import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {acceptedRanked} from './ranked-feed.ts';
test('승인·기존 게이트·동일 저장소의 서버 미디어 경로를 모두 만족해야 플레이어에 표시한다',()=>{
  const record=JSON.parse(readFileSync(new URL('./content/rust-blender-mcp/reel.json',import.meta.url),'utf8'));
  const id=record.repo.id,folder=`ranked-${id}`,base=`/api/reel-queue/media/${id}`;
  const src={folder,record:{...record,id:folder},video:base+'/video.mp4',poster:base+'/poster.webp'};
  assert.deepEqual(acceptedRanked([src]).map(r=>r.id),[folder]);
  assert.deepEqual(acceptedRanked([{...src,video:base+'/private.mp4'},{...src,record:{...src.record,status:'held'}}]),[]);
});
