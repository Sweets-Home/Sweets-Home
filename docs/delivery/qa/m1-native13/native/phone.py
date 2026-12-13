"""Non-destructive ADB UI driver. No install, clear-data, seed, or database operations.
Select the ADB device locally with OCP_QA_DEVICE; its value is never published.
Used by steps.py for foreground actions and captures.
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
