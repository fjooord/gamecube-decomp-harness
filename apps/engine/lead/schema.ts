import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { realpathSync } from "node:fs"
import { started } from "../agent-home"
import type { Measurement } from "../measure/history"

// Run in the publication transaction. A batch journal may have no queue.
export function completeTargets(db: Database, result: Measurement) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='lead_target'").get()) return
  const done = db.query(`UPDATE lead_target SET state='done' WHERE state='waiting' AND unit=? AND symbol=?
    AND imported->>'$.takeout' IS NULL`)
  const reopen = db.query(`UPDATE OR IGNORE lead_target SET state='waiting'
    WHERE unit=? AND symbol=? AND state='done' AND job IS NULL`)
  for (const change of result.changes) {
    if (change.before < 100 && change.after === 100) done.run(change.unit, change.symbol)
    else if (change.before === 100 && change.after < 100) reopen.run(change.unit, change.symbol)
  }
}

export function sameOwner(owner: number | null, start: string | null) {
  if (!owner || !start) return false
  try { return started(owner) === start }
  catch { return false }
}

// Held by the engine (including batch mode), never by the lead. A crash
// releases the lock without relying on clocks, heartbeats or PID reuse.
export const writerLock = (db: Database) => Effect.acquireRelease(Effect.try(() => {
  const lock = new Database(realpathSync(db.filename) + ".writer.sqlite", { create: true })
  try { lock.run("BEGIN IMMEDIATE") }
  catch { lock.close(); throw new Error("Another engine owns this journal. Connect with engine lead.") }
  return lock
}), lock => Effect.sync(() => lock.close()))

// Populate each projection once on upgrade. Reuse the same SELECT for new
// events. The lead never needs to walk messages or read candidate patches.
function project(db: Database, name: string, when: string, sql: string) {
  const insert = (source: string) => sql.replace("EVENTS", source)
  db.run(insert(`event WHERE ${when}`))
  db.run(`CREATE TRIGGER lead_${name} AFTER INSERT ON event WHEN ${when.replaceAll(/\b(kind|data|tokens)\b/g, "NEW.$1")}
    BEGIN ${insert("event WHERE rowid=NEW.rowid")}; END`)
}

function searchFaults(db: Database) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='lead_search_faults'").get())
    project(db, "search_faults", "kind='search' AND (data->>'$.status'='error' OR data->>'$.reasons[0]' LIKE 'unshare:%')",
      "INSERT INTO lead_fault SELECT rowid,at,job,'search-error' FROM EVENTS")
}

export function upgradeQueue(db: Database) {
  if (!db.query("SELECT 1 FROM pragma_table_info('lead_target') WHERE name='effort'").get())
    db.run("ALTER TABLE lead_target ADD COLUMN effort TEXT")
  // Imports may queue several patches for one function. Only one may run,
  // including when that function also has a normal target or an audit retry.
  db.run(`DROP INDEX IF EXISTS lead_file;
    CREATE UNIQUE INDEX IF NOT EXISTS lead_active ON lead_target(unit,symbol) WHERE state='active'`)
  if (!db.query("SELECT 1 FROM pragma_table_info('lead_target') WHERE name='imported'").get())
    db.run("ALTER TABLE lead_target ADD COLUMN imported TEXT")
  if (!db.query("SELECT 1 FROM pragma_table_info('lead_target') WHERE name='retry_of'").get())
    db.run("ALTER TABLE lead_target ADD COLUMN retry_of TEXT")
  if (!db.query("SELECT 1 FROM pragma_table_info('lead_target') WHERE name='model'").get())
    db.run("ALTER TABLE lead_target ADD COLUMN model TEXT")
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='lead_pending' AND sql LIKE '%imported IS NULL%'").get())
    db.run(`DROP INDEX IF EXISTS lead_pending;
      CREATE UNIQUE INDEX lead_pending ON lead_target(unit,symbol) WHERE state IN ('waiting','active') AND imported IS NULL`)
}

export function prepare(db: Database, game: string) {
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS lead_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER NOT NULL, game TEXT NOT NULL, owner INTEGER, owner_start TEXT
    )`)
    if (!db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='owner_start'").get())
      db.run("ALTER TABLE lead_settings ADD COLUMN owner_start TEXT")
    if (!db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='scripted'").get())
      db.run("ALTER TABLE lead_settings ADD COLUMN scripted INTEGER NOT NULL DEFAULT 0")
    if (!db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='per_file'").get())
      db.run("ALTER TABLE lead_settings ADD COLUMN per_file INTEGER NOT NULL DEFAULT 1 CHECK(per_file BETWEEN 1 AND 3)")
    if (!db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='model'").get())
      db.run("ALTER TABLE lead_settings ADD COLUMN model TEXT")
    if (!db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='thinking'").get())
      db.run("ALTER TABLE lead_settings ADD COLUMN thinking TEXT")
    if (!db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='lanes'").get())
      db.run("ALTER TABLE lead_settings ADD COLUMN lanes TEXT")
    db.run("CREATE INDEX IF NOT EXISTS lead_model ON event(job) WHERE kind='model'")
    const settings = db.query<{ game: string }, []>("SELECT game FROM lead_settings").get()
    if (settings) {
      if (game !== settings.game) throw new Error("Use the original ENGINE_GAME for this journal.")
      upgradeQueue(db)
      searchFaults(db)
      return
    }
    db.run("INSERT INTO lead_settings(id,workers,game) VALUES(1,0,?)", [game])
    db.run(`
      CREATE TABLE lead_target (
        id INTEGER PRIMARY KEY, unit TEXT NOT NULL, symbol TEXT NOT NULL, source TEXT NOT NULL,
        note TEXT, budget REAL, state TEXT NOT NULL DEFAULT 'waiting', job TEXT, stop INTEGER DEFAULT 0, imported TEXT,
        retry_of TEXT, effort TEXT, model TEXT
      );
      CREATE UNIQUE INDEX lead_pending ON lead_target(unit,symbol) WHERE state IN ('waiting','active') AND imported IS NULL;
      CREATE UNIQUE INDEX lead_active ON lead_target(unit,symbol) WHERE state='active';
      CREATE INDEX lead_queue ON lead_target(state);
      CREATE TABLE lead_done (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE lead_attempt (job TEXT PRIMARY KEY, unit TEXT, note TEXT, initial REAL,
        best REAL, improved INTEGER, nudged INTEGER DEFAULT 0);
      CREATE TABLE lead_usage (minute INTEGER PRIMARY KEY, fresh INTEGER, cached INTEGER, output INTEGER);
      CREATE TABLE lead_fault (seq INTEGER PRIMARY KEY, at INTEGER, job TEXT, kind TEXT);
      CREATE INDEX lead_fault_time ON lead_fault(at);
      CREATE INDEX lead_detail ON event(job) WHERE kind IN ('check','review','integration');
      CREATE INDEX lead_symbol ON job(symbol,source);
    `)
    project(db, "start", "kind='start'", `INSERT INTO lead_attempt(job,unit,note)
      SELECT job,data->>'$.unit',data->>'$.note' FROM EVENTS`)
    project(db, "tokens", "(kind='message' AND tokens>0) OR kind IN ('review','review-unreadable')",
      `INSERT INTO lead_usage SELECT at/60000 AS m,
        sum(coalesce(data->>'$.usage.input',0)+coalesce(data->>'$.usage.cacheWrite',0)),
        sum(coalesce(data->>'$.usage.cacheRead',0)),sum(coalesce(data->>'$.usage.output',0))
        FROM EVENTS GROUP BY m ON CONFLICT(minute) DO UPDATE SET
        fresh=fresh+excluded.fresh,cached=cached+excluded.cached,output=output+excluded.output`)
    project(db, "faults", `kind IN ('retry','review-retry','write-up-error') OR
      (kind='closed' AND data->>'$.status'='failed') OR (kind='review' AND data->>'$.verdict'='nudge')`,
      `INSERT INTO lead_fault SELECT rowid,at,job,CASE kind WHEN 'closed' THEN 'failed'
        WHEN 'review' THEN 'nudge' ELSE kind END FROM EVENTS`)
    searchFaults(db)
    db.run(`
      UPDATE lead_attempt AS a SET
        initial=(SELECT data->>'$.score' FROM event WHERE job=a.job AND kind='initial' LIMIT 1),
        nudged=EXISTS(SELECT 1 FROM lead_fault WHERE job=a.job AND kind='nudge'),
        (best,improved)=(SELECT score,at FROM test WHERE job=a.job ORDER BY score DESC,at LIMIT 1);
      CREATE TRIGGER lead_initial AFTER INSERT ON event WHEN NEW.kind='initial' BEGIN
        UPDATE lead_attempt SET initial=NEW.data->>'$.score' WHERE job=NEW.job;
      END;
      CREATE TRIGGER lead_nudge AFTER INSERT ON event WHEN NEW.kind='review' AND NEW.data->>'$.verdict'='nudge' BEGIN
        UPDATE lead_attempt SET nudged=1 WHERE job=NEW.job;
      END;
      CREATE TRIGGER lead_best AFTER INSERT ON test WHEN NEW.score IS NOT NULL BEGIN
        UPDATE lead_attempt SET best=NEW.score,improved=NEW.at WHERE job=NEW.job AND (best IS NULL OR best<NEW.score);
      END;
      CREATE TRIGGER lead_started AFTER INSERT ON event WHEN NEW.kind='start' AND NEW.data->>'$.targetId' IS NOT NULL BEGIN
        UPDATE lead_target SET job=NEW.job WHERE id=NEW.data->>'$.targetId' AND state='active';
      END;
    `)
  }).immediate()
}
