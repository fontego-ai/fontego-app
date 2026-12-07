// Ids that are never given twice. SQLite gives a new row the highest id plus one, so once the row with the highest id
// is gone its id comes back for the next one; but commits (User-Id, Session-Id, Token-Id), the logs, the web app's
// links and a token's list of workspaces name things by id, and must never come to name something else. The table
// `ids` keeps the highest id each of these tables has ever given (a trigger moves it up on every insert, whoever
// inserts), and a new row takes the next one from there.

export type IdTable = "users" | "sessions" | "tokens" | "workspaces" | "apps" | "conversations";

/** SQL for the id of a new row of `table`, to put in its INSERT: one more than the highest it has ever given. */
export const nextId = (table: IdTable) => `(SELECT MAX(last, COALESCE((SELECT MAX(id) FROM ${table}), 0)) + 1 FROM ids WHERE name = '${table}')`;
