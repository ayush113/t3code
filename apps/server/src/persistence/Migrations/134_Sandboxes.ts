import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS sandboxes (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      provider_kind TEXT NOT NULL,
      provider_sandbox_id TEXT,
      thread_id TEXT NOT NULL,
      remote_thread_id TEXT,
      project_id TEXT,
      environment_id TEXT,
      label TEXT NOT NULL,
      route TEXT NOT NULL,
      reach TEXT,
      urls_json TEXT NOT NULL,
      options_json TEXT NOT NULL,
      state TEXT NOT NULL,
      step TEXT,
      stop_reason TEXT,
      thread_activity TEXT,
      created_at TEXT NOT NULL,
      running_since TEXT,
      idle_since TEXT,
      delete_at TEXT,
      ended_at TEXT,
      last_error TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS sandboxes_thread_id ON sandboxes (thread_id)`;
});
