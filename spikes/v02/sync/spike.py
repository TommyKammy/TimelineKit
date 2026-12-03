#!/usr/bin/env python3
"""Local design experiment, not a production server. Run: python3 spike.py"""
import hashlib
import http.client
import json
import os
import secrets
import sqlite3
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


class Host:
    def __init__(self, path):
        new_database = not os.path.exists(path)
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        if new_database: self.db.executescript('''
        CREATE TABLE members(viewer TEXT PRIMARY KEY, generation INTEGER, allowed INTEGER);
        INSERT INTO members VALUES ('alice',1,1),('bob',1,1);
        CREATE TABLE entries(id TEXT PRIMARY KEY, body TEXT, revision INTEGER, deleted INTEGER);
        CREATE TABLE results(viewer TEXT, operation TEXT, fingerprint TEXT, result TEXT,
          PRIMARY KEY(viewer,operation));
        CREATE TABLE audit(operation TEXT, action TEXT, entry_id TEXT);
        CREATE TABLE outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT, visible INTEGER DEFAULT 1);
        CREATE TABLE tokens(token TEXT PRIMARY KEY, viewer TEXT, scope TEXT,
          generation INTEGER, seq INTEGER, expires REAL);
        CREATE TABLE metadata(floor INTEGER);
        INSERT INTO metadata VALUES (0);
        ''')
        self.lock = threading.RLock()

    def token(self, viewer, generation, seq):
        token = secrets.token_urlsafe(24)
        self.db.execute('INSERT INTO tokens VALUES (?,?,?,?,?,?)',
                        (token, viewer, 'case-1', generation, seq, time.time()+3600))
        return token

    def handle(self, viewer, path, body):
        with self.lock:
            db = self.db
            member = db.execute('SELECT generation,allowed FROM members WHERE viewer=?', (viewer,)).fetchone()
            if not member or not member[1]:
                return 403, {'error': 'access_revoked'}
            generation = member[0]
            if path == '/snapshot':
                rows = db.execute('SELECT id,body,revision FROM entries WHERE deleted=0 ORDER BY rowid').fetchall()
                seq = db.execute('SELECT COALESCE(MAX(seq),0) FROM outbox').fetchone()[0]
                return 200, {'entries': [dict(zip(('id','body','revision'), r)) for r in rows],
                             'token': self.token(viewer, generation, seq)}
            if path == '/command':
                fingerprint = hashlib.sha256(encode({'viewer': viewer, 'scope': 'case-1', **body})).hexdigest()
                old = db.execute('SELECT fingerprint,result FROM results WHERE viewer=? AND operation=?', (viewer,body['operation'])).fetchone()
                if old:
                    return (200, json.loads(old[1])) if old[0] == fingerprint else (409, {'error':'id_conflict'})
                db.execute('BEGIN IMMEDIATE')
                try:
                    current = db.execute('SELECT revision,deleted FROM entries WHERE id=?', (body['id'],)).fetchone()
                    if body['action'] == 'create' and current is None:
                        db.execute('INSERT INTO entries VALUES (?,?,1,0)', (body['id'],body['body']))
                        revision = 1
                    elif body['action'] in ('edit','delete') and current and not current[1] and current[0] == body['expected']:
                        revision = current[0]+1
                        db.execute('UPDATE entries SET body=?, revision=?, deleted=? WHERE id=?',
                                   (body.get('body') if body['action']=='edit' else None, revision,
                                    int(body['action']=='delete'), body['id']))
                    else:
                        db.execute('ROLLBACK')
                        return 409, {'error':'revision_conflict'}
                    result = {'id':body['id'], 'revision':revision, 'status':'committed'}
                    db.execute('INSERT INTO results VALUES (?,?,?,?)', (viewer,body['operation'],fingerprint,encode(result).decode()))
                    db.execute('INSERT INTO audit VALUES (?,?,?)', (body['operation'],body['action'],body['id']))
                    db.execute('INSERT INTO outbox(entry_id) VALUES (?)', (body['id'],))
                    db.execute('COMMIT')
                    return 200, result
                except BaseException:
                    db.execute('ROLLBACK')
                    raise
            if path == '/result':
                result = db.execute('SELECT result FROM results WHERE viewer=? AND operation=?', (viewer,body['operation'])).fetchone()
                return (200, json.loads(result[0])) if result else (404, {'error':'unknown'})
            if path == '/delta':
                tok = db.execute('SELECT viewer,scope,generation,seq,expires FROM tokens WHERE token=?', (body['token'],)).fetchone()
                floor = db.execute('SELECT floor FROM metadata').fetchone()[0]
                if not tok or tok[0] != viewer or tok[1] != 'case-1' or tok[2] != generation or tok[4] < time.time() or tok[3] < floor:
                    return 409, {'error':'reset_required'}
                events = db.execute('SELECT seq,entry_id FROM outbox WHERE seq>? AND visible=1 ORDER BY seq', (tok[3],)).fetchall()
                # A projection is read at delivery time, not from historical event content.
                changes = []
                for _, eid in events:
                    entry = db.execute('SELECT body,revision,deleted FROM entries WHERE id=?', (eid,)).fetchone()
                    changes.append({'type':'remove','id':eid} if entry[2] else
                                   {'type':'upsert','id':eid,'body':entry[0],'revision':entry[1]})
                seq = events[-1][0] if events else tok[3]
                return 200, {'base':body['token'], 'token':self.token(viewer,generation,seq), 'changes':changes}
            return 404, {'error':'not_found'}


class Client:
    def __init__(self, port, viewer):
        self.port, self.viewer = port, viewer
        self.connection = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
        self.entries, self.token = {}, None

    def request(self, path, payload):
        self.connection.request('POST',path,encode(payload),{'Content-Type':'application/json','X-Session':self.viewer})
        response = self.connection.getresponse()
        return response.status, json.loads(response.read())

    def snapshot(self):
        status, data = self.request('/snapshot', {})
        assert status == 200
        self.entries = {e['id']:e for e in data['entries']}
        self.token = data['token']

    def apply(self, data):
        if data['base'] != self.token:
            return False
        entries = self.entries.copy()
        for change in data['changes']:
            if change['type'] == 'remove': entries.pop(change['id'], None)
            else: entries[change['id']] = {k:change[k] for k in ('id','body','revision')}
        self.entries, self.token = entries, data['token']
        return True

    def sync(self):
        status, data = self.request('/delta', {'token':self.token})
        if status != 200:
            self.entries, self.token = {}, None
            return status, data
        assert self.apply(data)
        return status, data

    def stream(self, token=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
        conn.request('GET','/stream',headers={'X-Session':self.viewer,
                     'Last-Event-ID': self.token if token is None else token})
        response = conn.getresponse()
        status, content_type, raw = response.status, response.getheader('Content-Type'), response.read().decode()
        conn.close()
        if status == 200 and raw:
            assert content_type == 'text/event-stream'
            fields = dict(line.split(': ',1) for line in raw.strip().splitlines())
            assert fields['event'] == 'delta'
            batch = json.loads(fields['data'])
            assert fields['id'] == batch['token']
            return status, batch
        return status, raw


def run():
    with tempfile.TemporaryDirectory(prefix='timeline-sync-') as tmp:
        host = Host(os.path.join(tmp,'host.sqlite'))
        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'
            def log_message(self, *args): pass
            def do_GET(self):
                if self.path != '/stream':
                    self.send_error(404); return
                status, batch = host.handle(self.headers.get('X-Session'), '/delta',
                                            {'token':self.headers.get('Last-Event-ID','')})
                if status != 200:
                    self.send_response(status); self.send_header('Content-Length','0'); self.end_headers(); return
                # No event, ID, count, or internal checkpoint on invisible-only progress.
                payload = (('id: '+batch['token']+'\nevent: delta\ndata: '+encode(batch).decode()+'\n\n').encode()
                           if batch['changes'] else b'')
                self.send_response(200)
                self.send_header('Content-Type','text/event-stream')
                self.send_header('Cache-Control','no-cache')
                self.send_header('Connection','close')
                self.end_headers()
                self.wfile.write(payload)
                self.close_connection = True
            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                status, result = host.handle(self.headers.get('X-Session'), self.path, payload)
                # Fault injection happens after the host has returned from COMMIT.
                if self.headers.get('X-Drop-After-Commit') == 'yes' and status == 200:
                    self.close_connection = True
                    return
                output = encode(result)
                self.send_response(status)
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(output)))
                self.end_headers()
                self.wfile.write(output)
        server = ThreadingHTTPServer(('127.0.0.1',0),Handler)
        thread = threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        alice, bob = Client(server.server_port,'alice'), Client(server.server_port,'bob')
        try:
            alice.snapshot(); bob.snapshot()
            command = {'operation':'op-1','action':'create','id':'c1','body':'original'}
            alice.connection.request('POST','/command',encode(command),{'Content-Type':'application/json','X-Session':'alice','X-Drop-After-Commit':'yes'})
            try:
                alice.connection.getresponse()
                raise AssertionError('response should be lost')
            except http.client.RemoteDisconnected: pass
            alice.connection.close()
            assert alice.request('/result',{'operation':'op-1'})[1]['revision'] == 1
            assert alice.request('/command',command)[1]['revision'] == 1
            assert alice.request('/command',{**command,'body':'different'})[0] == 409
            assert host.db.execute('SELECT (SELECT count(*) FROM entries),(SELECT count(*) FROM results),(SELECT count(*) FROM audit),(SELECT count(*) FROM outbox)').fetchone() == (1,1,1,1)
            # A failing outbox insert must roll back every preceding write.
            with host.lock:
                host.db.execute("CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'injected'); END")
                try:
                    host.handle('alice','/command',{'operation':'rollback','action':'create','id':'rollback','body':'discard'})
                    raise AssertionError('injected failure did not happen')
                except sqlite3.IntegrityError: pass
                host.db.execute('DROP TRIGGER fail_outbox')
                assert host.db.execute("SELECT count(*) FROM entries WHERE id='rollback'").fetchone()[0] == 0
                assert host.db.execute("SELECT count(*) FROM results WHERE operation='rollback'").fetchone()[0] == 0
                assert host.db.execute("SELECT count(*) FROM audit WHERE operation='rollback'").fetchone()[0] == 0
            alice.sync(); bob.sync()
            assert alice.entries['c1']['body'] == bob.entries['c1']['body'] == 'original'
            assert alice.request('/command',{'operation':'sse-create','action':'create','id':'c2','body':'live'})[0] == 200
            for client in (alice,bob):
                status, batch = client.stream()
                assert status == 200 and client.apply(batch) and client.entries['c2']['body'] == 'live'
            assert alice.stream(bob.token)[0] == 409
            with host.lock: host.db.execute("INSERT INTO outbox(entry_id,visible) VALUES ('internal-only',0)")
            for client in (alice,bob):
                assert client.stream() == (200,'')
            # Close both connections, the HTTP listener and SQLite before reopening the same file.
            alice.connection.close(); bob.connection.close()
            server.shutdown(); server.server_close(); thread.join(); host.db.close()
            host = Host(os.path.join(tmp,'host.sqlite'))
            server = ThreadingHTTPServer(('127.0.0.1',0),Handler)
            thread = threading.Thread(target=server.serve_forever,daemon=True); thread.start()
            for client in (alice,bob):
                client.port = server.server_port
                client.connection = http.client.HTTPConnection('127.0.0.1',client.port,timeout=3)
            assert alice.request('/command',{'operation':'sse-edit','action':'edit','id':'c2','expected':1,'body':'after restart'})[0] == 200
            for client in (alice,bob):
                status, batch = client.stream()
                assert status == 200 and client.apply(batch) and client.entries['c2']['body'] == 'after restart'
            assert bob.request('/result',{'operation':'sse-create'})[0] == 404
            print('PASS: real text/event-stream for two sessions; Last-Event-ID, cross-viewer rejection, silent internal-only progress, HTTP/SQLite reopen and resume')
            bob.connection.close()  # disconnect, then resume with same token
            assert alice.request('/command',{'operation':'op-2','action':'edit','id':'c1','expected':1,'body':'edited'})[0] == 200
            assert bob.sync()[1]['changes'][0]['body'] == 'edited'
            stale = bob.request('/delta',{'token':bob.token})[1]
            assert alice.request('/command',{'operation':'op-3','action':'delete','id':'c1','expected':2})[0] == 200
            bob.sync(); assert 'c1' not in bob.entries
            assert not bob.apply(stale) and 'c1' not in bob.entries
            alice.sync(); assert 'c1' not in alice.entries
            # Replay of an old authorized token uses current projection, never deleted content.
            old_token = host.db.execute("SELECT token FROM tokens WHERE viewer='bob' AND seq=0 LIMIT 1").fetchone()[0]
            replay = bob.request('/delta',{'token':old_token})[1]
            assert all(c['type'] == 'remove' for c in replay['changes'] if c['id'] == 'c1')
            with host.lock: host.db.execute('UPDATE tokens SET expires=0 WHERE token=?',(bob.token,))
            assert bob.stream()[0] == 409
            assert bob.sync()[1]['error'] == 'reset_required' and not bob.entries
            bob.snapshot()
            with host.lock: host.db.execute('UPDATE metadata SET floor=(SELECT MAX(seq) FROM outbox)')
            # Force an older, valid token to represent retention gap.
            assert bob.request('/delta',{'token':old_token})[1]['error'] == 'reset_required'
            previous = bob.token
            with host.lock: host.db.execute("UPDATE members SET generation=generation+1 WHERE viewer='bob'")
            assert bob.sync()[1]['error'] == 'reset_required' and not bob.entries
            bob.snapshot()
            assert alice.request('/delta',{'token':previous})[1]['error'] == 'reset_required'
            with host.lock: host.db.execute("UPDATE members SET allowed=0,generation=generation+1 WHERE viewer='bob'")
            assert bob.sync()[0] == 403 and not bob.entries
            with host.lock: host.db.execute("UPDATE members SET allowed=0,generation=generation+1 WHERE viewer='alice'")
            assert alice.request('/result',{'operation':'op-1'})[0] == 403
            assert alice.request('/command',command)[0] == 403
            print('PASS: two HTTP sessions; committed response loss and same-ID recovery; atomic commit and injected rollback; create/edit/delete deltas; reconnect; stale/replay non-resurrection; expiry/gap/membership/viewer reset and revocation')
        finally:
            alice.connection.close(); bob.connection.close(); server.shutdown(); server.server_close(); thread.join(); host.db.close()


if __name__ == '__main__': run()
