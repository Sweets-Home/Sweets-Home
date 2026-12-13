// Run from repository root against the owned native-server and matching local Next.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
(async()=>{
 const [build,intent]=process.argv.slice(2);
 assert.match(build,/^auto12-[a-f0-9]{8}$/);
 assert.match(intent,/^[a-f0-9-]{36}$/);
 const b=await chromium.launch({channel:'msedge',headless:true});
 let stage='start';
 try {
 const p=await b.newPage();
 p.setDefaultTimeout(15000);
 let posts=0;
 await p.route('**/*',r=>{
   const u=new URL(r.request().url());
   if(!['http://localhost:3200','http://127.0.0.1:33812'].includes(u.origin))return r.abort();
   if(u.pathname==='/v1/checkouts' && r.request().method()==='POST'){posts++;return r.abort()}
   return r.continue();
 });
 const btn=name=>p.getByRole('button',{name,exact:true});
 stage='sign-in';
 await p.goto('http://localhost:3200/en/sign-in');
 await p.getByText(new RegExp(build)).first().waitFor();
 stage='buyer';
 await p.getByRole('button',{name:/Buyer Two/}).click();
 stage='listing';
 await p.getByRole('link',{name:'Ghorayeba box',exact:true}).click();
 await btn('Add to basket').click();
 await p.getByText('Added to basket',{exact:true}).waitFor();
 stage='basket';
 await p.locator('nav').getByRole('link',{name:/^Basket/}).click();
 await btn('Set up a test card').click();
 await btn('Review').click();
 stage='warning';
 const view=p.getByRole('link',{name:'View it',exact:true});
 await view.waitFor();
 await p.getByText(/You already sent this request at/).first().waitFor();
 assert.ok((await view.getAttribute('href')).includes(intent));
 await btn('Send a new request').waitFor();
 assert.equal(posts,0);
 // Preserve the original screenshot when replaying the check.
 console.log('PASS warning, View it, Send a new request, zero checkout attempts', b.version());
 }catch{console.log('BLOCKED',stage);process.exitCode=1}finally{await b.close()}
})()
