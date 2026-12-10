"""From the observed My orders screen, open this run's two-maker receipt."""
import phone

for attempt in range(12):
    root = phone.tree()
    nodes = [n for n in root.iter('node') if 'c8aa0c54' in (n.get('text','')+n.get('content-desc','')) and n.get('clickable')=='true']
    if nodes:
        assert len(nodes)==1
        x1,y1,x2,y2=phone.bounds(nodes[0])
        phone.adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
        phone.snapshot('verified-native-normal-history-receipt')
        break
    phone.adb('shell','input','swipe','720','2600','720','1000','400')
else:
    raise SystemExit('Target receipt not reached; no pass claimed')
