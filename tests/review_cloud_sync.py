from pathlib import Path
import json,base64,threading,functools,sys
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from playwright.sync_api import sync_playwright, expect
ROOT=Path(__file__).resolve().parents[1]
server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(SimpleHTTPRequestHandler,directory=ROOT))
threading.Thread(target=server.serve_forever,daemon=True).start()
url='http://127.0.0.1:%d/'%server.server_port
def book(work,vol):
 return dict(isbn='M'+work+str(vol),title=work+' '+str(vol),series=work,vol=vol,author='作家',added=vol)
original=[book('乙',2),book('甲',10),book('甲',2),book('甲',1)]
# Start with legacy plaintext on remote to verify automatic migration to encrypted envelope
db=dict(data=dict(app='bookshelf',version=3,books=original,done=[]),sha='1',missing=False)
def api(route):
 req=route.request
 if '/contents/' not in req.url: body={'private':True}
 elif req.method=='PUT':
  inp=req.post_data_json
  if not db['missing'] and inp.get('sha')!=db['sha']:return route.fulfill(status=409)
  db.update(data=json.loads(base64.b64decode(inp['content'])),sha=str(int(db['sha'])+1),missing=False)
  body={'content':{'sha':db['sha']}}
 else:
  if db['missing']:return route.fulfill(status=404,json={'message':'Not Found'})
  body=dict(sha=db['sha'],content=base64.b64encode(json.dumps(db['data']).encode()).decode())
 route.fulfill(json=body)
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=str(Path.home()/'AppData/Local/ms-playwright/chromium-1208/chrome-win64/chrome.exe'))
 pages=[]
 for opts in ({},pw.devices['Pixel 7']):
  ctx=b.new_context(service_workers='block',**opts)
  ctx.route('https://api.github.com/**',api)
  p=ctx.new_page();p.goto(url,wait_until='domcontentloaded')
  p.locator('#cloudstatus').click()
  p.locator('#cloudaccess').fill('github_pat_fixture')
  p.locator('#cloudsecret').fill('test-passphrase-1234')
  p.locator('#cloudgo').click()
  expect(p.locator('#cloudstatus')).to_have_text('同期済み')
  p.evaluate('closeSheet()')
  pages.append(p)
 # Remote payload must be encrypted after first sync (no plaintext titles/notes)
 assert db['data'].get('enc')=='aes-gcm-v1',db['data']
 raw_remote=json.dumps(db['data'],ensure_ascii=False)
 assert '甲' not in raw_remote and '作家' not in raw_remote,raw_remote
 pc,mobile=pages
 for p in pages:
  ids=p.locator('.coverwall .book').evaluate_all('(els)=>els.map(e=>e.dataset.isbn)')
  assert [v for v in ids if '甲' in v]==['M甲1','M甲2','M甲10'],ids
  p.locator('[data-layout="spine"]').click();assert p.locator('.book.spine').count()==4
  p.locator('.book.spine').first.click();assert p.locator('#sheet').is_visible();p.evaluate('closeSheet()')
  p.locator('[data-layout="series"]').click();assert p.locator('#main .series').count()==2
 def change(p,js):p.evaluate(js)
 def sync(p):p.evaluate('runShelfSync()')
 change(pc,"changeBooks(bs=>[...bs,{...bs[0],isbn:'Mnew',title:'新しい本'}])");sync(pc);sync(mobile)
 assert mobile.evaluate("books.some(b=>b.isbn==='Mnew')")
 assert '新しい本' not in json.dumps(db['data'],ensure_ascii=False)
 change(pc,"changeBooks(bs=>bs.map((b,i)=>i?b:{...b,note:'PCメモ'}))")
 change(mobile,"changeBooks(bs=>bs.map((b,i)=>i?b:{...b,rate:4}))")
 sync(pc);sync(mobile);sync(pc)
 assert pc.evaluate("books[0].rate===4 && books[0].note==='PCメモ'")
 assert 'PCメモ' not in json.dumps(db['data'],ensure_ascii=False)
 change(mobile,"changeBooks(bs=>bs.filter(b=>b.isbn!=='Mnew'))");sync(mobile);sync(pc)
 assert not pc.evaluate("books.some(b=>b.isbn==='Mnew')")
 change(mobile,"changeBooks(bs=>bs.map((b,i)=>i?b:{...b,note:'mobile'}))")
 change(pc,"changeBooks(bs=>bs.map((b,i)=>i?b:{...b,note:'desktop'}))")
 sync(pc);sync(mobile);expect(mobile.locator('#cloudstatus')).to_have_text('同期の違いを確認')
 mobile.locator('#cloudstatus').click();mobile.locator('[data-conflict]').select_option('local');mobile.locator('#cloudgo').click()
 expect(mobile.locator('#cloudstatus')).to_have_text('同期済み');sync(pc);assert pc.evaluate("books[0].note==='mobile'")
 # Wrong passphrase must fail cleanly without leaking/corrupting
 ctx_bad=b.new_context(service_workers='block')
 ctx_bad.route('https://api.github.com/**',api)
 p_bad=ctx_bad.new_page();p_bad.goto(url,wait_until='domcontentloaded')
 p_bad.locator('#cloudstatus').click()
 p_bad.locator('#cloudaccess').fill('github_pat_fixture')
 p_bad.locator('#cloudsecret').fill('wrong-secret')
 p_bad.locator('#cloudgo').click()
 expect(p_bad.locator('#cloudstatus')).to_contain_text('合言葉が一致しません')
 # Empty remote (404) should create live-shelf.json encrypted on first sync
 # Open pages sync every 30s; one of them could recreate the emptied remote with its own key first.
 for old in [*pages,p_bad]:
  old.evaluate('()=>{cloudReady=false}');old.wait_for_function('!cloudBusy')
 db['missing']=True
 ctx_new=b.new_context(service_workers='block')
 ctx_new.route('https://api.github.com/**',api)
 p_new=ctx_new.new_page();p_new.goto(url,wait_until='domcontentloaded')
 p_new.locator('#cloudstatus').click()
 p_new.locator('#cloudaccess').fill('github_pat_fixture')
 p_new.locator('#cloudsecret').fill('fresh-secret-9999')
 p_new.locator('#cloudgo').click()
 expect(p_new.locator('#cloudstatus')).to_have_text('同期済み')
 assert not db['missing'] and db['data'].get('enc')=='aes-gcm-v1'
 # Verify recommendations & 0ms local suggest/ISBN lookup
 p_rec=pc
 p_rec.locator('#more').click()
 p_rec.locator('#recommend').click()
 expect(p_rec.locator('#card h2')).to_have_text('新しい本のおすすめ')
 expect(p_rec.locator('#recfirst .hit').first).to_be_visible()
 p_rec.evaluate('closeSheet()')
 p_rec.locator('#find').click()
 p_rec.locator('#fq').fill('魔男のイチ')
 expect(p_rec.locator('#fpre .chip').first).to_contain_text('魔男のイチ')
 print('E2EE sync, plaintext migration, wrong-secret rejection, 404 init, recommendations & local suggest passed.')
