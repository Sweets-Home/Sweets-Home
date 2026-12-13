"""Offline replay of the chooser guard. Never touches ADB."""
import runpy
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree as ET
import phone

here = Path(__file__).resolve().parent
sha = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=here, text=True).strip()
banner = 'Sandbox: test data and test payments only'
for message, expected in [
    (banner + ' | API build native13-' + sha[:8] + '-window · Maryland pilot (sandbox)', True),
    (banner + ' | API build native13-' + sha[:8] + '0', False),
    (banner + ' | API build native13-deadbeef', False),
    ('API build native13-' + sha[:8], False),
    (banner, False),
]:
    root = ET.Element('hierarchy')
    ET.SubElement(root, 'node', package=phone.PACKAGE, text=message)
    with patch.object(phone, 'tree', return_value=root), patch.object(sys, 'argv', ['steps.py']):
        try:
            runpy.run_path(str(here / 'steps.py'))
        except (AssertionError, SystemExit):
            assert not expected, 'Valid sandbox checkout rejected'
        else:
            assert expected, 'Unsafe or unrecognized banner accepted'
print('5 guard cases PASS')
