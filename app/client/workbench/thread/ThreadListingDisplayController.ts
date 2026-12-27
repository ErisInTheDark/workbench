/*
 * Exports:
 * - SidebarHoldReason: why the sidebar holds its placement: an active pointer, or an open thread menu.
 * - default ThreadListingDisplayController: own the displayed thread listing: the server listing, a placement hold
 *   against changes the user did not cause once its query has settled, and user intents shown at once until the server
 *   reflects or refuses them.
 */
import type { WorkbenchLogicalThreadRow, WorkbenchThreadListing } from "workbench-shared/types";
import { getWorkbenchHomeThreadKey } from "workbench-shared/workbench/thread/home-thread-display-order";
import type { WorkbenchThreadSidebarRow } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { WorkspaceThreadMember, WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { resolveSidebarIntent, type SidebarIntent, type SidebarIntentInput } from "./sidebar-intents";
import { SidebarPlacement } from "./sidebar-placement-edits";

export type SidebarHoldReason = "pointer" | "menu";

interface PendingIntent {
  intent: SidebarIntent;
  /** The request was accepted; only the server listing still has to catch up. */
  accepted: boolean;
  /** The server answered (landed or another change won) while a menu held placement; it leaves when the menu closes. */
  answered: boolean;
}

interface Held {
  placement: WorkspaceThreadPlacement;
  /** Last-known members and rows of held keys, so rows the server dropped stay until the hold ends. */
  members: Record<string, WorkspaceThreadMember>;
  rows: Map<string, WorkbenchLogicalThreadRow>;
}

const EMPTY: WorkbenchThreadListing = { members: {}, rows: [], archivedCount: 0, status: { listed: false, loading: false, error: "", settled: false } };

function rowKey(row: WorkbenchLogicalThreadRow) {
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  return getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry) as string;
}

export default class ThreadListingDisplayController {
  private server: WorkbenchThreadListing = EMPTY;
  private intents: PendingIntent[] = [];
  private held: Held | null = null;
  private readonly reasons = new Set<SidebarHoldReason>();
  private displayed: WorkbenchThreadListing = EMPTY;

  constructor(private readonly publish: (listing: WorkbenchThreadListing) => void) {}

  getDisplayed = () => this.displayed;

  /** A listing still loading its query (startup, a selection change) is not placement the user has seen; nothing holds it. */
  accept(server: WorkbenchThreadListing) {
    this.server = server;
    if (!server.status.settled) this.held = null;
    else if (this.held) this.foldDrafts();
    else if (this.reasons.size && server.placement) this.capture();
    this.reconcile();
    this.emit();
  }

  /**
   * Show `input` at once, run `request`, and keep showing it until the server listing reflects it. A rejection or
   * failure drops it, so the row returns to the server's placement; the caller reports the failure.
   */
  async run<Value>(input: SidebarIntentInput, request: () => Promise<Value>, isAccepted: (value: Value) => boolean = value => value !== false) {
    const pending = this.register(input, false);
    if (!pending) return await request();
    try {
      const value = await request();
      if (isAccepted(value)) pending.accepted = true;
      else this.remove(pending);
      this.reconcile();
      this.emit();
      return value;
    } catch (error) {
      this.remove(pending);
      this.emit();
      throw error;
    }
  }

  /** A user-caused change with no request of its own to await, such as a larger settled page. */
  expect(input: SidebarIntentInput) {
    if (!this.register(input, true)) return;
    this.reconcile();
    this.emit();
  }

  setHold(reason: SidebarHoldReason, active: boolean) {
    if (this.reasons.has(reason) === active) return;
    if (active) this.reasons.add(reason);
    else this.reasons.delete(reason);
    if (active && !this.held && this.server.placement && this.server.status.settled) this.capture();
    // A menu opening over a pointer hold freezes what shows now, the user's own pending moves included.
    else if (active && this.held && this.displayed.placement) this.held.placement = this.displayed.placement;
    if (!this.reasons.size) this.held = null;
    this.reconcile();
    this.emit();
  }

  dispose() {
    this.intents = [];
    this.held = null;
    this.reasons.clear();
  }

  private register(input: SidebarIntentInput, accepted: boolean) {
    const intent = resolveSidebarIntent(input, this.server);
    if (!intent) return null;
    const pending: PendingIntent = { intent, accepted, answered: false };
    this.intents.push(pending);
    this.emit();
    return pending;
  }

  private remove(pending: PendingIntent) {
    this.intents = this.intents.filter(candidate => candidate !== pending);
  }

  /** Holds what is shown, user intents included, so opening a menu over a moved row leaves it where it is. */
  private capture() {
    const placement = this.displayed.placement ?? this.server.placement!;
    const keys = new Set(SidebarPlacement.keys(placement));
    this.held = {
      placement,
      members: Object.fromEntries(Object.entries(this.server.members).filter(([, member]) => member.homeKey && keys.has(member.homeKey))),
      rows: new Map(this.server.rows.map(row => [rowKey(row), row] as const).filter(([key]) => keys.has(key))),
    };
  }

  private retain() {
    const held = this.held!;
    const keys = new Set(SidebarPlacement.keys(held.placement));
    for (const [id, member] of Object.entries(this.server.members)) {
      if (member.homeKey && keys.has(member.homeKey)) held.members[id] = member;
    }
    for (const row of this.server.rows) {
      const key = rowKey(row);
      if (keys.has(key)) held.rows.set(key, row);
    }
  }

  /** Presentation drafts change only through the user's own composers and menus, so a hold never keeps them back. */
  private foldDrafts() {
    const held = this.held!;
    const server = this.server.placement;
    if (!server) return this.retain();
    const drafts = new Set([...Object.values(held.members), ...Object.values(this.server.members)]
      .flatMap(member => member.ref.kind === "draft" && member.homeKey ? [member.homeKey] : []));
    const shown = new Set(SidebarPlacement.keys(held.placement).filter(key => drafts.has(key)));
    const listed = new Set(SidebarPlacement.keys(server).filter(key => drafts.has(key)));
    const changed = [...drafts].filter(key => shown.has(key) !== listed.has(key));
    if (changed.length) held.placement = SidebarPlacement.adopt(held.placement, server, changed);
    this.retain();
  }

  /** Answered intents leave, and a held placement takes their keys and sections from the server. */
  private reconcile() {
    const menuOpen = this.reasons.has("menu");
    for (const pending of [...this.intents]) {
      const { intent } = pending;
      pending.answered ||= intent.landed(this.server) || (pending.accepted && intent.diverged(this.server));
      if (!pending.answered || menuOpen) continue;
      this.remove(pending);
      if (this.held && this.server.placement) this.fold(intent);
    }
  }

  private fold(intent: SidebarIntent) {
    const held = this.held!;
    const server = this.server.placement!;
    let placement = SidebarPlacement.adopt(held.placement, server, intent.keys(this.server));
    for (const section of intent.sections ?? []) {
      placement = section === "working" ? { ...placement, working: server.working ?? [] } : { ...placement, [section]: server[section] };
      if (section === "settled") placement = { ...placement, settledCount: server.settledCount };
    }
    held.placement = placement;
    this.retain();
  }

  private compose(): WorkbenchThreadListing {
    if (!this.held && !this.intents.length) return this.server;
    let listing = this.server;
    if (this.held) {
      const serverKeys = new Set(this.server.rows.map(rowKey));
      const placed = new Set(SidebarPlacement.keys(this.held.placement));
      const retainedMembers = Object.fromEntries(Object.entries(this.held.members)
        .filter(([id, member]) => !this.server.members[id] && member.homeKey && placed.has(member.homeKey)));
      const retainedRows = [...this.held.rows].flatMap(([key, row]) => !serverKeys.has(key) && placed.has(key) ? [row] : []);
      listing = {
        ...listing,
        placement: this.held.placement,
        members: { ...retainedMembers, ...this.server.members },
        rows: [...this.server.rows, ...retainedRows],
      };
    }
    let rows = listing.rows;
    for (const { intent } of this.intents) {
      if (!intent.row) continue;
      const patch = intent.row;
      rows = rows.map(row => {
        const entry = patch(rowKey(row), row.entry);
        return entry === row.entry ? row : { ...row, entry } as WorkbenchLogicalThreadRow;
      });
    }
    let placement = listing.placement;
    if (placement && !this.reasons.has("menu")) {
      const byKey = new Map<string, WorkbenchThreadSidebarRow>(rows.map(row => [rowKey(row), row.entry]));
      for (const { intent } of this.intents) {
        if (intent.placement) placement = intent.placement(placement, byKey);
      }
    }
    return { ...listing, rows, ...(placement ? { placement } : {}) };
  }

  private emit() {
    this.displayed = this.compose();
    this.publish(this.displayed);
  }
}
