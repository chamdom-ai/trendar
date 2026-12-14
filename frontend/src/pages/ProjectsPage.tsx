import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import styles from './ProjectsPage.module.css';

const labels = {pending:'검토 대기',approved:'승인됨',rejected:'반려됨',revoked:'승인 철회'};
const actions = {approve:'승인',reject:'반려',revoke:'승인 철회'};
interface Project {
  id:number; fullName:string; intro:string; license:string; status?:keyof typeof labels;
  commit?:string; ownerId?:number; ruleVersion?:number;
}
const errors:Record<number,string> = {
  400:'본인 소유 공개 저장소의 주소와 라이선스, README, 소개 형식을 확인하세요.',
  401:'로그인이 만료됐어요. 다시 로그인하세요.',403:'이 작업을 할 권한이 없어요.',
  409:'이미 등록됐거나 심사 대상이 변경됐어요. 목록을 새로고침하세요.',429:'한 시간에 다섯 번까지 요청할 수 있어요. 잠시 후 다시 시도하세요.',
};
async function request(path:string,body?:object,signal?:AbortSignal) {
  const response = await fetch(`/api/projects${path}`,{cache:'no-store',signal,
    ...(body && {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  if (!response.ok) throw new Error(errors[response.status] ?? '프로젝트를 확인할 수 없어요. 잠시 후 다시 시도하세요.');
  return response.json();
}
function List({path,revision,refresh}:{path:''|'/mine'|'/review';revision:number;refresh:()=>void}) {
  const [items,setItems] = useState<Project[]>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(0);
  const [notice,setNotice] = useState('');
  useEffect(()=>{
    const ac = new AbortController();
    setItems(undefined); setError('');
    request(path,undefined,ac.signal).then(data=>{if (!ac.signal.aborted) setItems(data.items);})
      .catch(e=>{if (!ac.signal.aborted) setError(e.message);});
    return ()=>ac.abort();
  },[path,revision]);
  async function decide(item:Project, decision:keyof typeof actions) {
    setBusy(item.id); setError(''); setNotice('');
    try {
      await request(`/review/${item.id}`,{decision,commit:item.commit});
      setNotice(`${item.fullName} · ${actions[decision]} 처리했어요.`); refresh();
    } catch(e) { setError(e instanceof Error ? e.message : '결정을 저장하지 못했어요.'); }
    finally { setBusy(0); }
  }
  return <section className="panel">
    <h2>{path === '/mine' ? '내 등록 내역' : path ? '등록 심사' : '개발자가 소개한 프로젝트'}</h2>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error} <button className="btn" onClick={refresh}>새로고침</button></p>}
    {!items && !error && <p role="status">불러오는 중…</p>}
    {items && !items.length && <p className="muted">{path === '/mine' ? '아직 등록한 프로젝트가 없어요.' : path ? '심사할 프로젝트가 없어요.' : '아직 공개된 소개가 없어요.'}</p>}
    {items?.map(item=><article key={item.id}>
      <div className="spread wrap">
        <h3><a target="_blank" rel="noreferrer" href={`https://github.com/${item.fullName}`}>{item.fullName} ↗</a></h3>
        <span className="muted">{item.license}{item.status && ` · ${labels[item.status]}`}</span>
      </div>
      <p>{item.intro}</p>
      {path === '/review' && item.commit && <>
        <p className="muted">소유자 #{item.ownerId} · 등록 시 안전 검사 {item.ruleVersion}판 통과</p>
        <a className={styles.source} href={`https://github.com/${item.fullName}/tree/${item.commit}`} target="_blank" rel="noreferrer">원본 {item.commit.slice(0,10)} 확인 ↗</a>
        <div className="center wrap">{(item.status === 'pending' ? ['approve','reject'] as const : ['revoke'] as const).map(action=>
          <button key={action} className={`btn ${action === 'approve'?'btn--primary':'btn--danger'}`} disabled={!!busy} onClick={()=>decide(item,action)}>{actions[action]}</button>)}
          {busy === item.id && <span role="status">저장 중…</span>}
        </div>
      </>}
    </article>)}
  </section>;
}

export default function ProjectsPage() {
  const {me} = useAuth();
  const [revision,bump] = useState(0);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [sent,setSent] = useState(false);
  const refresh = ()=>bump(n=>n+1);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget, fields = new FormData(form);
    const intro = String(fields.get('intro') ?? '').trim().normalize('NFKC');
    setSent(false);
    if (intro.length < 10 || intro.length > 200) return setError('소개는 앞뒤 공백을 빼고 10~200자로 작성해 주세요.');
    if (/(?:https?|ftp|mailto):|www\.|\/\/|[\p{L}\d-]+\.[a-z]{2,}\b/iu.test(intro)) return setError('소개에는 링크를 넣을 수 없어요.');
    if (/[<>\p{Cc}\p{Cf}]/u.test(intro)) return setError('소개는 태그나 줄바꿈 없이 한 줄로 작성해 주세요.');
    setBusy(true); setError('');
    try {
      await request('',{url:fields.get('url'),intro});
      form.reset(); setSent(true); refresh();
    } catch(e) { setError(e instanceof Error ? e.message : '등록하지 못했어요.'); }
    finally { setBusy(false); }
  }
  const list = {revision,refresh};
  return <div className={`${styles.root} stack`} lang="ko">
    <header><Link className={styles.back} to="/reels">← 릴스</Link>
      <h1>오픈소스 소개</h1><p className="muted">개발자가 직접 쓴 소개예요. 급상승 순위와 릴스에는 반영되지 않아요.</p>
    </header>
    <div className={styles.layout}>
      <div className="stack">
        {me?.isAdmin && <List path="/review" {...list} />}
        <List path="" {...list} />
      </div>
      <div className="stack">
        <section className="panel">
          <h2>내 프로젝트 등록</h2>
          {!me ? <><p className="muted">GitHub에 로그인하면 내 공개 저장소를 소개할 수 있어요.</p><Link className="btn btn--primary" to="/login">로그인하기</Link></> :
            <form onSubmit={submit} className="stack" onInput={()=>{setError(''); setSent(false);}}>
              <p className="muted">개인 계정 소유의 공개 저장소만 등록할 수 있어요. 포크와 보관된 저장소는 제외돼요.</p>
              <label className="field">GitHub 저장소 주소<input name="url" className="input" type="url" placeholder="https://github.com/owner/repo" required maxLength={165} disabled={busy}/></label>
              <label className="field">소개 <span className="muted">링크 없이 한 줄로 10~200자</span><textarea name="intro" className="textarea" minLength={10} maxLength={200} required disabled={busy} /></label>
              <button className="btn btn--primary" disabled={busy}>{busy?'원본 확인 중…':'검토 요청'}</button>
              {error && <p role="alert">{error}</p>}
              {sent && <p role="status">검토를 요청했어요. 승인 후 여기에 공개돼요.</p>}
            </form>}
        </section>
        {me && <List path="/mine" {...list} />}
      </div>
    </div>
  </div>;
}
