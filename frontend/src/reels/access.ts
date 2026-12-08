import type { Me } from '../types';

// 릴스는 개발 버전에서는 누구나, 운영에서는 관리자만 본다(내부 확인용, 2026-12-08 사용자 결정).
// 운영 공개 전에는 Fish Audio 유료 크레딧(상업 이용 조건)과 공개 여부 결정이 필요하다.
// 관리자 여부는 화면 안내용이다. 릴스 콘텐츠는 이미 검수한 공개 저장소 소개라 서버 인가 대상이 아니다.
export const REELS_OPEN = import.meta.env.DEV || import.meta.env.VITE_ENABLE_REELS === 'true';

export const canSeeReels = (me: Me | null) => REELS_OPEN || me?.isAdmin === true;
