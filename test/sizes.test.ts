import { test, expect } from "bun:test";
import { chmod, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SizeAccumulator, saveSizes, openSizes, cachedDu, cachedDuTree, walk } from "../src/sizes.ts";
import { runLinux } from "../src/linuxcli.ts";

test("folder totals reach every ancestor up to / and count a hard-linked file once", () => {
  const acc = new SizeAccumulator();
  acc.record("d 4096 1:1 1 /m");
  acc.record("d 4096 1:2 1 /m/a");
  acc.record("f 100 1:3 1 /m/a/x.bin");
  acc.record("f 50 1:4 2 /m/a/y.bin");
  acc.record("f 50 1:4 2 /m/b/y-link.bin");
  acc.record("f 7 1:5 1 /m/name with spaces.txt");
  expect(acc.dirs.get("/m/a")).toEqual({ bytes: 150, files: 2 });
  expect(acc.dirs.get("/m")).toEqual({ bytes: 157, files: 3 });
  expect(acc.dirs.get("/")).toEqual({ bytes: 157, files: 3 });
  expect(acc.dirs.get("/m/b")).toBeUndefined();
});

test("du reads folder totals from the cache and loose files from disk", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "ev-sizes-")));
  try {
    await mkdir(join(root, "big"));
    await mkdir(join(root, "big", "deep"));
    await mkdir(join(root, "empty"));
    await writeFile(join(root, "loose.txt"), "x".repeat(30));
    const acc = new SizeAccumulator();
    acc.dir(root);
    acc.dir(join(root, "big"));
    acc.dir(join(root, "big", "deep"));
    acc.dir(join(root, "empty"));
    acc.file(join(root, "big", "deep", "a.bin"), 900, "1:1", 1);
    acc.file(join(root, "big", "b.bin"), 100, "1:2", 1);
    const db = join(`${root}-db`, "sizes.db");
    await mkdir(`${root}-db`);
    saveSizes(db, acc);
    const cache = openSizes(db)!;
    try {
      const r = cachedDu(cache, root, 10);
      expect(r.entries.map((e) => [e.name, e.size, e.kind])).toEqual([
        ["big", 1000, "folder"], ["loose.txt", 30, "file"], ["empty", 0, "folder"],
      ]);
      expect(r.folderTotal).toBe(1000);
      const t = cachedDuTree(cache, root, 2, 5);
      expect(t.entries[0]!.children!.map((e) => [e.name, e.size])).toEqual([["deep", 900]]);
    } finally {
      cache.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-db`, { recursive: true, force: true });
  }
});

// Papercut 58be5a: `ev du / --depth 3` died on `ENODEV: lstat /mnt/nvme-500gb`, an automount
// with no disk behind it. Folders must not be stat'ed (their type comes from the directory
// listing), and a loose file that cannot be stat'ed is left out instead of failing the run.
test("du lists a folder whose entries cannot be stat'ed", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "ev-sizes-")));
  const locked = join(root, "locked");
  try {
    await mkdir(join(locked, "cached"), { recursive: true });
    await mkdir(join(locked, "sleeping-automount"));
    await writeFile(join(locked, "loose.txt"), "x");
    const acc = new SizeAccumulator();
    acc.dir(root);
    acc.dir(locked);
    acc.dir(join(locked, "cached"));
    acc.file(join(locked, "cached", "a.bin"), 500, "1:1", 1);
    const db = join(`${root}-db`, "sizes.db");
    await mkdir(`${root}-db`);
    saveSizes(db, acc);
    const cache = openSizes(db)!;
    // Readable but not searchable: readdir works, every lstat inside fails with EACCES.
    await chmod(locked, 0o444);
    try {
      expect(cachedDu(cache, locked, 10).entries.map((e) => [e.name, e.size])).toEqual([["cached", 500]]);
      expect(cachedDuTree(cache, root, 3, 5).entries.map((e) => e.name)).toEqual(["locked"]);
    } finally {
      cache.close();
    }
  } finally {
    await chmod(locked, 0o755).catch(() => {});
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-db`, { recursive: true, force: true });
  }
});

/** A stand-in for find: prints the records and errors a real one would, for the root it is given. */
async function fakeFind(dir: string, byRoot: Record<string, { records?: string[]; stderr?: string; end?: string }>): Promise<string> {
  const path = join(dir, "find");
  const cases = Object.entries(byRoot).map(([root, r]) =>
    `'${root}') printf '%s\\0' ${(r.records ?? []).map((x) => `'${x}'`).join(" ")}; printf '%s' "${r.stderr ?? ""}" >&2; ${r.end ?? "exit 0"};;`);
  await writeFile(path, `#!/bin/sh\ncase "$1" in\n${cases.join("\n")}\nesac\n`);
  await chmod(path, 0o755);
  return path;
}

// Papercut 73e9c6: /srv showed 0B although a btrfs subvolume in it held 81 GB, and root-only
// trees were missing without a word.
test("walk enters subvolumes that are no mounts, and du names what it could not count", async () => {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "ev-walk-")));
  try {
    const find = await fakeFind(dir, {
      "/": {
        records: ["d 1 40:1 1 /", "d 1 40:2 1 /srv", "d 1 41:1 1 /srv/strata", "d 1 42:1 1 /home", "d 1 43:1 1 /.snapshots/7/snapshot", "d 1 40:3 1 /secret"],
        stderr: "find: '/secret': Permission denied\nfind: '/tmp/gone': No such file or directory\n",
        end: "exit 1",
      },
      "/srv/strata": { records: ["d 1 41:1 1 /srv/strata", "f 81 41:9 1 /srv/strata/model.bin"] },
    });
    const acc = new SizeAccumulator();
    const missing = await walk(["/"], [], acc, new Set(["/", "/home"]), find);
    expect(acc.dirs.get("/srv")).toEqual({ bytes: 81, files: 1 });
    expect(missing.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "/.snapshots/7/snapshot", why: "snapshot" },
      { path: "/secret", why: "permission denied" },
    ]);
    saveSizes(join(dir, "sizes.db"), acc, missing);
    const cache = openSizes(join(dir, "sizes.db"))!;
    try {
      expect(cache.notCounted("/srv")).toEqual([]);
      expect(cachedDu(cache, "/", 5).notCounted).toHaveLength(2);
      expect(cachedDu(cache, "/srv", 5).notCounted).toBeUndefined();
      expect(cache.notCounted("/secret/deeper")).toHaveLength(1);
    } finally {
      cache.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("du reads a folder the size cache does not know from disk", async () => {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "ev-du-")));
  try {
    const root = join(dir, "cache");
    await mkdir(join(root, "pkg"), { recursive: true });
    await writeFile(join(root, "loose.txt"), "x".repeat(30));
    const find = await fakeFind(dir, {
      [root]: {
        records: [`d 1 40:1 1 ${root}`, `d 1 40:2 1 ${root}/pkg`, `f 5000 40:3 1 ${root}/pkg/a.zst`, `d 1 40:4 1 ${root}/private`, `f 30 40:5 1 ${root}/loose.txt`],
        stderr: `find: '${root}/private': Permission denied\n`,
        end: "exit 1",
      },
    });
    const sizesDb = join(dir, "sizes.db");
    const acc = new SizeAccumulator();
    acc.file(join(dir, "indexed.bin"), 1, "40:9", 1);
    saveSizes(sizesDb, acc, [{ path: root, why: "not indexed" }]);

    const du = async (path: string, flags: string[]) => {
      const out: string[] = [];
      const code = await runLinux("du", { positional: [path], str: new Map(), multi: new Map(), bool: new Set(flags) }, {
        buildSpec: () => ({ terms: [] }),
        intFlag: (_f, name, fallback) => (name === "--depth" && flags.includes("tree") ? 2 : fallback),
        roots: () => [],
        printListing: () => {},
        out: (s) => out.push(s),
        err: () => {},
        defaultLimit: 50,
        locate: { db: "/x/plocate.db", paths: async () => [], build: async () => ({ ms: 0 }), builtAt: () => Date.now() },
        sizesDb,
        find,
      });
      expect(code).toBe(0);
      return out;
    };
    const r = JSON.parse((await du(root, ["--json"]))[0]!);
    expect(r).toMatchObject({ grandTotal: 5030, folderTotal: 5000, fileTotal: 30, notCounted: [{ path: `${root}/private`, why: "permission denied" }] });
    expect(r.entries.map((e: { name: string }) => e.name)).toEqual(["pkg", "loose.txt", "private"]);
    expect(JSON.parse((await du(root, ["--json", "tree"]))[0]!).grandTotal).toBe(5030);
    // The parent comes from the cache and names what it leaves out.
    expect((await du(dir, [])).join("\n")).toContain(`Not counted: ${root} (not indexed)`);
    // The mount point of a skipped drive is in the cache, but empty.
    acc.dir(root);
    saveSizes(sizesDb, acc);
    expect(JSON.parse((await du(root, ["--json"]))[0]!).grandTotal).toBe(5030);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a walk that is cut short fails instead of replacing the cache with half a tree", async () => {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "ev-walk-")));
  try {
    const find = await fakeFind(dir, { "/": { records: ["d 1 40:1 1 /"], end: "kill -9 $$" } });
    await expect(walk(["/"], [], new SizeAccumulator(), new Set(), find)).rejects.toThrow(/cut short.*SIGKILL/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
