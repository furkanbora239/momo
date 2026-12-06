// MODIFIED: preserve SQLite write locking in both Bun and Node-hosted OpenCode.
import { createRequire } from "node:module"

const requireBuiltin = createRequire(import.meta.url)

function openDatabase(path: string) {
  if (process.versions.bun) {
    const { Database } = requireBuiltin("bun:sqlite") as typeof import("bun:sqlite")
    return new Database(path, { create: true })
  }
  const { DatabaseSync } = requireBuiltin("node:sqlite") as typeof import("node:sqlite")
  return new DatabaseSync(path)
}

export function withSqliteWriteLock(path: string, write: () => void): void {
  const lock = openDatabase(path)
  try {
    lock.exec("PRAGMA busy_timeout = 1000")
    lock.exec("BEGIN IMMEDIATE")
    write()
    lock.exec("COMMIT")
  } finally {
    // Closing also rolls back an uncommitted transaction and releases the lock.
    lock.close()
  }
}
