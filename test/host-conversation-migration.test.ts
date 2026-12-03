import { describe, expect, it } from 'vitest';
import { openHostDatabase } from '../examples/host/src/sqlite.js';
import { reactionAggregateInTransaction, setReactionInTransaction } from '../examples/host/src/conversation-storage.js';

describe('conversation storage invariants', () => {
  it('prevents depth-two bindings and personal journal broadcasts', () => {
    const db = openHostDatabase(':memory:');
    try {
      db.prepare("INSERT INTO timeline_scope VALUES ('scope','tenant','ticket','1',3,'t','t')").run();
      const insert = db.prepare(`INSERT INTO timeline_entry VALUES
        ('scope',?, ?,1,'comment','comment.created','t',NULL,'participants','{}',NULL,'summary','{}','visible','{}',1,'t','t')`);
      insert.run('a', 1);
      insert.run('b', 2);
      insert.run('c', 3);
      db.prepare("INSERT INTO timeline_reply VALUES ('scope','b','a','participants')").run();
      db.prepare(`INSERT INTO timeline_submission (tenant_id,actor_key,submission_id,scope_key,payload_fingerprint,status,created_at,updated_at)
        VALUES ('tenant','alice','pending','scope',?,'pending','t','t')`).run('a'.repeat(64));
      expect(()=>db.prepare("INSERT INTO timeline_reply_submission VALUES ('tenant','alice','pending','scope','b','participants')").run()).toThrow();
      db.prepare("INSERT INTO timeline_reply_submission VALUES ('tenant','alice','pending','scope','a','participants')").run();
      expect(() => db.prepare("INSERT INTO timeline_reply VALUES ('scope','a','c','participants')").run()).toThrow();
      expect(() => db.prepare("INSERT INTO timeline_reply VALUES ('scope','c','b','participants')").run()).toThrow();
      expect(db.prepare('SELECT root_id,reply_count,revision FROM timeline_reply_summary').all())
        .toEqual([{root_id:'a',reply_count:1,revision:2}]);
      expect(() => db.prepare(`INSERT INTO timeline_conversation_journal
        (scope_key,audience,kind,entry_id,created_at_ms) VALUES ('scope','participants','read','a',0)`).run()).toThrow();
      expect(() => db.prepare(`INSERT INTO timeline_conversation_journal
        (scope_key,audience,kind,entry_id,owner_key,created_at_ms) VALUES ('scope','participants','entry','a','viewer',0)`).run()).toThrow();
      expect(() => db.prepare(`INSERT INTO timeline_conversation_journal
        (scope_key,audience,kind,entry_id,created_at_ms) VALUES ('scope','unknown','entry','a',0)`).run()).toThrow();
      const first=setReactionInTransaction(db,'scope','a','alice','👍',true,1);
      expect(first.revision).toBe(2);
      expect(first.values[0]).toEqual({emoji:'👍',count:1,self:true});
      expect(setReactionInTransaction(db,'scope','a','alice','👍',true,2)).toEqual(first);
      expect(reactionAggregateInTransaction(db,'scope','a','bob').values[0]).toEqual({emoji:'👍',count:1,self:false});
      const removed=setReactionInTransaction(db,'scope','a','alice','👍',false,3);
      expect(removed.revision).toBe(3);
      expect(removed.values[0]).toEqual({emoji:'👍',count:0,self:false});
    } finally {
      db.close();
    }
  });
});
