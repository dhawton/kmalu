import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachWorkspaceFiles, listWorkspace, MAX_ATTACH_BYTES, MAX_FILE_BYTES, MAX_READ_BYTES, readWorkspaceFile, WorkspaceFileError, writeWorkspaceMarkdown } from "./workspace-files";

let root: string;
let outside: string;
let baseDir: string;
beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "wsf-")));
  baseDir = base;
  root = join(base, "ws");
  outside = join(base, "outside");
  mkdirSync(join(root, ".kmalu"), { recursive: true });
  mkdirSync(join(root, "notes"));
  mkdirSync(outside);
  writeFileSync(join(root, "notes", "a.md"), "hello\n");
  writeFileSync(join(root, ".kmalu", "state.json"), "{}");
  writeFileSync(join(outside, "x.txt"), "outside");
  writeFileSync(join(root, "id_rsa"), "not a real key");
  writeFileSync(join(root, ".env"), "A=1");
  symlinkSync(outside, join(root, "escape"));
  symlinkSync(join(outside, "x.txt"), join(root, "x-link.txt"));
  symlinkSync(join(root, ".kmalu"), join(root, "state-link"));
});
afterEach(() => rmSync(baseDir, { recursive: true, force: true }));

describe("workspace files", () => {
  test("reads and lists a normal file", () => {
    expect(readWorkspaceFile(root, "notes/a.md")).toBe("hello\n");
    expect(readWorkspaceFile(root, "./notes//a.md")).toBe("hello\n");
    const list = listWorkspace(root);
    expect(list).toContain("notes/");
    expect(list).not.toMatch(/kmalu|id_rsa|\.env|escape|x-link|state-link/);
    expect(listWorkspace(root, "notes")).toBe("a.md (6 bytes)");
  });

  test("rejects outside, traversal, symlink escapes and .kmalu", () => {
    for (const p of ["../outside/x.txt", join(outside, "x.txt"), "notes/../../outside/x.txt", "escape/x.txt", "x-link.txt", ".kmalu/state.json", "state-link/state.json", "state-link"]) {
      expect(() => readWorkspaceFile(root, p)).toThrow();
    }
    expect(() => listWorkspace(root, "escape")).toThrow();
    expect(() => listWorkspace(root, ".kmalu")).toThrow();
    expect(() => listWorkspace(root, "..")).toThrow();
  });

  test("rejects key and login files, folders, binary and invalid text", () => {
    writeFileSync(join(root, "bin.dat"), Buffer.from([1, 0, 2]));
    writeFileSync(join(root, "bad.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    for (const p of ["id_rsa", ".env", "notes", "bin.dat", "bad.txt", "missing.txt"]) expect(() => readWorkspaceFile(root, p)).toThrow();
    expect(listWorkspace(root)).not.toMatch(/bin\.dat|bad\.txt/);
  });

  test("reads big files in parts; attaching and huge files stay bounded", () => {
    // 3000 lines of 50 bytes: 150 000 bytes, so three parts.
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${String(i + 1).padStart(4, "0")} `.padEnd(49, "x"));
    writeFileSync(join(root, "big.txt"), lines.join("\n") + "\n");
    expect(listWorkspace(root)).toContain("big.txt (150000 bytes, read in parts)");
    const got: string[] = [];
    let offset: number | undefined;
    for (let part = 0; part < 10; part++) {
      const text = readWorkspaceFile(root, "big.txt", offset ? { offset } : {});
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_FILE_BYTES);
      const body = text.split("\n");
      const note = body.pop()!;
      got.push(...body);
      const m = /Read on with offset (\d+)\.\]$/.exec(note);
      if (!m) {
        expect(note).toMatch(/^\[lines \d+-3000 of 3000\. End of file\.\]$/);
        break;
      }
      offset = Number(m[1]);
    }
    expect(got).toEqual(lines);
    expect(readWorkspaceFile(root, "big.txt", { offset: 10, limit: 2 })).toBe(`${lines[9]}\n${lines[10]}\n[lines 10-11 of 3000. Read on with offset 12.]`);
    expect(readWorkspaceFile(root, "notes/a.md", { offset: 1 })).toBe("hello\n[lines 1-1 of 1. End of file.]");
    expect(() => readWorkspaceFile(root, "big.txt", { offset: 3001 })).toThrow("3000 lines");
    expect(() => attachWorkspaceFiles(root, ["big.txt"])).toThrow(/too large/);

    // One line longer than a part is cut, and the next part goes on.
    writeFileSync(join(root, "wide.txt"), "y".repeat(MAX_FILE_BYTES * 2) + "\nend\n");
    const first = readWorkspaceFile(root, "wide.txt");
    expect(first).toContain("[line 1 cut]");
    expect(first.endsWith("Read on with offset 2.]")).toBe(true);
    expect(readWorkspaceFile(root, "wide.txt", { offset: 2 })).toBe("end\n[lines 2-2 of 2. End of file.]");

    writeFileSync(join(root, "huge.txt"), "a".repeat(MAX_READ_BYTES + 1));
    expect(() => readWorkspaceFile(root, "huge.txt")).toThrow(/too large/);
    expect(listWorkspace(root)).not.toContain("huge.txt");
  });

  test("attaches named files within an overall bound", () => {
    expect(attachWorkspaceFiles(root, ["notes/a.md"])).toContain("### notes/a.md");
    const each = "a".repeat(MAX_FILE_BYTES);
    writeFileSync(join(root, "p1.txt"), each);
    writeFileSync(join(root, "p2.txt"), each);
    writeFileSync(join(root, "p3.txt"), each);
    expect(MAX_FILE_BYTES * 3).toBeGreaterThan(MAX_ATTACH_BYTES);
    expect(() => attachWorkspaceFiles(root, ["p1.txt", "p2.txt", "p3.txt"])).toThrow(/together/);
    expect(() => attachWorkspaceFiles(root, ["notes/a.md", "../outside/x.txt"])).toThrow();
    expect(() => attachWorkspaceFiles(root, Array(9).fill("notes/a.md"))).toThrow(/too many/);
  });
});

describe("plan files (planning mode)", () => {
  test("writes .md files inside the workspace, makes folders, and refuses unsafe paths", () => {
    const ws = join(baseDir, "plan-ws");
    const out = join(baseDir, "plan-out");
    mkdirSync(ws);
    mkdirSync(out);
    expect(writeWorkspaceMarkdown(ws, "plans/a/one.md", "# One\n")).toBe(6);
    expect(readFileSync(join(ws, "plans/a/one.md"), "utf8")).toBe("# One\n");
    writeWorkspaceMarkdown(ws, "plans/a/one.md", "# One, again\n");
    expect(readWorkspaceFile(ws, "plans/a/one.md")).toBe("# One, again\n");
    expect(readdirSync(join(ws, "plans/a"))).toEqual(["one.md"]);

    symlinkSync(out, join(ws, "linked"));
    symlinkSync(join(out, "x.md"), join(ws, "plans/x.md"));
    for (const bad of ["../out.md", "/tmp/x.md", "plans/one.txt", ".kmalu/p.md", "linked/p.md", "plans/x.md", ""]) {
      expect(() => writeWorkspaceMarkdown(ws, bad, "x")).toThrow(WorkspaceFileError);
    }
    expect(readdirSync(out)).toEqual([]);
    expect(() => writeWorkspaceMarkdown(ws, "plans/big.md", "x".repeat(MAX_FILE_BYTES + 1))).toThrow("too large");
  });
});
