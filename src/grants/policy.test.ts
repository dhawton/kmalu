import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { active, duration, grantCommand, grantName, inactiveOn, plainReason, workerPolicy } from "./policy";

test("durations default to 2h and never exceed 24h", () => {
  expect(duration()).toBe(7200000);
  expect(duration("24h")).toBe(86400000);
  expect(duration("120m")).toBe(duration());
  expect(duration("30s")).toBe(30000);
  for (const bad of ["", "2", "0s", "-1m", "2h\n", "25h", "1441m", "86401s", "1.5h", "2 hours", "1e2m"])
    expect(() => duration(bad)).toThrow();
});

test("host and folder grants accept a single literal destination", () => {
  expect(grantName("host:Api.Example.org", true)).toBe("host:api.example.org");
  for (const bad of ["all", "admin ", "host:", "host:*.example.org", "host:x,y", "host:a..b", "host:-x", "host:x-",
    "host:a:443", "host:1.999.999.1", "host:x/y", "host:x\n", "host:" + "a".repeat(64), "host:https://example.org",
    "socket:", "socket:./app", "write:/", "write://", "write:/tmp/..", "write:/tmp/*", "socket:/tmp/\u202e", "write:relative"])
    expect(() => grantName(bad, false, false)).toThrow();
  for (const bad of ["admin", "write:/tmp"]) expect(() => grantName(bad, true)).toThrow("read-only");
});

test("canonical folders, redirected paths, read-only restoration, unsafe saved deadlines", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "grant-")));
  try {
    mkdirSync(join(dir, "a"));
    symlinkSync("a", join(dir, "alias"));
    writeFileSync(join(dir, "file"), "x");
    for (const bad of ["file", "missing"]) expect(() => grantName("write:" + join(dir, bad), false)).toThrow();
    const name = grantName("write:" + join(dir, "alias"), false);
    expect(name).toBe("write:" + join(dir, "a"));
    const g = { name, issued: 100, expires: 200 };
    expect(active(g, false, 150)).toBe(true);
    expect(active(g, true, 150)).toBe(false);
    expect(active(g, false, 200)).toBe(false);
    expect(active({ ...g, expires: 86400200 }, false, 150)).toBe(false);
    renameSync(join(dir, "a"), join(dir, "b"));
    symlinkSync("b", join(dir, "a"));
    expect(active(g, false, 150)).toBe(false);
  } finally { rmSync(dir, { recursive: true }); }
});

test("a reason is one plain line and a grant command shell-quotes folder and workspace", () => {
  expect(grantCommand("grant", "demo", "write:/a's $(cmd)", "/app's space"))
    .toBe("kmalu grant 'demo' 'write:/a'\\''s $(cmd)' --for 2h '/app'\\''s space'");
  expect(() => grantCommand("grant", "demo", "admin", "/a\nb")).toThrow();
  expect(() => grantCommand("grant", "demo", "admin", "/a\u00a0b")).toThrow();
  expect(plainReason(" needs the cache ")).toBe("needs the cache");
  for (const bad of ["why\u202e", "two\nlines", " "]) expect(() => plainReason(bad)).toThrow();
  expect(inactiveOn("host:x.org", "codex")).toContain("codex");
  expect(inactiveOn("host:x.org", "claude")).toBeUndefined();
  expect(inactiveOn("write:/x", "codex")).toBeUndefined();
});

test("policies compose without mutating base access or weakening a read-only task", () => {
  const base = { writable: ["/git"], hosts: ["base.org"], sandbox: "fenced" as const };
  const grants = ["admin", "host:extra.org", "write:/extra", "socket:/sock"].map(name => ({ name, issued: 1, expires: 100 }));
  expect(workerPolicy(base, grants)).toEqual({ admin: true, sandbox: "off", writable: ["/git", "/extra"], hosts: ["base.org", "extra.org"], sockets: ["/sock"] });
  expect(workerPolicy({ ...base, readOnly: true }, grants)).toEqual({ ...base, readOnly: true, hosts: ["base.org", "extra.org"], sockets: ["/sock"] });
  expect(workerPolicy(base, [])).toBe(base);
  expect(base).toEqual({ writable: ["/git"], hosts: ["base.org"], sandbox: "fenced" });
});
