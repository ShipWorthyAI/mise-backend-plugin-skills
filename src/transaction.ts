import fs from "node:fs";
import path from "node:path";
import { exists, readJSON, writeJSON } from "./shared.ts";

interface JournalEntry {
  target: string;
  backup: string | null;
}

function copy(source: string, target: string): void {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), target);
  else if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true, mode: stat.mode & 0o777 });
    for (const name of fs.readdirSync(source))
      copy(path.join(source, name), path.join(target, name));
  } else if (stat.isFile()) {
    fs.copyFileSync(source, target);
    fs.chmodSync(target, stat.mode & 0o777);
  } else throw new Error(`unsupported transaction file: ${source}`);
}

// A scope lock must be held by the caller. Include the ownership file in the
// transaction so a crash between manager success and state publication rolls
// back to one consistent state on the next prompt.
export function recover(directory: string): void {
  if (!exists(directory)) return;
  const journal = readJSON<JournalEntry[] | null>(path.join(directory, "journal.json"), null);
  if (journal) {
    for (const entry of journal) {
      fs.rmSync(entry.target, { recursive: true, force: true });
      if (entry.backup !== null) {
        fs.mkdirSync(path.dirname(entry.target), { recursive: true });
        copy(path.join(directory, entry.backup), entry.target);
      }
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
}

export function transaction<T>(directory: string, files: readonly string[], action: () => T): T {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const journal: JournalEntry[] = [];
  for (const [index, target] of [...new Set(files)].entries()) {
    const backup = exists(target) ? String(index) : null;
    if (backup !== null) copy(target, path.join(directory, backup));
    journal.push({ target, backup });
  }
  writeJSON(path.join(directory, "journal.json"), journal);
  try {
    const result = action();
    fs.rmSync(directory, { recursive: true, force: true });
    return result;
  } catch (error) {
    recover(directory);
    throw error;
  }
}
