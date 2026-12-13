import * as SQLite from 'expo-sqlite';

export type IntervalUnit = 'day' | 'week' | 'month' | 'year';

export type TagColor = 'red' | 'green' | 'blue' | 'yellow' | 'black';

export type Reminder = {
  id: number;
  title: string;
  startDate: string; // ISO datetime — the chosen starting day combined with the chosen notification time
  intervalValue: number; // the natural number the user entered, e.g. 2
  intervalUnit: IntervalUnit; // the unit that number is in, e.g. 'month'
  intervalDays: number; // intervalValue converted to days, used for scheduling/due-date math
  repeats: number; // 0 or 1 — whether this reminder recurs, or only happens once
  sortOrder: number; // manual list position — lower sorts first; new reminders get the lowest value so they land on top
  notificationId: string | null; // one-shot notification for the first occurrence
  repeatingNotificationId: string | null; // native repeating notification for every occurrence after that (null when repeats = 0)
  createdAt: string; // ISO datetime the reminder was first created; never changes on edit
  tagColor: TagColor | null; // at most one tag colour per reminder; null means "none", the default
};

const db = SQLite.openDatabaseSync('reminders.db');

export async function initDb() {
  const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(reminders)');
  const hasCurrentSchema = columns.some((c) => c.name === 'sortOrder');
  if (columns.length > 0 && !hasCurrentSchema) {
    await db.execAsync('DROP TABLE reminders');
  }

  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      startDate TEXT NOT NULL,
      intervalValue INTEGER NOT NULL DEFAULT 1,
      intervalUnit TEXT NOT NULL DEFAULT 'day',
      intervalDays INTEGER NOT NULL,
      repeats INTEGER NOT NULL DEFAULT 1,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      notificationId TEXT,
      repeatingNotificationId TEXT,
      createdAt TEXT,
      tagColor TEXT
    );
  `);

  // Non-destructive migration for installs created before createdAt existed: add the column
  // and backfill it from startDate, the closest approximation available for old rows.
  const columnsAfterCreate = await db.getAllAsync<{ name: string }>('PRAGMA table_info(reminders)');
  if (!columnsAfterCreate.some((c) => c.name === 'createdAt')) {
    await db.execAsync('ALTER TABLE reminders ADD COLUMN createdAt TEXT');
  }
  await db.execAsync('UPDATE reminders SET createdAt = startDate WHERE createdAt IS NULL');

  // tagColor is nullable with no backfill needed — NULL ("no tag colour") is already the
  // correct value for every reminder that existed before this column did.
  if (!columnsAfterCreate.some((c) => c.name === 'tagColor')) {
    await db.execAsync('ALTER TABLE reminders ADD COLUMN tagColor TEXT');
  }

  // A plain key/value store for app-wide settings (currently just the chosen
  // notification sound) — one row per setting, nothing reminder-specific.
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
  `);
}

export async function getSetting(key: string): Promise<string | null> {
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db.runAsync(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value
  );
}

export async function getReminders(): Promise<Reminder[]> {
  return db.getAllAsync<Reminder>('SELECT * FROM reminders ORDER BY sortOrder ASC, id ASC');
}

export async function insertReminder(
  title: string,
  startDate: string,
  intervalValue: number,
  intervalUnit: IntervalUnit,
  intervalDays: number,
  repeats: boolean,
  notificationId: string | null,
  repeatingNotificationId: string | null,
  createdAt: string,
  tagColor: TagColor | null
): Promise<number> {
  const result = await db.runAsync(
    `INSERT INTO reminders
      (title, startDate, intervalValue, intervalUnit, intervalDays, repeats, sortOrder, notificationId, repeatingNotificationId, createdAt, tagColor)
     VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MIN(sortOrder), 0) - 1 FROM reminders), ?, ?, ?, ?)`,
    title,
    startDate,
    intervalValue,
    intervalUnit,
    intervalDays,
    repeats ? 1 : 0,
    notificationId,
    repeatingNotificationId,
    createdAt,
    tagColor
  );
  return result.lastInsertRowId;
}

export async function updateReminder(
  id: number,
  title: string,
  startDate: string,
  intervalValue: number,
  intervalUnit: IntervalUnit,
  intervalDays: number,
  repeats: boolean,
  notificationId: string | null,
  repeatingNotificationId: string | null,
  tagColor: TagColor | null
) {
  await db.runAsync(
    'UPDATE reminders SET title = ?, startDate = ?, intervalValue = ?, intervalUnit = ?, intervalDays = ?, repeats = ?, notificationId = ?, repeatingNotificationId = ?, tagColor = ? WHERE id = ?',
    title,
    startDate,
    intervalValue,
    intervalUnit,
    intervalDays,
    repeats ? 1 : 0,
    notificationId,
    repeatingNotificationId,
    tagColor,
    id
  );
}

// Persists a manual drag-to-reorder: assigns sequential sortOrder values
// matching the given id order.
export async function updateReminderOrder(orderedIds: number[]) {
  await db.withTransactionAsync(async () => {
    for (let index = 0; index < orderedIds.length; index++) {
      await db.runAsync('UPDATE reminders SET sortOrder = ? WHERE id = ?', index, orderedIds[index]);
    }
  });
}

export async function deleteReminder(id: number) {
  await db.runAsync('DELETE FROM reminders WHERE id = ?', id);
}
