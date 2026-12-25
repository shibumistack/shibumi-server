"""Private directory snapshots for shis. Requires Python 3.11+ with SQLite."""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + '\n')


def inventory(apps):
    volumes = json.loads(run('podman', 'volume', 'inspect', '--all') or '[]') or []
    ids = run('podman', 'ps', '-aq').split()
    containers = json.loads(run('podman', 'inspect', *ids)) if ids else []
    result = {}
    for key, app in apps.items():
        project = app['composeProject']
        mounts = {}
        for container in containers:
            labels = container['Config'].get('Labels') or {}
            if project not in (labels.get('com.docker.compose.project'), labels.get('io.podman.compose.project')):
                continue
            for m in container.get('Mounts') or []:
                if m['Type'] == 'tmpfs':
                    continue
                if m['Type'] != 'volume':
                    raise ValueError(f"{key}: unsupported mount {m['Destination']}; back it up separately")
                mounts[m['Name']] = m['Destination']
        selected = {}
        for v in volumes:
            name, labels = v['Name'], v.get('Labels') or {}
            owner = labels.get('com.docker.compose.project') or labels.get('io.podman.compose.project')
            if name in mounts or owner == project or (not owner and name.startswith(project + '_')):
                if not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_.-]*', name) or not v['Mountpoint']:
                    raise ValueError(f'{key}: cannot locate volume {name}')
                selected[name] = v['Mountpoint']
        if mounts.keys() - selected.keys():
            raise ValueError(f'{key}: missing mounted volume')
        result[key] = {'volumes': selected, 'mounts': mounts}
    return result


def integrity(path):
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError(f'Corrupt SQLite snapshot: {path.name}')


def copy_data(source, target, root, manifest):
    metadata = source.lstat()
    rel = str(target.relative_to(root))
    manifest['permissions'][rel] = [metadata.st_uid, metadata.st_gid, metadata.st_mode & 0o777]
    if source.is_symlink():
        raise ValueError(f'Unsupported volume symlink: {rel}')
    if source.is_dir():
        target.mkdir()
        for child in source.iterdir():
            # A SQLite backup already contains committed WAL data. Never replay a live journal on restore.
            if child.name.endswith(('-wal', '-shm', '-journal')):
                main = child.with_name(child.name.rsplit('-', 1)[0])
                if not main.is_symlink() and main.is_file():
                    with main.open('rb') as f:
                        if f.read(16) == b'SQLite format 3\x00':
                            continue
            copy_data(child, target / child.name, root, manifest)
        return
    if not source.is_file():
        raise ValueError(f'Unsupported volume entry: {rel}')
    with source.open('rb') as f:
        sqlite = f.read(16) == b'SQLite format 3\x00'
    if sqlite:
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as db, closing(sqlite3.connect(target)) as dst:
            db.backup(dst)
        integrity(target)
        manifest['sqlite'].append(rel)
    else:
        if source.suffix.lower() in ('.db', '.sqlite', '.sqlite3'):
            print(f'Warning: {rel} is not SQLite; raw copy only', file=sys.stderr)
        shutil.copyfile(source, target)


def checksums(root):
    result = {}
    for p in root.rglob('*'):
        if p == root / 'manifest.json':
            continue
        if p.is_symlink():
            if os.path.isabs(os.readlink(p)) or not p.resolve().is_relative_to(root):
                raise ValueError(f'Unsafe link: {p.name}')
            digest = 'link:' + os.readlink(p)
        elif p.is_dir():
            digest = 'directory'
        elif p.is_file():
            with p.open('rb') as f:
                digest = hashlib.file_digest(f, 'sha256').hexdigest()
        else:
            raise ValueError(f'Unsupported file: {p.name}')
        result[str(p.relative_to(root))] = digest
    return result


def verify(root):
    manifest = json.loads((root / 'manifest.json').read_text())
    if manifest['version'] != 1 or checksums(root) != manifest['files']:
        raise ValueError('Snapshot does not match manifest')
    for name in manifest['sqlite']:
        if name not in manifest['files']:
            raise ValueError('Invalid SQLite path')
        integrity(root / name)
    print(f"Verified {len(manifest['apps'])} apps, {len(manifest['sqlite'])} SQLite files, {len(manifest['files'])} entries")


def snapshot(root, config, apps, inventory):
    manifest = {'version': 1, 'created': datetime.now(timezone.utc).isoformat(), 'apps': {}, 'permissions': {}, 'sqlite': []}
    if any(root.is_relative_to(Path(p).resolve()) for p in [config, '/etc/caddy', *(v for item in inventory.values() for v in item['volumes'].values())]):
        raise ValueError('Snapshot directory must be outside backup inputs')
    shutil.copytree(config, root / 'server', symlinks=True)
    caddy = Path('/etc/caddy')
    if caddy.exists():
        shutil.copytree(caddy, root / 'caddy', symlinks=True)
    for key, app in apps.items():
        base = root / 'apps' / key
        base.mkdir(parents=True)
        checkout = Path(app['checkout']).resolve()
        if root.is_relative_to(checkout):
            raise ValueError('Snapshot destination inside checkout')
        commit = run('git', '-C', checkout, 'rev-parse', 'HEAD')
        shutil.copytree(checkout, base / 'source', symlinks=True, ignore=shutil.ignore_patterns('.git', 'node_modules'))
        if commit != run('git', '-C', checkout, 'rev-parse', 'HEAD'):
            raise ValueError(f'{key}: checkout changed during backup')
        item = inventory[key]
        (base / 'volumes').mkdir()
        for name, path in item['volumes'].items():
            copy_data(Path(path), base / 'volumes' / name, root, manifest)
        meta = {**app, 'checkoutCommit': commit, 'mounts': item['mounts'], 'volumes': sorted(item['volumes'])}
        write_json(base / 'app.json', meta)
        manifest['apps'][key] = commit
        (base / 'README.md').write_text(f"# {key}\n\nhttps://github.com/{app['repository']} at checkout {commit}.\n\n"
            f"Copy source/ to a clean checkout. See app.json for ports, Compose service and mounts. "
            f"Restore volumes/ before starting the service. Check ../../server/env/{key}.env if present. See ../../README.md.\n")
    (root / 'README.md').write_text(Path(__file__).parent.parent.joinpath('docs/backups.md').read_text())
    manifest['files'] = checksums(root)
    write_json(root / 'manifest.json', manifest)
    verify(root)


def main():
    os.umask(0o077)
    action = sys.argv[1]
    path = Path(sys.argv[2]).absolute()
    if action == 'verify':
        return verify(path.resolve())
    if action == 'backup':
        config = Path.home() / '.config/shibumi-server'
        apps = json.load(sys.stdin)
        plan = inventory(apps)
        if sys.argv[2] == '--dry-run':
            for key, item in plan.items():
                print(key, *item['volumes'])
            return
        subprocess.run(['podman', 'unshare', sys.executable, '-I', __file__, 'capture', str(path), str(config)],
                       input=json.dumps([apps, plan]), text=True, check=True)
        return
    target = Path(sys.argv[3]).absolute() if action == 'restore' else path
    if target.exists() or target.is_symlink():
        raise FileExistsError(f'Refusing to overwrite {target}')
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        root = Path(temp).resolve() / 'snapshot'
        if action == 'capture':
            root.mkdir()
            snapshot(root, Path(sys.argv[3]), *json.load(sys.stdin))
        elif action == 'restore':
            if root.is_relative_to(path.resolve()):
                raise ValueError('Restore outside the backup directory')
            verify(path.resolve())
            shutil.copytree(path, root, symlinks=True)
            verify(root)
        else:
            raise ValueError('Unknown action')
        root.chmod(0o700)
        root.rename(target)
    print(f'Private snapshot ready: {target}')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit(f'{error}\nNext: check paths, permissions and available space; retry with a new destination.')
