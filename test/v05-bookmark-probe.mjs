// M0: synthetic data only. The PostgreSQL variant runs the same SQL inside
// disposable network-isolated containers, never against a configured host DB.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const postgres = process.argv.includes('--postgres');

function scenario(size, pg) {
  const sql = [], expected = [];
  const check = (query, value) => {
    sql.push(query);
    expected.push(String(value));
  };
  const middle = size / 2;
  const series = pg ? `SELECT generate_series(1,${size}) AS n`
    : `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<${size}) SELECT n FROM seq`;
  sql.push(
    'CREATE TEMP TABLE comments (workspace TEXT, task TEXT, id INTEGER, version INTEGER, visible INTEGER, PRIMARY KEY(workspace,task,id))',
    `INSERT INTO comments SELECT 'w','t',n,1,1 FROM (${series}) AS series`,
    "INSERT INTO comments VALUES ('w','other',1,1,1),('else','t',1,1,1)",
    'CREATE TEMP TABLE access_list (workspace TEXT, task TEXT, viewer TEXT, PRIMARY KEY(workspace,task,viewer))',
    "INSERT INTO access_list VALUES ('w','t','alice'),('w','other','alice'),('w','t','bob')",
    // Prood personal_lists uses a single revision per user/workspace/kind.
    'CREATE TEMP TABLE personal_lists (workspace_id TEXT,user_id TEXT,kind TEXT,revision INTEGER,items_json TEXT,PRIMARY KEY(workspace_id,user_id,kind))',
    `INSERT INTO personal_lists VALUES ('w','alice','bookmark',1,'[["t",${middle}],["other",1]]')`,
    'CREATE TEMP TABLE marks (workspace TEXT, task TEXT, viewer TEXT, id INTEGER, version INTEGER, revision INTEGER, PRIMARY KEY(workspace,task,viewer))',
    `CREATE TEMP VIEW authorized AS SELECT c.workspace,c.task,a.viewer,c.id,c.version
      FROM comments c JOIN access_list a ON a.workspace=c.workspace AND a.task=c.task WHERE c.visible=1`,
    `CREATE TEMP VIEW available AS SELECT m.*,c.version AS current_version FROM marks m
      JOIN authorized c ON m.workspace=c.workspace AND m.task=c.task AND m.viewer=c.viewer AND m.id=c.id`,
  );
  const key = (task = 't') => `workspace='w' AND task='${task}' AND viewer='alice'`;
  const mark = (id, revision, task = 't') => {
    const target = `SELECT workspace,task,viewer,id,version FROM authorized WHERE ${key(task)} AND id=${id}`;
    if (!revision) return `INSERT INTO marks SELECT workspace,task,viewer,id,version,1 FROM (${target}) AS src
        WHERE true ON CONFLICT(workspace,task,viewer) DO NOTHING`;
    return `UPDATE marks SET id=${id},version=(SELECT version FROM (${target}) AS src),revision=revision+1
      WHERE ${key(task)} AND revision=${revision} AND EXISTS (${target})`;
  };
  const read = (task = 't') => `SELECT COALESCE(MAX(id),0) FROM available WHERE ${key(task)}`;
  sql.push(mark(1,0),mark(size,1),mark(middle,2),mark(1,0,'other'));
  check(read(), middle);
  check("SELECT COUNT(*) FROM available WHERE viewer='bob' OR workspace='else'", 0);
  // Two clients started with the same list revision. The second task's
  // independent write conflicts on the list but not on separate rows.
  const listWrite = 'UPDATE personal_lists SET revision=revision+1 WHERE revision=1';
  sql.push(listWrite, listWrite, mark(size,3), mark(1,1,'other'), mark(1,3));
  check('SELECT revision FROM personal_lists', 2);
  check('SELECT revision FROM marks WHERE ' + key('other'), 2);
  check(read(), size);
  sql.push(`UPDATE comments SET version=2 WHERE id=${size}`);
  check('SELECT current_version-version FROM available WHERE ' + key(), 1);
  sql.push(`UPDATE comments SET visible=0 WHERE id=${size}`, mark(size,4));
  check(read(), 0);
  check('SELECT revision FROM marks WHERE ' + key(), 4);
  sql.push(mark(middle,4), "DELETE FROM access_list WHERE " + key(), mark(1,5));
  check(read(), 0);
  check(read('other'), 1);
  // Existing unfiltered workspace read still includes the old reference.
  check(`SELECT COUNT(*) FROM personal_lists WHERE workspace_id='w' AND user_id='alice'
    AND items_json LIKE '%["t",${middle}]%'`, 1);
  // Simulate a legacy writer which has no knowledge of the new table.
  sql.push(`INSERT INTO comments VALUES ('w','t',${size+1},1,1)`,
    "INSERT INTO access_list VALUES ('w','t','alice')");
  check(read(), middle);
  check("SELECT COUNT(*) FROM comments WHERE workspace='w' AND task='t'", size + 1);
  sql.push('UPDATE marks SET id=NULL,version=NULL,revision=revision+1 WHERE ' + key() + ' AND revision=5',
    mark(1,5),mark(1,0));
  check(read(), 0);
  check('SELECT revision FROM marks WHERE ' + key(), 6);
  return { sql, expected };
}

for (const engine of postgres ? ['postgres:16-alpine', 'postgres:18-alpine'] : ['sqlite']) {
  for (const size of [1000, 100000]) {
    const { sql, expected } = scenario(size, postgres);
    let actual;
    if (postgres) {
      const script = `set -eu
        dir=$(mktemp -d)
        initdb -D "$dir" --locale=C >/dev/null
        pg_ctl -D "$dir" -l "$dir/log" -o "-k /tmp -c listen_addresses=''" -w start >/dev/null
        psql -h /tmp -XqAt -v ON_ERROR_STOP=1 -d postgres`;
      actual = execFileSync('docker', ['run','--rm','--network','none','-i','--user','postgres',
        '--entrypoint','sh',engine,'-c',script], { input: sql.join(';\n') + ';\n', encoding: 'utf8' }).trim().split('\n');
    } else {
      const db = new DatabaseSync(':memory:');
      actual = [];
      try {
        for (const query of sql) {
          if (query.startsWith('SELECT')) actual.push(String(Object.values(db.prepare(query).get())[0]));
          else db.exec(query);
        }
      } finally { db.close(); }
    }
    assert.deepEqual(actual, expected, engine + ' ' + size);
    console.log(engine, size, expected.length, 'bookmark checks passed');
  }
}
