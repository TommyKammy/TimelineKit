// M0: reduced SQLite projections only. No host DB, API or migration is touched.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const id = n => 'row-' + String(n).padStart(6, '0');
const hoursAgo = hours => new Date(Date.UTC(2026, 11, 16, 12) - hours * 3600000).toISOString();

function seed(db, size) {
  db.exec(`
    CREATE TABLE timeline_entry(scope_key TEXT, entry_id TEXT, position INTEGER,
      recorded_at TEXT, family TEXT, audience TEXT, content_state TEXT, projection_version INTEGER,
      PRIMARY KEY(scope_key, entry_id));
    CREATE INDEX timeline_entry_list ON timeline_entry(scope_key, position DESC);
    CREATE TABLE task_comments(task_id TEXT, id TEXT PRIMARY KEY, created_at TEXT, deleted_at TEXT);
    CREATE INDEX timeline_comment_page ON task_comments(task_id, created_at, id);
    CREATE TABLE timeline_task_events(workspace_id TEXT, task_id TEXT, event_id TEXT, occurred_at TEXT,
      event_type TEXT, PRIMARY KEY(workspace_id, task_id, event_id));
    CREATE INDEX timeline_event_page ON timeline_task_events(workspace_id, task_id, occurred_at, event_id);
    BEGIN;`);
  const entry = db.prepare('INSERT INTO timeline_entry VALUES (?,?,?,?,?,?,?,?)');
  const comments = db.prepare('INSERT INTO task_comments VALUES (?,?,?,?)');
  const events = db.prepare('INSERT INTO timeline_task_events VALUES (?,?,?,?,?)');
  for (let n = 0; n < size; n++) {
    const time = hoursAgo(Math.floor((size - n - 1) / 4));
    const scope = n % 20 === 3 ? 'other' : 'task';
    const hidden = n % 20 === 1, deleted = n % 20 === 2;
    entry.run(scope, id(n), n + 1, time, n % 2 ? 'activity' : 'comment',
      hidden ? 'internal' : 'participants', deleted ? 'deleted' : 'visible', n % 8 ? 1 : 2);
    if (n % 2) events.run('workspace', scope, id(n), time, hidden ? 'internal' : 'task.updated');
    else comments.run(scope, id(n), time, deleted ? hoursAgo(0) : null);
  }
  db.exec('COMMIT');
}

// Filter before LIMIT, resolve the anchor in the same authorized projection.
// The Prood prototype assumes a task already authorized by the host and a
// synthetic allow-list of public events. No event payloads are read.
const reference = `SELECT entry_id AS id, position AS pos, recorded_at AS stamp, family
  FROM timeline_entry WHERE scope_key='task' AND audience='participants' AND content_state='visible'`;
const comments = `SELECT id, created_at AS stamp, 'comment' AS family
  FROM task_comments WHERE task_id='task' AND deleted_at IS NULL`;
const events = `SELECT event_id AS id, occurred_at AS stamp, 'activity' AS family
  FROM timeline_task_events WHERE workspace_id='workspace' AND task_id='task' AND event_type='task.updated'`;

function queries(prood, onlyComments = false) {
  const streams = onlyComments ? [comments] : [comments, events];
  const source = prood ? streams.join(' UNION ALL ') : reference + (onlyComments ? " AND family='comment'" : '');
  const order = prood ? 'stamp,id' : 'pos';
  const near = prood ? streams.map(sql => `SELECT * FROM (
    SELECT * FROM (${sql}) WHERE (stamp,id)>=(SELECT stamp,id FROM anchor) ORDER BY stamp,id LIMIT $take)`).join(' UNION ALL ')
    : `${source} AND position>=(SELECT pos FROM anchor)`;
  return {
    newer: `WITH anchor AS (SELECT * FROM (${source}) WHERE id=$id)
      SELECT id FROM (${near}) ORDER BY ${order} LIMIT $take`,
    summary: `WITH ranked AS (
      SELECT id,family,row_number() OVER (PARTITION BY family ORDER BY ${order}) AS rank
      FROM (${source}) WHERE stamp >= $from AND stamp < $until)
      SELECT family,count(*) AS count,max(CASE WHEN rank=1 THEN id END) AS first
      FROM ranked GROUP BY family ORDER BY family`,
  };
}

function measure(statement, parameters) {
  const rounds = [];
  for (let run = 0; run < 3; run++) {
    const times = [];
    for (let i = -5; i < 30; i++) {
      const start = performance.now();
      statement.all(parameters);
      if (i >= 0) times.push(performance.now() - start);
    }
    rounds.push(times.sort((a, b) => a - b)[28]);
  }
  return Number(rounds.sort((a, b) => a - b)[1].toFixed(3));
}

function check(db, size, prood) {
  const sql = queries(prood);
  const newer = db.prepare(sql.newer), filtered = db.prepare(queries(prood, true).newer);
  const summary = db.prepare(sql.summary);
  const middle = size / 2;
  const page = (anchor, statement = newer) => {
    const rows = statement.all({ id: id(anchor), take: 4 });
    return [rows.slice(0, 3).reverse().map(row => row.id), rows.length > 3];
  };
  for (const start of [0, middle]) {
    assert.deepEqual(page(start), [[start + 5, start + 4, start].map(id), true]);
    assert.deepEqual(page(start + 5), [[start + 7, start + 6, start + 5].map(id), true]);
    assert.deepEqual(page(start, filtered), [[start + 6, start + 4, start].map(id), true]);
    assert.deepEqual(page(start + 5, filtered), [[], false]);
    for (const i of [1, 2, 3]) assert.deepEqual(page(start + i), [[], false]);
  }
  assert.deepEqual(page(size - 1), [[id(size - 1)], false]);
  assert.deepEqual(page(size), [[], false]);
  const interval = hours => ({ from: hoursAgo(hours), until: hoursAgo(0) });
  for (const [hours, activities, firstEvent, count, firstComment] of [
    [24, 38, 95, 43, 100], [168, 270, 675, 303, 676],
  ]) {
    assert.deepEqual(summary.all(interval(hours)).map(row => ({ ...row })), [
      { family: 'activity', count: activities, first: id(size - firstEvent) },
      { family: 'comment', count, first: id(size - firstComment) },
    ]);
  }
  assert.deepEqual(summary.all({ from: hoursAgo(30000), until: hoursAgo(29976) }), []);
  const anchor = { id: id(middle), take: 4 };
  const explain = (source, parameters) => db.prepare('EXPLAIN QUERY PLAN ' + source)
    .all(parameters).map(row => row.detail);
  const plan = explain(sql.newer, anchor);
  for (const index of prood ? ['timeline_comment_page', 'timeline_event_page'] : ['timeline_entry_list']) {
    assert(plan.some(line => line.includes(index)), plan.join('\n'));
  }
  if (process.argv.includes('--measure')) {
    const p95 = Object.fromEntries([size - 1, middle, 0].map(n =>
      [id(n), measure(newer, { id: id(n), take: 4 })]));
    for (const hours of [24, 168]) p95[hours + 'h'] = measure(summary, interval(hours));
    const summaryPlan = explain(sql.summary, interval(168));
    if (!prood) {
      // Compare an optional index in the scratch DB, without changing host migrations.
      const before = new Map([24, 168].map(hours => [hours, summary.all(interval(hours))]));
      db.exec('CREATE INDEX candidate_period ON timeline_entry(scope_key, recorded_at)');
      const indexed = db.prepare(sql.summary);
      for (const hours of [24, 168]) {
        const params = interval(hours);
        assert.deepEqual(indexed.all(params), before.get(hours));
        p95[hours + 'hIndexed'] = measure(indexed, params);
      }
      const indexedPlan = explain(sql.summary, interval(168));
      assert(indexedPlan.some(line => line.includes('candidate_period')));
      db.exec('DROP INDEX candidate_period');
    }
    console.log(JSON.stringify({ size, prood, p95, plan, summaryPlan }));
  }
  // Delete the previously authorized boundary between requests.
  db.prepare(prood ? 'UPDATE task_comments SET deleted_at=? WHERE id=?'
    : 'UPDATE timeline_entry SET content_state=? WHERE entry_id=?')
    .run(prood ? hoursAgo(0) : 'deleted', id(middle));
  assert.deepEqual(page(middle), [[], false]);
}

for (const size of [1000, 100000]) {
  const db = new DatabaseSync(':memory:');
  try {
    seed(db, size);
    for (const prood of [false, true]) check(db, size, prood);
  } finally { db.close(); }
}
console.log('History SQL fixtures passed (reference + Prood projections, 1k + 100k)');
