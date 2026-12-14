// oxlint-disable effecttsgo/node-builtin-import -- reads beside node:sqlite, in one synchronous step.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// ACP has no busy signal, and the gateway runs every admitted prompt whether a
// viewer is attached or not. This reads that per-session FIFO
// (`session_admissions` in `<HERMES_HOME>/state.db`) read-only.

/** Compression continues a conversation in a child session, which Hermes' work then targets. */
const LINEAGE_CTE = `
WITH RECURSIVE lineage(id) AS (
  SELECT ?
  UNION
  SELECT child.id
  FROM lineage
  JOIN sessions parent ON parent.id = lineage.id
  JOIN sessions child ON child.parent_session_id = parent.id
  WHERE parent.end_reason = 'compression'
    AND COALESCE(child.source, '') != 'tool'
    AND (json_valid(child.model_config) = 0
      OR (json_extract(child.model_config, '$._branched_from') IS NULL
        AND json_extract(child.model_config, '$._delegate_from') IS NULL))
)`;

const ADMISSIONS_SQL = `${LINEAGE_CTE}
SELECT admission_id, status FROM session_admissions
WHERE target_session_id IN (SELECT id FROM lineage)
  AND status IN ('queued', 'started', 'unknown')`;

export interface HermesAdmissions {
  readonly queued: number;
  readonly started: number;
  /** Admissions whose outcome Hermes lost; they block the session until `/discard <id>`. */
  readonly lost: ReadonlyArray<string>;
}

/** `undefined` when the store cannot be read: a remote gateway, schema drift, or no file yet. */
export type HermesAdmissionReader = (
  sessionId: string,
) => Effect.Effect<HermesAdmissions | undefined>;

export function hermesSessionBusy(admissions: HermesAdmissions): boolean {
  return admissions.queued + admissions.started > 0;
}

function readAdmissions(databasePath: string, sessionId: string): HermesAdmissions {
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database.prepare(ADMISSIONS_SQL).all(sessionId);
    let queued = 0;
    let started = 0;
    const lost: Array<string> = [];
    for (const row of rows) {
      if (row.status === "queued") queued += 1;
      else if (row.status === "started") started += 1;
      else if (typeof row.admission_id === "string") lost.push(row.admission_id);
    }
    return { queued, started, lost } satisfies HermesAdmissions;
  } finally {
    database.close();
  }
}

export const makeHermesAdmissionReader =
  (databasePath: string): HermesAdmissionReader =>
  (sessionId) =>
    Effect.sync(() =>
      Option.getOrUndefined(Option.liftThrowable(readAdmissions)(databasePath, sessionId)),
    );

/**
 * Whether a background command of the session still runs and will start a turn of its own when
 * it exits (`notify_on_complete`) or prints a watched pattern. The gateway lists each running
 * command in `<HERMES_HOME>/processes.json` under the session that started it
 * (`process_registry_checkpoint.py`). False when the files cannot be read.
 */
export type HermesNotifyingProcessReader = (sessionId: string) => Effect.Effect<boolean>;

function sessionLineage(databasePath: string, sessionId: string): ReadonlyArray<unknown> {
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    return database
      .prepare(`${LINEAGE_CTE}\nSELECT id FROM lineage`)
      .all(sessionId)
      .map((row) => row.id);
  } finally {
    database.close();
  }
}

function hostProcessAlive(pid: unknown): boolean {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function hasNotifyingProcess(
  paths: { readonly stateDb: string; readonly processes: string },
  sessionId: string,
): boolean {
  const listed: unknown = JSON.parse(NodeFS.readFileSync(paths.processes, "utf8"));
  if (!Array.isArray(listed)) return false;
  const notifying = listed.filter(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry.notify_on_complete === true ||
        (Array.isArray(entry.watch_patterns) && entry.watch_patterns.length > 0)) &&
      // A dead gateway leaves its entries behind; a sandboxed command's pid means nothing here.
      ((entry.pid_scope ?? "host") !== "host" || hostProcessAlive(entry.pid)),
  );
  if (notifying.length === 0) return false;
  const lineage = new Set(
    Option.getOrElse(Option.liftThrowable(sessionLineage)(paths.stateDb, sessionId), () => [
      sessionId,
    ]),
  );
  return notifying.some((entry) => lineage.has(entry.parent_session_id));
}

export const makeHermesNotifyingProcessReader =
  (paths: { readonly stateDb: string; readonly processes: string }): HermesNotifyingProcessReader =>
  (sessionId) =>
    Effect.sync(() =>
      Option.getOrElse(Option.liftThrowable(hasNotifyingProcess)(paths, sessionId), () => false),
    );
