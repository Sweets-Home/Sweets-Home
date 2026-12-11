"""Temporary checklist font2.0, with an immutable original-value checkpoint and explicit restoration."""
import datetime,json,pathlib,subprocess,sys
ROOT=pathlib.Path(__file__).resolve().parent
def adb(*args):
    return subprocess.run(['adb','-s','R5CX81QDEXJ',*args],check=True,capture_output=True,text=True,timeout=10).stdout.strip()
def read(): return adb('shell','settings','get','system','font_scale')
action=sys.argv[1]
checkpoint=ROOT/'font-test-original.json'
if action=='set2':
    assert not checkpoint.exists(), 'Do not overwrite a device-setting checkpoint'
    before=read()
    assert before=='1.0', 'Device font differs from the observed baseline; do not guess'
    with checkpoint.open('x',encoding='utf-8') as f:
        json.dump({'original':before,'temporary':'2.0','startedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'restorationRequired':True},f,indent=2)
    adb('shell','settings','put','system','font_scale','2.0')
    actual=read(); assert float(actual)==2.0
    print(json.dumps({'fontScale':actual,'restoreTo':before}))
elif action=='restore':
    original=json.loads(checkpoint.read_text())['original']
    current=read(); assert current in ['1.0','2.0','2'], 'Unexpected external setting change; preserve and investigate'
    if current!=original: adb('shell','settings','put','system','font_scale',original)
    actual=read(); assert actual==original
    report={'fontScale':actual,'restored':True,'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}
    with (ROOT/'font-test-restored.json').open('x',encoding='utf-8') as f: json.dump(report,f,indent=2)
    print(json.dumps(report))
else: raise SystemExit('Use set2 or restore')
