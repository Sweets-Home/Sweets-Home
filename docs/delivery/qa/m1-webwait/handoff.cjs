// Dedicated, freshly confirmed synthetic pickup only. Keep all original orders intact.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const web='http://localhost:3200';
const api='http://127.0.0.1:33813';
const [id,build]=process.argv.slice(2);
assert.match(id,/^[0-9a-f-]{36}$/);
assert.match(build,/^nfix-[a-f0-9]{8}$/);
const dir=__dirname+'/'+id;
(async()=>{
 const b=await chromium.launch({channel:'msedge',headless:true});
 let stage='start';
 try {
  const connect=async persona=>{
   stage=persona;
   const p=await b.newPage({viewport:{width:1152,height:980}});
   p.setDefaultTimeout(20000);
   await p.route('**/*',r=>[api,web].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
   await p.goto(web+'/en/sign-in');
   await p.getByText(new RegExp(build)).first().waitFor();
   await p.getByRole('button',{name:new RegExp(persona)}).click();
   await p.waitForURL(u=>!u.pathname.includes('sign-in'));
   await p.goto(web+'/en/orders/'+id);
   await p.getByText(new RegExp(build)).first().waitFor();
   await p.getByRole('button',{name:'Confirm handoff',exact:true}).waitFor();
   return p;
  };
  const maker=await connect('Maker A');
  const buyer=await connect('Buyer One');
  fs.mkdirSync(dir);
  const message=maker.getByText('Waiting for the other party to confirm.',{exact:true});
  const confirm=p=>p.getByRole('button',{name:'Confirm handoff',exact:true}).click();
  stage='maker confirms first';
  await confirm(maker);
  await message.waitFor();
  await maker.screenshot({path:dir+'/waiting.png',fullPage:true});
  stage='buyer confirms';
  await confirm(buyer);
  stage='polling';
  await maker.getByText('Picked up',{exact:true}).first().waitFor();
  await buyer.getByText('Picked up',{exact:true}).first().waitFor();
  assert.equal(await message.count(),0);
  assert.equal(await maker.getByRole('button',{name:'Confirm handoff',exact:true}).count(),0);
  await maker.screenshot({path:dir+'/completed.png',fullPage:true});
  console.log('PASS',b.version(),id,'maker waited, both picked up, no stale message or duplicate action');
 } catch { console.log('BLOCKED or assertion failed at',stage);process.exitCode=1; }
 finally {await b.close()}
})();
