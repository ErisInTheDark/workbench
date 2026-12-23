/*
 * Exports:
 * - HeapSnapshotGraph: a V8 heap snapshot's meta, node and edge tables, and strings.
 * - HeapSnapshotReader: build a graph from `.heapsnapshot` text fed in chunks of any size.
 * - HeapSnapshotSummary: heap totals by node type, top constructors with shallow and retained bytes, and their retainer paths.
 * - summarizeHeapSnapshot: compute a graph's summary, retained sizes from its dominator tree.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";

const TOP_CONSTRUCTORS = 15;
const RETAINER_PATHS = 5;
const MAX_PATH_HOPS = 24;
const INITIAL_TABLE_LENGTH = 1 << 16;

const TypeListSchema = z.array(z.union([z.array(z.string()), z.string()]));
const HeapSnapshotHeaderSchema = z.object({
  snapshot: z.object({
    edge_count: z.number().optional(),
    meta: z.object({
      edge_fields: z.array(z.string()),
      edge_types: TypeListSchema,
      node_fields: z.array(z.string()),
      node_types: TypeListSchema,
    }),
    node_count: z.number().optional(),
  }),
});

type HeapSnapshotMeta = z.infer<typeof HeapSnapshotHeaderSchema>["snapshot"]["meta"];

export interface HeapSnapshotGraph {
  edges: Uint32Array;
  meta: HeapSnapshotMeta;
  nodes: Uint32Array;
  strings: string[];
}

/** Append-only integer table that doubles as it fills; snapshot tables run to tens of millions of entries. */
class IntegerTable {
  private values: Uint32Array;
  length = 0;

  constructor(expectedLength: number) {
    this.values = new Uint32Array(Math.max(INITIAL_TABLE_LENGTH, expectedLength));
  }

  push(value: number) {
    if (value > 0xFFFF_FFFF) throw new Error(`Heap snapshot value ${value} does not fit a 32-bit table.`);
    if (this.length === this.values.length) {
      const grown = new Uint32Array(this.values.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    this.values[this.length] = value;
    this.length += 1;
  }

  done() {
    return this.values.subarray(0, this.length);
  }
}

type ReaderPhase = "header" | "nodes" | "seekEdges" | "edges" | "seekStrings" | "strings" | "done";

const NODES_KEY = /"nodes"\s*:\s*\[/u;
const EDGES_KEY = /"edges"\s*:\s*\[/u;
const STRINGS_KEY = /"strings"\s*:\s*\[/u;
const SEEK_TAIL = 32;

/**
 * Streams instead of `JSON.parse`: a large heap's snapshot is longer than one JavaScript string may be. Only the small
 * header goes through JSON; the integer tables and string list are scanned as they arrive.
 */
export class HeapSnapshotReader {
  private buffer = "";
  private meta: HeapSnapshotMeta | null = null;
  private nodes: IntegerTable | null = null;
  private edges: IntegerTable | null = null;
  private table: IntegerTable | null = null;
  private number = 0;
  private hasDigit = false;
  private readonly strings: string[] = [];
  private inString = false;
  private escaped = false;
  private raw = "";
  private phase: ReaderPhase = "header";

  write(chunk: string) {
    let text = chunk;
    while (text.length && this.phase !== "done") {
      text = this.consume(text);
    }
  }

  finish(): HeapSnapshotGraph {
    if (this.phase !== "done" || !this.meta || !this.nodes || !this.edges) {
      throw new Error(`Heap snapshot ended early, while reading ${this.phase}.`);
    }
    return { edges: this.edges.done(), meta: this.meta, nodes: this.nodes.done(), strings: this.strings };
  }

  /** Consumes text for the current phase and returns whatever belongs to later phases. */
  private consume(text: string): string {
    switch (this.phase) {
      case "header": return this.readHeader(text);
      case "seekEdges": return this.seek(text, EDGES_KEY, "edges");
      case "seekStrings": return this.seek(text, STRINGS_KEY, "strings");
      case "nodes":
      case "edges": return this.readIntegers(text);
      case "strings": return this.readStrings(text);
      case "done": return "";
    }
  }

  private readHeader(text: string) {
    this.buffer += text;
    const match = NODES_KEY.exec(this.buffer);
    if (!match) return "";
    const header = this.buffer.slice(0, match.index).trimEnd().replace(/,$/u, "");
    const rest = this.buffer.slice(match.index + match[0].length);
    this.buffer = "";
    const conformed = conformToZodSchema(HeapSnapshotHeaderSchema, JSON.parse(`${header}}`) as unknown);
    if (!conformed.success) throw new Error("Heap snapshot header has no usable meta.");
    const { snapshot } = conformed.data;
    this.meta = snapshot.meta;
    this.nodes = new IntegerTable((snapshot.node_count ?? 0) * snapshot.meta.node_fields.length);
    this.edges = new IntegerTable((snapshot.edge_count ?? 0) * snapshot.meta.edge_fields.length);
    this.table = this.nodes;
    this.phase = "nodes";
    return rest;
  }

  private seek(text: string, key: RegExp, next: "edges" | "strings") {
    this.buffer += text;
    const match = key.exec(this.buffer);
    if (!match) {
      this.buffer = this.buffer.slice(-SEEK_TAIL);
      return "";
    }
    const rest = this.buffer.slice(match.index + match[0].length);
    this.buffer = "";
    this.table = next === "edges" ? this.edges : null;
    this.phase = next;
    return rest;
  }

  private readIntegers(text: string) {
    const table = this.table!;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 48 && code <= 57) {
        this.number = this.number * 10 + (code - 48);
        this.hasDigit = true;
        continue;
      }
      if (this.hasDigit) {
        table.push(this.number);
        this.number = 0;
        this.hasDigit = false;
      }
      if (code === 93) {
        this.phase = this.phase === "nodes" ? "seekEdges" : "seekStrings";
        return text.slice(index + 1);
      }
    }
    return "";
  }

  private readStrings(text: string) {
    let index = 0;
    while (index < text.length) {
      if (!this.inString) {
        const character = text[index];
        index += 1;
        if (character === "\"") {
          this.inString = true;
          this.raw = "";
        } else if (character === "]") {
          this.phase = "done";
          return "";
        }
        continue;
      }
      if (this.escaped) {
        this.raw += text[index];
        this.escaped = false;
        index += 1;
        continue;
      }
      const quote = text.indexOf("\"", index);
      const backslash = text.indexOf("\\", index);
      const stop = quote < 0 ? backslash : backslash < 0 ? quote : Math.min(quote, backslash);
      if (stop < 0) {
        this.raw += text.slice(index);
        return "";
      }
      this.raw += text.slice(index, stop);
      index = stop + 1;
      if (text[stop] === "\\") {
        this.raw += "\\";
        this.escaped = true;
        continue;
      }
      this.strings.push(JSON.parse(`"${this.raw}"`) as string);
      this.inString = false;
    }
    return "";
  }
}

export interface HeapSnapshotConstructor {
  count: number;
  name: string;
  /** Bytes freed if every instance went away, nested instances counted once. */
  retainedBytes: number;
  shallowBytes: number;
}

export interface HeapSnapshotSummary {
  constructors: HeapSnapshotConstructor[];
  nodeCount: number;
  /** Shortest strong path from the GC roots to each top constructor's largest instance. */
  retainers: Array<{ name: string; path: string }>;
  totalBytes: number;
  types: Array<{ bytes: number; count: number; type: string }>;
  unreachableCount: number;
}

function requireField(fields: readonly string[], name: string, table: string) {
  const index = fields.indexOf(name);
  if (index < 0) throw new Error(`Heap snapshot ${table} fields lack ${name}.`);
  return index;
}

function typeNames(types: HeapSnapshotMeta["node_types"]) {
  const first = types[0];
  return Array.isArray(first) ? first : [];
}

/** The graph's tables as named columns; node and edge ids are row indexes. */
function readLayout(graph: HeapSnapshotGraph) {
  const { meta, nodes, edges } = graph;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const layout = {
    edgeName: requireField(meta.edge_fields, "name_or_index", "edge"),
    edgeTo: requireField(meta.edge_fields, "to_node", "edge"),
    edgeType: requireField(meta.edge_fields, "type", "edge"),
    edgeTypes: typeNames(meta.edge_types),
    edgeWidth,
    nodeCount: Math.floor(nodes.length / nodeWidth),
    nodeEdgeCount: requireField(meta.node_fields, "edge_count", "node"),
    nodeName: requireField(meta.node_fields, "name", "node"),
    nodeSelfSize: requireField(meta.node_fields, "self_size", "node"),
    nodeType: requireField(meta.node_fields, "type", "node"),
    nodeTypes: typeNames(meta.node_types),
    nodeWidth,
  };
  if (!layout.nodeCount) throw new Error("Heap snapshot has no nodes.");
  const firstEdge = new Uint32Array(layout.nodeCount + 1);
  for (let node = 0; node < layout.nodeCount; node += 1) {
    firstEdge[node + 1] = firstEdge[node]! + nodes[node * nodeWidth + layout.nodeEdgeCount]!;
  }
  if (firstEdge[layout.nodeCount]! * edgeWidth > edges.length) throw new Error("Heap snapshot edge table is shorter than its nodes claim.");
  return { ...layout, firstEdge, weakEdgeType: layout.edgeTypes.indexOf("weak") };
}

type Layout = ReturnType<typeof readLayout>;

/** Weak edges never keep an object alive, so neither retained sizes nor retainer paths follow them. */
function strongEdgeTarget(graph: HeapSnapshotGraph, layout: Layout, edge: number) {
  const offset = edge * layout.edgeWidth;
  if (graph.edges[offset + layout.edgeType] === layout.weakEdgeType) return -1;
  const target = Math.floor(graph.edges[offset + layout.edgeTo]! / layout.nodeWidth);
  return target < layout.nodeCount ? target : -1;
}

function strongEdgeTargets(graph: HeapSnapshotGraph, layout: Layout, node: number, visit: (target: number, edge: number) => void) {
  for (let edge = layout.firstEdge[node]!; edge < layout.firstEdge[node + 1]!; edge += 1) {
    const target = strongEdgeTarget(graph, layout, edge);
    if (target >= 0) visit(target, edge);
  }
}

/** Depth-first post order from the root over strong edges; unreachable nodes get no position. */
function postOrder(graph: HeapSnapshotGraph, layout: Layout) {
  const position = new Int32Array(layout.nodeCount).fill(-1);
  const order: number[] = [];
  const visited = new Uint8Array(layout.nodeCount);
  const stack: number[] = [0];
  const cursor = new Uint32Array(layout.nodeCount);
  visited[0] = 1;
  cursor[0] = layout.firstEdge[0]!;
  while (stack.length) {
    const node = stack.at(-1)!;
    let descended = false;
    while (cursor[node]! < layout.firstEdge[node + 1]!) {
      const target = strongEdgeTarget(graph, layout, cursor[node]!);
      cursor[node]! += 1;
      if (target < 0 || visited[target]) continue;
      visited[target] = 1;
      cursor[target] = layout.firstEdge[target]!;
      stack.push(target);
      descended = true;
      break;
    }
    if (descended) continue;
    stack.pop();
    position[node] = order.length;
    order.push(node);
  }
  return { order, position };
}

/** Cooper, Harvey and Kennedy's iterative dominators, over post-order positions so the root is last. */
function immediateDominators(graph: HeapSnapshotGraph, layout: Layout, order: readonly number[], position: Int32Array) {
  const reachable = order.length;
  const predecessorStart = new Uint32Array(reachable + 1);
  for (const node of order) {
    strongEdgeTargets(graph, layout, node, (target) => {
      if (position[target]! >= 0) predecessorStart[position[target]! + 1]! += 1;
    });
  }
  for (let index = 0; index < reachable; index += 1) predecessorStart[index + 1]! += predecessorStart[index]!;
  const predecessors = new Uint32Array(predecessorStart[reachable]!);
  const fill = predecessorStart.slice(0, reachable);
  for (const node of order) {
    strongEdgeTargets(graph, layout, node, (target) => {
      const at = position[target]!;
      if (at >= 0) predecessors[fill[at]!++] = position[node]!;
    });
  }
  const root = reachable - 1;
  const dominator = new Int32Array(reachable).fill(-1);
  dominator[root] = root;
  const intersect = (left: number, right: number) => {
    let first = left;
    let second = right;
    while (first !== second) {
      while (first < second) first = dominator[first]!;
      while (second < first) second = dominator[second]!;
    }
    return first;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (let at = root - 1; at >= 0; at -= 1) {
      let candidate = -1;
      for (let index = predecessorStart[at]!; index < predecessorStart[at + 1]!; index += 1) {
        const predecessor = predecessors[index]!;
        if (dominator[predecessor] === -1) continue;
        candidate = candidate === -1 ? predecessor : intersect(predecessor, candidate);
      }
      if (candidate !== -1 && dominator[at] !== candidate) {
        dominator[at] = candidate;
        changed = true;
      }
    }
  }
  return dominator;
}

const SYNTHETIC_CLASS = "(synthetic)";

/** DOM wrapper names embed their markup, class lists and line breaks included; whitespace never tells classes apart. */
function nodeClass(graph: HeapSnapshotGraph, layout: Layout, node: number) {
  const type = layout.nodeTypes[graph.nodes[node * layout.nodeWidth + layout.nodeType]!] ?? "unknown";
  return type === "object" || type === "native"
    ? (graph.strings[graph.nodes[node * layout.nodeWidth + layout.nodeName]!] ?? "(unknown)").replace(/\s+/gu, " ").trim()
    : `(${type})`;
}

function edgeLabel(graph: HeapSnapshotGraph, layout: Layout, edge: number) {
  const offset = edge * layout.edgeWidth;
  const type = layout.edgeTypes[graph.edges[offset + layout.edgeType]!];
  const name = graph.edges[offset + layout.edgeName]!;
  return type === "element" || type === "hidden" ? `[${name}]` : `.${graph.strings[name] ?? name}`;
}

/** Breadth-first from the root, so each recorded parent lies on a shortest strong path. */
function shortestPathParents(graph: HeapSnapshotGraph, layout: Layout) {
  const parentEdge = new Int32Array(layout.nodeCount).fill(-1);
  const parent = new Int32Array(layout.nodeCount).fill(-1);
  const queue = new Uint32Array(layout.nodeCount);
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  parent[0] = 0;
  while (head < tail) {
    const node = queue[head++]!;
    strongEdgeTargets(graph, layout, node, (target, edge) => {
      if (parent[target] !== -1) return;
      parent[target] = node;
      parentEdge[target] = edge;
      queue[tail++] = target;
    });
  }
  return { parent, parentEdge };
}

function retainerPath(graph: HeapSnapshotGraph, layout: Layout, parents: ReturnType<typeof shortestPathParents>, node: number) {
  const hops: number[] = [];
  for (let cursor = node; cursor !== 0 && parents.parent[cursor] !== -1; cursor = parents.parent[cursor]!) hops.push(cursor);
  hops.reverse();
  // GC root buckets are synthetic groupings, not objects anyone wrote; the path starts at the first real holder.
  const first = Math.max(0, hops.findIndex((hop) => nodeClass(graph, layout, hop) !== SYNTHETIC_CLASS));
  const start = hops[first];
  if (start === undefined) return "(root)";
  const labels = hops.slice(first + 1).map((hop) => edgeLabel(graph, layout, parents.parentEdge[hop]!));
  const shown = labels.length > MAX_PATH_HOPS
    ? [...labels.slice(0, MAX_PATH_HOPS / 2), "...", ...labels.slice(-MAX_PATH_HOPS / 2)]
    : labels;
  return `${nodeClass(graph, layout, start)}${shown.join("")}`;
}

export function summarizeHeapSnapshot(graph: HeapSnapshotGraph): HeapSnapshotSummary {
  const layout = readLayout(graph);
  const selfSize = (node: number) => graph.nodes[node * layout.nodeWidth + layout.nodeSelfSize]!;
  const { order, position } = postOrder(graph, layout);
  const dominator = immediateDominators(graph, layout, order, position);

  const retained = new Float64Array(order.length);
  for (let at = 0; at < order.length; at += 1) retained[at] = selfSize(order[at]!);
  for (let at = 0; at < order.length - 1; at += 1) {
    if (dominator[at]! >= 0) retained[dominator[at]!]! += retained[at]!;
  }

  const classIds = new Map<string, number>();
  const nodeClassId = new Int32Array(layout.nodeCount);
  const types = new Map<string, { bytes: number; count: number }>();
  let totalBytes = 0;
  for (let node = 0; node < layout.nodeCount; node += 1) {
    const name = nodeClass(graph, layout, node);
    let id = classIds.get(name);
    if (id === undefined) {
      id = classIds.size;
      classIds.set(name, id);
    }
    nodeClassId[node] = id;
    const type = layout.nodeTypes[graph.nodes[node * layout.nodeWidth + layout.nodeType]!] ?? "unknown";
    const entry = types.get(type) ?? { bytes: 0, count: 0 };
    entry.bytes += selfSize(node);
    entry.count += 1;
    types.set(type, entry);
    totalBytes += selfSize(node);
  }

  const names = [...classIds.keys()];
  const count = new Float64Array(names.length);
  const shallow = new Float64Array(names.length);
  const classRetained = new Float64Array(names.length);
  const largest = new Int32Array(names.length).fill(-1);
  for (let node = 0; node < layout.nodeCount; node += 1) {
    count[nodeClassId[node]!]! += 1;
    shallow[nodeClassId[node]!]! += selfSize(node);
  }
  // A class's retained bytes count only its outermost instances in the dominator tree, so nesting is not double counted.
  const children = dominatorChildren(dominator);
  const open = new Int32Array(names.length);
  const stack: Array<{ at: number; exit: boolean }> = [{ at: order.length - 1, exit: false }];
  while (stack.length) {
    const { at, exit } = stack.pop()!;
    const id = nodeClassId[order[at]!]!;
    if (exit) {
      open[id]! -= 1;
      continue;
    }
    if (open[id] === 0) classRetained[id]! += retained[at]!;
    if (largest[id] === -1 || retained[at]! > retained[position[largest[id]!]!]!) largest[id] = order[at]!;
    open[id]! += 1;
    stack.push({ at, exit: true });
    for (let index = children.start[at]!; index < children.start[at + 1]!; index += 1) stack.push({ at: children.list[index]!, exit: false });
  }

  const constructors = names
    .map((name, id) => ({ count: count[id]!, id, name, retainedBytes: classRetained[id]!, shallowBytes: shallow[id]! }))
    .filter(({ name }) => name !== SYNTHETIC_CLASS)
    .sort((left, right) => right.retainedBytes - left.retainedBytes)
    .slice(0, TOP_CONSTRUCTORS);
  const parents = shortestPathParents(graph, layout);
  return {
    constructors: constructors.map(({ id: _id, ...entry }) => entry),
    nodeCount: layout.nodeCount,
    retainers: constructors.slice(0, RETAINER_PATHS)
      .filter(({ id }) => largest[id] !== -1)
      .map(({ id, name }) => ({ name, path: retainerPath(graph, layout, parents, largest[id]!) })),
    totalBytes,
    types: [...types].map(([type, entry]) => ({ type, ...entry })).sort((left, right) => right.bytes - left.bytes),
    unreachableCount: layout.nodeCount - order.length,
  };
}

/** Each post-order position's dominator-tree children, as one flat list with per-position offsets. */
function dominatorChildren(dominator: Int32Array) {
  const root = dominator.length - 1;
  const start = new Uint32Array(dominator.length + 1);
  for (let at = 0; at < root; at += 1) if (dominator[at]! >= 0) start[dominator[at]! + 1]! += 1;
  for (let at = 0; at < dominator.length; at += 1) start[at + 1]! += start[at]!;
  const list = new Uint32Array(start[dominator.length]!);
  const fill = start.slice(0, dominator.length);
  for (let at = 0; at < root; at += 1) if (dominator[at]! >= 0) list[fill[dominator[at]!]!++] = at;
  return { list, start };
}
