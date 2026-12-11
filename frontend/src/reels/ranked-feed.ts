import { useSyncExternalStore } from 'react';
import { screen, type Reel, type ReelSource } from './gate.ts';

const empty: Reel[] = [];
let state = { ready: false, reels: empty };
const listeners = new Set<() => void>();
let request: Promise<void> | undefined;
const getState = () => state;
const ignore = () => () => {};
export function acceptedRanked(items: ReelSource[]): Reel[] {
  const created = (r: Reel) => r.voice?.generatedAt || r.review.reviewedAt || '';
  return screen(items).shown
    .filter(r => r.id === `ranked-${r.repo.id}` && r.video === `/api/reel-queue/media/${r.repo.id}/video.mp4` && r.poster === `/api/reel-queue/media/${r.repo.id}/poster.webp`)
    .sort((a, b) => created(b).localeCompare(created(a)) || b.repo.id - a.repo.id);
}
export function refreshRankedFeed() {
  if (!request) request = (async () => {
    let reels = empty;
    try {
      const res = await fetch('/api/reel-queue/feed', { signal: AbortSignal.timeout(8000), cache: 'no-store' });
      if (res.ok) { const {items} = await res.json(); if (Array.isArray(items)) reels = acceptedRanked(items); }
    } catch { /* 서버 미연결 시 번들 편만 노출한다. */ }
    state = { ready: true, reels }; listeners.forEach(fn => fn());
  })().finally(() => { request = undefined; });
  return request;
}
function subscribe(fn: () => void) {
  if (!listeners.size) { void refreshRankedFeed(); window.addEventListener('focus', refreshRankedFeed); }
  listeners.add(fn);
  return () => { listeners.delete(fn); if (!listeners.size) window.removeEventListener('focus', refreshRankedFeed); };
}
export const useRankedFeed = (enabled = true) => useSyncExternalStore(enabled ? subscribe : ignore, getState);
