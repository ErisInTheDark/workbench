/*
 * Exports:
 * - GitObjectReadResult: object identity and optional raw contents; null means missing.
 * - GitObjectReadMode: whole contents, or identity and size only.
 * - GitUnsupportedExpressionError: an expression outside what the store reads: full or abbreviated ids, HEAD-style
 *   pseudorefs and `refs/...`, each followed by any of `^{commit}`, `^{tree}`, `^N` and `~N`, then optionally `:path`.
 * - default GitObjectStore: one repository's loose and packed objects (alternates included), read in-process with refs
 *   resolved and peeled as `git cat-file --batch-command` would, but without spawning Git. A read scope opens it and
 *   closes it, which closes the pack files it opened; pack indexes (GitPackIndex) and delta bases are shared process-wide.
 */
import { readSync } from "node:fs";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { withBulkIo } from "../../bulk-io-lane";
import { yieldEventLoopSlice } from "../../event-loop-slice";
import ByteBoundedCache from "../../byte-bounded-cache";
import ownedBuffer from "../../owned-buffer";
import GitPackIndex from "./GitPackIndex";
import { applyGitDelta, gitDeltaTargetSize } from "./git-delta";
import readGitRef, { isGitRefName } from "./git-ref-files";
import gitRepositoryFacts, { type GitRepositoryFacts } from "./git-repository-facts";

export type GitObjectReadMode = "contents" | "info";
export type GitObjectReadResult = {
  objectId: string;
  type: string;
  size: number;
  contents: Buffer | null;
} | null;

export class GitUnsupportedExpressionError extends Error {}

type ObjectType = "blob" | "commit" | "tag" | "tree";
interface ObjectData { type: ObjectType; data: Buffer }
interface ObjectInfo { type: ObjectType; size: number }

const PACK_TYPES: Readonly<Record<number, ObjectType>> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };
const OBJECT_TYPES = new Set<string>(Object.values(PACK_TYPES));
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** Enough for any entry header: type and size varint, then an offset varint or a sha256 base id. */
const ENTRY_HEADER_BYTES = 64;
/** Compressed bytes inflated to read a loose header or a delta's size header without inflating the rest. */
const HEADER_INFLATE_BYTES = 512;
/** Git's own deepest delta chain is 4095. */
const MAX_DELTA_CHAIN = 4_096;
const MAX_PEELS = 16;
const MAX_ALTERNATE_DEPTH = 5;
const MIN_ABBREVIATION = 4;
const DELTA_BASE_BUDGET_BYTES = 64 * 1_024 * 1_024;
const MAX_DELTA_BASE_BYTES = 8 * 1_024 * 1_024;
const SYNC_INFLATE = { finishFlush: zlib.constants.Z_SYNC_FLUSH } as const;
/**
 * Pack reads and inflates of up to this many bytes (entry headers, small objects) run synchronously: microseconds on the
 * main thread, where a thread-pool round trip costs more and queues behind other work.
 */
const SYNC_BYTES = 16 * 1_024;
/** Highly compressible objects inflate to megabytes from a few compressed bytes, so sync inflates also cap their output. */
const SYNC_INFLATED_BYTES = 64 * 1_024;

const inflateAsync = promisify(zlib.inflate);

function isOutputTooLarge(error: unknown) {
  return errorCode(error) === "ERR_BUFFER_TOO_LARGE";
}

/** `size` is the inflated size when the caller knows it (pack entries); loose objects only learn it by inflating. */
async function inflate(compressed: Buffer, size?: number) {
  if (compressed.length <= SYNC_BYTES && (size === undefined || size <= SYNC_INFLATED_BYTES)) {
    try {
      return zlib.inflateSync(compressed, { maxOutputLength: SYNC_INFLATED_BYTES });
    } catch (error) {
      if (!isOutputTooLarge(error)) throw error;
    }
  }
  return await withBulkIo(async () => await inflateAsync(compressed));
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function isMissing(error: unknown) {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Rebuilt delta bases by pack file and offset; pack files never change under their content-derived names. */
const deltaBases = ByteBoundedCache.processWide<ObjectData>("gitDeltaBases", DELTA_BASE_BUDGET_BYTES);

/** `type size\0` at the start of an inflated loose object; null when it is not one. */
function looseHeader(inflated: Buffer) {
  const end = inflated.indexOf(0);
  if (end < 0) return null;
  const match = /^([a-z]+) (\d+)$/u.exec(inflated.toString("latin1", 0, end));
  if (!match || !OBJECT_TYPES.has(match[1]!)) return null;
  return { type: match[1] as ObjectType, size: Number(match[2]), bodyStart: end + 1 };
}

interface Pack { index: GitPackIndex; packFile: string }
interface Entry { type: number; size: number; dataStart: number; baseOffset?: number; baseId?: string }

export default class GitObjectStore {
  static async open(root: string) {
    return new GitObjectStore(await gitRepositoryFacts(root));
  }

  #objectDirectories: Promise<string[]> | null = null;
  #packs: Promise<Pack[]> | null = null;
  /** Counts pack re-listings, so a miss only re-lists when nobody has since it looked. */
  #listing = 0;
  #rescanning: Promise<boolean> | null = null;
  readonly #handles = new Map<string, Promise<{ handle: FileHandle; dataEnd: number }>>();
  #closed = false;

  constructor(readonly facts: GitRepositoryFacts) {}

  get #idBytes() {
    return this.facts.idLength / 2;
  }

  async read(expressions: readonly string[], mode: GitObjectReadMode = "contents"): Promise<GitObjectReadResult[]> {
    if (expressions.some(value => !value.trim() || /[\r\n]/u.test(value))) throw new Error("A valid Git object expression is required.");
    return await Promise.all(expressions.map(expression => this.#readExpression(expression, mode)));
  }

  async close() {
    this.#closed = true;
    const opened = await Promise.allSettled(this.#handles.values());
    this.#handles.clear();
    const closing = await Promise.allSettled(opened.flatMap(entry => entry.status === "fulfilled" ? [entry.value.handle.close()] : []));
    const failures = closing.flatMap(entry => entry.status === "rejected" ? [entry.reason as unknown] : []);
    if (failures.length) throw new AggregateError(failures, "Git pack files failed to close.");
  }

  /** `<name><navigation>[:<path>]`, where navigation is any run of `^{commit}`, `^{tree}`, `^N` and `~N`. */
  async #readExpression(expression: string, mode: GitObjectReadMode): Promise<GitObjectReadResult> {
    if (this.#closed) throw new Error("Git object store is closed.");
    const colon = expression.indexOf(":");
    const revision = colon < 0 ? expression : expression.slice(0, colon);
    const parsed = /^([^^~]+)((?:\^\{(?:commit|tree)\}|\^\d*|~\d*)*)$/u.exec(revision);
    if (!parsed) throw new GitUnsupportedExpressionError(`Git expression ${JSON.stringify(expression)} needs Git's revision parser.`);
    let id = await this.#resolveName(parsed[1]!);
    for (const step of parsed[2]!.matchAll(/\^\{(commit|tree)\}|\^(\d*)|~(\d*)/gu)) {
      if (!id) return null;
      if (step[1]) id = await this.#peel(id, step[1] as "commit" | "tree");
      else if (step[2] !== undefined) {
        const parent = step[2] === "" ? 1 : Number(step[2]);
        const commit = await this.#peel(id, "commit");
        id = parent === 0 || !commit ? commit : (await this.#parents(commit))[parent - 1] ?? null;
      } else {
        for (let generation = step[3] === "" ? 1 : Number(step[3]); id && generation > 0; generation -= 1) {
          const commit = await this.#peel(id, "commit");
          id = commit ? (await this.#parents(commit))[0] ?? null : null;
        }
      }
    }
    if (id && colon >= 0) id = await this.#treeEntry(id, expression.slice(colon + 1));
    return id ? await this.#object(id, mode) : null;
  }

  async #parents(commit: string) {
    const contents = (await this.#object(commit, "contents"))?.contents;
    if (!contents) return [];
    const end = contents.indexOf("\n\n");
    const header = contents.toString("latin1", 0, end < 0 ? contents.length : end);
    return [...header.matchAll(new RegExp(`^parent ([0-9a-f]{${this.facts.idLength}})$`, "gmu"))].map(match => match[1]!);
  }

  /** The id at `filePath` inside a tree-ish, walking tree entries (`mode name\0id`); the tree itself for an empty path. */
  async #treeEntry(treeish: string, filePath: string) {
    let id = await this.#peel(treeish, "tree");
    for (const name of filePath.split("/").filter(Boolean)) {
      if (!id) return null;
      const tree = await this.#object(id, "contents");
      if (tree?.type !== "tree" || !tree.contents) return null;
      const contents = tree.contents;
      let found: string | null = null;
      for (let position = 0; position < contents.length && !found;) {
        const space = contents.indexOf(0x20, position);
        const nul = contents.indexOf(0, space);
        if (space < 0 || nul < 0) throw new Error(`Git tree ${id} is malformed.`);
        if (contents.toString("utf8", space + 1, nul) === name) found = contents.toString("hex", nul + 1, nul + 1 + this.#idBytes);
        position = nul + 1 + this.#idBytes;
      }
      id = found;
    }
    return id;
  }

  async #resolveName(name: string) {
    if (/^[0-9a-f]+$/iu.test(name) && name.length >= MIN_ABBREVIATION && name.length <= this.facts.idLength) {
      const lower = name.toLowerCase();
      return lower.length === this.facts.idLength ? lower : await this.#expandAbbreviation(lower);
    }
    if (isGitRefName(name)) {
      const state = await readGitRef(this.facts, name);
      // Like cat-file, a torn ref reads as missing; callers needing the difference ask the ref reader.
      return state.kind === "value" ? state.id : null;
    }
    throw new GitUnsupportedExpressionError(`Git expression ${JSON.stringify(name)} needs Git's revision parser.`);
  }

  async #peel(id: string, target: "commit" | "tree"): Promise<string | null> {
    let current = id;
    for (let step = 0; step < MAX_PEELS; step += 1) {
      const info = await this.#object(current, "info");
      if (!info) return null;
      if (info.type === target) return current;
      if (info.type !== "tag" && !(info.type === "commit" && target === "tree")) return null;
      const contents = (await this.#object(current, "contents"))?.contents;
      if (!contents) return null;
      const field = info.type === "tag" ? "object" : "tree";
      const next = new RegExp(`^${field} ([0-9a-f]{${this.facts.idLength}})$`, "mu").exec(contents.toString("latin1", 0, Math.min(contents.length, 512)))?.[1];
      if (!next) return null;
      current = next;
    }
    return null;
  }

  async #object(id: string, mode: GitObjectReadMode): Promise<GitObjectReadResult> {
    // Small pack reads and inflates run synchronously, so a batch of thousands would otherwise hold the loop throughout.
    await yieldEventLoopSlice();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const listing = this.#listing;
      try {
        const located = await this.#locatePacked(id);
        if (located) {
          if (mode === "info") return { objectId: id, ...await this.#packedInfo(located.pack, located.offset), contents: null };
          const { type, data } = await this.#packedData(located.pack, located.offset);
          return { objectId: id, type, size: data.length, contents: data };
        }
        const loose = await this.#readLoose(id, mode);
        if (loose) return loose;
      } catch (error) {
        // A pack removed by a repack after it was listed; the re-listing finds where its objects went.
        if (!isMissing(error) || attempt) throw error;
      }
      if (attempt || !await this.#rescan(listing)) return null;
    }
    return null;
  }

  async #locatePacked(id: string): Promise<{ pack: Pack; offset: number } | null> {
    const key = Buffer.from(id, "hex");
    for (const pack of await this.#listPacks()) {
      const position = pack.index.find(key);
      if (position >= 0) return { pack, offset: pack.index.offsetAt(position) };
    }
    return null;
  }

  /**
   * Null when no object directory holds it loose. Git reads an unreadable loose object (zero-filled after a crash, say)
   * as missing; so does this.
   */
  async #readLoose(id: string, mode: GitObjectReadMode): Promise<GitObjectReadResult> {
    for (const directory of await this.#listObjectDirectories()) {
      const file = path.join(directory, id.slice(0, 2), id.slice(2));
      let compressed: Buffer;
      try {
        compressed = await withBulkIo(async () => {
          if (mode === "contents") return await fs.readFile(file);
          const handle = await fs.open(file, "r");
          try {
            const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEADER_INFLATE_BYTES), 0, HEADER_INFLATE_BYTES, 0);
            return buffer.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
        });
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      let inflated: Buffer;
      try {
        inflated = mode === "contents" ? await inflate(compressed) : zlib.inflateSync(compressed, SYNC_INFLATE);
      } catch {
        return null;
      }
      const header = looseHeader(inflated);
      if (!header) return null;
      if (mode === "info") return { objectId: id, type: header.type, size: header.size, contents: null };
      const contents = inflated.subarray(header.bodyStart);
      if (contents.length !== header.size) return null;
      return { objectId: id, type: header.type, size: header.size, contents };
    }
    return null;
  }

  async #file(pack: Pack) {
    let opened = this.#handles.get(pack.packFile);
    if (!opened) {
      if (this.#closed) throw new Error("Git object store is closed.");
      opened = (async () => {
        const handle = await fs.open(pack.packFile, "r");
        try {
          return { handle, dataEnd: (await handle.stat()).size - this.#idBytes };
        } catch (error) {
          await handle.close();
          throw error;
        }
      })();
      this.#handles.set(pack.packFile, opened);
      opened.catch(() => { if (this.#handles.get(pack.packFile) === opened) this.#handles.delete(pack.packFile); });
    }
    return await opened;
  }

  async #read(pack: Pack, start: number, end: number) {
    const { handle } = await this.#file(pack);
    const buffer = Buffer.allocUnsafe(end - start);
    await withBulkIo(async () => {
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
        if (!bytesRead) throw new Error(`Git pack ${pack.packFile} ended inside an object.`);
        filled += bytesRead;
      }
    });
    return buffer;
  }

  async #bytes(pack: Pack, start: number, end: number) {
    if (end - start > SYNC_BYTES) return await this.#read(pack, start, end);
    const { handle } = await this.#file(pack);
    const buffer = Buffer.allocUnsafe(end - start);
    const bytesRead = readSync(handle.fd, buffer, 0, buffer.length, start);
    if (bytesRead !== buffer.length) throw new Error(`Git pack ${pack.packFile} ended inside an object.`);
    return buffer;
  }

  async #entry(pack: Pack, offset: number): Promise<Entry> {
    const { dataEnd } = await this.#file(pack);
    const head = await this.#bytes(pack, offset, Math.min(offset + ENTRY_HEADER_BYTES, dataEnd));
    let position = 0;
    let byte = head[position++]!;
    const type = (byte >> 4) & 7;
    let size = byte & 15;
    let scale = 16;
    while (byte & 0x80) {
      byte = head[position++]!;
      size += (byte & 0x7f) * scale;
      scale *= 128;
    }
    if (type === OFS_DELTA) {
      byte = head[position++]!;
      let distance = byte & 0x7f;
      while (byte & 0x80) {
        byte = head[position++]!;
        distance = (distance + 1) * 128 + (byte & 0x7f);
      }
      return { type, size, dataStart: offset + position, baseOffset: offset - distance };
    }
    if (type === REF_DELTA) {
      const baseId = head.toString("hex", position, position + this.#idBytes);
      return { type, size, dataStart: offset + position + this.#idBytes, baseId };
    }
    if (!PACK_TYPES[type]) throw new Error(`Git pack ${pack.packFile} has an unknown object type ${type} at ${offset}.`);
    return { type, size, dataStart: offset + position };
  }

  async #inflateEntry(pack: Pack, offset: number, entry: Entry) {
    const { dataEnd } = await this.#file(pack);
    const data = await inflate(await this.#bytes(pack, entry.dataStart, pack.index.entryEnd(offset, dataEnd)), entry.size);
    if (data.length !== entry.size) throw new Error(`Git pack ${pack.packFile} object at ${offset} inflates to the wrong size.`);
    return data;
  }

  async #deltaBase(entry: Entry, pack: Pack): Promise<{ pack: Pack; offset: number } | ObjectData> {
    if (entry.baseOffset !== undefined) return { pack, offset: entry.baseOffset };
    const located = await this.#locatePacked(entry.baseId!);
    if (located) return located;
    const loose = await this.#readLoose(entry.baseId!, "contents");
    if (!loose?.contents) throw new Error(`Git delta base ${entry.baseId} is missing.`);
    return { type: loose.type as ObjectType, data: loose.contents };
  }

  async #packedData(startPack: Pack, startOffset: number): Promise<ObjectData> {
    const chain: Array<{ pack: Pack; offset: number; entry: Entry }> = [];
    let pack = startPack;
    let offset = startOffset;
    let base: ObjectData | undefined;
    while (!base) {
      base = deltaBases.get(`${pack.packFile}\0${offset}`);
      if (base) break;
      const entry = await this.#entry(pack, offset);
      if (entry.type !== OFS_DELTA && entry.type !== REF_DELTA) {
        base = { type: PACK_TYPES[entry.type]!, data: await this.#inflateEntry(pack, offset, entry) };
        this.#rememberBase(pack, offset, base);
        break;
      }
      chain.push({ pack, offset, entry });
      if (chain.length > MAX_DELTA_CHAIN) throw new Error(`Git pack ${pack.packFile} has a delta chain that never ends.`);
      const next = await this.#deltaBase(entry, pack);
      if ("data" in next) base = next;
      else ({ pack, offset } = next);
    }
    for (let link = chain.length - 1; link >= 0; link -= 1) {
      // Each link copies and patches the whole object; a long chain of a large file is seconds of synchronous work.
      await yieldEventLoopSlice();
      const { pack: linkPack, offset: linkOffset, entry } = chain[link]!;
      base = { type: base.type, data: applyGitDelta(base.data, await this.#inflateEntry(linkPack, linkOffset, entry)) };
      this.#rememberBase(linkPack, linkOffset, base);
    }
    return base;
  }

  #rememberBase(pack: Pack, offset: number, object: ObjectData) {
    if (object.data.length <= MAX_DELTA_BASE_BYTES) {
      deltaBases.set(`${pack.packFile}\0${offset}`, { type: object.type, data: ownedBuffer(object.data) }, object.data.length);
    }
  }

  async #packedInfo(startPack: Pack, startOffset: number): Promise<ObjectInfo> {
    const first = await this.#entry(startPack, startOffset);
    if (first.type !== OFS_DELTA && first.type !== REF_DELTA) return { type: PACK_TYPES[first.type]!, size: first.size };
    const { dataEnd } = await this.#file(startPack);
    const end = Math.min(first.dataStart + HEADER_INFLATE_BYTES, startPack.index.entryEnd(startOffset, dataEnd));
    const size = gitDeltaTargetSize(zlib.inflateSync(await this.#bytes(startPack, first.dataStart, end), SYNC_INFLATE));
    let pack = startPack;
    let entry = first;
    for (let depth = 0; depth <= MAX_DELTA_CHAIN; depth += 1) {
      const next = await this.#deltaBase(entry, pack);
      if ("data" in next) return { type: next.type, size };
      const cached = deltaBases.get(`${next.pack.packFile}\0${next.offset}`);
      if (cached) return { type: cached.type, size };
      pack = next.pack;
      entry = await this.#entry(pack, next.offset);
      if (entry.type !== OFS_DELTA && entry.type !== REF_DELTA) return { type: PACK_TYPES[entry.type]!, size };
    }
    throw new Error(`Git pack ${startPack.packFile} has a delta chain that never ends.`);
  }

  async #expandAbbreviation(prefix: string) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const listing = this.#listing;
      const found = new Set<string>();
      for (const pack of await this.#listPacks()) for (const id of pack.index.matching(prefix, 2)) found.add(id);
      for (const directory of await this.#listObjectDirectories()) {
        let names: string[];
        try {
          names = await fs.readdir(path.join(directory, prefix.slice(0, 2)));
        } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        const rest = prefix.slice(2);
        for (const name of names) if (name.length === this.facts.idLength - 2 && name.startsWith(rest)) found.add(`${prefix.slice(0, 2)}${name}`);
      }
      if (found.size > 1) throw new Error(`Git object id prefix ${prefix} is ambiguous.`);
      const [id] = found;
      if (id) return id;
      if (attempt || !await this.#rescan(listing)) return null;
    }
    return null;
  }

  #listObjectDirectories() {
    this.#objectDirectories ??= (async () => {
      const directories: string[] = [];
      const visit = async (directory: string, depth: number) => {
        const resolved = path.resolve(directory);
        if (directories.includes(resolved)) return;
        directories.push(resolved);
        if (depth >= MAX_ALTERNATE_DEPTH) return;
        let text: string;
        try {
          text = await fs.readFile(path.join(resolved, "info", "alternates"), "utf8");
        } catch (error) {
          if (isMissing(error)) return;
          throw error;
        }
        for (const line of text.split(/\r?\n/u)) {
          const entry = line.trim();
          if (entry && !entry.startsWith("#")) await visit(path.resolve(resolved, entry), depth + 1);
        }
      };
      await visit(this.facts.objectsDirectory, 0);
      return directories;
    })();
    return this.#objectDirectories;
  }

  #listPacks() {
    this.#packs ??= (async () => {
      const packs: Pack[] = [];
      for (const directory of await this.#listObjectDirectories()) {
        const packDirectory = path.join(directory, "pack");
        let names: string[];
        try {
          names = await fs.readdir(packDirectory);
        } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        const present = new Set(names);
        for (const name of names) {
          if (!name.endsWith(".idx") || !present.has(`${name.slice(0, -".idx".length)}.pack`)) continue;
          try {
            packs.push({
              index: await GitPackIndex.load(path.join(packDirectory, name), this.#idBytes),
              packFile: path.join(packDirectory, `${name.slice(0, -".idx".length)}.pack`),
            });
          } catch (error) {
            // Removed by a repack between the listing and the read.
            if (!isMissing(error)) throw error;
          }
        }
      }
      return packs;
    })();
    return this.#packs;
  }

  /**
   * Re-lists packs after a miss, as Git does; true when a retry could find more: the packs changed, or another read
   * re-listed them since `listing` was current. Concurrent misses share one re-listing.
   */
  async #rescan(listing: number) {
    if (listing !== this.#listing) return true;
    this.#rescanning ??= (async () => {
      const before = (await this.#listPacks()).map(pack => pack.packFile).join("\0");
      this.#packs = null;
      const changed = (await this.#listPacks()).map(pack => pack.packFile).join("\0") !== before;
      this.#listing += 1;
      return changed;
    })().finally(() => { this.#rescanning = null; });
    return await this.#rescanning;
  }
}
