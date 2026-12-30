import type { DatabaseSync } from 'node:sqlite'

// Never infer an old generation from a display name. Without a surviving run
// or message, even two same-name calls may come from different generations.
export function initializeArchives(db: DatabaseSync) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
  if (exists.get('metric_archives')) return
  db.exec('SAVEPOINT archive_upgrade')
  try {
    db.exec(`CREATE TABLE metric_archives (
      call_id TEXT PRIMARY KEY REFERENCES call_usage(call_id),
      archive_id TEXT NOT NULL, legacy INTEGER NOT NULL CHECK(legacy IN (0,1))
    ) STRICT;
    CREATE INDEX archive_lookup ON metric_archives(archive_id)`)
    if (exists.get('projects')) {
      const evidence = []
      if (exists.get('runs')) evidence.push(`EXISTS (
        SELECT 1 FROM runs r WHERE r.id IN (u.run_id,d.request_id)
          AND json_extract(r.snapshot,'$.project')=u.project)`)
      if (exists.get('messages')) evidence.push(`EXISTS (
        SELECT 1 FROM messages m WHERE m.messageId IN (u.run_id,d.request_id)
          AND m.project=u.project)`)
      db.exec(`INSERT INTO metric_archives
        SELECT u.call_id, 'legacy-' || lower(hex(randomblob(16))), 1
        FROM call_usage u LEFT JOIN call_details d ON d.call_id=u.call_id AND d.project=u.project
        WHERE NOT EXISTS (SELECT 1 FROM projects WHERE name=u.project)
           OR NOT (${evidence.join(' OR ') || '0'})`)
    }
    db.exec('RELEASE archive_upgrade')
  } catch (error) {
    db.exec('ROLLBACK TO archive_upgrade; RELEASE archive_upgrade')
    throw error
  }
}
