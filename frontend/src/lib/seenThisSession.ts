/**
 * What this tab has already done, in sessionStorage: lib/intros.ts keeps here the intros
 * this tab played (so coming back works before the server answers), the ones that wouldn't
 * load (not saved on the server), and the saves it still has to send. A new tab starts
 * empty and asks the server.
 *
 * Storage can be refused (a private window, blocked site data): then nothing is remembered
 * here, and only the server's answer counts.
 */
const STORAGE_KEY = 'superpower.seen';

function read(): string[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** Whether `key` has already played in this tab. */
export function seenThisSession(key: string): boolean {
  return read().includes(key);
}

/** Remember that `key` has played, for the rest of this tab's session. */
export function markSeenThisSession(key: string): void {
  const seen = read();
  if (seen.includes(key)) return;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...seen, key]));
  } catch {
    // Not remembered: it plays again next time.
  }
}
