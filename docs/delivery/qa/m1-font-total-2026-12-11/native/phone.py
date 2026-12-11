"""Non-destructive ADB UI driver. No install, clear-data, seed, or database operations.
Select the ADB device locally with OCP_QA_DEVICE; its value is never published.
Usage: python phone.py snapshot NAME | tap EXACT_LABEL | key BACK | launch
Status bar, editable fields, payment identifiers and developer URLs are redacted.
Floating windows may be absent from UIAutomator: inspect every image privately before
publication and exclude any obscured target or personal overlay. Raw XML is not saved on the PC.
"""
import io, json, os, pathlib, re, subprocess, sys, time, uuid, xml.etree.ElementTree as ET
from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent
PACKAGE = 'com.anonymous.onlinecookportal'

def selected_device():
    device = os.environ.get('OCP_QA_DEVICE', '').strip()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}', device):
        raise SystemExit('Set OCP_QA_DEVICE to the locally selected ADB device; do not publish its value')
    return device

def adb(*args):
    device = selected_device()
    try:
        return subprocess.run(['adb', '-s', device, *args], check=True, capture_output=True, timeout=30).stdout
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError):
        raise SystemExit('ADB operation failed; inspect locally without publishing the device identifier') from None

def tree():
    # Some device dumps left a reused filename stale. Never trust an old file.
    path = '/sdcard/ocp-qa-' + uuid.uuid4().hex + '.xml'
    result = adb('shell', 'uiautomator', 'dump', path)
    assert path.encode() in result and b'ERROR' not in result, 'Fresh UI dump failed'
    try:
        return ET.fromstring(adb('shell', 'cat', path))
    finally:
        assert re.fullmatch(r'/sdcard/ocp-qa-[a-f0-9]{32}\.xml', path)
        adb('shell', 'rm', path)  # Only this call's newly created XML, never existing device data.

def clean(value):
    value = re.sub(r'https?://\S+', '[URL REDACTED]', value)
    value = re.sub(r'(?:pk|sk)_(?:test|live)_\w+|\w+_secret_\w+|Bearer\s+\S+', '[REDACTED]', value)
    value = re.sub(r'(?<!\w)[0-9٠-٩۰-۹]{6}(?!\w)', '[PICKUP CODE REDACTED]', value)
    value = re.sub(r'\b(?:10|192|172)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b', '[LAN ADDRESS REDACTED]', value)
    if re.fullmatch(r'[\d\s]{3,}', value): value = '[TEST INPUT REDACTED]'
    return value

def bounds(node):
    return list(map(int, re.findall(r'\d+', node.get('bounds', ''))))

def snapshot(name):
    assert re.fullmatch(r'[a-zA-Z0-9_-]+', name)
    assert not (ROOT / (name + '.png')).exists() and not (ROOT / (name + '.json')).exists(), 'Choose a new name; never overwrite retained native evidence'
    root = tree()
    nodes = list(root.iter('node'))
    assert any(n.get('package') == PACKAGE for n in nodes), 'Target app is not visible'
    image = Image.open(io.BytesIO(adb('exec-out', 'screencap', '-p'))).convert('RGB')
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, image.width, 130), fill='black')
    output = []
    for n in nodes:
        b = bounds(n)
        sensitive = n.get('password') == 'true' or 'EditText' in n.get('class', '')
        if n.get('package') not in (PACKAGE, '') or sensitive:
            if len(b) == 4:
                if b != [0, 0, image.width, image.height]: draw.rectangle(tuple(b), fill='black')
            continue
        value = n.get('text') or n.get('content-desc')
        if value:
            output.append({'text':clean(value), 'bounds':b, 'enabled':n.get('enabled'), 'class':n.get('class')})
            if clean(value) != value and len(b) == 4: draw.rectangle(tuple(b), fill='black')
    image.save(ROOT / (name + '.png'))
    (ROOT / (name + '.json')).write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(output, ensure_ascii=True))

if __name__ == '__main__':
    action = sys.argv[1]
    if action == 'snapshot': snapshot(sys.argv[2])
    elif action in ('tap', 'tap-prefix'):
        label = sys.argv[2]
        nodes = [n for n in tree().iter('node') if ((n.get('text', '').startswith(label) or n.get('content-desc', '').startswith(label)) if action == 'tap-prefix' else (n.get('text') == label or n.get('content-desc') == label)) and n.get('enabled') == 'true' and n.get('clickable') == 'true']
        assert len(nodes) == 1, f'Expected one exact label; got {len(nodes)}'
        x1,y1,x2,y2 = bounds(nodes[0])
        assert x2>x1 and y2>y1, 'The label has no visible bounds; scroll before activating it'
        adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
    elif action in ('scroll-down', 'scroll-up'):
        nodes = [n for n in tree().iter('node') if n.get('package') == PACKAGE and n.get('scrollable') == 'true']
        assert len(nodes) == 1, 'Require exactly one visible target-app scroll container'
        x1,y1,x2,y2 = bounds(nodes[0])
        assert x2 > x1 and y2-y1 > 200
        x = (x1+x2)//2
        top = y1 + (y2-y1)//5
        bottom = y2 - (y2-y1)//5
        start,end = (bottom,top) if action == 'scroll-down' else (top,bottom)
        adb('shell','input','swipe',str(x),str(start),str(x),str(end),'400')
    elif action == 'key':
        assert sys.argv[2] in ('BACK','ENTER','MENU')
        adb('shell','input','keyevent','KEYCODE_'+sys.argv[2])
    elif action == 'wait-text':
        expected = sys.argv[2]
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            if any(expected in (n.get('text', '') + n.get('content-desc', '')) and n.get('package') == PACKAGE for n in tree().iter('node')):
                print(json.dumps({'observedNativeText': clean(expected), 'package': PACKAGE}))
                break
            time.sleep(0.5)
        else:
            raise SystemExit('Required native text was not observed: ' + clean(expected))
    elif action in ('read-bundle-location', 'verify-original-bundle', 'set-bundle-location'):
        nodes = list(tree().iter('node'))
        assert any(n.get('text') == 'Change Bundle Location' for n in nodes), 'Expected native bundle dialog'
        fields = [n for n in nodes if 'EditText' in n.get('class', '')]
        assert len(fields) == 1, 'Expected one bundle field'
        old = fields[0].get('text', '')
        assert old in ('', 'localhost:8081', 'localhost:8083'), 'Unexpected original bundle location; do not export or change'
        if action == 'verify-original-bundle':
            original = json.loads((ROOT / 'bundle-original.json').read_text(encoding='utf-8'))['originalBundleLocation']
            assert old == original, 'Original bundle setting is not restored'
            print(json.dumps({'verifiedOriginalBundleLocation': old}))
        elif action == 'read-bundle-location':
            path = ROOT / 'bundle-original.json'
            assert not path.exists(), 'Never replace the original setting checkpoint'
            path.write_text(json.dumps({'originalBundleLocation': old}), encoding='utf-8')
            print(json.dumps({'originalBundleLocation': old}))
        else:
            address = sys.argv[2]
            assert address in ('localhost:8081', 'localhost:8083')
            x1,y1,x2,y2 = bounds(fields[0])
            adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
            adb('shell','input','keycombination','113','29')
            adb('shell','input','text',address)
            updated = [n for n in tree().iter('node') if 'EditText' in n.get('class', '')]
            assert len(updated) == 1 and updated[0].get('text') == address, 'Bundle field did not match requested safe address'
            if any('inputmethod' in n.get('package', '') or 'honeyboard' in n.get('package', '') for n in tree().iter('node')):
                adb('shell','input','keyevent','KEYCODE_BACK')
    elif action == 'launch': adb('shell','am','start','-n',PACKAGE+'/.MainActivity')
    else: raise SystemExit('Unknown action')
