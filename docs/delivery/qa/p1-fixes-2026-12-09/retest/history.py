"""Open the original visible two-maker receipt through My orders on the Samsung."""
import sys
import time
import phone

for _ in range(18):
    root = phone.tree()
    assert any(node.get("package") == phone.PACKAGE for node in root.iter("node")), "Target app must stay visible"
    nodes = [
        node for node in root.iter("node")
        if "c8aa0c54" in (node.get("text", "") + node.get("content-desc", ""))
        and node.get("clickable") == "true"
    ]
    if nodes:
        assert len(nodes) == 1
        x1, y1, x2, y2 = phone.bounds(nodes[0])
        phone.adb("shell", "input", "tap", str((x1+x2)//2), str((y1+y2)//2))
        time.sleep(1)
        phone.snapshot(sys.argv[1])
        break
    phone.adb("shell", "input", "swipe", "720", "2600", "720", "950", "300")
else:
    raise SystemExit("Target receipt not reached")
