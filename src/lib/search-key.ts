/**
 * What `users.name_search` holds and what a search is matched against. SQLite's lower() and LIKE
 * only fold ASCII, so Cyrillic names are lower-cased here (in JavaScript) and stored.
 * Kept free of imports so sign-in (src/server/auth.ts) and the accounts query can both use it.
 */
export function searchKey(text: string): string {
  return text.toLowerCase();
}
