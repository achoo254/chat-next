// Schema version 3: a version 2 database gets the station index and keeps its
// rows, an older agent can still use it, and a station's reads use the index.
import { expect, it } from "vitest";
import { MIN_READER_VERSION, minReaderVersionOf, schemaVersionOf } from "../../src/observatory/store/migrate.ts";
import { ObservatoryStore } from "../../src/observatory/store/observatory-store.ts";
import { openSqlite } from "../../src/observatory/store/sqlite-driver.ts";
import { sessionOps, tempDbPath } from "./store-fixture.ts";

it("moves a version 2 database up, keeping its rows and its minimum reader, and reads a station through the index", async () => {
  const path = tempDbPath();
  const first = await ObservatoryStore.open({ path });
  first.write(sessionOps("s1", Date.now()));
  const before = first.sessionTimeline("s1");
  first.close();
  // As an agent of version 2 leaves it.
  const raw = await openSqlite(path);
  raw.exec("DROP INDEX tool_calls_station");
  raw.exec("PRAGMA user_version = 2");
  raw.close();

  const store = await ObservatoryStore.open({ path });
  expect(store.schemaVersion).toBe(3);
  expect(store.sessionTimeline("s1")).toEqual(before);
  store.close();

  const db = await openSqlite(path);
  expect(schemaVersionOf(db)).toBe(3);
  expect(MIN_READER_VERSION).toBe(1);
  expect(minReaderVersionOf(db)).toBe(1);
  for (const station of ["station = 'FILES'", "station IS NULL"]) {
    const plan = db.all(`EXPLAIN QUERY PLAN SELECT COUNT(*), SUM(duration_ms) FROM tool_calls WHERE session_id = 's1' AND ${station}`).map((r) => String(r.detail));
    expect(plan.join("; "), station).toContain("tool_calls_station (session_id=? AND station=?");
  }
  db.close();
});
