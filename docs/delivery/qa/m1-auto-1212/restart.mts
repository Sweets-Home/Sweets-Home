import {source} from './fixture.mts';
import {withOwnedSandboxDatabase} from '../../../../apps/api/src/sandbox/seed-cli';
import {seedWorld} from '../../../../apps/api/src/sandbox/seed';
import {withTx} from '../../../../apps/api/src/db/pool';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
const label=process.argv[2];assert(label&&/^[a-z0-9-]+$/.test(label));
const result=await withOwnedSandboxDatabase(async(pool,config,owner)=>{
 await withTx(pool,seedWorld);
 function phase(input:any){
   const out=execFileSync(process.execPath,['--import','tsx',fileURLToPath(new URL('./restart-phase.mts',import.meta.url))],{
   input:JSON.stringify({owner,input}),encoding:'utf8',timeout:40000,stdio:['pipe','pipe','pipe']});
   return JSON.parse(out.trim().split('\n').at(-1)!);
 }
 const first=phase(null);
 const next=phase(first.body);
 assert.notEqual(first.pid,next.pid);
 return {source,db:owner.dbName,firstPid:first.pid,secondPid:next.pid,registered:first.summary,recovered:next,at:new Date().toISOString(),status:'PASS'};
});
writeFileSync(new URL('./restart-'+label+'.json',import.meta.url),JSON.stringify(result.value,null,2)+'\n',{flag:'wx'});
console.log(result.value);
