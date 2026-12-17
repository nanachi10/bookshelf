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
let cloudNeedAuth=false,cloudNeedSecret=false;
const cloudEq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function cloudStatus(text){
  cloudMessage=text;
  const st=document.getElementById('cloudstatus');
  if(st) st.textContent=text;
  const el=document.getElementById('cloudmessage');
  if(el) el.textContent=text;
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
    signal:AbortSignal.timeout(18000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
  if(!response.ok){
    const err=new Error(response.status===401||response.status===403
      ?'同期トークンの有効期限または権限を確認してください'
      :response.status===404?'同期先のファイルまたはリポジトリが見つかりません'
      :'同期を再試行します（HTTP '+response.status+'）');
    err.status=response.status;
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
        book[field]=field==='cover'&&!cloudEq(a?.cover,l.cover)&&!cloudEq(a?.cover,r.cover)?(r.cover||l.cover||''):choose([id,field],name+' · '+field,a?.[field],l[field],r[field]);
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
  const repo=await cloudRequest('',token);
  if(repo.private!==true) throw Error('同期先の非公開設定を確認してください');
  const path='/contents/live-shelf.json';
  const baseRecord=JSON.parse(localStorage.getItem(cloudBaseKey)||'null');
  let file=null, remote={books:[],done:[]}, wasEncrypted=false, missingRemote=false;
  try{
    file=await cloudRequest(path+'?ref=main',token);
  }catch(e){
    if(e.status===404){ missingRemote=true; }
    else throw e;
  }
  if(file){
    if(baseRecord?.sha===file.sha&&baseRecord?.enc===cloudEncTag){
      remote=baseRecord.data;
      wasEncrypted=true;
    }else{
      const blob=file.content?file:await cloudRequest('/git/blobs/'+file.sha,token);
      const bytes=b64ToBytes(blob.content);
      const parsed=JSON.parse(new TextDecoder().decode(bytes));
      const dec=await decryptShelfPayload(parsed,secret);
      remote=dec.data;
      wasEncrypted=dec.wasEncrypted;
    }
  }
  await stateJob(async()=>{
    if(shelfChangedInOtherTab) throw Error('別タブで更新されました。再読み込みしてください');
    if(store.bad||store.blocked.size) throw Error('保存データの復旧が必要です');
    const disk=await store.get(KEY);
    if(!cloudEq((disk||[]).map(normalize),books.map(normalize))) throw Error('他のタブで変更されました。再読み込みしてください');
    const local=cloudData(shelfBackup());
    const {data,conflicts}=cloudMerge(baseRecord?.data||{books:[],done:[]},local,remote);
    cloudConflicts=conflicts;
    if(conflicts.length){cloudStatus('同期の違いを確認');return;}
    let sha=file?file.sha:null;
    const mustWrite=missingRemote||!wasEncrypted||!cloudEq(data,remote);
    if(mustWrite){
      const envelope=await encryptShelfPayload({app:'bookshelf',version:3,...data},secret);
      const raw=new TextEncoder().encode(JSON.stringify(envelope));
      const body={message:'本棚を暗号化同期',branch:'main',content:bytesToB64(raw)};
      if(sha) body.sha=sha;
      const put=await cloudRequest(path,token,{method:'PUT',body:JSON.stringify(body)});
      sha=put.content.sha;
    }
    if(!cloudEq(data,local)){
      if(!await writeShelfState(data.books,{...metaSnapshot(),done:data.done})) throw Error('この端末に保存できませんでした');
      render();
    }
    if(baseRecord?.sha!==sha||baseRecord?.enc!==cloudEncTag){
      localStorage.setItem(cloudBaseKey,JSON.stringify({sha,enc:cloudEncTag,data}));
    }
    cloudNeedAuth=false;cloudNeedSecret=false;
    cloudChoices={};cloudStatus('同期済み');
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
        if(e.status===409||e.status===422){
          await new Promise(r=>setTimeout(r,250));
          await syncOneShelf(token,secret);
        }else throw e;
      }
    };
    if(navigator.locks) await navigator.locks.request('bookshelf:cloud',job);
    else await job();
  }catch(e){
    cloudNeedAuth=!!e.needAuth;
    cloudNeedSecret=!!e.needSecret;
    cloudStatus(e.status===409||e.status===422?'他の端末の更新を再取得します':e.message);
  }finally{cloudBusy=false;}
}
function initCloudShelf(){
  cloudReady=true;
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
function openCloudShelf(){
  const connected=!!localStorage.getItem(cloudTokenKey);
  const hasSecret=!!localStorage.getItem(cloudSecretKey);
  const needTokenInput=!connected||cloudNeedAuth;
  const needSecretInput=!connected||!hasSecret||cloudNeedSecret;
  const display=v=>v===undefined?'削除':typeof v==='object'?JSON.stringify(v):String(v);
  openWith('<h2>PC・スマホで同じ本棚を使う</h2>'+
    (connected?'<p id="cloudmessage" role="status">'+esc(cloudMessage)+(hasSecret&&!cloudNeedSecret?'（暗号化有効）':'')+'</p>':
    '<p>初回だけ、各端末を非公開の本棚に接続します。棚データは端末内で AES-256-GCM 暗号化してから保存されるため、GitHub上にも平文は残りません。</p><p>GitHubで対象を <b>nanachi10-bookshelf-private-backup</b> だけにし、Contents を Read and write に設定してください。</p><p><a href="https://github.com/settings/personal-access-tokens/new?name=Bookshelf%20sync&amp;contents=write" target="_blank" rel="noopener noreferrer">GitHubで接続用トークンを作成</a></p>')+
    (needTokenInput?'<label>この端末の接続用トークン（Fine-grained PAT）<input id="cloudaccess" type="password" autocomplete="off" placeholder="github_pat_..."></label>':'')+
    (needSecretInput?'<label>暗号化の合言葉（PCとスマホで同じものを入力）<input id="cloudsecret" type="password" autocomplete="off" placeholder="8文字以上を推奨"></label>':'')+
    cloudConflicts.map((c,i)=>'<label>'+esc(c.label)+'<select data-conflict="'+i+'"><option value="">選んでください</option><option value="local">この端末：'+esc(display(c.local))+'</option><option value="remote">同期先：'+esc(display(c.remote))+'</option></select></label>').join('')+
    '<div class="menu"><button id="cloudgo">'+(connected?'今すぐ同期':'接続して同期')+'</button>'+(connected?'<button id="cloudstop">この端末の接続を解除</button>':'')+'</div>');
  const shown=cloudConflicts.slice();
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
