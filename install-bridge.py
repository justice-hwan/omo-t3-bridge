"""Install or restore one hash-checked Bridge bundle, preserving the current one."""

from pathlib import Path
import argparse
import hashlib
import os
import re
import stat
import tempfile

here = Path(__file__).resolve().parent
target = Path.home() / '.local/bin/omo-t3-bridge.ts'
bundle = here / 'dist/omo-t3-bridge.ts'
backup = Path.home() / '.t3/omo-backups'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def backup_path(digest):
    if not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('Expected a complete SHA-256 digest')
    return backup / ('bridge-before-mass-' + digest[:16] + '.ts')


def recover_missing(digest):
    # Never replace a file that appeared during repair. A same-directory
    # hard link publishes the fully written inode with exclusive creation.
    if not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('Expected a complete SHA-256 digest')
    if bundle.is_symlink() or bundle.parent.is_symlink() or not bundle.is_file():
        raise ValueError('Expected the release bundle')
    if target.parent.is_symlink() or target.parent.parent.is_symlink() or not target.parent.is_dir():
        raise ValueError('Missing or linked installation directory')
    if os.path.lexists(target):
        raise FileExistsError('A bridge path already exists. No changes made.')
    data = bundle.read_bytes()
    if sha(data) != digest or not data.startswith(b'#!/') or b'omo_t3_workflow' not in data:
        raise ValueError('Unverified recovery bundle')
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.omo-t3-') as temp:
        os.fchmod(temp.fileno(), 0o700)
        temp.write(data)
        temp.flush()
        os.fsync(temp.fileno())
        os.link(temp.name, target, follow_symlinks=False)
    if target.is_symlink() or target.read_bytes() != data or stat.S_IMODE(target.stat().st_mode) != 0o700:
        raise ValueError('Recovery validation failed')
    print('Recovered missing bridge', target, digest)


def install(expected, sign, *, restore=False):
    source = backup_path(sign) if restore else bundle
    if target.is_symlink() or not target.is_file():
        raise ValueError('Existing regular Bridge file required')
    if source.is_symlink() or backup.is_symlink():
        raise ValueError('Unexpected bundle or backup link')
    before = target.read_bytes()
    data = source.read_bytes()
    if sha(before) != expected or sha(data) != sign:
        raise ValueError('Existing bridge or selected bundle changed')
    if not data.startswith(b'#!/') or (not restore and b'omo_t3_workflow' not in data):
        raise ValueError('Unexpected build')
    if before == data:
        print('Unchanged', sha(data))
        return
    backup.mkdir(mode=0o700, parents=True, exist_ok=True)
    b = backup_path(sha(before))
    if b.is_symlink():
        raise ValueError('Unexpected backup link')
    if not b.exists():
        with b.open('xb') as f:
            os.fchmod(f.fileno(), 0o700)
            f.write(before)
            f.flush()
            os.fsync(f.fileno())
    if not b.is_file() or b.read_bytes() != before:
        raise ValueError('Backup verification failed')
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.omo-t3-', delete=False) as f:
            temp = Path(f.name)
            os.fchmod(f.fileno(), 0o700)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if target.is_symlink() or target.read_bytes() != before:
            raise ValueError('Concurrent change')
        os.replace(temp, target)
    finally:
        if temp and temp.exists():
            temp.unlink()
    if target.read_bytes() != data or stat.S_IMODE(target.stat().st_mode) != 0o700:
        raise ValueError('Installed bridge validation failed')
    print('Backup', b, sha(before))
    print('Restored' if restore else 'Installed', target, sha(data))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--expected', help='SHA-256 of the currently installed bridge')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--tested', help='SHA-256 of the tested new bundle')
    mode.add_argument('--restore', help='SHA-256 of one previously backed-up bridge')
    mode.add_argument('--if-missing', help='Recreate only an absent file from the bundle with this SHA-256')
    args = parser.parse_args()
    if args.if_missing is not None:
        if args.expected is not None:
            parser.error('--expected cannot be combined with --if-missing')
        recover_missing(args.if_missing)
    else:
        if not args.expected:
            parser.error('--expected is required when replacing an existing file')
        install(args.expected, args.tested or args.restore, restore=bool(args.restore))
