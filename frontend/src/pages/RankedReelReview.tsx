import { useEffect, useState } from 'react';
import type { ReelRecord } from '../reels/gate';
import { refreshRankedFeed } from '../reels/ranked-feed';
import styles from './AdminPage.module.css';

const base = '/api/reel-queue/review';
interface Item {
  id: number; digest: string; decision: 'pending' | 'approved'; record: ReelRecord;
  automatic?: boolean;
  clearance?: {scope:{license:string;provider:string;model:string;voice:string};ruleVersion:number;quality:{minScore:number;scenes:number;seconds:number};checkedAt:string};
  report: { repo: string; commit: string; warnings: string[]; doubts: string[]; sentences: {caption:string;speak?:string;file:string;lines:[number,number];quote:string}[] };
}
function Editor({item,onDone}:{item:Item;onDone:(message:string)=>void}) {
  const [rights,setRights]=useState(false), [busy,setBusy]=useState(false), [error,setError]=useState('');
  const approved=item.decision==='approved';
  const {repo,commit,sentences,warnings,doubts}=item.report;
  async function decide(decision:'approve'|'reject') {
    setBusy(true);setError('');
    try {
      const res=await fetch(`${base}/${item.id}/decision`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({decision,digest:item.digest,rightsConfirmed:rights})});
      if(!res.ok) throw new Error(res.status===409?'초안이나 안전 판정이 바뀌었어. 새로고침 후 다시 확인해 줘.':'결정을 저장하지 못했어. 권한과 연결을 확인해 줘.');
      void refreshRankedFeed();onDone(`${repo} · ${decision==='approve'?'승인했어.':approved?'공개 승인을 철회했어.':'반려했어.'}`);
    } catch(e) {setError(e instanceof Error?e.message:'결정 저장 실패');} finally {setBusy(false);}
  }
  return <details className={styles.reviewItem}>
    <summary><strong>{repo}</strong><span className={styles.badge}>{item.automatic?'자동 승인':approved?'승인됨':'검수 대기'}</span></summary>
    <div className={styles.reviewLayout}>
      <video controls playsInline preload="none" poster={`${base}/${item.id}/poster.webp`} src={`${base}/${item.id}/video.mp4`} aria-label={`${repo} 검수 영상`} />
      <div className={styles.reviewEvidence}><h3>문장과 근거</h3><p>영상의 자막과 고정 커밋 <code>{commit.slice(0,8)}</code>의 원문을 대조해 줘.</p>
        {item.clearance && <p>자동 심사 당시 · {item.clearance.scope.license} · {item.clearance.scope.provider} {item.clearance.scope.model} / {item.clearance.scope.voice}<br/>
          원본 대조 및 안전 검사 {item.clearance.ruleVersion}판 통과 · {item.clearance.quality.seconds}초 · {item.clearance.quality.scenes}장면 · 최저 음성 일치율 {Math.round(item.clearance.quality.minScore*100)}%<br/>
          {new Date(item.clearance.checkedAt).toLocaleString('ko-KR')}</p>}
        <ol>{sentences.map((s,i)=><li key={i}><strong>{s.caption}</strong>{s.speak&&s.speak!==s.caption&&<p>내레이션: {s.speak}</p>}<blockquote>{s.quote}</blockquote><a target="_blank" rel="noreferrer" href={`https://github.com/${repo}/blob/${commit}/${s.file.split('/').map(encodeURIComponent).join('/')}#L${s.lines[0]}-L${s.lines[1]}`}>{s.file}:{s.lines.join('–')}</a></li>)}</ol>
        {[...warnings,...doubts].map((w,i)=><p key={i}>확인 필요: {w}</p>)}
        {!approved && <label className={styles.reviewRights}><input type="checkbox" checked={rights} onChange={e=>setRights(e.target.checked)}/>영상·근거·음성의 공개 권리를 확인했어</label>}
        <div className={styles.sectionLinks}>{!approved&&<button className={`btn btn--primary ${styles.touch}`} disabled={busy||!rights} onClick={()=>void decide('approve')}>승인</button>}<button className={`btn ${styles.touch}`} disabled={busy} onClick={()=>void decide('reject')}>{approved?'승인 철회':'반려'}</button></div>
        {error&&<p role="alert">{error}</p>}
      </div>
    </div>
  </details>;
}
export default function RankedReelReview({refreshKey}:{refreshKey:number}) {
  const [items,setItems]=useState<Item[]>([]),[state,setState]=useState('loading'),[message,setMessage]=useState(''),[revision,bump]=useState(0);
  useEffect(()=>{const ac=new AbortController();setState('loading');
    void (async()=>{try{const r=await fetch(base,{signal:ac.signal,cache:'no-store'});if(!r.ok){if(!ac.signal.aborted)setState(r.status===404?'disabled':r.status===401||r.status===403?'denied':'error');return;}const data=await r.json();if(!Array.isArray(data.items))throw Error();if(!ac.signal.aborted){setItems(data.items);setState('ok');}}catch{if(!ac.signal.aborted)setState('error');}})();return()=>ac.abort();},[refreshKey,revision]);
  useEffect(()=>{
    if(message && state==='ok') document.getElementById('ranked-reel-review')?.focus();
  },[message,state]);
  return <section className={`panel ${styles.reviewPanel}`} aria-labelledby="ranked-reel-review"><h2 id="ranked-reel-review" tabIndex={-1}>릴스 검수</h2>
    <p>급상승에서 만든 초안이야. 검토하고 승인한 편만 피드에 올라가.</p>
    <p role="status">{message || (state==='loading'?'검수 목록을 불러오는 중…':'')}</p>
    {state==='disabled'?<p>이 환경에서는 릴스 제작 대기열을 사용하지 않아.</p>:state==='denied'?<p>검수할 수 있는 관리자 권한이 없어.</p>:state==='error'?<p role="alert">검수 목록을 불러오지 못했어. <button className={`btn ${styles.touch}`} onClick={()=>bump(n=>n+1)}>다시 시도</button></p>:state==='ok'?(items.length?items.map(item=><Editor key={item.digest} item={item} onDone={m=>{setMessage(m);bump(n=>n+1);}}/>):<p>검수할 초안이 없어.</p>):null}
  </section>;
}
