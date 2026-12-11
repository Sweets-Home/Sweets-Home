"""Physical Samsung font2 monetary regression; no checkout, card registration or order action.
Preconditions: inspected unobscured portal on Metro8083/API33741, owned BuyerTwo basket with
one Brownie, OCP_QA_DEVICE selected locally, and matching single-file candidate overlay.
Every run label creates fresh captures/checkpoints. Cleanup attempts the saved original
even after partial setup failure; unavailable-device restoration stays explicitly pending.
"""
import argparse,datetime,json,os,pathlib,re,shutil,subprocess,sys
HERE=pathlib.Path(__file__).resolve().parent
PHONE=HERE/'native/phone.py'
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--run-label',required=True)
a=p.parse_args()
assert re.fullmatch(r'[a-zA-Z0-9_-]+',a.run_label)
assert os.environ.get('OCP_QA_DEVICE'),'Select the local ADB device without publishing its identifier'
cycle=HERE/'native'/('font2-'+a.run_label)
cycle.mkdir(exist_ok=False)
font=cycle/'font-scale.py'
shutil.copyfile(HERE/'native/font-scale.py',font)
overlay=json.loads((HERE/'native/overlay-applied.json').read_text(encoding='utf-8'))
assert overlay['candidateBlob']=='94148e7392b34607287a80b6a3944606674746de'
results=[]
def command(script,*args,timeout=45):
    r=subprocess.run([sys.executable,str(script),*args],capture_output=True,text=True,timeout=timeout)
    assert r.returncode==0,r.stderr or r.stdout or 'Native helper failed'
    return r.stdout
def ui(*args):return command(PHONE,*args)
def snap(name):
    ui('snapshot',name)
    return json.loads((HERE/('native/'+name+'.json')).read_text(encoding='utf-8'))
def dismiss_toast(nodes):
    toast=[n for n in nodes if n['class']=='android.view.ViewGroup' and 'Open debugger to view warnings' in n['text']]
    if not toast:return
    assert len(toast)==1
    x1,y1,x2,y2=toast[0]['bounds']
    assert (x1,x2)==(38,1403) and 2700<=y1<y2<=3050,'Unexpected toast; inspect rather than guess'
    # Use only after visual preflight confirms all floating windows are closed.
    # UIAutomator does not prove a system overlay cannot intercept this inspected X.
    x,y=x2-103,(y1+y2)//2
    r=subprocess.run(['adb','-s',os.environ['OCP_QA_DEVICE'],'shell','input','tap',str(x),str(y)],capture_output=True,timeout=10)
    assert r.returncode==0,'Toast dismissal failed'
def check(locale):
    name=a.run_label+'-font2-basket-'+locale+'-top'
    nodes=snap(name)
    for scroll in range(3):
        price=[n for n in nodes if n['class']=='android.widget.TextView' and '21.20' in n['text']]
        if len(price)==1 and price[0]['bounds'][3]-price[0]['bounds'][1]>=130 and price[0]['bounds'][3]<=3000:break
        assert scroll<2,'Full enlarged amount was not reachable'
        ui('scroll-down')
        name=a.run_label+'-font2-basket-'+locale+'-scroll'+str(scroll+1)
        nodes=snap(name)
    assert len(price)==1 and price[0]['bounds'][3]-price[0]['bounds'][1]>=130
    r=subprocess.run([sys.executable,str(HERE/'verify-native-money-bounds.py'),str(HERE/('native/'+name+'.json'))],capture_output=True,text=True)
    (cycle/('geometry-'+locale+'.log')).write_text(r.stdout+r.stderr,encoding='utf-8')
    assert r.returncode==0,r.stdout+r.stderr
    result=json.loads(r.stdout)
    result.update(locale=locale,fontScale='2.0',enlargedPriceHeight=price[0]['bounds'][3]-price[0]['bounds'][1])
    results.append(result)
    print(json.dumps(result),flush=True)
status='FAIL'
try:
    command(font,'set2',timeout=30)
    nodes=snap(a.run_label+'-font2-recreated')
    dismiss_toast(nodes)
    ui('tap','Buyer Two (sandbox)')
    ui('tap','\u0627\u0644\u0633\u0644\u0629')
    check('ar')
    ui('key','BACK');ui('tap','English');ui('wait-text','Basket');ui('tap','Basket')
    check('en')
    status='PASS'
finally:
    primary_failure=sys.exc_info()[0] is not None
    restored=None
    cleanup={'required':False,'attempted':False,'complete':None,'manualRestorationRequired':False}
    checkpoint=cycle/'font-test-original.json'
    # The child checkpoints before writing the setting. Its return code cannot tell
    # us whether the write happened before a failed readback or timeout.
    if checkpoint.exists():
        cleanup['required']=True
        try:
            saved=json.loads(checkpoint.read_text(encoding='utf-8'))
            assert saved.get('original')=='1.0' and saved.get('temporary')=='2.0' and saved.get('restorationRequired') is True,'Unusable owned checkpoint'
            cleanup['attempted']=True
            restored=json.loads(command(font,'restore',timeout=30))
            assert restored.get('restored') is True and restored.get('fontScale')==saved['original'],'Original font restoration was not verified'
            cleanup['complete']=True
        except Exception:
            status='FAIL'
            restored=None
            cleanup.update(complete=False,manualRestorationRequired=True,
              checkpoint='font-test-original.json',
              error='Original font restoration is unverified; retain the checkpoint and inspect the device locally')
    report={'status':status,'candidateBlob':overlay['candidateBlob'],'base':overlay['base'],
      'surface':'installed native Android, not browser','deviceAlias':'qa-samsung',
      'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),
      'results':results,'fontRestoration':restored,'fontCleanup':cleanup,'purchaseActions':0,
      'visualReviewRequired':True,'finalIndependentAcceptancePending':True,
      'limits':'Monetary basket layout only; not full checklistD08, TalkBack, iOS, payment-sheet or order-journey acceptance'}
    with (cycle/'RESULT.json').open('x',encoding='utf-8') as f:json.dump(report,f,indent=2)
    print(json.dumps({'status':status,'fontRestored':restored,'fontCleanup':cleanup,'nativeMoneyCases':len(results)}),flush=True)
    if cleanup['manualRestorationRequired'] and not primary_failure:
        raise SystemExit('Font restoration remains unverified; retain the checkpoint for local recovery')
