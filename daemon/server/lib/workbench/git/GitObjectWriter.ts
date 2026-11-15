/*
 * Exports:
 * - default GitObjectWriter: write loose Git objects and commits in-process (bookkeeping commits by a fixed actor, with no
 *   identity lookup), freshening ones already present; returns null where Git itself must decide.
 * - GitCommitActorOverrides: optional author/committer fields applied over Git's default identity.
 * - formatGitRawDate: Git's raw date form with the local offset, e.g. `1759633402 +1300`.
 * - parseGitRawDate: epoch milliseconds of a Git raw date.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import GitObjectReadSession from "./GitObjectReadSession";
import { gitProcesses } from "./GitProcessHost";
import gitRepositoryFacts from "./git-repository-facts";
import { machineGitEnvironment } from "./machine-git-worktrees";

const deflate = promisify(zlib.deflate);

type ObjectType = "blob" | "commit" | "tree";
interface Actor { date: string; email: string; name: string }
interface DefaultIdentity { author: Actor; authorDateFromEnvironment: boolean; committer: Actor; committerDateFromEnvironment: boolean }

export interface GitCommitActorOverrides {
  authorDate?: string;
  authorEmail?: string;
  authorName?: string;
  committerDate?: string;
  committerEmail?: string;
  committerName?: string;
}

const RAW_DATE = /^\d+ [+-]\d{4}$/u;
const IDENT_LINE = /^(.*) <(.*)> (\d+ [+-]\d{4})$/u;

export function formatGitRawDate(date: Date) {
  const offset = -date.getTimezoneOffset();
  const magnitude = Math.abs(offset);
  const zone = `${offset < 0 ? "-" : "+"}${String(Math.floor(magnitude / 60)).padStart(2, "0")}${String(magnitude % 60).padStart(2, "0")}`;
  return `${Math.floor(date.getTime() / 1000)} ${zone}`;
}

/** Epoch milliseconds of a Git raw date, or null when it is not one. */
export function parseGitRawDate(value: string) {
  const match = /^(\d+) [+-]\d{4}$/u.exec(value.trim());
  if (!match) return null;
  const timestamp = Number(match[1]) * 1_000;
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
}

/** Git strips these from both ends of identity fields and drops `<`, `>` and newlines inside them. */
function isCrud(character: string) {
  return character <= " " || ".,:;<>\"\\'".includes(character);
}

/** Only fields Git would store unchanged are written in-process; anything Git would rewrite goes through Git. */
function storesVerbatim(value: string) {
  return value.length > 0 && !/[<>\n\0]/u.test(value) && !isCrud(value[0]!) && !isCrud(value.at(-1)!);
}

function parseIdent(value: string | undefined): Actor | null {
  const match = value ? IDENT_LINE.exec(value) : null;
  return match ? { name: match[1]!, email: match[2]!, date: match[3]! } : null;
}

/** Object files open at once, process-wide: one large tree rewrite writes thousands of objects concurrently. */
const OBJECT_WRITE_SLOTS = 32;
let objectWrites = 0;
const waitingWrites: Array<() => void> = [];

async function withWriteSlot<T>(write: () => Promise<T>): Promise<T> {
  // A finishing write hands its slot straight to the next waiter, so the count never overshoots.
  if (objectWrites >= OBJECT_WRITE_SLOTS) await new Promise<void>(resolve => waitingWrites.push(resolve));
  else objectWrites += 1;
  try {
    return await write();
  } finally {
    const next = waitingWrites.shift();
    if (next) next();
    else objectWrites -= 1;
  }
}

export default class GitObjectWriter {
  /**
   * `durable: false` skips each object's flush, for a bulk writer that packs (and so flushes) everything it wrote before
   * any ref names it.
   */
  constructor(private readonly root: string, private readonly options: { durable?: boolean } = {}) {}

  private env() {
    return { ...process.env, ...machineGitEnvironment(this.root) };
  }

  async objectIdLength() {
    return (await gitRepositoryFacts(this.root)).idLength;
  }

  async writeObject(type: ObjectType, content: Buffer) {
    const { format, objectsDirectory } = await gitRepositoryFacts(this.root);
    const framed = Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content]);
    const id = createHash(format).update(framed).digest("hex");
    const directory = path.join(objectsDirectory, id.slice(0, 2));
    const target = path.join(directory, id.slice(2));
    if (await freshen(target)) return id;
    await fs.mkdir(directory, { recursive: true });
    // Same protocol as Git: a private temporary file renamed into place, so readers never see partial objects. The flush
    // before rename keeps a crash from leaving a zero-filled object behind a ref that names it.
    const temporary = path.join(directory, `tmp_obj_${randomUUID()}`);
    await withWriteSlot(async () => {
      try {
        const file = await fs.open(temporary, "wx", 0o444);
        try {
          await file.writeFile(await deflate(framed));
          if (this.options.durable !== false) await file.sync();
        } finally {
          await file.close();
        }
        try {
          await fs.rename(temporary, target);
        } catch (error) {
          // A concurrent writer of the identical object already put it in place.
          if (!await exists(target)) throw error;
        }
      } finally {
        await fs.rm(temporary, { force: true });
      }
    });
    return id;
  }

  /**
   * Writes a commit exactly as `git commit-tree --no-gpg-sign -F -` would, or returns null when Git must decide:
   * unknown identity, non-UTF-8 commit encoding, non-raw date overrides, or actor fields Git would rewrite.
   */
  async writeCommit(tree: string, parents: string[], message: string, overrides: GitCommitActorOverrides = {}) {
    const length = await this.objectIdLength();
    const ids = [tree, ...parents];
    if (ids.some(id => id.length !== length || !/^[a-f0-9]+$/u.test(id)) || new Set(parents).size !== parents.length) return null;
    const identity = await this.defaultIdentity();
    if (!identity) return null;
    const author = this.actor(identity.author, identity.authorDateFromEnvironment, overrides.authorName, overrides.authorEmail, overrides.authorDate);
    const committer = this.actor(identity.committer, identity.committerDateFromEnvironment, overrides.committerName, overrides.committerEmail, overrides.committerDate);
    if (!author || !committer) return null;
    return await this.writeCommitBy(tree, parents, message, author, committer);
  }

  /**
   * A commit by a fixed actor, for Workbench's own bookkeeping commits whose authorship nobody reads, so it needs no
   * `git var`; null when Git must decide, as for writeCommit.
   */
  async writeBookkeepingCommit(tree: string, parents: string[], message: string, actor: { email: string; name: string }) {
    const length = await this.objectIdLength();
    if ([tree, ...parents].some(id => id.length !== length || !/^[a-f0-9]+$/u.test(id)) || new Set(parents).size !== parents.length) return null;
    const signed = { ...actor, date: formatGitRawDate(new Date()) };
    if (!storesVerbatim(signed.name) || !storesVerbatim(signed.email)) return null;
    return await this.writeCommitBy(tree, parents, message, signed, signed);
  }

  private async writeCommitBy(tree: string, parents: string[], message: string, author: Actor, committer: Actor) {
    // Git refuses commits whose tree or parents are missing or mistyped; let it report those itself.
    const objects = await GitObjectReadSession.read(this.root, [tree, ...parents], "info");
    if (objects[0]?.type !== "tree" || objects.slice(1).some(object => object?.type !== "commit")) return null;
    const header = [
      `tree ${tree}`,
      ...parents.map(parent => `parent ${parent}`),
      `author ${author.name} <${author.email}> ${author.date}`,
      `committer ${committer.name} <${committer.email}> ${committer.date}`,
    ].join("\n");
    return await this.writeObject("commit", Buffer.from(`${header}\n\n${message}`, "utf8"));
  }

  private actor(base: Actor, dateFromEnvironment: boolean, name?: string, email?: string, date?: string): Actor | null {
    const resolved = {
      date: date ?? (dateFromEnvironment ? base.date : formatGitRawDate(new Date())),
      email: email ?? base.email,
      name: name ?? base.name,
    };
    if (!RAW_DATE.test(resolved.date) || !storesVerbatim(resolved.name) || !storesVerbatim(resolved.email)) return null;
    return resolved;
  }

  /** One `git var -l` per operation: Git's own resolution of env, config and commit encoding. */
  private async defaultIdentity() {
    return await GitObjectReadSession.memo(`git-var:${this.root}`, async (): Promise<DefaultIdentity | null> => {
      let stdout: string;
      try {
        stdout = await gitProcesses.runText({ args: ["var", "-l"], cwd: this.root, env: this.env() });
      } catch (error) {
        // Expected when Git cannot determine an identity (a nonzero exit); commit-tree then reports that failure itself.
        if (error && typeof error === "object" && "code" in error && typeof error.code === "number") return null;
        throw error;
      }
      const values = new Map<string, string>();
      for (const line of stdout.split(/\r?\n/u)) {
        const separator = line.indexOf("=");
        if (separator > 0) values.set(line.slice(0, separator).toLowerCase(), line.slice(separator + 1));
      }
      const encoding = values.get("i18n.commitencoding");
      if (encoding && !/^utf-?8$/iu.test(encoding)) return null;
      const author = parseIdent(values.get("git_author_ident"));
      const committer = parseIdent(values.get("git_committer_ident"));
      if (!author || !committer) return null;
      return {
        author,
        authorDateFromEnvironment: Boolean(process.env.GIT_AUTHOR_DATE),
        committer,
        committerDateFromEnvironment: Boolean(process.env.GIT_COMMITTER_DATE),
      };
    });
  }
}

function isMissing(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

async function exists(file: string) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Like Git, rewriting an existing object marks it recent, so object maintenance cannot delete what was just named. */
async function freshen(file: string) {
  try {
    const now = new Date();
    await fs.utimes(file, now, now);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
