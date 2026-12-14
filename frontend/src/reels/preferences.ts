type Subject = {repo:{id:number; language?:string}; card:{category:string}};
type Entry = {id:number; seconds:number; saved:boolean; category:string; language:string};
type Data = {entries:Entry[]; languages:string[]};
const empty = ():Data => ({entries:[], languages:[]});
const valid = (s:unknown):s is string => typeof s === 'string' && s.length <= 80;
export interface Profile {
  order<T extends Subject>(items:T[]):T[];
  available():boolean;
  saved(id:number):boolean;
  interested(lang:string):boolean;
  watch(r:Subject,seconds:number):void;
  flush():boolean;
  save(r:Subject):boolean;
  language(lang:string):boolean;
  reset():boolean;
}
export function preferences(user:number | 'guest' | undefined, storage:()=>Pick<Storage,'getItem'|'setItem'|'removeItem'> = () => window.localStorage):Profile {
  const key = `trendar:reels:v1:${user}`;
  let data = empty();
  let available = user === 'guest' || (Number.isSafeInteger(user) && Number(user) > 0);
  if (available) try {
    const text = storage().getItem(key);
    const parsed:Data = text && text.length < 80000 ? JSON.parse(text) : empty();
    if (Array.isArray(parsed?.entries) && parsed.entries.length <= 100 && parsed.entries.every(e =>
      Number.isSafeInteger(e?.id) && e.id > 0 && typeof e.saved === 'boolean' && valid(e.category) && valid(e.language) &&
      Number.isFinite(e.seconds) && e.seconds >= 0 && e.seconds <= 30) && Array.isArray(parsed.languages) &&
      parsed.languages.length <= 32 && parsed.languages.every(valid)) data = parsed;
  } catch (error) { if (!(error instanceof SyntaxError)) available = false; }
  // Freeze scores, not the public catalog: a revoked reel must still disappear on refresh.
  const scores = new Map<string,number>();
  const add = (k:string, value:number) => scores.set(k,(scores.get(k) ?? 0) + value);
  for (const item of data.entries) {
    const weight = Math.floor(item.seconds / 5) + (item.saved ? 8 : 0);
    add('c:'+item.category,weight);
    if (item.language) add('l:'+item.language,weight);
    if (item.saved) add('r:'+item.id,8);
  }
  for (const language of data.languages) add('l:'+language,20);
  const score = (r:Subject) => (scores.get('r:'+r.repo.id) ?? 0) + (scores.get('c:'+r.card.category) ?? 0) + (scores.get('l:'+r.repo.language) ?? 0);
  let dirty = false;
  function flush(reset = false) {
    if (!available || (!dirty && !reset)) return available;
    try {
      if (reset) storage().removeItem(key);
      else storage().setItem(key,JSON.stringify(data));
      dirty = false;
    } catch { available = false; data = empty(); }
    return available;
  }
  function change(r:Subject, seconds:number, toggle:boolean) {
    if (!available) return;
    const i = data.entries.findIndex(e => e.id === r.repo.id);
    const entry = i < 0 ? {id:r.repo.id, category:r.card.category.slice(0,80), language:valid(r.repo.language)?r.repo.language:'',seconds:0,saved:false} : data.entries[i];
    if (!toggle && (entry.seconds >= 30 || !Number.isFinite(seconds) || seconds <= 0)) return;
    if (i >= 0) data.entries.splice(i,1);
    entry.seconds = Math.min(entry.seconds + seconds,30);
    if (toggle) entry.saved = !entry.saved;
    if (entry.saved || entry.seconds) data.entries.push(entry);
    if (data.entries.length > 100) data.entries.shift();
    dirty = true;
  }
  return {
    order<T extends Subject>(items:T[]) { return !available || !scores.size ? items : [...items].sort((a,b) => score(b)-score(a)); },
    available:()=>available, saved:(id:number)=>data.entries.some(e=>e.id===id && e.saved), interested:(lang:string)=>data.languages.includes(lang),
    watch:(r:Subject,seconds:number)=>change(r,seconds,false), flush,
    save(r:Subject) { change(r,0,true); return flush(); },
    language(lang:string) {
      data.languages = data.languages.includes(lang) ? data.languages.filter(l=>l!==lang) : [...data.languages.slice(-31),lang];
      dirty = true; return flush();
    },
    reset() { data = empty(); return flush(true); },
  };
}

// AuthContext의 anon은 네트워크 장애도 포함한다. 명시적인 401만 비회원 기록으로 분리한다.
export async function confirmGuest(signal:AbortSignal, request = fetch) {
  try {
    const response = await request('/api/auth/me',{cache:'no-store',redirect:'error',signal});
    return response.status === 401;
  } catch { return false; }
}

export function watchClock() {
  let previous:number | undefined, at = 0;
  return (playing:boolean, position:number, now:number) => {
    const elapsed = (now-at)/1000, delta = position - (previous ?? position);
    previous = playing ? position : undefined;
    at = now;
    return playing && elapsed > 0 && elapsed <= 2 && delta > 0 && delta <= elapsed + .15 ? Math.min(delta,elapsed) : 0;
  };
}
