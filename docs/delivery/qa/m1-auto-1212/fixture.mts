import {execFileSync as exec} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
export const source=exec('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
exec('git',['diff','--exit-code','HEAD','--','apps','packages'],{stdio:'ignore'});
const docker=(...args:string[])=>exec('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const id=docker('run','--pull=never','-d','--name','ocp-mobile-'+randomUUID(),'-p','127.0.0.1::5432','-e','POSTGRES_HOST_AUTH_METHOD=trust','postgis/postgis:16-3.4');
assert(/^[a-f0-9]{64}$/.test(id));
process.on('exit',()=>docker('stop',id));
const port=docker('port',id,'5432/tcp').match(/^127\.0\.0\.1:(\d+)$/)?.[1];assert(port);
for(let i=0;i<60;i++){try{docker('exec',id,'pg_isready','-h','127.0.0.1','-U','postgres');break}catch{await new Promise(r=>setTimeout(r,500))}}
const db='postgres://postgres@127.0.0.1:'+port+'/postgres';
for(const key of Object.keys(process.env))if(key.includes('STRIPE'))delete process.env[key];
Object.assign(process.env,{APP_ENV:'sandbox',PAYMENT_PROVIDER:'fake',KEEP_TEST_DB:'1',DATABASE_URL_TEST_ADMIN:db,DATABASE_URL:db,RESTORE_FENCE:'0',DEV_TOKEN_SECRET:randomUUID(),HANDOFF_CODE_SECRET:randomUUID(),BUILD_ID:'auto12-'+source.slice(0,8)});
