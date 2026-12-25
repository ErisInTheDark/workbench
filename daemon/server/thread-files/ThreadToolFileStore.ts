/*
 * Exports:
 * - ThreadDownload: one saved download, with its file name, absolute path, final url, content type and size.
 * - ThreadKeptResult: one kept tool result's name, JSON file path and size.
 * - ThreadUpload: one file a user attached to a thread, with its name, absolute path and size.
 * - THREAD_UPLOAD_MAX_BYTES: the largest file a user may attach.
 * - ThreadToolFileStoreOptions: cache directory, database, thread lifecycle and network ports.
 * - default ThreadToolFileStore: single owner of a thread's files: downloads of links servers sent or agents fetched
 *   (refusing local and private addresses, re-checked on every redirect, size-capped, findable again by link), kept tool results
 *   (one per name) and spilled tool output, the last two capped per thread together, and files users attached (received once
 *   per upload id); all are deleted when their thread settles.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  deleteRows, insertRow, selectRows,
  type WorkbenchDatabaseMutation, type WorkbenchDatabaseQuery, type WorkbenchDatabaseRow,
} from "workbench-shared/database/workbench-database-statements";
import type { SelectRow } from "workbench-shared/database/schema/schema-definition";
import { mcpDownloads } from "../lib/workbench/database/schema/mcp-server-schema";
import { fetchPublicHttps, type PublicHttpsFetchPorts } from "../lib/public-https-fetch";

export interface ThreadDownload {
  name: string;
  path: string;
  /** Where the file came from after redirects. */
  url: string;
  contentType: string;
  bytes: number;
}

/** Written beside every download so a file can be found again by its link and its relative links resolve. */
interface DownloadSource {
  requestedUrl: string;
  url: string;
  name: string;
  contentType: string;
}

export interface ThreadKeptResult {
  name: string;
  path: string;
  bytes: number;
}

export interface ThreadUpload {
  name: string;
  path: string;
  bytes: number;
}

export interface ThreadToolFileStoreOptions extends PublicHttpsFetchPorts {
  directory: string;
  database: {
    executeTransaction(statements: readonly WorkbenchDatabaseMutation[]): Promise<{ changes: number }>;
    query<Row extends WorkbenchDatabaseRow>(statement: WorkbenchDatabaseQuery<Row>): Promise<Row[]>;
  };
  threads: {
    /** Calls back with a thread's id whenever its state is published as settled. */
    onSettled(listener: (threadId: string) => void): () => void;
    /** Whether the thread is settled and so done with its files; null when it is unknown. */
    settled(threadId: string): Promise<boolean | null>;
  };
  onError(error: unknown): void;
  maxBytes?: number;
  maxKeptBytesPerThread?: number;
  maxUploadBytes?: number;
  now?: () => number;
}

type FileRow = SelectRow<typeof mcpDownloads>;
type FileKind = FileRow["kind"];

const MAX_BYTES = 50 * 1024 * 1024;
export const THREAD_UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;
const NAME_LIMIT = 120;
const KEPT_NAME = /^[A-Za-z0-9_-]{1,64}$/u;
const SPILL_FILE = "output.txt";
const SOURCE_FILE = ".source.json";
const MAX_KEPT_BYTES = 4 * 1024 * 1024;
const MAX_KEPT_BYTES_PER_THREAD = 256 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  "text/html": "html", "text/markdown": "md", "text/plain": "txt", "text/csv": "csv", "application/json": "json",
  "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "application/zip": "zip",
};

function sanitize(name: string) {
  const base = name.split(/[\\/]/u).pop() ?? "";
  // dxlint-ignore es-no-control-regex -- strips control characters from names
  return base.replace(/[<>:"|?*\u0000-\u001f]/gu, "").replace(/^\.+/u, "").trim().slice(0, NAME_LIMIT);
}

function dispositionName(header: string | null) {
  if (!header) return "";
  const encoded = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/iu.exec(header)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.trim()); } catch { /* fall through to the plain form */ }
  }
  return /filename\s*=\s*"?([^";]+)"?/iu.exec(header)?.[1]?.trim() ?? "";
}

function urlName(url: URL) {
  try { return decodeURIComponent(path.posix.basename(url.pathname)); } catch { return path.posix.basename(url.pathname); }
}

function sizeCounter(maxBytes: number, onBytes: (bytes: number) => void) {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      onBytes(bytes);
      done(bytes > maxBytes ? new Error(`The file is larger than ${maxBytes} bytes.`) : null, chunk);
    },
  });
}

export default class ThreadToolFileStore {
  /** Threads that own files; mirrors the table so settle events skip a query for the many threads without any. */
  readonly #owners = new Set<string>();
  #unsubscribe: (() => void) | null = null;
  readonly #releases = new Set<Promise<void>>();
  /** Uploads being written, so a retried delivery of the same id waits for the first instead of racing it. */
  readonly #receiving = new Map<string, { threadId: string; operation: Promise<ThreadUpload> }>();

  constructor(private readonly options: ThreadToolFileStoreOptions) {}

  /** Follows settlement, then drops files whose thread already settled or vanished and folders no row owns; failures go to `onError`. */
  start() {
    this.#track(this.#start());
  }

  /** Resolves once startup cleanup and any settle-triggered deletions have finished. */
  async idle() {
    await Promise.allSettled([...this.#releases]);
  }

  async #start() {
    const rows = await this.options.database.query(selectRows(mcpDownloads));
    for (const row of rows) this.#owners.add(row.thread_id);
    // `settled` has the final say: a published settle can belong to a thread still taking input.
    this.#unsubscribe = this.options.threads.onSettled(threadId => {
      if (this.#owners.has(threadId)) this.#track(this.#releaseSettled(threadId));
    });
    for (const threadId of new Set(rows.map(row => row.thread_id))) {
      // An unknown thread may only be unloaded yet during startup; its files wait for a settle rather than risk a live thread's.
      await this.#releaseSettled(threadId);
    }
    const owned = new Set(rows.map(row => path.basename(row.directory)));
    let entries: string[] = [];
    try {
      entries = await readdir(this.options.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await Promise.all(entries.filter(entry => !owned.has(entry))
      .map(entry => rm(path.join(this.options.directory, entry), { recursive: true, force: true })));
  }

  async dispose() {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    await this.idle();
  }

  /**
   * `suggestedName` (e.g. a document title the server reported) wins over names derived from the response. `replace` drops the
   * thread's earlier downloads of the same link once this one is saved.
   */
  async download(
    threadId: string, link: string, suggestedName: string | undefined, signal: AbortSignal, { replace = false } = {},
  ): Promise<ThreadDownload> {
    const { response, url } = await fetchPublicHttps(link, signal, this.options);
    const maxBytes = this.options.maxBytes ?? MAX_BYTES;
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`The file is larger than ${maxBytes} bytes.`);
    const contentType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
    const name = this.#name(suggestedName, response, url, contentType);
    const id = randomUUID();
    const directory = path.join(this.options.directory, id);
    const file = path.join(directory, name);
    await mkdir(directory, { recursive: true });
    let bytes = 0;
    try {
      const body = response.body ? Readable.fromWeb(response.body as WebReadableStream) : Readable.from([]);
      await pipeline(body, sizeCounter(maxBytes, count => { bytes = count; }), createWriteStream(file), { signal });
      const source: DownloadSource = { requestedUrl: link, url: url.href, name, contentType };
      await writeFile(path.join(directory, SOURCE_FILE), JSON.stringify(source));
      await this.options.database.executeTransaction([this.#row(id, threadId, directory, "download")]);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    this.#owners.add(threadId);
    if (replace) {
      await this.#remove((await this.#downloads(threadId))
        .filter(entry => entry.directory !== directory && (entry.source.requestedUrl === link || entry.source.url === link)));
    }
    return { name, path: file, url: url.href, contentType, bytes };
  }

  /** The thread's newest download of `link`, matched by the link it asked for or where it landed; null when there is none. */
  async findDownload(threadId: string, link: string): Promise<ThreadDownload | null> {
    const entry = (await this.#downloads(threadId))
      .findLast(candidate => candidate.source.requestedUrl === link || candidate.source.url === link);
    if (!entry) return null;
    const file = path.join(entry.directory, entry.source.name);
    const bytes = await stat(file).then(info => info.size, () => null);
    return bytes === null ? null : { name: entry.source.name, path: file, url: entry.source.url, contentType: entry.source.contentType, bytes };
  }

  /** Where a downloaded file came from; null for files this store did not download. */
  async sourceUrl(file: string): Promise<string | null> {
    const resolved = path.resolve(file);
    const relative = path.relative(this.options.directory, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return (await this.#readSource(path.dirname(resolved)))?.url ?? null;
  }

  /**
   * Save a file the user attached. Receiving an upload id again answers the saved file without reading `body`, so a retried
   * delivery is harmless; the same id for another thread is refused. Only unsettled threads take files.
   */
  async receive(threadId: string, uploadId: string, suggestedName: string, body: Readable, signal: AbortSignal): Promise<ThreadUpload> {
    const pending = this.#receiving.get(uploadId);
    if (pending) {
      body.resume();
      if (pending.threadId !== threadId) throw new Error("This upload belongs to another thread.");
      return await pending.operation;
    }
    const operation = this.#receive(threadId, uploadId, suggestedName, body, signal);
    this.#receiving.set(uploadId, { threadId, operation });
    try { return await operation; } finally { this.#receiving.delete(uploadId); }
  }

  async #receive(threadId: string, uploadId: string, suggestedName: string, body: Readable, signal: AbortSignal) {
    const existing = (await this.options.database.query(selectRows(mcpDownloads, { where: { id: uploadId } })))[0];
    if (existing) {
      body.resume();
      if (existing.thread_id !== threadId || existing.kind !== "upload") throw new Error("This upload belongs to another thread.");
      const saved = await this.findUpload(threadId, uploadId);
      if (!saved) throw new Error("The saved upload is missing.");
      return saved;
    }
    if ((await this.options.threads.settled(threadId)) !== false) {
      body.resume();
      throw new Error("Files can only be attached to an unsettled thread.");
    }
    const name = sanitize(suggestedName) || "attachment";
    const directory = path.join(this.options.directory, uploadId);
    const file = path.join(directory, name);
    await mkdir(directory, { recursive: true });
    let bytes = 0;
    try {
      await pipeline(body, sizeCounter(this.options.maxUploadBytes ?? THREAD_UPLOAD_MAX_BYTES, count => { bytes = count; }),
        createWriteStream(file), { signal });
      await this.options.database.executeTransaction([this.#row(uploadId, threadId, directory, "upload")]);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    this.#owners.add(threadId);
    return { name, path: file, bytes };
  }

  /** A file the thread received under this upload id; null when it has none. */
  async findUpload(threadId: string, uploadId: string): Promise<ThreadUpload | null> {
    const row = (await this.options.database.query(selectRows(mcpDownloads, {
      where: { id: uploadId, thread_id: threadId, kind: "upload" },
    })))[0];
    if (!row) return null;
    const name = (await readdir(row.directory).catch(() => []))[0];
    if (!name) return null;
    const file = path.join(row.directory, name);
    const bytes = await stat(file).then(info => info.size, () => null);
    return bytes === null ? null : { name, path: file, bytes };
  }

  /** A thread's downloads with their sources, oldest first; downloads saved before sources were recorded are skipped. */
  async #downloads(threadId: string) {
    const rows = await this.#rows(threadId, "download");
    const entries = await Promise.all(rows.map(async row => {
      const source = await this.#readSource(row.directory);
      return source ? [{ id: row.id, directory: row.directory, createdAt: row.created_at, source }] : [];
    }));
    return entries.flat().sort((left, right) => left.createdAt - right.createdAt);
  }

  async #readSource(directory: string): Promise<DownloadSource | null> {
    try {
      const value = JSON.parse(await readFile(path.join(directory, SOURCE_FILE), "utf8")) as Partial<DownloadSource>;
      return typeof value.requestedUrl === "string" && typeof value.url === "string" && typeof value.name === "string"
        && typeof value.contentType === "string" ? value as DownloadSource : null;
    } catch {
      return null;
    }
  }

  /**
   * Keep a tool result so agents can read slices of it with file tools and components can take it as a prop: text stays raw so its
   * lines survive, anything else is pretty-printed JSON. A name holds one result; keeping it again replaces the old file.
   */
  async keep(threadId: string, name: string, value: unknown): Promise<ThreadKeptResult> {
    if (!KEPT_NAME.test(name)) throw new Error("Kept result names use 1-64 letters, digits, - or _.");
    const text = typeof value === "string";
    const body = Buffer.from(text ? value : `${JSON.stringify(value, null, 2)}\n`, "utf8");
    if (body.byteLength > MAX_KEPT_BYTES) throw new Error(`The result is larger than ${MAX_KEPT_BYTES} bytes and cannot be kept.`);
    const id = randomUUID();
    const file = await this.#write(threadId, id, `${name}.${text ? "txt" : "json"}`, body, { kind: "kept", keptName: name });
    const replaced = (await this.#saved(threadId)).filter(entry => entry.id !== id && entry.name === name);
    await this.#remove(replaced);
    await this.#enforceCap(threadId, id);
    return { name, path: file, bytes: body.byteLength };
  }

  /** Save the text of an oversized tool result; it shares kept results' cap and lifetime but has no name and is no `@result:` value. */
  async spill(threadId: string, text: string): Promise<{ path: string }> {
    const body = Buffer.from(text, "utf8");
    if (body.byteLength > MAX_KEPT_BYTES) throw new Error(`The output is larger than ${MAX_KEPT_BYTES} bytes.`);
    const id = randomUUID();
    const file = await this.#write(threadId, id, SPILL_FILE, body, { kind: "spill", keptName: null });
    await this.#enforceCap(threadId, id);
    return { path: file };
  }

  /** The kept result's value, or null when the thread kept nothing under that name. */
  async readKept(threadId: string, name: string): Promise<unknown> {
    const entry = (await this.#saved(threadId)).findLast(candidate => candidate.name === name);
    if (!entry) return null;
    const body = await readFile(entry.file, "utf8");
    return entry.file.endsWith(".txt") ? body : JSON.parse(body) as unknown;
  }

  async #write(threadId: string, id: string, name: string, body: Buffer, kind: { kind: "kept" | "spill"; keptName: string | null }) {
    const directory = path.join(this.options.directory, id);
    const file = path.join(directory, name);
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(file, body);
      await this.options.database.executeTransaction([this.#row(id, threadId, directory, kind.kind, kind.keptName)]);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    this.#owners.add(threadId);
    return file;
  }

  #row(id: string, threadId: string, directory: string, kind: FileKind, keptName: string | null = null) {
    return insertRow(mcpDownloads, {
      id, thread_id: threadId, directory, created_at: (this.options.now ?? Date.now)(), kind, kept_name: keptName,
    });
  }

  async #rows(threadId: string, ...kinds: FileKind[]) {
    return (await this.options.database.query(selectRows(mcpDownloads, { where: { thread_id: threadId } })))
      .filter(row => kinds.includes(row.kind));
  }

  /** The oldest saved results go past the thread's cap, never the one just written. */
  async #enforceCap(threadId: string, newest: string) {
    const saved = await this.#saved(threadId);
    const evicted: typeof saved = [];
    let bytes = saved.reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of saved) {
      if (bytes <= (this.options.maxKeptBytesPerThread ?? MAX_KEPT_BYTES_PER_THREAD) || entry.id === newest) break;
      evicted.push(entry);
      bytes -= entry.bytes;
    }
    await this.#remove(evicted);
  }

  /** A thread's kept results and spills, oldest first; spills have no name. */
  async #saved(threadId: string) {
    const rows = await this.#rows(threadId, "kept", "spill");
    const entries = await Promise.all(rows.map(async row => {
      const name = row.kind === "kept" ? row.kept_name : null;
      const candidates = (name === null ? [SPILL_FILE] : [`${name}.txt`, `${name}.json`]).map(file => path.join(row.directory, file));
      const sizes = await Promise.all(candidates.map(async file => await stat(file).then(info => info.size, () => null)));
      const found = Math.max(0, sizes.findIndex(size => size !== null));
      return { id: row.id, name, file: candidates[found]!, directory: row.directory, bytes: sizes[found] ?? 0, createdAt: row.created_at };
    }));
    return entries.sort((left, right) => left.createdAt - right.createdAt);
  }

  async #remove(entries: readonly { id: string; directory: string }[]) {
    if (!entries.length) return;
    await Promise.all(entries.map(entry => rm(entry.directory, { recursive: true, force: true })));
    await this.options.database.executeTransaction(entries.map(entry => deleteRows(mcpDownloads, { id: entry.id })));
  }

  async #releaseSettled(threadId: string) {
    if ((await this.options.threads.settled(threadId)) === true) await this.#release(threadId);
  }

  async #release(threadId: string) {
    this.#owners.delete(threadId);
    const rows = await this.options.database.query(selectRows(mcpDownloads, { where: { thread_id: threadId } }));
    await Promise.all(rows.map(row => rm(row.directory, { recursive: true, force: true })));
    await this.options.database.executeTransaction([deleteRows(mcpDownloads, { thread_id: threadId })]);
  }

  #track(release: Promise<void>) {
    const tracked = release.catch(error => this.options.onError(error)).finally(() => this.#releases.delete(tracked));
    this.#releases.add(tracked);
  }

  #name(suggested: string | undefined, response: Response, url: URL, contentType: string) {
    const name = sanitize(suggested ?? "") || sanitize(dispositionName(response.headers.get("content-disposition")))
      || sanitize(urlName(url)) || "download";
    const extension = EXTENSIONS[contentType];
    return extension && !path.extname(name) ? `${name}.${extension}` : name;
  }
}
