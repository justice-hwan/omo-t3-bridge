"""Exercise the actual installation and rollback tool under an isolated HOME."""

from hashlib import sha256
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def test():
    with tempfile.TemporaryDirectory(prefix='bridge-rollback-') as tmp:
        home = Path(tmp)
        target = home / '.local/bin/omo-t3-bridge.ts'
        original = b'#!/bin/sh\necho previous\n'
        candidate = (ROOT / 'dist/omo-t3-bridge.ts').read_bytes()
        target.parent.mkdir(mode=0o700, parents=True)
        target.write_bytes(original)
        target.chmod(0o700)
        old, new = sha256(original).hexdigest(), sha256(candidate).hexdigest()
        safe_backup = home / '.t3/omo-backups' / ('bridge-before-mass-' + old[:16] + '.ts')

        def invoke(previous, operation, selected, ok=True):
            run = subprocess.run(
                [
                    sys.executable,
                    '-B',
                    str(ROOT / 'install-bridge.py'),
                    '--expected',
                    previous,
                    operation,
                    selected,
                ],
                cwd=tmp,
                env=dict(os.environ, HOME=tmp),
                capture_output=True,
                timeout=10,
            )
            assert (run.returncode == 0) == ok, run.stderr[-350:]
            assert target.stat().st_mode & 0o777 == 0o700
            assert not list(target.parent.glob('.omo-t3-*'))

        invoke(new, '--tested', new, False)
        assert target.read_bytes() == original and not safe_backup.exists()
        invoke(old, '--tested', old, False)
        invoke(old, '--tested', new)
        assert target.read_bytes() == candidate and safe_backup.read_bytes() == original
        invoke(new, '--tested', new)
        invoke(new, '--restore', old)
        assert target.read_bytes() == original
        invoke(old, '--restore', new)
        assert target.read_bytes() == candidate
        safe_backup.write_bytes(b'corrupt')
        invoke(new, '--restore', old, False)
        assert target.read_bytes() == candidate
        safe_backup.unlink()
        safe_backup.symlink_to(target)
        invoke(new, '--restore', old, False)
        assert target.read_bytes() == candidate
        print(
            'PASS: verified isolated install, idempotency, rollback, restore, corrupt backup and symlink refusal'
        )
        # An update may remove the wrapper completely. Recovery must never
        # clobber an existing path, even a dangling link or a racing install.
        def repair(digest):
            p = subprocess.run(
                [sys.executable, '-B', str(ROOT / 'install-bridge.py'), '--if-missing', digest],
                env=dict(os.environ, HOME=tmp), cwd=tmp, capture_output=True, timeout=10,
            )
            return p.returncode == 0

        assert not repair(new) and target.read_bytes() == candidate
        target.unlink()
        assert not repair(old) and not os.path.lexists(target)
        target.symlink_to(home / 'absent')
        assert not repair(new) and target.is_symlink() and not (home / 'absent').exists()
        target.unlink()
        other = home / 'other'
        other.write_bytes(original)
        target.symlink_to(other)
        assert not repair(new) and target.is_symlink() and other.read_bytes() == original
        target.unlink()
        with ThreadPoolExecutor(4) as workers:
            assert sum(workers.map(repair, [new] * 4)) == 1
        assert not target.is_symlink() and target.stat().st_mode & 0o777 == 0o700
        assert target.read_bytes() == candidate and not list(target.parent.glob('.omo-t3-*'))
        print('PASS: missing-file recovery, digest and link checks, four racing restores with one writer')


if __name__ == '__main__':
    test()
