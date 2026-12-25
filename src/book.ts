/**
 * Opening the book: the Rust `open_book` command opens (creating and
 * migrating if needed) the SQLite file at the user-chosen absolute path on
 * the app-owned single connection, then the core repositories are wired over
 * the rust-sqlite adapter.
 */
import {
  createRepositories,
  openRustSqliteDatabase,
  type Database,
  type Repositories,
} from "./core";
import { setOutlookBook } from "./outlook";

/** File name of the SQLite book inside the user-chosen folder. */
export const BOOK_FILE_NAME = "fin-app.db";

/** Open (creating if needed) the book at `bookPath` and wire repositories. */
export async function openBook(bookPath: string): Promise<{ db: Database; repos: Repositories }> {
  const db = await openRustSqliteDatabase(bookPath);
  const repos = createRepositories(db);
  // Outlook settings and sign-ins are shared through the book from here on.
  setOutlookBook(repos.outlook, repos.privacyOutlook, async () => {
    return (await repos.moduleSchema.version("data-brokers")) !== null;
  });
  return { db, repos };
}
