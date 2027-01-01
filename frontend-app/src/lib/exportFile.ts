import { File, Paths } from 'expo-file-system';

// The account export as a file (components/account/DataSection.tsx, docs/cognito-auth-plan.md
// 4.6): written to the app's cache for the share sheet. It isn't deleted as soon as the sheet
// closes: on Android the app the person picked (Drive, mail) may read it after that. So each
// export, and signing out, removes the ones left before.

const PREFIX = 'superpower-export-';

/** The copy as `superpower-export-<date>.json` in the app's cache, after removing older ones. */
export function writeExport(copy: unknown, now: Date = new Date()): File {
  forgetExports();
  const file = new File(
    Paths.cache,
    `${PREFIX}${now.toISOString().slice(0, 10)}.json`,
  );
  file.create({ overwrite: true });
  file.write(JSON.stringify(copy, null, 2));
  return file;
}

/** Removes every export file left in the cache. Best effort: a file it can't remove goes when
 *  the system clears the cache. */
export function forgetExports(): void {
  try {
    for (const entry of Paths.cache.list()) {
      if (entry instanceof File && entry.name.startsWith(PREFIX))
        entry.delete();
    }
  } catch (err) {
    console.warn('[export] Could not remove an earlier copy:', err);
  }
}
