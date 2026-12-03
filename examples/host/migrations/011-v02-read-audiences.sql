-- Thread read positions already belong to exactly one audience.
ALTER TABLE timeline_self_read ADD COLUMN participants_position INTEGER NOT NULL DEFAULT 0 CHECK (participants_position>=0);
ALTER TABLE timeline_self_read ADD COLUMN internal_position INTEGER NOT NULL DEFAULT 0 CHECK (internal_position>=0);

-- Legacy main markers did not record the ACL at the time of the command.
-- Preserve progress only for the audience proven by the marker's target.
UPDATE timeline_self_read AS saved
SET participants_position = CASE WHEN e.audience='participants' THEN saved.position ELSE 0 END,
    internal_position = CASE WHEN e.audience='internal' THEN saved.position ELSE 0 END
FROM timeline_read_marker m JOIN timeline_entry e ON e.scope_key=m.scope_key AND e.entry_id=m.entry_id
WHERE saved.surface_kind='main' AND m.marker_id=saved.marker_id
  AND m.tenant_id=saved.tenant_id AND m.viewer_key=saved.viewer_key AND m.scope_key=saved.scope_key
  AND m.surface_kind='main' AND m.position=saved.position;

PRAGMA user_version = 11;
