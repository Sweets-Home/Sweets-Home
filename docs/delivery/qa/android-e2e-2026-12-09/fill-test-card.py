"""Experimental, BLOCKED on this device after two failed driver repairs.
Do not rerun in this task. Retained to reproduce the input/focus failure safely.
Fill an already open native Stripe TEST sheet with public synthetic card values.
Never handles keys. Run only after observing TEST and the five input fields.
"""
import time
import phone

assert any(n.get('text')=='TEST' for n in phone.tree().iter('node')), 'TEST marker is required'
for index, value in [(0,'4242424242424242'),(1,'1230'),(2,'123'),(4,'21236')]:
    fields = [n for n in phone.tree().iter('node') if 'EditText' in n.get('class','')]
    assert len(fields) == 5, 'Unexpected sheet; stop rather than type elsewhere'
    x1,y1,x2,y2 = phone.bounds(fields[index])
    phone.adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
    time.sleep(.4)
    current=[n for n in phone.tree().iter('node') if 'EditText' in n.get('class','')]
    assert len(current)==5 and current[index].get('focused')=='true', 'Unexpected input focus'
    if current[index].get('text',''):
        phone.adb('shell','input','keyevent','123')
        phone.adb('shell','input','keyevent',*(['67']*24))
    for character in value:
        phone.adb('shell','input','text',character)
        time.sleep(.05)
    current=[n for n in phone.tree().iter('node') if 'EditText' in n.get('class','')]
    assert len(current)==5, 'System prompt interrupted input; stop'
    digits=''.join(c for c in current[index].get('text','') if c.isdigit())
    assert digits==value, 'Test input validation failed; no submit'
print('Entered public synthetic test values; inspect and submit separately.')
