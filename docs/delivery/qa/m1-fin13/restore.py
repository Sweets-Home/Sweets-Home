import subprocess as sp,uuid,os,sys,json,time,pathlib
def run(*args,**kw):
 return sp.check_output(args,stderr=sp.DEVNULL,**kw)
def docker(*args,**kw):return run('docker',*args,**kw)
def step(s):print(s,flush=True)
name='fin13-'+uuid.uuid4().hex
source=run('git','rev-parse','HEAD').decode().strip()
assert len(sys.argv)==2 and sys.argv[1].isalnum()
tar=run('git','archive',source,'apps/api','packages','apps/web/package.json','apps/mobile/package.json','package.json','package-lock.json','tsconfig.base.json')
step('install '+name)
docker('run','-d','--pull=never','--name',name,'-v',name+':/work','-w','/work','node:24-slim','sleep','1200')
def ex(*args,**kw):return docker('exec','-i',name,*args,**kw)
try:
 ex('tar','-xf','-',input=tar)
 ex('cp','/usr/local/bin/node','/work/node')
 out=ex('npm','ci','--ignore-scripts','--no-audit','--no-fund','--workspace=@sah/api','--include-workspace-root','--fetch-retries=1')
finally:docker('stop',name)
step('drill')
pg=name+'-pg'
pw=uuid.uuid4().hex
docker('run','-d','--pull=never','--network','none','--name',pg,'-e','POSTGRES_PASSWORD','-v',name+':/work','-w','/work/apps/api','postgis/postgis:16-3.4',env=dict(os.environ,POSTGRES_PASSWORD=pw))
try:
 def pgexec(*args,**kw):return docker('exec',pg,*args,**kw)
 for _ in range(45):
  try:pgexec('pg_isready','-h','127.0.0.1','-U','postgres');break
  except sp.CalledProcessError:time.sleep(1)
 step(pgexec('/work/node','-v').decode())
 try:
  data=docker('exec','-e','DATABASE_URL_TEST_ADMIN','-e','KEEP_TEST_DB=1','-e','PATH=/work:/usr/local/bin:/usr/bin:/bin:/usr/lib/postgresql/16/bin',pg,'/work/node','../../node_modules/vitest/vitest.mjs','run','--reporter=json','test/resilience.test.ts',env=dict(os.environ,DATABASE_URL_TEST_ADMIN='postgres://postgres:'+pw+'@127.0.0.1:5432/postgres'))
 except sp.CalledProcessError as e:data=e.output
 r=json.loads(data[data.index(b'{"numTotalTestSuites"'):data.rindex(b'}')+1])
 cases=[dict(name=c['fullName'],status=c['status']) for f in r['testResults'] for c in f['assertionResults']]
 step([(c['name'][:55],c['status']) for c in cases])
 assert len(cases)==5 and r['numPassedTests']==5
 with open('docs/delivery/qa/m1-fin13/'+sys.argv[1]+'.json','x') as f:json.dump(dict(source=source,cases=cases),f,indent=2)
finally:docker('stop',pg)
