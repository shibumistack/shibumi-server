import { expect, test } from "bun:test";
import { parseCliArgs } from "../src/cli-args";

test("backups capture committed WAL data, reject tampering and never overwrite a restore", () => {
  expect(parseCliArgs(["backup", "--dry-run"])).toEqual({ name: "backup", action: "backup", paths: ["--dry-run"] });
  expect(() => parseCliArgs(["restore", "source"])).toThrow();
  const result = Bun.spawnSync(["python3", "-B", "-c", `
from backup import *
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    source, snapshot, restored = tmp/'source', tmp/'snapshot', tmp/'restored'
    source.mkdir()
    snapshot.mkdir()
    with closing(sqlite3.connect(source/'app.db')) as db:
        db.execute('pragma journal_mode=WAL')
        db.execute('create table items(id integer)')
        db.execute('insert into items values(42)')
        db.commit()
        (source/'upload').write_bytes(b'photo')
        m = dict(version=1, apps={}, sqlite=[], permissions={})
        copy_data(source, snapshot/'data', snapshot, m)
    assert m['sqlite'] == ['data/app.db'] and not (snapshot/'data/app.db-wal').exists()
    m['files'] = checksums(snapshot)
    write_json(snapshot/'manifest.json', m)
    cmd = [sys.executable, '-I', 'backup.py', 'restore', snapshot, restored]
    subprocess.run(cmd, check=True)
    assert subprocess.run(cmd, capture_output=True).returncode != 0
    assert (restored/'data/upload').read_bytes() == b'photo'
    with closing(sqlite3.connect(restored/'data/app.db')) as db:
        assert db.execute('select * from items').fetchall() == [(42,)]
    (snapshot/'data/upload').write_bytes(b'bad')
    assert subprocess.run(cmd[:-1]+[tmp/'bad'], capture_output=True).returncode != 0
    assert not (tmp/'bad').exists()
`], { cwd: `${import.meta.dir}/../src` });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
