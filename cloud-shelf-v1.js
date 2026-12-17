/* Private repository is the canonical shelf. Each device keeps a last-synced
   copy for merging offline edits; GitHub's blob SHA protects concurrent PUTs.
   Shelf payloads are encrypted client-side (PBKDF2-SHA256 + AES-256-GCM)
   before leaving the device so the remote repository never holds plaintext. */
const shelfRepo='https://api.github.com/repos/nanachi10/nanachi10-bookshelf-private-backup';
const cloudTokenKey='bookshelf:cloud:access';
const cloudSecretKey='bookshelf:cloud:secret';
const cloudBaseKey='bookshelf:cloud:base';
const cloudEncTag='aes-gcm-v1';
const cloudPbkdf2Iter=200000;
let shelfChangedInOtherTab=false;
let cloudReady=false,cloudBusy=false,cloudTimer,cloudChoices={},cloudConflicts=[],cloudMessage='';
let cloudNeedAuth=false,cloudNeedSecret=false,cloudPct=0,cloudDetail='';
const cloudEq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function cloudStatus(text,pct=null,detail=''){
  cloudMessage=text;
  if(pct!==null) cloudPct=pct;
  cloudDetail=detail;
  const st=document.getElementById('cloudstatus');
  if(st) st.textContent=text;
  const el=document.getElementById('cloudmessage');
  if(el) el.textContent=detail||text;
  const bar=document.getElementById('cloudbar');
  if(bar) bar.style.width=Math.max(0,Math.min(100,cloudPct))+'%';
  const pctEl=document.getElementById('cloudpct');
  if(pctEl) pctEl.textContent=cloudPct+'%';
}
function cloudStep(pct,detail){
  cloudStatus(`同期中 ${pct}%`,pct,`${detail}（${pct}%）`);
}
function bytesToB64(bytes){
  let bin='';
  for(let i=0;i<bytes.length;i+=0x8000) bin+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
  return btoa(bin);
}
function b64ToBytes(b64){
  const bin=atob(String(b64||'').replace(/\s+/g,''));
  const out=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i);
  return out;
}
function bytesToB64Url(bytes){
  return bytesToB64(bytes).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function b64UrlToBytes(s){
  const pad=String(s||'').replace(/-/g,'+').replace(/_/g,'/');
  return b64ToBytes(pad+'='.repeat((4-pad.length%4)%4));
}
/* Pure-JS ISO/IEC 18004 QR Code encoder (Versions 1-14, ECC Level L, Byte mode).
   Generates an inline SVG completely offline so pairing secrets never leave the device. */
function makeQrSvg(text){
  const dataBytes=new TextEncoder().encode(text);
  const VERS=[
    null,
    [[1,19,7]],[[1,34,10]],[[1,55,15]],[[1,80,20]],[[1,108,26]],
    [[2,68,18]],[[2,78,20]],[[2,97,24]],[[2,116,30]],[[2,68,18],[2,69,18]],
    [[4,81,20]],[[2,92,24],[2,93,24]],[[4,107,26]],[[3,115,30],[1,116,30]]
  ];
  const ALIGN=[
    null,[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],
    [6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66]
  ];
  let ver=0;
  for(let v=1;v<VERS.length;v++){
    const cap=VERS[v].reduce((s,[c,d])=>s+c*d,0);
    const hdr=v<10?2:3; // 4-bit mode + 8/16-bit len + 4-bit terminator fits in hdr bytes
    if(dataBytes.length+hdr<=cap){ ver=v; break; }
  }
  if(!ver) return '';
  const blocks=VERS[ver], totalData=blocks.reduce((s,[c,d])=>s+c*d,0);
  const bits=[];
  const pushBits=(val,len)=>{ for(let i=len-1;i>=0;i--) bits.push((val>>>i)&1); };
  pushBits(4,4); // Byte mode
  pushBits(dataBytes.length,ver<10?8:16);
  for(const b of dataBytes) pushBits(b,8);
  pushBits(0,Math.min(4,totalData*8-bits.length));
  while(bits.length%8) bits.push(0);
  const codewords=[];
  for(let i=0;i<bits.length;i+=8){
    let v=0; for(let j=0;j<8;j++) v=(v<<1)|bits[i+j]; codewords.push(v);
  }
  for(let p=0;codewords.length<totalData;p++) codewords.push(p%2?0x11:0xEC);

  // GF(256) with primitive polynomial 0x11D
  const exp=new Uint8Array(512), log=new Uint8Array(256);
  for(let x=1,i=0;i<255;i++){ exp[i]=x; log[x]=i; x<<=1; if(x&256) x^=0x11D; }
  for(let i=255;i<512;i++) exp[i]=exp[i-255];
  const gfMul=(a,b)=>a&&b?exp[log[a]+log[b]]:0;
  const rsPoly=deg=>{
    let p=[1];
    for(let i=0;i<deg;i++){
      const next=new Array(p.length+1).fill(0);
      for(let j=0;j<p.length;j++){ next[j]^=p[j]; next[j+1]^=gfMul(p[j],exp[i]); }
      p=next;
    }
    return p;
  };
  const rsEncode=(data,ecLen)=>{
    const gen=rsPoly(ecLen), rem=new Array(ecLen).fill(0);
    for(const b of data){
      const f=b^rem.shift(); rem.push(0);
      if(f) for(let i=0;i<ecLen;i++) rem[i]^=gfMul(gen[i+1],f);
    }
    return rem;
  };

  const dBlocks=[], eBlocks=[];
  let off=0;
  for(const [cnt,dLen,eLen] of blocks){
    for(let i=0;i<cnt;i++){
      const d=codewords.slice(off,off+dLen); off+=dLen;
      dBlocks.push(d); eBlocks.push(rsEncode(d,eLen));
    }
  }
  const stream=[];
  const maxD=Math.max(...dBlocks.map(b=>b.length));
  for(let i=0;i<maxD;i++) for(const b of dBlocks) if(i<b.length) stream.push(b[i]);
  const maxE=eBlocks[0].length;
  for(let i=0;i<maxE;i++) for(const b of eBlocks) stream.push(b[i]);

  const size=ver*4+17;
  const grid=Array.from({length:size},()=>new Int8Array(size)); // 0=unset, 1=white, 2=black
  const func=Array.from({length:size},()=>new Uint8Array(size));
  const setFunc=(r,c,dark)=>{ if(r>=0&&r<size&&c>=0&&c<size){ grid[r][c]=dark?2:1; func[r][c]=1; } };
  const finder=(r0,c0)=>{
    for(let dr=-1;dr<=7;dr++) for(let dc=-1;dc<=7;dc++){
      const d=Math.max(Math.abs(dr-3),Math.abs(dc-3));
      setFunc(r0+dr,c0+dc,d!==2&&d<=3);
    }
  };
  finder(0,0); finder(0,size-7); finder(size-7,0);
  for(let i=8;i<size-8;i++){ setFunc(6,i,i%2===0); setFunc(i,6,i%2===0); }
  const al=ALIGN[ver];
  for(const r of al) for(const c of al){
    // Skip only the 3 corners overlapping finder patterns (NOT timing-pattern intersections)
    if((r===6&&c===6)||(r===6&&c===size-7)||(r===size-7&&c===6)) continue;
    for(let dr=-2;dr<=2;dr++) for(let dc=-2;dc<=2;dc++)
      setFunc(r+dr,c+dc,Math.max(Math.abs(dr),Math.abs(dc))!==1);
  }
  // Reserve format info areas
  for(let i=0;i<9;i++){ if(!func[8][i]) setFunc(8,i,false); if(!func[i][8]) setFunc(i,8,false); }
  for(let i=0;i<8;i++){ setFunc(8,size-1-i,false); if(i<7) setFunc(size-1-i,8,false); }
  setFunc(size-8,8,true); // Dark module
  // Version info for V>=7
  if(ver>=7){
    let rem=ver;
    for(let i=0;i<12;i++) rem=(rem<<1)^((rem>>>11)*0x1F25);
    const vBits=(ver<<12)|rem;
    for(let i=0;i<18;i++){
      const dark=!!((vBits>>>i)&1);
      const a=size-11+(i%3), b=(i/3)|0;
      setFunc(a,b,dark); setFunc(b,a,dark);
    }
  }
  // Place data bits (2-column zig-zag)
  let bitIdx=0;
  for(let right=size-1;right>=1;right-=2){
    if(right===6) right=5;
    const upward=((right+1)&2)===0;
    for(let i=0;i<size;i++){
      const r=upward?size-1-i:i;
      for(let j=0;j<2;j++){
        const c=right-j;
        if(func[r][c]) continue;
        const dark=bitIdx<stream.length*8?!!((stream[bitIdx>>>3]>>>(7-(bitIdx&7)))&1):false;
        grid[r][c]=dark?2:1; bitIdx++;
      }
    }
  }
  // Evaluate mask 0..7 and pick lowest penalty
  const maskFn=[
    (r,c)=>(r+c)%2===0, (r)=>r%2===0, (_,c)=>c%3===0, (r,c)=>(r+c)%3===0,
    (r,c)=>(((r/2)|0)+((c/3)|0))%2===0, (r,c)=>((r*c)%2+(r*c)%3)===0,
    (r,c)=>(((r*c)%2+(r*c)%3)%2)===0, (r,c)=>(((r+c)%2+(r*c)%3)%2)===0
  ];
  const applyFormat=(mGrid,m)=>{
    const data=(1<<3)|m; // ECC Level L = 01
    let rem=data;
    for(let i=0;i<10;i++) rem=(rem<<1)^((rem>>>9)*0x537);
    const fBits=((data<<10)|rem)^0x5412;
    const coords1=[[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    for(let i=0;i<15;i++){
      const dark=((fBits>>>i)&1)?2:1;
      const [r1,c1]=coords1[14-i]; mGrid[r1][c1]=dark;
      if(i<8) mGrid[8][size-1-i]=dark; else mGrid[size-15+i][8]=dark;
    }
  };
  let bestGrid=null, bestPen=Infinity;
  for(let m=0;m<8;m++){
    const mg=grid.map((row,r)=>row.map((v,c)=>!func[r][c]&&maskFn[m](r,c)?(v===2?1:2):v));
    applyFormat(mg,m);
    let pen=0, darkCnt=0;
    for(let r=0;r<size;r++){
      let rRun=1, cRun=1;
      for(let c=0;c<size;c++){
        if(mg[r][c]===2) darkCnt++;
        if(c>0){ if(mg[r][c]===mg[r][c-1]) rRun++; else { if(rRun>=5) pen+=rRun-2; rRun=1; } }
        if(r>0){ if(mg[r][c]===mg[r-1][c]) cRun++; else { if(cRun>=5) pen+=cRun-2; cRun=1; } }
        if(r<size-1&&c<size-1&&mg[r][c]===mg[r][c+1]&&mg[r][c]===mg[r+1][c]&&mg[r][c]===mg[r+1][c+1]) pen+=3;
      }
      if(rRun>=5) pen+=rRun-2;
      if(cRun>=5) pen+=cRun-2;
    }
    pen+=Math.floor(Math.abs(darkCnt*20-size*size*10)/(size*size))*10;
    if(pen<bestPen){ bestPen=pen; bestGrid=mg; }
  }
  const qz=4, dim=size+qz*2;
  let path='';
  for(let r=0;r<size;r++) for(let c=0;c<size;c++)
    if(bestGrid[r][c]===2) path+=`M${c+qz},${r+qz}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="スマホ接続用QRコード" style="width:min(300px,100%);height:auto;display:block;margin:12px auto;background:#fff;border-radius:8px"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
async function deriveShelfKey(secret,salt){
  if(!crypto?.subtle) throw Error('この環境では暗号化同期を利用できません（HTTPSが必要です）');
  const raw=new TextEncoder().encode(secret);
  const baseKey=await crypto.subtle.importKey('raw',raw,'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey(
    {name:'PBKDF2',salt,iterations:cloudPbkdf2Iter,hash:'SHA-256'},
    baseKey,
    {name:'AES-GCM',length:256},
    false,
    ['encrypt','decrypt']
  );
}
async function encryptShelfPayload(payload,secret){
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const key=await deriveShelfKey(secret,salt);
  const plain=new TextEncoder().encode(JSON.stringify(payload));
  const ct=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,plain));
  return {app:'bookshelf',enc:cloudEncTag,salt:bytesToB64(salt),iv:bytesToB64(iv),ct:bytesToB64(ct)};
}
async function decryptShelfPayload(raw,secret){
  if(raw&&raw.enc===cloudEncTag){
    if(!secret){ const e=Error('暗号化の合言葉を入力してください'); e.needSecret=true; throw e; }
    try{
      const salt=b64ToBytes(raw.salt), iv=b64ToBytes(raw.iv), ct=b64ToBytes(raw.ct);
      const key=await deriveShelfKey(secret,salt);
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv},key,ct);
      return {data:cloudData(JSON.parse(new TextDecoder().decode(plain))),wasEncrypted:true};
    }catch(err){
      if(err&&err.message&&err.message.includes('同期先')) throw err;
      const e=Error('合言葉が一致しません（または同期先データが壊れています）');
      e.needSecret=true; throw e;
    }
  }
  return {data:cloudData(raw),wasEncrypted:false};
}
function scheduleShelfSync(){
  if(!cloudReady||cloudBusy||!localStorage.getItem(cloudTokenKey)) return;
  clearTimeout(cloudTimer);
  cloudTimer=setTimeout(runShelfSync,1300);
}
async function cloudRequest(path,token,options={}){
  const response=await fetch(shelfRepo+path,{...options,cache:'no-store',redirect:'error',
    signal:AbortSignal.timeout(18000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'}});
  if(!response.ok){
    let apiMsg='';
    try{ const j=await response.json(); if(j&&j.message) apiMsg=String(j.message); }catch(e){}
    const err=new Error(response.status===401||response.status===403
      ?'同期トークンの有効期限または権限を確認してください'
      :response.status===404?'同期先のファイルまたはリポジトリが見つかりません'
      :'同期エラー（HTTP '+response.status+(apiMsg?'：'+apiMsg:'')+'）');
    err.status=response.status;
    err.apiMsg=apiMsg;
    if(response.status===401||response.status===403) err.needAuth=true;
    throw err;
  }
  return response.json();
}
function cloudData(raw){
  if(raw.app!=='bookshelf'||!Array.isArray(raw.books)) throw Error('同期先の棚の形式を確認してください');
  const list=raw.books.map(normalize);
  if(new Set(list.map(b=>b.isbn)).size!==list.length) throw Error('同期先で本のIDが重複しています');
  if(raw.done!=null&&(!Array.isArray(raw.done)||!raw.done.every(k=>typeof k==='string'))) throw Error('完結記録が不正です');
  return {books:list,done:[...new Set(raw.done||[])].sort()};
}
function cloudMerge(base,local,remote){
  const conflicts=[];
  function choose(id,label,a,l,r){
    if(cloudEq(l,r)||cloudEq(r,a)) return l;
    if(cloudEq(l,a)) return r;
    const signature=JSON.stringify([id,a,l,r]);
    if(Object.hasOwn(cloudChoices,signature)) return cloudChoices[signature]==='local'?l:r;
    conflicts.push({signature,label,local:l,remote:r});return r;
  }
  const maps=[base,local,remote].map(set=>new Map(set.books.map(b=>[b.isbn,b])));
  const merged=[];
  for(const id of new Set([...maps[2].keys(),...maps[1].keys(),...maps[0].keys()])){
    const [a,l,r]=maps.map(m=>m.get(id));
    const name=(l||r||a).title;
    let book;
    if(l&&r){
      book={};
      for(const field of new Set([...Object.keys(l),...Object.keys(r)])){
        // Cover discovery runs independently on both devices. A usable URL wins.
        if(field==='cover'&&!cloudEq(a?.cover,l.cover)&&!cloudEq(a?.cover,r.cover)){
          book[field]=r.cover||l.cover||'';
        }else if(field==='added'&&typeof l.added==='number'&&typeof r.added==='number'){
          // Keep the earliest registration timestamp instead of asking per book.
          book[field]=l.added&&r.added?Math.min(l.added,r.added):(l.added||r.added);
        }else{
          book[field]=choose([id,field],name+' · '+field,a?.[field],l[field],r[field]);
        }
      }
    }else book=choose(id,name,a,l,r);
    if(book) merged.push(book);
  }
  const done=[...new Set([...base.done,...local.done,...remote.done])].filter(k=>
    choose(k,k,base.done.includes(k),local.done.includes(k),remote.done.includes(k))).sort();
  return {data:{books:merged,done},conflicts};
}
async function syncOneShelf(token,secret){
  if(!secret){ const e=Error('暗号化の合言葉を設定してください'); e.needSecret=true; throw e; }
  cloudStep(10,'同期先を確認中');
  let repo;
  try{
    repo=await cloudRequest('',token);
  }catch(e){
    if(e.status===404){
      const err=Error('同期先リポジトリ（nanachi10-bookshelf-private-backup）にアクセスできません。トークンの対象リポジトリにこのリポジトリが含まれているか確認してください');
      err.status=404; err.needAuth=true; throw err;
    }
    throw e;
  }
  if(repo.private!==true) throw Error('同期先の非公開設定を確認してください（Private にしてください）');
  const branch=repo.default_branch||'main';
  const path='/contents/live-shelf.json';
  const baseRecord=JSON.parse(localStorage.getItem(cloudBaseKey)||'null');
  let file=null, remote={books:[],done:[]}, wasEncrypted=false, missingRemote=false;
  cloudStep(30,'最新データを取得中');
  try{
    file=await cloudRequest(path+'?ref='+encodeURIComponent(branch),token);
  }catch(e){
    if(e.status===404||e.status===409){ missingRemote=true; }
    else throw e;
  }
  if(file){
    if(baseRecord?.sha===file.sha&&baseRecord?.enc===cloudEncTag){
      remote=baseRecord.data;
      wasEncrypted=true;
      cloudStep(55,'変更なし・照合を準備中');
    }else{
      cloudStep(45,'データを復号中');
      const blob=file.content?file:await cloudRequest('/git/blobs/'+file.sha,token);
      const bytes=b64ToBytes(blob.content);
      const parsed=JSON.parse(new TextDecoder().decode(bytes));
      const dec=await decryptShelfPayload(parsed,secret);
      remote=dec.data;
      wasEncrypted=dec.wasEncrypted;
    }
  }
  await stateJob(async()=>{
    cloudStep(70,'PC・スマホの棚を照合中');
    if(shelfChangedInOtherTab) throw Error('別タブで更新されました。再読み込みしてください');
    if(store.bad||store.blocked.size) throw Error('保存データの復旧が必要です');
    const disk=await store.get(KEY);
    if(!cloudEq((disk||[]).map(normalize),books.map(normalize))) throw Error('他のタブで変更されました。再読み込みしてください');
    const local=cloudData(shelfBackup());
    const {data,conflicts}=cloudMerge(baseRecord?.data||{books:[],done:[]},local,remote);
    cloudConflicts=conflicts;
    if(conflicts.length){cloudStatus('同期の違いを確認',70,'同じ本の同じ項目に違いがあります');return;}
    let sha=file?file.sha:null;
    const mustWrite=missingRemote||!wasEncrypted||!cloudEq(data,remote);
    if(mustWrite){
      cloudStep(82,'端末内で暗号化中');
      const envelope=await encryptShelfPayload({app:'bookshelf',version:3,...data},secret);
      const raw=new TextEncoder().encode(JSON.stringify(envelope));
      const body={message:'本棚を暗号化同期',content:bytesToB64(raw)};
      if(sha){ body.sha=sha; body.branch=branch; }
      cloudStep(92,'同期先へ保存中');
      const put=await cloudRequest(path,token,{method:'PUT',body:JSON.stringify(body)});
      sha=put.content.sha;
    }
    if(!cloudEq(data,local)){
      cloudStep(96,'この端末へ反映中');
      if(!await writeShelfState(data.books,{...metaSnapshot(),done:data.done})) throw Error('この端末に保存できませんでした');
      render();
    }
    if(baseRecord?.sha!==sha||baseRecord?.enc!==cloudEncTag){
      localStorage.setItem(cloudBaseKey,JSON.stringify({sha,enc:cloudEncTag,data}));
    }
    cloudNeedAuth=false;cloudNeedSecret=false;
    cloudChoices={};
    cloudStatus('同期済み',100,`同期済み · ${data.books.length}冊（暗号化有効）`);
  });
}
async function runShelfSync(){
  if(!cloudReady||cloudBusy) return;
  const token=localStorage.getItem(cloudTokenKey);
  if(!token) return;
  const secret=localStorage.getItem(cloudSecretKey)||'';
  cloudBusy=true;
  try{
    if(!navigator.onLine) throw Error('オフライン · 同期待ち');
    const job=async()=>{
      try{ await syncOneShelf(token,secret); }
      catch(e){
        if(e.status===409){
          await new Promise(r=>setTimeout(r,400));
          await syncOneShelf(token,secret);
        }else throw e;
      }
    };
    if(navigator.locks) await navigator.locks.request('bookshelf:cloud',job);
    else await job();
  }catch(e){
    cloudNeedAuth=!!e.needAuth;
    cloudNeedSecret=!!e.needSecret;
    const msg=e.status===409?'他の端末の更新と衝突しました（'+((e.apiMsg&&e.apiMsg.slice(0,40))||'再試行してください')+'）':e.message;
    cloudStatus(msg,cloudPct,msg);
  }finally{cloudBusy=false;}
}
function importPairingHash(){
  if(!location.hash||!location.hash.startsWith('#pair=')) return false;
  const raw=location.hash.slice(6);
  try{ history.replaceState(null,'',location.pathname+location.search); }catch(e){}
  try{
    const obj=JSON.parse(new TextDecoder().decode(b64UrlToBytes(raw)));
    if(typeof obj?.t!=='string'||!obj.t.startsWith('github_pat_')||typeof obj?.s!=='string'||obj.s.length<4){
      toast('接続用QRコードの内容を確認してください',true); return false;
    }
    localStorage.setItem(cloudTokenKey,obj.t);
    localStorage.setItem(cloudSecretKey,obj.s);
    cloudNeedAuth=false; cloudNeedSecret=false;
    toast('接続設定を取り込みました。同期します…');
    return true;
  }catch(e){
    toast('接続用QRコードを読み込めませんでした',true);
    return false;
  }
}
function initCloudShelf(){
  cloudReady=true;
  importPairingHash();
  window.addEventListener('storage',event=>{
    if(event.key!==KEY||!localStorage.getItem(cloudTokenKey)) return;
    shelfChangedInOtherTab=true;
    if(!sheetOpen) location.reload();
    else cloudStatus('別タブで更新 · 再読み込み');
  });
  document.getElementById('cloudstatus').onclick=openCloudShelf;
  if(localStorage.getItem(cloudTokenKey)){cloudStatus('同期中');scheduleShelfSync();}
  setInterval(()=>{if(!document.hidden) scheduleShelfSync();},30000);
  window.addEventListener('online',scheduleShelfSync);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden) scheduleShelfSync();});
}
function openCloudPair(){
  const token=localStorage.getItem(cloudTokenKey)||'';
  const secret=localStorage.getItem(cloudSecretKey)||'';
  if(!token||!secret) return toast('先にこの端末で接続を完了してください',true);
  const payload=bytesToB64Url(new TextEncoder().encode(JSON.stringify({t:token,s:secret})));
  const pairUrl=location.origin+location.pathname+'#pair='+payload;
  const svg=makeQrSvg(pairUrl);
  openWith('<h2>スマホ（別端末）をつなぐ</h2>'+
    '<p class="meta">スマホのカメラで下のQRコードを読み取って開くだけで、接続用トークンと合言葉が自動で入り同期が始まります（QRコードはこの端末内で生成しており外部に送信されません）。</p>'+
    (svg||'<p class="meta" style="color:var(--alert)">合言葉が長すぎてQRコードに収まりませんでした。下のボタンからリンクをコピーしてください。</p>')+
    '<p class="meta" style="color:var(--alert)">※このQRコードには接続鍵と合言葉が含まれます。他人に見せないでください。</p>'+
    '<div class="menu"><button id="paircopy">接続リンクをコピー</button><button id="pairback">戻る</button></div>');
  document.getElementById('paircopy').onclick=async()=>{
    try{ await navigator.clipboard.writeText(pairUrl); toast('接続リンクをコピーしました'); }
    catch(e){ toast('コピーできませんでした',true); }
  };
  document.getElementById('pairback').onclick=openCloudShelf;
}
function openCloudShelf(){
  const connected=!!localStorage.getItem(cloudTokenKey);
  const hasSecret=!!localStorage.getItem(cloudSecretKey);
  const needTokenInput=!connected||cloudNeedAuth;
  const needSecretInput=!connected||!hasSecret||cloudNeedSecret;
  const display=v=>v===undefined?'削除':typeof v==='object'?JSON.stringify(v):String(v);
  const statusText=cloudDetail||(cloudMessage+(hasSecret&&!cloudNeedSecret?'（暗号化有効）':''));
  openWith('<h2>PC・スマホと自動同期</h2>'+
    (connected?`<div class="cloud-box"><div class="cloud-row"><span id="cloudmessage" role="status">${esc(statusText)}</span><strong id="cloudpct">${cloudPct}%</strong></div><div class="cloud-track"><div id="cloudbar" class="cloud-fill" style="width:${cloudPct}%"></div></div></div>`:
    '<p class="meta">初回だけ、各端末を非公開の本棚に接続します。棚データは端末内で AES-256-GCM 暗号化してから保存されるため、GitHub上にも平文は残りません。</p><p class="meta">GitHubで対象を <b>nanachi10-bookshelf-private-backup</b> だけにし、Contents を Read and write に設定してください。</p><p class="meta"><a href="https://github.com/settings/personal-access-tokens/new?name=Bookshelf%20sync&amp;contents=write" target="_blank" rel="noopener noreferrer">GitHubで接続用トークンを作成</a></p>')+
    (needTokenInput?'<div class="field"><label class="lab" for="cloudaccess">この端末の接続用トークン（Fine-grained PAT）</label><input id="cloudaccess" type="password" autocomplete="off" placeholder="github_pat_..."></div>':'')+
    (needSecretInput?'<div class="field"><label class="lab" for="cloudsecret">暗号化の合言葉（PCとスマホで同じものを入力）</label><input id="cloudsecret" type="password" autocomplete="off" placeholder="8文字以上を推奨"></div>':'')+
    (cloudConflicts.length?'<div class="lab">違いのある項目（'+cloudConflicts.length+'件）</div><div class="acts" style="margin:6px 0 10px"><button class="ghost2" id="conflictalllocal">すべて「この端末」にする</button><button class="ghost2" id="conflictallremote">すべて「同期先」にする</button></div>':'')+
    cloudConflicts.map((c,i)=>'<div class="field"><label class="lab">'+esc(c.label)+'</label><select data-conflict="'+i+'" style="width:100%"><option value="">選んでください</option><option value="local">この端末：'+esc(display(c.local))+'</option><option value="remote">同期先：'+esc(display(c.remote))+'</option></select></div>').join('')+
    '<div class="menu"><button id="cloudgo">'+(connected?'今すぐ同期':'接続して同期')+'</button>'+(connected&&hasSecret&&!cloudNeedAuth&&!cloudNeedSecret?'<button id="cloudpair">スマホ（別端末）をつなぐQRを表示</button>':'')+(connected?'<button id="cloudstop">この端末の接続を解除</button>':'')+'</div>');
  const shown=cloudConflicts.slice();
  const pickAll=side=>{
    card.querySelectorAll('[data-conflict]').forEach(el=>{ el.value=side; });
    toast('すべて「'+(side==='local'?'この端末':'同期先')+'」を選びました。「今すぐ同期」で反映します');
  };
  const allLocalBtn=document.getElementById('conflictalllocal');
  if(allLocalBtn) allLocalBtn.onclick=()=>pickAll('local');
  const allRemoteBtn=document.getElementById('conflictallremote');
  if(allRemoteBtn) allRemoteBtn.onclick=()=>pickAll('remote');
  const pairBtn=document.getElementById('cloudpair');
  if(pairBtn) pairBtn.onclick=openCloudPair;
  document.getElementById('cloudgo').onclick=async()=>{
    const tokenField=document.getElementById('cloudaccess');
    if(tokenField){
      const token=tokenField.value.trim();
      if(!connected||token){
        if(!token.startsWith('github_pat_')) return toast('Fine-grained token を入力してください');
        localStorage.setItem(cloudTokenKey,token);tokenField.value='';
        cloudNeedAuth=false;
      }
    }
    const secretField=document.getElementById('cloudsecret');
    if(secretField){
      const secret=secretField.value;
      if(!hasSecret||cloudNeedSecret||secret){
        if(secret.length<4) return toast('暗号化の合言葉を4文字以上で入力してください');
        localStorage.setItem(cloudSecretKey,secret);secretField.value='';
        cloudNeedSecret=false;
      }
    }
    for(const el of card.querySelectorAll('[data-conflict]')){
      if(!el.value) return toast('違いのある項目を選んでください');
      cloudChoices[shown[Number(el.dataset.conflict)].signature]=el.value;
    }
    await runShelfSync();openCloudShelf();
  };
  if(connected) document.getElementById('cloudstop').onclick=()=>{
    if(cloudBusy)return toast('同期完了後に解除できます');
    localStorage.removeItem(cloudTokenKey);localStorage.removeItem(cloudSecretKey);localStorage.removeItem(cloudBaseKey);
    cloudNeedAuth=false;cloudNeedSecret=false;
    cloudChoices={};cloudConflicts=[];cloudStatus('端末を接続');closeSheet();
  };
}
