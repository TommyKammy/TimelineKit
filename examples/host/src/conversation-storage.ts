import type { DatabaseSync } from 'node:sqlite';
import type { ReactionAggregate, ReactionValue } from '../../../packages/core/src/v2/conversation/index.js';

const emojis: readonly ReactionValue['emoji'][] = ['👍', '❤️', '🎉'];

/** Caller must authorize the surface and target in the same transaction. */
export function reactionAggregateInTransaction(db:DatabaseSync,scopeKey:string,entryId:string,viewerKey:string):ReactionAggregate {
  const target=db.prepare('SELECT audience FROM timeline_entry WHERE scope_key=? AND entry_id=?').get(scopeKey,entryId) as {audience:'participants'|'internal'}|undefined;
  if (!target) throw new Error('target unavailable');
  const rows=db.prepare(`SELECT r.emoji,COUNT(*) AS count,MAX(CASE WHEN r.viewer_key=? THEN 1 ELSE 0 END) AS self
    FROM timeline_reaction r WHERE r.scope_key=? AND r.entry_id=? GROUP BY r.emoji`).all(viewerKey,scopeKey,entryId) as Array<{emoji:ReactionValue['emoji'];count:number;self:number}>;
  const revision=db.prepare('SELECT revision FROM timeline_reaction_revision WHERE scope_key=? AND entry_id=?').get(scopeKey,entryId) as {revision:number}|undefined;
  return {targetId:entryId,revision:Number(revision?.revision ?? 1),values:emojis.map(emoji=>{
    const row=rows.find(candidate=>candidate.emoji===emoji);
    return {emoji,count:Number(row?.count ?? 0),self:row?.self===1};
  })};
}

/** Explicit set/unset. Caller owns the write lock, auth and operation ledger. */
export function setReactionInTransaction(db:DatabaseSync,scopeKey:string,entryId:string,viewerKey:string,emoji:ReactionValue['emoji'],active:boolean,now:number):ReactionAggregate {
  if (!emojis.includes(emoji)) throw new Error('invalid reaction');
  const result=active
    ? db.prepare('INSERT OR IGNORE INTO timeline_reaction VALUES (?, ?, ?, ?)').run(scopeKey,entryId,viewerKey,emoji)
    : db.prepare('DELETE FROM timeline_reaction WHERE scope_key=? AND entry_id=? AND viewer_key=? AND emoji=?').run(scopeKey,entryId,viewerKey,emoji);
  if (Number(result.changes)>0) {
    db.prepare(`INSERT INTO timeline_reaction_revision VALUES (?, ?, 2)
      ON CONFLICT(scope_key,entry_id) DO UPDATE SET revision=revision+1`).run(scopeKey,entryId);
    db.prepare(`INSERT INTO timeline_conversation_journal(scope_key,audience,kind,entry_id,root_id,created_at_ms)
      SELECT e.scope_key,e.audience,'reaction',e.entry_id,r.root_id,? FROM timeline_entry e
      LEFT JOIN timeline_reply r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
      WHERE e.scope_key=? AND e.entry_id=?`).run(now,scopeKey,entryId);
  }
  return reactionAggregateInTransaction(db,scopeKey,entryId,viewerKey);
}
