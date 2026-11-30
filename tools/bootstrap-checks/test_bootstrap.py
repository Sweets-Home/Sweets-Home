"""Exercise bootstrap control flow with isolated command mocks, never a database."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
MOCK = r'''import json, os, pathlib, subprocess, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
log = pathlib.Path(os.environ['BOOTSTRAP_TEST_LOG'])
with log.open('a') as out:
    entry = {'command': name, 'args': args, 'actor': os.environ.get('BOOTSTRAP_TEST_ACTOR', 'caller')}
    if name == 'tee': entry['stdin'] = sys.stdin.read()
    out.write(json.dumps(entry)+'\n')
def fail(message):
    print(message, file=sys.stderr); sys.exit(17)
if name == 'id':
    print(os.environ.get('BOOTSTRAP_TEST_UID', '0')); sys.exit()
if name in ('sudo', 'runuser'):
    actor = 'root'
    while args and args[0].startswith('-'):
        option = args.pop(0)
        if option == '-u': actor = args.pop(0)
        elif option == '--': break
    if name == 'sudo' and os.environ.get('BOOTSTRAP_TEST_SUDO_DENIED') == '1': fail('sudo: a password is required')
    env = dict(os.environ, BOOTSTRAP_TEST_ACTOR=actor)
    sys.exit(subprocess.run(args, env=env).returncode)
if name == 'node':
    state = pathlib.Path(os.environ['BOOTSTRAP_TEST_NODE_STATE'])
    print(state.read_text() if state.exists() else os.environ.get('BOOTSTRAP_TEST_NODE', 'v24.22.3')); sys.exit()
if name == 'nvm_probe':
    if args and args[0] == 'use': pathlib.Path(os.environ['BOOTSTRAP_TEST_NODE_STATE']).write_text('v24.22.3')
    sys.exit()
if name == 'ls' and args == ['/usr/lib/postgresql/16/bin/postgres']:
    sys.exit(0)
if name == 'grep':
    if args and args[-1] == '/etc/postgresql/16/main/pg_hba.conf':
        if os.environ.get('BOOTSTRAP_TEST_HBA_ERROR') == '1': fail('HBA inspection failed')
        sys.exit(1 if os.environ.get('BOOTSTRAP_TEST_HBA_ABSENT') == '1' else 0)
    if 'sah-sandbox' in args and os.environ.get('BOOTSTRAP_TEST_MARKER_ERROR') == '1': fail('HBA marker matcher failed')
    os.execv('/usr/bin/grep', ['grep']+args)
if name == 'cat' and args == ['/etc/postgresql/16/main/pg_hba.conf']:
    if os.environ.get('BOOTSTRAP_TEST_ACTOR') != 'root' and os.environ.get('BOOTSTRAP_TEST_UID') != '0': fail('HBA read must be elevated')
    if os.environ.get('BOOTSTRAP_TEST_HBA_ERROR') == '1': fail('HBA inspection failed')
    print('existing local rules' if os.environ.get('BOOTSTRAP_TEST_HBA_ABSENT') == '1' else '# sah-sandbox')
    sys.exit()
if name == 'pg_lsclusters':
    if os.environ.get('BOOTSTRAP_TEST_CLUSTER_ERROR') == '1': fail('cluster listing failed')
    print('Ver Cluster Port Status Owner Data directory Log file')
    print('16 main '+os.environ.get('BOOTSTRAP_TEST_CLUSTER_PORT', '5432')+' online postgres /local/data /local/log'); sys.exit()
if name == 'psql':
    if os.environ.get('BOOTSTRAP_TEST_ACTOR') != 'postgres': fail('psql must run as postgres')
    statement = args[-1]
    if 'server_version_num' in statement:
        print(os.environ.get('BOOTSTRAP_TEST_PG_VERSION', '160006'))
    elif 'pg_available_extensions' in statement:
        print(os.environ.get('BOOTSTRAP_TEST_POSTGIS', '3.4.3'))
    elif 'SELECT 1 FROM pg_roles' in statement:
        if os.environ.get('BOOTSTRAP_TEST_ROLE_ERROR') == '1': fail('role lookup failed')
        print('1')
    elif 'SELECT 1 FROM pg_database' in statement:
        print('1')
    sys.exit()
if name in ('apt-get', 'pg_createcluster', 'pg_ctlcluster', 'createdb', 'npm', 'tee'):
    sys.exit()
fail('Unexpected mock command: '+name)
'''


class BootstrapChecks(unittest.TestCase):
    def run_bootstrap(self, script='codex-setup.sh', *, uid='0', sudo=True, runuser=True, nvm=False, **options):
        with tempfile.TemporaryDirectory(prefix='sah-bootstrap-') as tmp:
            task = Path(tmp)
            mock_bin = task / 'bin'
            mock_bin.mkdir()
            scripts = task / 'scripts'
            scripts.mkdir()
            for filename in ('codex-setup.sh', 'codex-start-db.sh'):
                shutil.copyfile(ROOT / 'scripts' / filename, scripts / filename)
            (task / 'package.json').write_text('{}\n')
            mock = mock_bin / 'mock'
            mock.write_text('#!' + sys.executable + '\n' + MOCK)
            mock.chmod(0o755)
            commands = ['id', 'node', 'ls', 'grep', 'cat', 'nvm_probe', 'pg_lsclusters', 'pg_createcluster',
                        'pg_ctlcluster', 'psql', 'createdb', 'apt-get', 'npm', 'tee']
            if sudo:
                commands.append('sudo')
            if runuser:
                commands.append('runuser')
            for command in commands:
                (mock_bin / command).symlink_to(mock)
            for command in ('bash', 'dirname', 'true'):
                (mock_bin / command).symlink_to(shutil.which(command))
            log = task / 'commands.jsonl'
            if nvm:
                (task / 'nvm').mkdir()
                (task / 'nvm' / 'nvm.sh').write_text('nvm() { nvm_probe "$@"; }\n')
            env = {'PATH': str(mock_bin), 'HOME': str(task), 'NVM_DIR': str(task / 'no-nvm'),
                   'BOOTSTRAP_TEST_LOG': str(log), 'BOOTSTRAP_TEST_UID': uid,
                   'BOOTSTRAP_TEST_NODE_STATE': str(task / 'node-state')}
            if nvm:
                env['NVM_DIR'] = str(task / 'nvm')
            env.update({'BOOTSTRAP_TEST_' + key.upper(): value for key, value in options.items()})
            result = subprocess.run([str(mock_bin / 'bash'), str(scripts / script)],
                                    cwd=task, env=env, capture_output=True, text=True)
            entries = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            return result, entries

    def test_root_setup_runs_postgres_commands_as_postgres(self):
        result, commands = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('PostgreSQL 16 + PostGIS ready', result.stdout)
        self.assertTrue(any(c['command'] == 'runuser' for c in commands))
        self.assertTrue(all(c['actor'] == 'postgres' for c in commands if c['command'] == 'psql'))
        self.assertFalse(any(c['command'] == 'sudo' for c in commands))

    def test_nonroot_setup_uses_noninteractive_sudo(self):
        result, commands = self.run_bootstrap(uid='1000')
        self.assertEqual(result.returncode, 0, result.stderr)
        sudo_commands = [c for c in commands if c['command'] == 'sudo']
        self.assertTrue(sudo_commands)
        self.assertTrue(all('-n' in c['args'] for c in sudo_commands))
        self.assertTrue(all(c['actor'] == 'postgres' for c in commands if c['command'] == 'psql'))

    def test_nonroot_without_sudo_fails_before_setup(self):
        result, commands = self.run_bootstrap(uid='1000', sudo=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('sudo', result.stderr)
        self.assertFalse(any(c['command'] in ('apt-get', 'psql', 'pg_createcluster', 'pg_ctlcluster') for c in commands))
        self.assertNotIn('PostgreSQL 16 + PostGIS ready', result.stdout)

    def test_password_required_sudo_fails_without_prompting(self):
        result, commands = self.run_bootstrap(uid='1000', sudo_denied='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(all('-n' in c['args'] for c in commands if c['command'] == 'sudo'))
        self.assertFalse(any(c['command'] in ('apt-get', 'psql', 'pg_createcluster', 'pg_ctlcluster') for c in commands))

    def test_missing_runuser_fails_explicitly(self):
        result, commands = self.run_bootstrap(runuser=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('runuser', result.stderr)
        self.assertFalse(any(c['command'] in ('apt-get', 'psql', 'pg_createcluster', 'pg_ctlcluster') for c in commands))

    def test_wrong_node_without_nvm_cannot_report_ready(self):
        result, commands = self.run_bootstrap(uid='1000', node='v22.0.0')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Node.js 24', result.stderr)
        self.assertFalse(any(c['command'] in ('apt-get', 'psql', 'pg_createcluster', 'pg_ctlcluster', 'npm') for c in commands))
        self.assertNotIn('PostgreSQL 16 + PostGIS ready', result.stdout)

    def test_wrong_server_version_cannot_report_ready(self):
        result, commands = self.run_bootstrap(uid='1000', pg_version='170001')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('PostgreSQL 16', result.stderr)
        self.assertFalse(any(c['command'] == 'psql' and 'CREATE ROLE' in c['args'][-1] for c in commands))
        self.assertNotIn('PostgreSQL 16 + PostGIS ready', result.stdout)

    def test_missing_postgis_cannot_report_ready(self):
        result, commands = self.run_bootstrap(uid='1000', postgis='')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('PostGIS 3', result.stderr)
        self.assertFalse(any(c['command'] == 'psql' and 'CREATE ROLE' in c['args'][-1] for c in commands))
        self.assertNotIn('PostgreSQL 16 + PostGIS ready', result.stdout)

    def test_role_lookup_failure_does_not_create_role(self):
        result, commands = self.run_bootstrap(uid='1000', role_error='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(c['command'] == 'psql' and 'CREATE ROLE' in c['args'][-1] for c in commands))
        self.assertFalse(any(c['command'] == 'createdb' for c in commands))
        self.assertNotIn('PostgreSQL 16 + PostGIS ready', result.stdout)

    def test_cluster_listing_failure_does_not_create_or_start_cluster(self):
        result, commands = self.run_bootstrap('codex-start-db.sh', uid='1000', cluster_error='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(c['command'] in ('pg_createcluster', 'pg_ctlcluster') for c in commands))

    def test_foreign_cluster_port_is_refused_before_admin_sql(self):
        result, commands = self.run_bootstrap(uid='1000', cluster_port='5433')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('5432', result.stderr)
        self.assertFalse(any(c['command'] == 'psql' for c in commands))
        self.assertNotIn('PostgreSQL 16 + PostGIS ready', result.stdout)

    def test_hba_read_failure_does_not_append_reload_or_report_connections(self):
        result, commands = self.run_bootstrap('codex-start-db.sh', uid='1000', hba_error='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('HBA', result.stderr)
        self.assertFalse(any(c['command'] == 'tee' or (c['command'] == 'pg_ctlcluster' and 'reload' in c['args']) for c in commands))
        self.assertNotIn('export DATABASE_URL', result.stdout)

    def test_hba_marker_matcher_failure_does_not_append_or_reload(self):
        result, commands = self.run_bootstrap('codex-start-db.sh', uid='1000', marker_error='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(c['command'] == 'tee' or (c['command'] == 'pg_ctlcluster' and 'reload' in c['args']) for c in commands))
        self.assertNotIn('export DATABASE_URL', result.stdout)

    def test_missing_marker_after_elevated_read_appends_exact_existing_rule(self):
        result, commands = self.run_bootstrap('codex-start-db.sh', uid='1000', hba_absent='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        reads = [c for c in commands if c['command'] == 'cat']
        self.assertEqual(len(reads), 1)
        self.assertEqual(reads[0]['actor'], 'root')
        writes = [c for c in commands if c['command'] == 'tee']
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0]['actor'], 'root')
        self.assertEqual(writes[0]['stdin'], 'host all all 127.0.0.1/32 scram-sha-256 # sah-sandbox\n')
        self.assertEqual(writes[0]['args'], ['-a', '/etc/postgresql/16/main/pg_hba.conf'])

    def test_privilege_preflight_prevents_nvm_mutations(self):
        result, commands = self.run_bootstrap(uid='1000', sudo=False, node='v22.0.0', nvm=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('sudo', result.stderr)
        self.assertFalse(any(c['command'] == 'nvm_probe' for c in commands))
        self.assertFalse(any(c['command'] in ('apt-get', 'psql', 'pg_createcluster', 'pg_ctlcluster') for c in commands))


if __name__ == '__main__':
    unittest.main(verbosity=2)
