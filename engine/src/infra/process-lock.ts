/**
 * A lock that lasts exactly as long as the process holding it.
 *
 * infra/lock.ts records a PID, which is enough for a lock held for moments. A
 * worker that holds its lock for hours, mostly asleep, is what a power cut or
 * the OOM killer finds. Its PID may by then be another process's, and the lock
 * would read as held for good. Here the operating system keeps the lock: an
 * open exclusive transaction on an SQLite file, which ends with the process
 * however that ends. The file itself stays, empty, and means nothing.
 */

import { Database, SQLiteError } from 'bun:sqlite';

/** Run `work` while holding `file`; false, without running it, when another holds it. @throws when the file cannot be used */
export async function whileHolding(file: string, work: () => Promise<void>): Promise<boolean> {
  const db = new Database(file, { create: true });
  try {
    try {
      // Nothing is ever written, so no journal needs to lie beside the file, or stay there after a kill.
      db.exec('PRAGMA journal_mode = MEMORY');
      db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if (error instanceof SQLiteError && error.code === 'SQLITE_BUSY') return false;
      throw error;
    }
    await work();
    return true;
  } finally {
    // Gives the lock back. It also keeps the handle alive until here: a collected one would close itself.
    db.close();
  }
}
