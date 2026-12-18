import { closeSync, existsSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { ConfigurationError, databasePath } from '../src/config.ts';

try {
  const destination = process.argv[2];
  if (!destination) throw new ConfigurationError('Usage: npm run backup -- <new-backup-file>');
  const source = databasePath();
  if (!existsSync(source)) throw new ConfigurationError('The configured source database does not exist.');

  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
  try {
    closeSync(openSync(destination, 'wx', 0o600));
    try {
      await backup(db, destination);
    } catch (error) {
      unlinkSync(destination);
      throw error;
    }
    console.log('Database backup complete.');
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error instanceof ConfigurationError ? error.message :
    'Backup failed. Check the database and choose an unused, writable destination.');
  process.exitCode = 1;
}
