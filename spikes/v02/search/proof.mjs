import { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { performance } from 'node:perf_hooks';

// Standalone in-memory experiment. This is not a production search API.
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE entries(id INTEGER PRIMARY KEY, scope TEXT, audience TEXT, body TEXT, revision INTEGER, deleted INTEGER DEFAULT 0);
CREATE TABLE grants(viewer TEXT, scope TEXT, audience TEXT, PRIMARY KEY(viewer,scope,audience));
CREATE VIRTUAL TABLE native_words USING fts5(body, tokenize='unicode61');
CREATE VIRTUAL TABLE native_trigrams USING fts5(body, tokenize='trigram');
CREATE VIRTUAL TABLE grams USING fts5(tokens);
CREATE TABLE indexed(id INTEGER PRIMARY KEY, revision INTEGER);
CREATE TABLE state(epoch INTEGER); INSERT INTO state VALUES (1);`);
const run = (sql, ...args) => db.prepare(sql).run(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const normalize = s => s.normalize('NFKC').toLowerCase();
const japanese = s => /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u.test(s);
const encode = s => 'g' + Buffer.from(s).toString('hex');
function tokens(text) {
  const s = normalize(text);
  const out = [...s.matchAll(/[a-z0-9]+/g)].map(m => 'w' + m[0]);
  for (const match of s.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+/gu)) {
    const chars = Array.from(match[0]);
    for (let i = 0; i + 1 < chars.length; i++) out.push(encode(chars[i] + chars[i + 1]));
  }
  return out.join(' ');
}
function index(id) {
  const e = one('SELECT * FROM entries WHERE id=?', id);
  for (const table of ['native_words', 'native_trigrams', 'grams']) run(`DELETE FROM ${table} WHERE rowid=?`, id);
  if (!e.deleted) {
    run('INSERT INTO native_words(rowid,body) VALUES (?,?)', id, e.body);
    run('INSERT INTO native_trigrams(rowid,body) VALUES (?,?)', id, e.body);
    run('INSERT INTO grams(rowid,tokens) VALUES (?,?)', id, tokens(e.body));
  }
  run('INSERT OR REPLACE INTO indexed VALUES (?,?)', id, e.revision);
}
function change(id, body, deleted = 0, updateIndex = true) {
  db.exec('BEGIN');
  try {
    run('UPDATE entries SET body=?, deleted=?, revision=revision+1 WHERE id=?', body, deleted, id);
    run('UPDATE state SET epoch=epoch+1');
    if (updateIndex) index(id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function queryParts(q) {
  q = normalize(q.trim());
  if (!q || Array.from(q).length > 80 || Buffer.byteLength(q) > 320) throw Error('invalid query');
  if (japanese(q) && Array.from(q).length >= 2) {
    const a = Array.from(q), parts = [];
    for (let i = 0; i + 1 < a.length; i++) parts.push(encode(a[i] + a[i + 1]));
    return { q, match: [...new Set(parts)].join(' AND '), verify: body => normalize(body).includes(q) };
  }
  if (/^[a-z0-9]+$/.test(q)) return { q, match: 'w' + q, verify: body => [...normalize(body).matchAll(/[a-z0-9]+/g)].some(m => m[0] === q) };
  throw Error('unsupported query');
}
function search({viewer, scope, query, cursor = null, limit = 30}) {
  const p = queryParts(query), epoch = one('SELECT epoch FROM state').epoch;
  if (cursor && (cursor.viewer !== viewer || cursor.scope !== scope || cursor.query !== p.q || cursor.epoch !== epoch)) throw Error('restart search');
  // Fail closed for any stale row visible to this viewer. A real asynchronous index
  // needs a safe watermark or equivalent, including edits that create new hits.
  const stale = one(`SELECT 1 AS stale FROM entries e JOIN grants g ON g.scope=e.scope AND g.audience=e.audience AND g.viewer=? LEFT JOIN indexed i ON i.id=e.id WHERE e.scope=? AND (i.revision IS NULL OR i.revision!=e.revision) LIMIT 1`, viewer, scope);
  if (stale) throw Error('index unavailable');
  const candidates = all(`SELECT e.id,e.body FROM grams f JOIN entries e ON e.id=f.rowid JOIN grants g ON g.scope=e.scope AND g.audience=e.audience AND g.viewer=? WHERE grams MATCH ? AND e.scope=? AND e.deleted=0 AND e.id<? ORDER BY e.id DESC`, viewer, p.match, scope, cursor?.before ?? Number.MAX_SAFE_INTEGER);
  const matches = candidates.filter(e => p.verify(e.body));
  const page = matches.slice(0, limit);
  return { ids: page.map(e => e.id), snippets: page.map(e => e.body), next: matches.length > limit ? {viewer, scope, query:p.q, epoch, before:page.at(-1).id} : null };
}

run("INSERT INTO grants VALUES ('alice','ticket','participants'), ('staff','ticket','participants'), ('staff','ticket','internal')");
const insert = db.prepare('INSERT INTO entries(id,scope,audience,body,revision) VALUES (?,?,?,?,1)');
const start = performance.now();
db.exec('BEGIN');
for (let i = 1; i <= 10000; i++) {
  const body = i === 1 ? '購買申請の承認 pending APPROVAL' : i % 11 === 0 ? `購買申請の承認 approval ticket ${i}` : `通常の連絡 ticket number ${i}`;
  insert.run(i, 'ticket', i % 7 === 0 ? 'internal' : 'participants', body);
  index(i);
}
db.exec('COMMIT');
const buildMs = performance.now() - start;
const native = (table, q) => one(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`, '"' + q.replaceAll('"','""') + '"').n;
const quality = {};
for (const q of ['承認','購買申請','approval']) quality[q] = { unicode61:native('native_words', q), trigram:native('native_trigrams', q), bigram:search({viewer:'staff', scope:'ticket', query:q, limit:10000}).ids.length };
assert.equal(quality['承認'].unicode61, 0); assert.equal(quality['承認'].trigram, 0); assert.equal(quality['承認'].bigram, 910);
assert.equal(quality['購買申請'].bigram, 910); assert.equal(quality.approval.bigram, 910);
assert.equal(search({viewer:'alice',scope:'ticket',query:'APPROVAL',limit:10000}).ids.length, 781);
assert(search({viewer:'alice',scope:'ticket',query:'承認',limit:10000}).ids.includes(1)); // outside 500 newest
const first = search({viewer:'alice',scope:'ticket',query:'承認'});
const second = search({viewer:'alice',scope:'ticket',query:'承認',cursor:first.next});
assert.equal(first.ids.length, 30); assert.equal(second.ids.length, 30);
assert(first.ids.at(-1) > second.ids[0]);
assert.throws(() => search({viewer:'staff',scope:'ticket',query:'承認',cursor:first.next}), /restart/);
assert.throws(() => search({viewer:'alice',scope:'ticket',query:'approval',cursor:first.next}), /restart/);
const target = first.ids[0]; change(target, '編集済み', 0, false);
assert.throws(() => search({viewer:'alice',scope:'ticket',query:'承認',cursor:first.next}), /restart/);
assert.throws(() => search({viewer:'alice',scope:'ticket',query:'承認'}), /unavailable/);
index(target); assert(!search({viewer:'alice',scope:'ticket',query:'承認',limit:10000}).ids.includes(target));
change(1, '購買申請の承認 pending APPROVAL', 1, false);
assert.throws(() => search({viewer:'alice',scope:'ticket',query:'approval'}), /unavailable/);
index(1); assert(!search({viewer:'alice',scope:'ticket',query:'approval',limit:10000}).ids.includes(1));
const cursor = search({viewer:'alice',scope:'ticket',query:'承認'}).next;
run("DELETE FROM grants WHERE viewer='alice' AND scope='ticket' AND audience='participants'"); run('UPDATE state SET epoch=epoch+1');
assert.throws(() => search({viewer:'alice',scope:'ticket',query:'承認',cursor}), /restart/);
assert.deepEqual(search({viewer:'alice',scope:'ticket',query:'承認'}).ids, []);
const times = [];
for (let i=0; i<30; i++) { const t=performance.now(); search({viewer:'staff',scope:'ticket',query:'承認'}); times.push(performance.now()-t); }
times.sort((a,b)=>a-b);
console.log(JSON.stringify({node:process.version, sqlite:one('SELECT sqlite_version() AS version').version, corpus:10000, buildMs:+buildMs.toFixed(1), quality, searchMs:{median:+times[15].toFixed(2),p95:+times[28].toFixed(2)}, checks:'authorization, 30-result independent paging, cursor binding, edit/delete index lag, revocation and old history passed'},null,2));
