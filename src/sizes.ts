// The Linux folder-size cache. plocate stores names only, and an lstat per file
// over an NTFS drive mounted through ntfs-3g costs about 38 µs, so `du` over
// main's 4M-entry C: took 77 s and still hit the read cap. `ev index` therefore
// walks each indexed mount once with find(1), which stats relative to an open
// directory, and stores every folder's total in SQLite. `du` then reads folder
// totals from the cache and stats only the loose files of the folders it shows.

import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync, type Dirent, type Stats } from "node:fs";
import type { DuEntry, DuEntryTree, DuResult, DuTreeResult, NotCounted } from "./core.ts";

export function defaultSizesDb(env: NodeJS.ProcessEnv = process.env): string {
  if (env["EV_SIZES_DB"]) return env["EV_SIZES_DB"];
  const data = env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(data, "ev", "sizes.db");
}

function parentOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

export interface FolderSize {
  bytes: number;
  files: number;
}

/**
 * Pure: fold walk records into folder totals. Each file's bytes go to every
 * folder above it up to `/`, so a mount's total reaches the folders that hold
 * it. A file with several hard links counts once.
 */
export class SizeAccumulator {
  readonly dirs = new Map<string, FolderSize>();
  private linked = new Set<string>();
  files = 0;

  dir(path: string): void {
    if (!this.dirs.has(path)) this.dirs.set(path, { bytes: 0, files: 0 });
  }

  file(path: string, bytes: number, id: string, links: number): void {
    if (links > 1) {
      if (this.linked.has(id)) return;
      this.linked.add(id);
    }
    this.files++;
    for (let d = parentOf(path); ; d = parentOf(d)) {
      const cur = this.dirs.get(d);
      if (cur) {
        cur.bytes += bytes;
        cur.files += 1;
      } else this.dirs.set(d, { bytes, files: 1 });
      if (d === "/") break;
    }
  }

  /** One `find -printf '%y %s %D:%i %n %p\0'` record. */
  record(rec: string): void {
    const a = rec.indexOf(" "), b = rec.indexOf(" ", a + 1), c = rec.indexOf(" ", b + 1), d = rec.indexOf(" ", c + 1);
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    const type = rec.slice(0, a);
    const path = rec.slice(d + 1);
    if (type === "d") this.dir(path.length > 1 ? path.replace(/\/+$/, "") : path);
    else if (type === "f") this.file(path, Number(rec.slice(a + 1, b)), rec.slice(b + 1, c), Number(rec.slice(c + 1, d)));
  }
}

/** Copies of files that are counted elsewhere: walking them would count every file again. */
const SNAPSHOTS = /\/(\.snapshots|timeshift|timeshift-btrfs|btrfs\/subvolumes)(\/|$)/;

/** The mount points of this machine; none when /proc is missing. */
function mountPoints(): Set<string> {
  try {
    const lines = readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(Boolean);
    return new Set(lines.map((l) => (l.split(" ")[4] ?? "").replace(/\\(\d{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))));
  } catch {
    return new Set();
  }
}

/**
 * Walk each root on its own filesystem and feed the records to `acc`. Roots run in parallel: they are
 * different devices. A btrfs subvolume that is not a mount of its own has its own device number, so
 * find -xdev stops at it; it is walked as one more root. Returns the folders no total includes.
 */
export async function walk(roots: string[], prune: string[], acc: SizeAccumulator, mounts: Set<string> = mountPoints(), find = "find"): Promise<NotCounted[]> {
  const pruneExpr = prune.flatMap((p) => ["-path", p, "-o"]);
  // Repository internals stay in: .git is often the bulk of a checkout, and du should show it.
  const pruning = prune.length ? ["(", ...pruneExpr.slice(0, -1), ")", "-prune", "-o"] : [];
  const missing: NotCounted[] = [];

  const walkOne = async (root: string): Promise<void> => {
    const argv = [find, root, "-xdev", ...pruning, "-printf", "%y %s %D:%i %n %p\\0"];
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } });
    const errors = new Response(proc.stderr).text();
    const nested: string[] = [];
    let device: string | undefined;
    const take = (rec: string) => {
      acc.record(rec);
      if (!rec.startsWith("d ")) return;
      const [, , id = "", , ...path] = rec.split(" ");
      const dev = id.slice(0, id.indexOf(":"));
      device ??= dev;
      if (dev !== device) nested.push(path.join(" "));
    };
    const decoder = new TextDecoder();
    let carry = "";
    for await (const chunk of proc.stdout) {
      const text = carry + decoder.decode(chunk, { stream: true });
      const parts = text.split("\0");
      carry = parts.pop() ?? "";
      for (const rec of parts) take(rec);
    }
    const stderr = await errors;
    const code = await proc.exited;
    // find exits 1 when some folders were unreadable; what it could read is still right. Any other
    // end cut the walk short, and half a walk must not replace the last good cache.
    if (code !== 0 && code !== 1) {
      throw new Error(`the walk of ${root} was cut short (find: ${proc.signalCode ?? `exit ${code}`}); the size cache was not replaced. ${stderr.trim().split("\n").at(-1) ?? ""}`.trim());
    }
    for (const line of stderr.split("\n")) {
      const m = /^find: '(.*)': (.+)$/.exec(line);
      // A file deleted during the walk is no gap.
      if (m && m[2] !== "No such file or directory") missing.push({ path: m[1]!, why: m[2]!.toLowerCase() });
    }
    await Promise.all(nested.filter((p) => !mounts.has(p)).map((p) => {
      if (!SNAPSHOTS.test(p)) return walkOne(p);
      missing.push({ path: p, why: "snapshot" });
      return undefined;
    }));
  };
  await Promise.all(roots.map(walkOne));
  return missing;
}

/** Write the totals to a fresh database, then swap it in, so readers never see half a cache. */
export function saveSizes(path: string, acc: SizeAccumulator, missing: NotCounted[] = []): void {
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  const db = new Database(tmp, { create: true });
  db.run("PRAGMA journal_mode = OFF");
  db.run("PRAGMA synchronous = OFF");
  db.run("CREATE TABLE dirs (path TEXT PRIMARY KEY, parent TEXT NOT NULL, bytes INTEGER NOT NULL, files INTEGER NOT NULL) WITHOUT ROWID");
  const insert = db.prepare("INSERT OR REPLACE INTO dirs VALUES (?, ?, ?, ?)");
  db.transaction(() => {
    for (const [p, s] of acc.dirs) insert.run(p, p === "/" ? "" : parentOf(p), s.bytes, s.files);
  })();
  db.run("CREATE TABLE missing (path TEXT PRIMARY KEY, why TEXT NOT NULL) WITHOUT ROWID");
  const insertMissing = db.prepare("INSERT OR REPLACE INTO missing VALUES (?, ?)");
  db.transaction(() => {
    for (const m of missing) insertMissing.run(m.path, m.why);
  })();
  db.run("CREATE INDEX dirs_parent ON dirs (parent, bytes DESC)");
  db.close();
  renameSync(tmp, path);
}

export interface SizeCache {
  builtAt: number;
  total(dir: string): FolderSize | null;
  children(dir: string): Array<{ path: string } & FolderSize>;
  /** Folders in `dir`, itself included, whose contents its total leaves out. */
  notCounted(dir: string): NotCounted[];
  close(): void;
}

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);

/** The totals of a walk made just now, read like a saved cache. */
export function walkedSizes(acc: SizeAccumulator, missing: NotCounted[], now: number): SizeCache {
  const children = new Map<string, Array<{ path: string } & FolderSize>>();
  for (const [path, size] of acc.dirs) {
    if (path === "/") continue;
    const parent = parentOf(path);
    const list = children.get(parent);
    if (list) list.push({ path, ...size });
    else children.set(parent, [{ path, ...size }]);
  }
  return {
    builtAt: now,
    total: (dir) => acc.dirs.get(dir) ?? null,
    children: (dir) => children.get(dir) ?? [],
    notCounted: (dir) => missing.filter((m) => inside(m.path, dir) || inside(dir, m.path)),
    close: () => {},
  };
}

export function openSizes(path: string = defaultSizesDb()): SizeCache | null {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  const total = db.prepare<FolderSize, [string]>("SELECT bytes, files FROM dirs WHERE path = ?");
  const children = db.prepare<{ path: string } & FolderSize, [string]>("SELECT path, bytes, files FROM dirs WHERE parent = ? ORDER BY bytes DESC");
  // A cache written by an older ev has no such table.
  const hasMissing = db.query("SELECT 1 FROM sqlite_master WHERE name = 'missing'").get() !== null;
  const missing = hasMissing ? db.query<NotCounted, []>("SELECT path, why FROM missing ORDER BY why <> 'not indexed', path").all() : [];
  return {
    builtAt: statSync(path).mtimeMs,
    total: (dir) => total.get(dir) ?? null,
    children: (dir) => children.all(dir),
    notCounted: (dir) => missing.filter((m) => inside(m.path, dir) || inside(dir, m.path)),
    close: () => db.close(),
  };
}

function nameOf(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

/** Folders from the cache, loose files from disk now. A folder the cache lacks is
 *  known from its directory entry and never stat'ed: lstat on an empty automount
 *  waits out systemd's 90 s device timeout and then fails with ENODEV. */
function entries(cache: SizeCache, dir: string): DuEntry[] {
  const folders = cache.children(dir).map((c): DuEntry => ({ path: c.path, name: nameOf(c.path), size: c.bytes, kind: "folder" }));
  const files: DuEntry[] = [];
  let names: Dirent[] = [];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    // Unreadable now: the folder totals still stand.
  }
  const known = new Set(folders.map((f) => f.name));
  for (const d of names) {
    if (known.has(d.name) || d.isDirectory()) continue;
    const p = dir === "/" ? `/${d.name}` : `${dir}/${d.name}`;
    let s: Stats | undefined;
    try {
      s = lstatSync(p, { throwIfNoEntry: false });
    } catch {
      // Unreadable (EACCES, ENODEV, EIO): leave it out rather than fail the listing.
    }
    if (!s || s.isDirectory()) continue;
    files.push({ path: p, name: d.name, size: s.size, kind: "file" });
  }
  return [...folders, ...files].sort((a, b) => b.size - a.size);
}

function gaps(cache: SizeCache, root: string): { notCounted?: NotCounted[] } {
  const notCounted = cache.notCounted(root);
  return notCounted.length ? { notCounted } : {};
}

export function cachedDu(cache: SizeCache, root: string, limit: number): DuResult {
  const all = entries(cache, root);
  const folderTotal = all.filter((e) => e.kind === "folder").reduce((n, e) => n + e.size, 0);
  const fileTotal = all.filter((e) => e.kind === "file").reduce((n, e) => n + e.size, 0);
  return { root, entries: all.slice(0, limit), folderTotal, fileTotal, grandTotal: folderTotal + fileTotal, ...gaps(cache, root) };
}

export function cachedDuTree(cache: SizeCache, root: string, depth: number, perLevel: number, minShare = 0.02): DuTreeResult {
  const level = (dir: string, remaining: number, d: number): { nodes: DuEntryTree[]; total: number } => {
    const all = entries(cache, dir);
    const total = all.reduce((n, e) => n + e.size, 0);
    const nodes = all.slice(0, perLevel).map((e) => {
      const node: DuEntryTree = { ...e, depth: d };
      if (remaining > 1 && e.kind === "folder" && e.size >= total * minShare) node.children = level(e.path, remaining - 1, d + 1).nodes;
      return node;
    });
    return { nodes, total };
  };
  const top = level(root, depth, 0);
  return { root, entries: top.nodes, grandTotal: top.total, depth, perLevel, minShare, ...gaps(cache, root) };
}
