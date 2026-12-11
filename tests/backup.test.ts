/**
 * A backup of an Odoo site holds its filestore (#18). The core's database hook asks the plugin for the
 * dump of an Odoo project (odoo_export_db / odoo_import_db / odoo_db_extension): its own dump is the
 * database and the data directory of the Odoo container, put back together; a *.sql.gz name still asks
 * for the database alone.
 *
 * `ddev` and `docker` are stand-ins: the database is a file, and the Odoo container's /var/lib/odoo is a
 * folder of the test, which `docker exec … tar` reads and writes. Real tar and gzip do the rest.
 */
import test, { after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const PKG = fs.existsSync(path.join(__dirname, '..', 'package.json')) ? path.join(__dirname, '..') : path.join(__dirname, '..', '..');
const FUNCTIONS = path.join(PKG, 'scripts', 'functions', 'fun-odoo.sh');
const temps: string[] = [];
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

// The database is DB (a text file); the Odoo container's data directory is VAR. RUNNING=false: the container is stopped.
const STANDINS = `
ddev() {
  echo "ddev $*" >> "$LOG" ;
  case "$1" in
    export-db) local f="\${2#--file=}" ; printf '%s\\n' "$(cat "$DB")" | gzip > "$f" ;;
    import-db) local f="\${2#--file=}" ; gzip -dc "$f" > "$DB" ;;
  esac
}
docker() {
  echo "docker $*" >> "$LOG" ;
  case "$1" in
    inspect) echo "\${RUNNING:-true}" ;;
    start|restart) echo "$2" ;;
    exec)
      if [ "$2" = "-i" ] ; then
        bash -c "$(printf '%s' "$6" | sed "s#/var/lib/odoo#$VAR#g")" ;
      else
        shift 2 ; "$@" 2>/dev/null | true ; tar -C "$VAR" --exclude=./sessions -cf - . ;
      fi ;;
  esac
}`;

function site() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odoo-backup-'));
  temps.push(root);
  const proj = path.join(root, 'shop');
  fs.mkdirSync(path.join(proj, '.ddev'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.ddev', 'config.yaml'), 'name: shop\ntype: generic\n');
  fs.writeFileSync(path.join(proj, '.ddev', 'config.odoo.yaml'), 'web_environment: []\n');
  const v = path.join(root, 'var');
  fs.mkdirSync(path.join(v, 'filestore', 'db', 'ab'), { recursive: true });
  fs.mkdirSync(path.join(v, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(v, 'filestore', 'db', 'ab', 'abcdef'), 'an image of a product');
  fs.writeFileSync(path.join(v, 'sessions', 'werkzeug_x.sess'), 'a session');
  fs.writeFileSync(path.join(root, 'db'), 'the database v1');
  return { root, proj, v, db: path.join(root, 'db'), log: path.join(root, 'log') };
}

function bash(s: ReturnType<typeof site>, script: string, env: Record<string, string> = {}) {
  return spawnSync('bash', ['-c', `${STANDINS}\nsource ${FUNCTIONS}\ncd ${s.proj}\n${script}`], { encoding: 'utf8', env: { ...process.env, LOG: s.log, DB: s.db, VAR: s.v, ...env } });
}

test('the extension of the plugin\'s own dumps is .odoo.tar, and the container is the project\'s', () => {
  const s = site();
  const r = bash(s, 'odoo_db_extension ; odoo_container');
  assert.deepStrictEqual(r.stdout.trim().split('\n'), ['.odoo.tar', 'ddev-shop-odoo']);
});

test('the own dump holds the database and the data directory, without the sessions', () => {
  const s = site();
  const out = path.join(s.root, 'b.odoo.tar');
  const r = bash(s, `odoo_export_db ${out}`);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /holds the database and the data directory: 1 file\(s\) of the filestore/);
  assert.deepStrictEqual(spawnSync('tar', ['-tf', out], { encoding: 'utf8' }).stdout.trim().split('\n').sort(), ['data.tar', 'db.sql.gz']);
  const x = path.join(s.root, 'x');
  fs.mkdirSync(x);
  spawnSync('tar', ['-C', x, '-xf', out]);
  const data = spawnSync('tar', ['-tf', path.join(x, 'data.tar')], { encoding: 'utf8' }).stdout;
  assert.match(data, /\.\/filestore\/db\/ab\/abcdef/);
  assert.doesNotMatch(data, /sessions/);
});

test('a .sql.gz name asks for the database alone', () => {
  const s = site();
  const r = bash(s, `odoo_export_db ${path.join(s.root, 'safety.sql.gz')}`);
  assert.strictEqual(r.status, 0);
  assert.doesNotMatch(fs.readFileSync(s.log, 'utf8'), /docker exec/);
});

test('backup, remove, restore: the filestore and the database come back', () => {
  const s = site();
  const out = path.join(s.root, 'b.odoo.tar');
  assert.strictEqual(bash(s, `odoo_export_db ${out}`).status, 0);
  // The remove deletes the volume; a new start makes an empty one, and the database is a new one.
  fs.rmSync(s.v, { recursive: true });
  fs.mkdirSync(path.join(s.v, 'filestore'), { recursive: true });
  fs.writeFileSync(s.db, 'an empty database');
  const r = bash(s, `odoo_import_db ${out}`);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(s.v, 'filestore', 'db', 'ab', 'abcdef'), 'utf8'), 'an image of a product');
  assert.strictEqual(fs.readFileSync(s.db, 'utf8').trim(), 'the database v1');
  assert.match(fs.readFileSync(s.log, 'utf8'), /docker restart ddev-shop-odoo/);
});

test('a dump that is not whole replaces nothing', () => {
  const s = site();
  const bad = path.join(s.root, 'bad.odoo.tar');
  fs.writeFileSync(path.join(s.root, 'db.sql.gz'), 'not gzip');
  spawnSync('tar', ['-C', s.root, '-cf', bad, 'db.sql.gz']);
  const r = bash(s, `odoo_import_db ${bad}`);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /is not a whole Odoo dump/);
  assert.ok(!fs.existsSync(s.log) || !/import-db|docker exec/.test(fs.readFileSync(s.log, 'utf8')), 'nothing was asked');
  assert.strictEqual(fs.readFileSync(s.db, 'utf8'), 'the database v1');
});

test('a stopped Odoo container is said, and no dump is written', () => {
  const s = site();
  const out = path.join(s.root, 'b.odoo.tar');
  const r = bash(s, `odoo_export_db ${out}`, { RUNNING: 'false' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /is not running: start the project/);
  assert.ok(!fs.existsSync(out));
});
