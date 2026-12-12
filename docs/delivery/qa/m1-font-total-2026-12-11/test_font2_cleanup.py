"""Offline failure recovery for the real wrapper; never invokes ADB or a service."""
import contextlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
PREFIX = 'ocp-font-helper-test-'

FONT_STAND_IN = '''import json,pathlib,sys
root=pathlib.Path(__file__).resolve().parents[2]
mode=(root/'mode.txt').read_text(encoding='utf-8')
state_path=root/'device.json'
state=json.loads(state_path.read_text(encoding='utf-8'))
action=sys.argv[1]
state['commands'].append(action)
def save(): state_path.write_text(json.dumps(state),encoding='utf-8')
if action=='set2':
    if mode=='before-checkpoint':
        save();raise SystemExit('Simulated failure before checkpoint')
    checkpoint={'original':'1.0','temporary':'2.0','restorationRequired':True}
    if mode=='invalid-checkpoint':checkpoint['original']='unverified'
    (pathlib.Path(__file__).parent/'font-test-original.json').write_text(json.dumps(checkpoint),encoding='utf-8')
    state['fontScale']='2.0';save()
    if mode!='ui-failure':raise SystemExit('Simulated failure after device write, during readback')
    print(json.dumps({'fontScale':'2.0','restoreTo':'1.0'}))
elif action=='restore':
    save()
    if mode=='restore-failure':raise SystemExit('Simulated device remains unavailable')
    state['fontScale']='1.0';save()
    print(json.dumps({'fontScale':'1.0','restored':True}))
else:raise SystemExit('Unexpected fixture action')
'''

PHONE_STAND_IN = '''import pathlib
pathlib.Path(__file__).resolve().parents[1].joinpath('phone-called').write_text('yes',encoding='utf-8')
raise SystemExit('Simulated UI failure; no actual device command')
'''


@contextlib.contextmanager
def fixture(mode):
    # Only this generated, validated directory may be recursively cleaned up.
    temp_root = pathlib.Path(tempfile.gettempdir()).resolve()
    root = pathlib.Path(tempfile.mkdtemp(prefix=PREFIX)).resolve()
    assert root.parent == temp_root and root.name.startswith(PREFIX)
    try:
        native = root / 'native'
        native.mkdir()
        shutil.copyfile(HERE / 'font2-native.py', root / 'font2-native.py')
        (native / 'font-scale.py').write_text(FONT_STAND_IN, encoding='utf-8')
        (native / 'phone.py').write_text(PHONE_STAND_IN, encoding='utf-8')
        (native / 'overlay-applied.json').write_text(json.dumps({
            'candidateBlob': '94148e7392b34607287a80b6a3944606674746de',
            'base': '7ff4c9bb187c514ef131e6b14253b9234816982e',
        }), encoding='utf-8')
        (root / 'mode.txt').write_text(mode, encoding='utf-8')
        (root / 'device.json').write_text(json.dumps({'fontScale': '1.0', 'commands': []}), encoding='utf-8')
        # Absolute Python child paths work without PATH. No adb executable is made available.
        env = {'OCP_QA_DEVICE': 'offline-fixture-device', 'PYTHONIOENCODING': 'utf-8'}
        if 'SystemRoot' in os.environ:
            env['SystemRoot'] = os.environ['SystemRoot']
        result = subprocess.run([sys.executable, str(root / 'font2-native.py'), '--run-label', 'fault'],
                                capture_output=True, text=True, timeout=20, env=env, cwd=root)
        state = json.loads((root / 'device.json').read_text(encoding='utf-8'))
        report_path = native / 'font2-fault' / 'RESULT.json'
        report = json.loads(report_path.read_text(encoding='utf-8')) if report_path.exists() else None
        yield root, result, state, report
    finally:
        assert root.resolve().parent == temp_root and root.name.startswith(PREFIX)
        shutil.rmtree(root)


class FontCleanupTest(unittest.TestCase):
    def test_failure_after_write_restores_original(self):
        with fixture('after-write') as (root, result, state, report):
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(state['fontScale'], '1.0', 'A failed setup must still restore its saved original')
            self.assertEqual(state['commands'], ['set2', 'restore'])
            self.assertFalse((root / 'phone-called').exists())
            self.assertEqual(report['status'], 'FAIL')
            self.assertEqual(report['fontRestoration'], {'fontScale': '1.0', 'restored': True})

    def test_failure_before_checkpoint_does_not_write_or_restore(self):
        with fixture('before-checkpoint') as (root, result, state, report):
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(state, {'fontScale': '1.0', 'commands': ['set2']})
            self.assertFalse((root / 'phone-called').exists())
            self.assertEqual(report['status'], 'FAIL')
            self.assertIsNone(report['fontRestoration'])

    def test_failed_restore_keeps_checkpoint_and_records_uncertainty(self):
        with fixture('restore-failure') as (root, result, state, report):
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(state, {'fontScale': '2.0', 'commands': ['set2', 'restore']})
            self.assertTrue((root / 'native/font2-fault/font-test-original.json').exists())
            self.assertFalse((root / 'phone-called').exists())
            self.assertIsNotNone(report, 'Cleanup failure must not prevent writing the result')
            self.assertEqual(report['status'], 'FAIL')
            self.assertIsNone(report['fontRestoration'])
            self.assertTrue(report['fontCleanup']['attempted'])
            self.assertFalse(report['fontCleanup']['complete'])
            self.assertTrue(report['fontCleanup']['manualRestorationRequired'])

    def test_unusable_checkpoint_is_preserved_without_guessing_a_setting(self):
        with fixture('invalid-checkpoint') as (root, result, state, report):
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(state, {'fontScale': '2.0', 'commands': ['set2']})
            self.assertTrue((root / 'native/font2-fault/font-test-original.json').exists())
            self.assertFalse(report['fontCleanup']['attempted'])
            self.assertFalse(report['fontCleanup']['complete'])
            self.assertTrue(report['fontCleanup']['manualRestorationRequired'])

    def test_ui_failure_after_successful_setup_still_restores(self):
        with fixture('ui-failure') as (root, result, state, report):
            self.assertNotEqual(result.returncode, 0)
            self.assertTrue((root / 'phone-called').exists())
            self.assertEqual(state, {'fontScale': '1.0', 'commands': ['set2', 'restore']})
            self.assertEqual(report['status'], 'FAIL')
            self.assertEqual(report['fontRestoration'], {'fontScale': '1.0', 'restored': True})


if __name__ == '__main__':
    unittest.main(verbosity=2)
