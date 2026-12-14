/**
 * Chromium leaves lock files in a profile that was not closed cleanly (for example the worker was replaced while
 * a scrape was running). The lock names the old container, so the new Chromium believes another computer is using
 * the profile and refuses to start – on every scrape, until the files are removed.
 *
 * Removing them is safe here: one worker owns the profiles volume and scrapes one login at a time, so when it
 * is about to open a profile nothing else can be using it. Cookies and the rest of the profile are not touched.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PROFILE_LOCKS = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

export function clearStaleProfileLock(profileDir: string): string[] {
  const removed: string[] = [];
  for (const name of PROFILE_LOCKS) {
    const file = path.join(profileDir, name);
    // The lock is a link whose target does not exist, so "does the file exist" would say no: look at the link itself.
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
    fs.unlinkSync(file);
    removed.push(name);
  }
  return removed;
}
