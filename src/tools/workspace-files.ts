import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const MAX_FILE_BYTES = 64 * 1024;
/** A bigger text file is read in parts (workspace_read with offset and limit), each part up to MAX_FILE_BYTES. */
export const MAX_READ_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACH_FILES = 8;
export const MAX_ATTACH_BYTES = 128 * 1024;
const MAX_LIST_ENTRIES = 500;

const DENIED_NAMES = [
  /^\.(kmalu|git|netrc|npmrc|pypirc|git-credentials|htpasswd|codex|claude|config)$/i,
  /(^|\.)env(\.|$)/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(_|\.|$)/i,
  /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i,
  /^(auth|credentials|secrets?|tokens?|login)([._-]|$)/i,
  /^\.?(ssh|gnupg|aws|docker|kube)$/i,
];

export class WorkspaceFileError extends Error {}

function pathParts(path: string): string[] {
  if (isAbsolute(path) || /[\\\u0000-\u001f\u007f]|^[a-z]:/i.test(path)) {
    throw new WorkspaceFileError("Use a relative workspace path.");
  }
  const parts = path.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === ".." || DENIED_NAMES.some((rule) => rule.test(part)))) {
    throw new WorkspaceFileError("Path is not readable.");
  }
  return parts;
}

/** Check each component so aliases cannot expose a blocked or outside path. */
function checkedPath(root: string, parts: string[]) {
  let path = root;
  let info = lstatSync(path);
  for (const part of parts) {
    if (!info.isDirectory()) throw new WorkspaceFileError("Path is not a folder.");
    path = join(path, part);
    info = lstatSync(path);
    if (info.isSymbolicLink()) throw new WorkspaceFileError("Symbolic links are not readable.");
  }
  return { path, info };
}

function readText(root: string, parts: string[], max: number) {
  const { path, info } = checkedPath(root, parts);
  if (!info.isFile() || info.nlink !== 1) throw new WorkspaceFileError("Expected a regular file with one link.");
  if (info.size > max) throw new WorkspaceFileError(`File is too large (limit ${max} bytes).`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    const current = checkedPath(root, parts).info;
    if ([info, current].some((entry) => entry.dev !== file.dev || entry.ino !== file.ino)) {
      throw new WorkspaceFileError("File changed while opening.");
    }
    if (!file.isFile() || file.nlink !== 1) throw new WorkspaceFileError("Expected a regular file with one link.");
    if (file.size > max) throw new WorkspaceFileError(`File is too large (limit ${max} bytes).`);

    // Read one extra byte to detect growth while keeping the read bounded.
    const bytes = Buffer.alloc(max + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, size);
      if (count === 0) break;
      size += count;
    }
    if (size > max) throw new WorkspaceFileError(`File is too large (limit ${max} bytes).`);
    const data = bytes.subarray(0, size);
    if (data.includes(0)) throw new WorkspaceFileError("Expected UTF-8 text.");
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
      return { text, size };
    } catch {
      throw new WorkspaceFileError("Expected UTF-8 text.");
    }
  } finally {
    closeSync(fd);
  }
}

function workspaceAccess<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw error;
    if (error && typeof error === "object" && "code" in error) {
      throw new WorkspaceFileError("Workspace path is unavailable.");
    }
    throw error;
  }
}

export function listWorkspace(root: string, relative = "."): string {
  return workspaceAccess(() => {
    const parts = pathParts(relative);
    const base = realpathSync(root);
    const { path, info } = checkedPath(base, parts);
    if (!info.isDirectory()) throw new WorkspaceFileError("Expected a workspace folder.");
    const names = readdirSync(path).sort();
    const current = checkedPath(base, parts).info;
    if (current.dev !== info.dev || current.ino !== info.ino) throw new WorkspaceFileError("Folder changed while listing.");
    const lines: string[] = [];
    for (const name of names.slice(0, MAX_LIST_ENTRIES)) {
      try {
        const child = [...parts, ...pathParts(name)];
        const entry = checkedPath(base, child).info;
        if (entry.isDirectory()) {
          lines.push(`${name}/`);
        } else if (entry.isFile() && entry.nlink === 1) {
          if (entry.size <= MAX_FILE_BYTES) lines.push(`${name} (${readText(base, child, MAX_FILE_BYTES).size} bytes)`);
          else if (entry.size <= MAX_READ_BYTES) lines.push(`${name} (${entry.size} bytes, read in parts)`);
        }
      } catch (error) {
        if (!(error instanceof WorkspaceFileError) && !(error && typeof error === "object" && "code" in error)) throw error;
      }
    }
    if (names.length > MAX_LIST_ENTRIES) lines.push("[Listing limited to 500 entries]");
    return lines.join("\n") || "(empty)";
  });
}

/**
 * Read one text file. A file up to MAX_FILE_BYTES comes back whole. A bigger one (up to MAX_READ_BYTES), or any file
 * read with `offset`/`limit` (lines, from 1), comes back in parts of at most MAX_FILE_BYTES, each with a last line that
 * says which lines it holds and where the next part starts.
 */
export function readWorkspaceFile(root: string, relative: string, page: { offset?: number; limit?: number } = {}): string {
  return workspaceAccess(() => {
    const { text, size } = readText(realpathSync(root), pathParts(relative), MAX_READ_BYTES);
    if (size <= MAX_FILE_BYTES && page.offset === undefined && page.limit === undefined) return text;
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const total = lines.length;
    const start = Math.max(1, page.offset ?? 1);
    if (start > total) throw new WorkspaceFileError(`The file has ${total} lines.`);
    const end = page.limit ? Math.min(total, start + page.limit - 1) : total;
    const budget = MAX_FILE_BYTES - 200; // room for the last line
    const out: string[] = [];
    let bytes = 0;
    for (let n = start; n <= end; n++) {
      const line = lines[n - 1]!;
      const b = Buffer.byteLength(line) + 1;
      if (bytes + b > budget) {
        // One line longer than a part: cut it, so every part moves on.
        if (!out.length) out.push(`${Buffer.from(line).subarray(0, budget).toString("utf8")} [line ${n} cut]`);
        break;
      }
      out.push(line);
      bytes += b;
    }
    const last = start + out.length - 1;
    const next = last < total ? ` Read on with offset ${last + 1}.` : " End of file.";
    return `${out.join("\n")}\n[lines ${start}-${last} of ${total}.${next}]`;
  });
}

export function attachWorkspaceFiles(root: string, paths: string[]): string {
  return workspaceAccess(() => {
    if (paths.length > MAX_ATTACH_FILES) throw new WorkspaceFileError(`too many attachments (limit ${MAX_ATTACH_FILES})`);
    const base = realpathSync(root);
    let remaining = MAX_ATTACH_BYTES;
    const blocks: string[] = [];
    for (const path of paths) {
      const parts = pathParts(path);
      const heading = `${blocks.length ? "\n\n" : ""}### ${parts.join("/")}\n`;
      remaining -= Buffer.byteLength(heading);
      if (remaining < 0) throw new WorkspaceFileError("Attachments are too large together.");
      const { text, size } = readText(base, parts, MAX_FILE_BYTES);
      remaining -= size;
      if (remaining < 0) throw new WorkspaceFileError("Attachments are too large together.");
      blocks.push(heading + text);
    }
    return blocks.join("");
  });
}

/** A relative workspace path that `writeWorkspaceMarkdown` accepts (checked again when it writes). */
export function checkPlanPath(relative: string): string {
  const parts = pathParts(relative);
  if (!parts.length || !/\.md$/i.test(parts.at(-1)!)) throw new WorkspaceFileError("A plan file is a .md file inside the workspace.");
  return parts.join("/");
}

/**
 * Write a Markdown file of the workspace (the plan file of planning mode). Missing folders are made. The path may not
 * pass a symbolic link or a blocked name, and an existing file must be a regular file with one link. The text goes to
 * a temporary file first, then replaces the file in one step. Returns the size in bytes.
 */
export function writeWorkspaceMarkdown(root: string, relative: string, text: string): number {
  return workspaceAccess(() => {
    const parts = checkPlanPath(relative).split("/");
    const data = Buffer.from(text, "utf8");
    if (data.length > MAX_FILE_BYTES) throw new WorkspaceFileError(`Text is too large (limit ${MAX_FILE_BYTES} bytes, so workers can read it).`);
    const base = realpathSync(root);
    let dir = base;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      try {
        const info = lstatSync(dir);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new WorkspaceFileError("Path is not a folder.");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        mkdirSync(dir, { mode: 0o755 });
      }
    }
    const path = join(dir, parts.at(-1)!);
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1) throw new WorkspaceFileError("Expected a regular file with one link.");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const tmp = join(dir, `.${parts.at(-1)}.${process.pid}.${Date.now()}.tmp`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      let at = 0;
      while (at < data.length) at += writeSync(fd, data, at, data.length - at);
    } catch (e) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw e;
    }
    closeSync(fd);
    try {
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return data.length;
  });
}
