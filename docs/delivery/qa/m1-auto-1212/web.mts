import assert from 'node:assert/strict';
import {execFileSync as exec} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {withBrowserSandbox} from '../milestone-1-completion-2026-12-10/qa/browser-sandbox.mts';
import {withTx} from '../../../../apps/api/src/db/pool';
import {loadActor} from '../../../../apps/api/src/modules/identity/actor';
import {reviseListing,publishListing} from '../../../../apps/api/src/modules/catalog/listings';
import {CATALOG_IDS,SANDBOX_IDS} from '../../../../apps/api/src/sandbox/seed';
import {runA07} from '../../../qa/a07-live-checkout.mts';
import {assertRunIdentity} from '../../../../apps/api/src/ops/truncate';
const source=exec('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
exec('git',['diff','--exit-code','HEAD','--','apps','packages'],{stdio:'ignore'});
const mode=process.argv[2], label=process.argv[3];
assert(['price','peanut','town','retry','anyway','remove','tabs','lost','keyboard','finance','cross','move','pre401','post401'].includes(mode));
assert(/^[a-z0-9-]+$/.test(label)&&label);
const directory=resolve('docs/delivery/qa/m1-auto-1212',label);
mkdirSync(directory);
const name='ocp-auto-'+randomUUID();
const report:any={source,mode,surface:'Windows browser, fake payments, fresh retained PostgreSQL 16',status:'BLOCKED',steps:[],posts:[],stage:'database',at:new Date().toISOString()};
const docker=(...args:string[])=>exec('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const id=docker('run','--pull=never','-d','--name',name,'-p','127.0.0.1::5432','-e','POSTGRES_HOST_AUTH_METHOD=trust','postgis/postgis:16-3.4');
assert(/^[a-f0-9]{64}$/.test(id));
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
try {
 const port=docker('port',id,'5432/tcp').match(/^127\.0\.0\.1:(\d+)$/)?.[1];assert(port);
 for(let i=0;i<60;i++){try{docker('exec',id,'pg_isready','-h','127.0.0.1','-U','postgres');break}catch{await wait(500)}}
 const db='postgres://postgres@127.0.0.1:'+port+'/postgres';
 Object.assign(process.env,{APP_ENV:'sandbox',PAYMENT_PROVIDER:'fake',KEEP_TEST_DB:'1',DATABASE_URL_TEST_ADMIN:db,DATABASE_URL:db,RESTORE_FENCE:'0'});
 const firefox=mode==='tabs';
 report.stage='browser startup';
 await withBrowserSandbox(async({browser,webUrl,apiUrl,build,pool,owner})=>{
  await assertRunIdentity(pool,owner);
  Object.assign(report,{build,engine:browser.version(),database:owner.dbName});
  const ctx=await browser.newContext();
  const snapshot=async()=>({orders:(await pool.query('SELECT id,status,maker_id FROM seller_orders ORDER BY id')).rows,stock:(await pool.query('SELECT listing_id,on_hand,held FROM stock_items ORDER BY listing_id')).rows,attempts:(await pool.query('SELECT count(*)::int AS n FROM payment_attempts')).rows[0].n});
  report.before=await snapshot();assert(!report.before.orders.length);
  const cards=new Set<string>();
  ctx.on('request',r=>{if(r.method()==='POST'&&r.url()===apiUrl+'/v1/checkouts'){
    const body=r.postDataJSON();report.posts.push(body.clientIntentId);
    if(body.paymentMethodRef)cards.add(body.paymentMethodRef);
  }});
  const p=await ctx.newPage();p.setDefaultTimeout(12000);
  const btn=(n:string,page=p)=>page.getByRole('button',{name:n,exact:true});
  const snap=async(n:string)=>{await p.screenshot({path:directory+'/'+n+'.png',fullPage:true});report.steps.push(n)};
  const sign=async(page:any)=>{await page.goto(webUrl+'/en/sign-in');await page.getByRole('button',{name:/Buyer One/}).click();await page.getByText(new RegExp(build)).waitFor();await page.getByRole('heading',{name:'Desserts near you'}).waitFor()};
  const add=async(n:string,page=p)=>{await page.getByRole('link',{name:n,exact:true}).click();await btn('Add to basket',page).click();await page.getByText('Added to basket',{exact:true}).waitFor()};
  const cart=async(page=p)=>{await page.locator('nav').getByRole('link',{name:/^Basket/}).click();await btn('Set up a test card',page).click();await btn('Review',page).waitFor()};
  const review=async(page=p)=>{await btn('Review',page).click();await page.getByRole('heading',{name:'Review your request',exact:true}).waitFor()};
  const change=async(...args:string[])=>runA07([...args,'--origin',apiUrl]);
  try{
   report.stage='sign in';await sign(p);
   report.stage='add';const b='Brownie tray',g='Ghorayeba box';
   if(firefox){
    const q=await ctx.newPage();q.setDefaultTimeout(12000);await sign(q);
    assert.equal(await p.evaluate(()=>typeof navigator.locks),'undefined');
    await Promise.all([add(g,p),add(g,q)]);
    await Promise.all([cart(p),cart(q)]);await Promise.all([review(p),review(q)]);
    await snap('two-tabs');
    report.stage='two submits';await Promise.all([p,q].map(page=>btn('Place request',page).click()));
    for(const page of [p,q])await page.getByRole('heading',{name:'Your requests',exact:true}).waitFor();
    assert.equal((await snapshot()).orders.length,1);assert.equal(new Set(report.posts).size,1);
   }else{
    await add(b);
    if(['remove','price'].includes(mode)){await p.goto(webUrl+'/en');await add(g)}
    await cart();report.stage='review';
    const outage=['retry','anyway','remove'].includes(mode);
    let failed=0;
    if(outage)await ctx.route('**/v1/checkout-intents/recent**',async r=>{if(r.request().method()==='GET'){failed++;await r.abort('failed')}else await r.continue()});
    if(mode==='town')await change('town','Towson');
    if(mode.endsWith('401'))await ctx.route('**/v1/checkouts',async r=>{
      if(r.request().method()!=='POST'||report.denied)return r.continue();
      if(mode==='post401'){const res=await r.fetch({maxRedirects:0});assert.equal(res.status(),201)}
      report.atDenial=await snapshot();report.denied=true;
      await r.fulfill({status:401,headers:{'access-control-allow-origin':webUrl,'content-type':'application/json'},body:JSON.stringify({error:{code:'unauthenticated'}})});
    });
    if(mode==='lost')await ctx.route('**/v1/checkouts',async r=>{
      if(r.request().method()!=='POST')return r.continue();
      const response=await r.fetch({maxRedirects:0});
      report.withheldStatus=response.status();report.durable=await snapshot();await r.abort('failed');
    });
    await review();
    if(outage){
     await p.getByText("We couldn't check for an earlier request.",{exact:true}).waitFor();
     assert(failed>0);report.blockedLookups=failed;assert.equal(await btn('Place request').count(),0);
     await btn('Send anyway').waitFor();await btn('Try again').waitFor();await snap('unavailable');
     assert.equal(report.posts.length,0);assert.deepEqual(await snapshot(),report.before);
     report.stage='outage recovery';
     if(mode==='anyway')await btn('Send anyway').click();
     else{
      await ctx.unroute('**/v1/checkout-intents/recent**');
      if(mode==='remove'){await btn('Remove Brownie tray').click();await btn('Send anyway').waitFor({state:'hidden'});assert(!report.posts.length);await review()}
      else await btn('Try again').click();
      await btn('Place request').waitFor();assert(!report.posts.length);await snap('fresh-review');await btn('Place request').click();
     }
    }else if(mode.endsWith('401')){
     report.stage='denial';await btn('Place request').click();
     await p.getByRole('link',{name:'Sign in',exact:true}).first().or(p.getByRole('button',{name:/Buyer One/})).first().waitFor();
     assert.equal(report.atDenial.orders.length,mode==='post401'?1:0);
     await snap('signed-out');report.stage='same buyer signs in';await sign(p);
     await p.locator('nav').getByRole('link',{name:/^Basket/}).click();
     await p.getByRole('heading',{name:'Your requests',exact:true}).waitFor({timeout:25000});
     assert.equal(new Set(report.posts).size,1);
     assert.deepEqual((await pool.query('select client_intent_id from checkout_sessions')).rows,[{client_intent_id:report.posts[0]}]);
    }else if(mode==='lost'){
     await btn('Place request').click();
     await btn('Recover earlier request').waitFor();await snap('lost-reply');
     await btn('Recover earlier request').click();
     await p.getByRole('heading',{name:'Your requests',exact:true}).waitFor({timeout:30000});
     await p.getByRole('button',{name:'Continue browsing'}).waitFor();
     assert.equal(report.withheldStatus,201);assert.equal(report.durable.orders.length,1);
     await p.reload();await p.getByRole('button',{name:'Continue browsing'}).waitFor();
     assert.deepEqual(await snapshot(),report.durable);assert.equal(report.posts.length,1);
    }else if(mode==='finance'){
     await btn('Place request').click();
     await p.getByRole('heading',{name:'Your requests',exact:true}).waitFor();
     await change('decide',report.posts[0]);
     const confirmed=await snapshot();report.confirmed=confirmed;assert.equal(confirmed.orders[0].status,'confirmed');assert.equal(confirmed.attempts,1);
     report.stage='finance';const staff=await browser.newContext();
     try{
      const f=await staff.newPage();f.setDefaultTimeout(18000);
      await f.goto(webUrl+'/en/sign-in');await f.getByRole('button',{name:/Founder A/}).click();
      await f.waitForURL(url=>url.pathname==='/en/ops'||url.pathname==='/en');
      await f.goto(webUrl+'/en/ops');await f.getByLabel('Order ID',{exact:true}).fill(confirmed.orders[0].id);
      await btn('Money trail',f).click();await f.getByText('Journal entries',{exact:true}).first().waitFor();
      const txt=(await f.locator('body').innerText()).replace(/[\u2066-\u2069]/g,'');
      report.amounts={charge:txt.includes('$21.20'),payable:txt.includes('$16.80')};
      await f.screenshot({path:directory+'/trail.png',fullPage:true});
      report.days=[];
      for(const [day,h] of [['2026-03-08',23],['2026-11-01',25],['2026-12-07',24],['2026-12-07',24]] as const){
       report.stage='reconciliation '+day;
       await f.locator('input[type=date]').fill(day);
       const prior=await f.locator('.ops-run dd').first().textContent({timeout:300}).catch(()=>null);
       await btn('Run reconciliation',f).click();
       await f.waitForFunction(old=>{const el=document.querySelector('.ops-run dd');return el&&el.textContent!==old},prior);
       const values=await f.locator('.ops-run dd').allTextContents();
       const times=await f.locator('.ops-run time').evaluateAll(ts=>ts.map(t=>t.getAttribute('datetime')!));
       assert.equal((Date.parse(times[1])-Date.parse(times[0]))/3600000,h);assert(values.includes(day));assert(values.includes('America/New_York'));
       report.days.push({day,h,values,times});await f.locator('.ops-run').screenshot({path:directory+'/day-'+report.days.length+'.png'});
      }
      assert.deepEqual(await snapshot(),confirmed);assert(report.amounts.charge&&report.amounts.payable);
      report.after=await snapshot();report.status='PASS';return;
     }finally{await staff.close()}
    }else if(mode==='keyboard'){
     await btn('Place request').waitFor();report.focus=[];
     for(let i=0;i<45;i++){
      await p.keyboard.press('Tab');
      const current=await p.evaluate(()=>{const el=document.activeElement as HTMLElement;const s=getComputedStyle(el);return {name:el.innerText?.slice(0,48),visible:el.matches(':focus-visible'),outline:s.outlineStyle,width:s.outlineWidth}});
      report.focus.push(current);if(current.name==='Place request')break;
     }
     assert.equal(report.focus.at(-1).name,'Place request');assert(report.focus.at(-1).visible);
     await snap('keyboard-focus');await p.keyboard.press('Enter');
    }else if(mode==='town'){
     await p.locator('.review-panel').getByText(/Towson/).first().waitFor();assert(!report.posts.length);await snap('new-town');
    }else{
     await btn('Place request').waitFor();await snap('original');report.stage='maker update';
     if(mode==='cross'){
      await withTx(pool,async tx=>{
       const now=new Date('2026-12-07T15:00:01Z');
       const actor=await loadActor(tx,SANDBOX_IDS.people.makerA,now);
       await reviseListing(tx,actor,CATALOG_IDS.listings.brownies,{crossContact:['sesame','peanut']},now);
       await publishListing(tx,actor,CATALOG_IDS.listings.brownies,now);
      });
     }else if(mode==='move')await change('town','Towson');
     else await change(...(mode==='price'?['price','2200']:['peanut','on']));
     await btn('Place request').click();report.stage='changed offer';
     await btn('Review updated offer').waitFor();await snap('changed');
     const body=(await p.locator('body').innerText()).replace(/[\u2066-\u2069]/g,'');
     if(mode==='price'){assert(body.includes('$20.00')&&body.includes('$22.00'))}else if(mode==='cross')assert(/possible cross-contact with: peanut/i.test(body));
     else if(mode==='move')assert(body.includes('Perry Hall')&&body.includes('Towson'));
     else assert(/now lists: peanut/i.test(body));
     const pre=await snapshot();report.preAssent=pre;assert.equal(pre.orders.length,mode==='price'?1:0);assert.equal(pre.attempts,0);
     await btn('Review updated offer').click();await btn('Place request').waitFor();await snap('revision');assert.deepEqual(await snapshot(),pre);
     await btn('Place request').click();
     await p.waitForFunction(()=>!document.querySelector('.review-panel'));
     for(let i=0;i<60 && (await snapshot()).orders.length===pre.orders.length;i++)await wait(250);
     assert.equal(report.posts.length,2);assert.equal(cards.size,1);report.sameOriginalCard=true;
     assert.notEqual(report.posts[0],report.posts[1]);
    }
    if(mode!=='town'){report.stage='receipt';await p.getByRole('heading',{name:'Your requests',exact:true}).waitFor();await snap('receipt')}
   }
   report.after=await snapshot();assert.equal(report.after.orders.length,mode==='town'?0:mode==='price'?2:1);
   assert.equal(report.after.attempts,0);assert(report.after.orders.every((o:any)=>o.status==='held'));
   assert.equal(report.after.stock.reduce((n:number,x:any)=>n+x.held,0),firefox?2:report.after.orders.length);
   report.status='PASS';
  }catch(e:any){report.after=await snapshot();report.detail=e.message.split('\n')[0].slice(0,110);report.controls=await p.getByRole('button').allTextContents();throw e}
  finally{await ctx.close()}
 },{engine:firefox?'firefox':'chromium',evidenceDirectory:resolve(process.env.TEMP!,name)});
}catch(e:any){if(report.status==='PASS')report.status='BLOCKED';report.errorType=e.name;report.location=e.stack?.split('\n').find((l:string)=>l.includes('web.mts:'))?.split('web.mts:').pop();process.exitCode=1}
finally{docker('stop',id);writeFileSync(directory+'/result.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report))}
