// -> ADR-0009 -- §5: which of git's ignore rules hold here, and which do not
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface IgnoreRule {
  /** A leading `!` rule: a match re-includes rather than excludes. */
  readonly negate: boolean;
  /** A trailing `/` rule: matches directories only. */
  readonly dirOnly: boolean;
  /** Matched against the path relative to the file's directory; when false, against the name alone. */
  readonly anchored: boolean;
  /** The compiled glob, anchored at both ends. */
  readonly regex: RegExp;
}

export interface IgnoreFile {
  /** Absolute directory that anchored rules are relative to, with `/` separators. */
  readonly refDir: string;
  /** In the order of the file: a later rule wins. */
  readonly rules: readonly IgnoreRule[];
}

/** The ignore files that hold in one folder, from the root down: a later file wins. */
export interface IgnoreChain {
  readonly files: readonly IgnoreFile[];
  /** Absolute paths of the files already loaded, so that none is loaded twice. */
  readonly paths: ReadonlySet<string>;
}

const escapeRe = (text: string): string => text.replace(/[.+^${}()|[\]\\]/g, "\\$&");

// -> ADR-0009 -- §5: what each sign of a pattern means
/** The pattern as a RegExp for a whole path or name. Throws on a class such as `[z-a]`. */
function globToRegex(glob: string): RegExp {
  let out = "";
  let index = 0;
  while (index < glob.length) {
    const char = glob.charAt(index);
    if (char === "*") {
      if (glob.startsWith("**", index)) {
        index += 2;
        if (glob[index] === "/") {
          index += 1;
          out += "(?:[^/]+/)*";
        } else {
          out += ".*";
        }
        continue;
      }
      out += "[^/]*";
      index += 1;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    if (char === "[") {
      const close = glob.indexOf("]", index + 1);
      if (close === -1) {
        out += "\\[";
        index += 1;
        continue;
      }
      let body = glob.slice(index + 1, close);
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      out += `[${body}]`;
      index = close + 1;
      continue;
    }
    out += escapeRe(char);
    index += 1;
  }
  return new RegExp(`^${out}$`);
}

/** The rule on one line; null for a comment, a blank line or a bare `!` or `/`. Throws as globToRegex does. */
export function parseRuleLine(rawLine: string): IgnoreRule | null {
  let line = rawLine.replace(/\r$/, "");
  if (line.trim() === "") return null;
  let negate = false;
  if (line.startsWith("!")) {
    negate = true;
    line = line.slice(1);
  } else if (line.startsWith("\\!")) {
    line = line.slice(1);
  } else if (line.startsWith("#")) {
    return null;
  } else if (line.startsWith("\\#")) {
    line = line.slice(1);
  }
  let dirOnly = false;
  if (line.endsWith("/")) {
    dirOnly = true;
    line = line.slice(0, -1);
  }
  if (line === "") return null;
  let anchored = false;
  if (line.startsWith("/")) {
    anchored = true;
    line = line.slice(1);
  } else if (line.includes("/")) {
    anchored = true;
  }
  return { negate, dirOnly, anchored, regex: globToRegex(line) };
}

const posixPath = (absolute: string): string => absolute.split(sep).join("/");

/** The rules of a file, relative to `refDir`; none when it cannot be read, or when one of its lines throws. */
export function loadIgnoreFile(filePath: string, refDir: string): IgnoreFile {
  let rules: IgnoreRule[] = [];
  try {
    for (const raw of readFileSync(filePath, "utf8").split("\n")) {
      const rule = parseRuleLine(raw);
      if (rule) rules.push(rule);
    }
  } catch {
    rules = [];
  }
  return { refDir: posixPath(refDir), rules };
}

/** The chain at the root: `.git/info/exclude`, then the root's `.gitignore`. A missing file adds nothing. */
export function baseIgnoreChain(root: string): IgnoreChain {
  const files: IgnoreFile[] = [];
  const paths = new Set<string>();
  const exclude = join(root, ".git", "info", "exclude");
  if (existsSync(exclude)) {
    files.push(loadIgnoreFile(exclude, root));
    paths.add(exclude);
  }
  const gitignore = join(root, ".gitignore");
  if (existsSync(gitignore)) {
    files.push(loadIgnoreFile(gitignore, root));
    paths.add(gitignore);
  }
  return { files, paths };
}

// -> ADR-0009 -- §5: `entryNames`, the names a listing found, saves a look at the disk
/** The chain with this folder's own `.gitignore`, when it has one. For a folder below the root. */
export function deeperIgnoreChain(chain: IgnoreChain, absoluteDir: string, entryNames?: readonly string[]): IgnoreChain {
  const candidate = join(absoluteDir, ".gitignore");
  if (chain.paths.has(candidate)) return chain;
  if (entryNames === undefined ? !existsSync(candidate) : !entryNames.includes(".gitignore")) {
    return chain;
  }
  return {
    files: [...chain.files, loadIgnoreFile(candidate, absoluteDir)],
    paths: new Set([...chain.paths, candidate]),
  };
}

const relativePosix = (refDir: string, absolutePosix: string): string => {
  const base = refDir.endsWith("/") ? refDir.slice(0, -1) : refDir;
  if (absolutePosix.startsWith(`${base}/`)) return absolutePosix.slice(base.length + 1);
  const rel = relative(base, absolutePosix);
  return rel.split(sep).join("/");
};

/** Whether the chain ignores the path. `directory` is the `lstat` verdict: false for a link to a folder. */
export function isIgnored(chain: IgnoreChain, absolutePath: string, basename: string, directory: boolean): boolean {
  const posix = posixPath(absolutePath);
  for (let fileIndex = chain.files.length - 1; fileIndex >= 0; fileIndex -= 1) {
    const file = chain.files[fileIndex];
    if (file === undefined) continue;
    const rel = file.refDir === posix ? "." : relativePosix(file.refDir, posix);
    const rule = file.rules.findLast((rule) => (directory || !rule.dirOnly) && rule.regex.test(rule.anchored ? rel : basename));
    if (rule !== undefined) return !rule.negate;
  }
  return false;
}

