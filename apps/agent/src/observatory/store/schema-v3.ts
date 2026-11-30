// Schema version 3 of the Observatory database: one index, so the numbers of
// a Live Map station (live-map-reads.ts) read that station's tool calls only,
// not every call of the session, and the calls stored without a station are
// found at once. Only adds, so the minimum reader stays 1 (migrate.ts).
// Frozen once released, like schema-v1.ts.
export const SCHEMA_V3: readonly string[] = [`CREATE INDEX tool_calls_station ON tool_calls (session_id, station, at)`];
