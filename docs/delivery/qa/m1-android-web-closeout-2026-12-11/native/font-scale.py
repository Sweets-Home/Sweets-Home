"""Temporary checklist font2.0, with an immutable original-value checkpoint and explicit restoration."""
import datetime,json,os,pathlib,re,subprocess,sys
ROOT=pathlib.Path(__file__).resolve().parent
def selected_device():
    device = os.environ.get('OCP_QA_DEVICE', '').strip()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}', device):
        raise SystemExit('Set OCP_QA_DEVICE to the locally selected ADB device; do not publish its value')
    return device

def adb(*args):
    device=selected_device()
    try:
        return subprocess.run(['adb','-s',device,*args],check=True,capture_output=True,text=True,timeout=10).stdout.strip()
    except (subprocess.CalledProcessError,subprocess.TimeoutExpired,OSError):
        raise SystemExit('ADB operation failed; inspect locally without publishing the device identifier') from None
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
