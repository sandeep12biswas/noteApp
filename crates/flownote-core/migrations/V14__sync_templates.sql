-- Sync table templates (issue #58, story #47): a write to table_templates
-- queues the 'templates' Automerge document in sync_outbox, in the same
-- transaction as the write — same shape as V9's dictionary triggers. The
-- document itself is flownote_core::crdt's TEMPLATES_DOC.
--
-- A rename is an UPDATE of the primary key; the update trigger covers it.

CREATE TRIGGER sync_table_templates_insert AFTER INSERT ON table_templates BEGIN
  INSERT INTO sync_outbox (doc_id, queued_at) VALUES ('templates', strftime('%s', 'now') * 1000)
    ON CONFLICT (doc_id) DO NOTHING;
END;
CREATE TRIGGER sync_table_templates_update AFTER UPDATE ON table_templates BEGIN
  INSERT INTO sync_outbox (doc_id, queued_at) VALUES ('templates', strftime('%s', 'now') * 1000)
    ON CONFLICT (doc_id) DO NOTHING;
END;
CREATE TRIGGER sync_table_templates_delete AFTER DELETE ON table_templates BEGIN
  INSERT INTO sync_outbox (doc_id, queued_at) VALUES ('templates', strftime('%s', 'now') * 1000)
    ON CONFLICT (doc_id) DO NOTHING;
END;

-- Devices that already synced never run bootstrap again, so templates saved
-- before this migration are queued once here (only if there are any).
INSERT OR IGNORE INTO sync_outbox (doc_id, queued_at)
  SELECT 'templates', strftime('%s', 'now') * 1000 WHERE EXISTS (SELECT 1 FROM table_templates);
