import type { LogEntry, LogScope, LogSnapshot } from "../contracts/types";

export const LOG_CAPACITY = 2_000;
export const TOTAL_LOG_CAPACITY = 10_000;
export const MAX_WORKSPACE_LOG_SCOPES = 128;
export const LOG_STORE_VERSION = 2;

export type WorkspaceLogAdmission = { kind: "workspace"; workspaceId: string; token: symbol };
export type LogAdmission = { kind: "global" } | WorkspaceLogAdmission;

export function createLogStore(capacity = LOG_CAPACITY, totalCapacity = TOTAL_LOG_CAPACITY) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > LOG_CAPACITY ||
      !Number.isInteger(totalCapacity) || totalCapacity < capacity) throw new Error("Invalid log capacity");
  type Buffer = { entries: { entry: LogEntry; sequence: number }[]; evicted: number; touched: number };
  type Admission = { token: symbol; touched: number };
  const buffers = new Map<string, Buffer>();
  const admissions = new Map<string, Admission>();
  const instance = crypto.randomUUID();
  let sequence = 0;
  let totalEntries = 0;

  function key(scope: LogScope): string { return scope.kind === "global" ? "global" : `workspace:${scope.workspaceId}`; }
  function scopeFor(scope: LogScope): { scope: LogScope["kind"]; workspaceId: string | null } {
    return scope.kind === "global" ? { scope: "global", workspaceId: null } : { scope: "workspace", workspaceId: scope.workspaceId };
  }
  function leastRecent(items: ReadonlyMap<string, { touched: number }>, exclude?: string): string | undefined {
    let oldest: string | undefined;
    let touched = Infinity;
    for (const [id, item] of items) {
      if (id !== exclude && item.touched < touched) {
        oldest = id;
        touched = item.touched;
      }
    }
    return oldest;
  }
  function validAdmission(scope: LogAdmission): boolean {
    if (scope.kind === "global") return true;
    const current = admissions.get(scope.workspaceId);
    return current?.token === scope.token;
  }
  function buffer(scope: LogScope, create: boolean): Buffer | undefined {
    const scopeKey = key(scope);
    const found = buffers.get(scopeKey);
    if (found || !create) return found;
    if (scope.kind === "workspace" && buffers.size >= MAX_WORKSPACE_LOG_SCOPES + Number(buffers.has("global"))) {
      const oldest = leastRecent(buffers, "global")!;
      totalEntries -= buffers.get(oldest)!.entries.length;
      buffers.delete(oldest);
    }
    const created = { entries: [], evicted: 0, touched: ++sequence };
    buffers.set(scopeKey, created);
    return created;
  }
  function evictTotal(): void {
    while (totalEntries > totalCapacity) {
      // Only queue heads can be oldest. Compare numeric order, not public IDs.
      let oldest: Buffer | undefined;
      let minSequence = Infinity;
      for (const candidate of buffers.values()) {
        const head = candidate.entries[0];
        if (head && head.sequence < minSequence) {
          oldest = candidate;
          minSequence = head.sequence;
        }
      }
      if (!oldest) return;
      oldest.entries.shift();
      oldest.evicted++;
      totalEntries--;
    }
  }
  return {
    version: LOG_STORE_VERSION,
    admitWorkspace(workspaceId: string): WorkspaceLogAdmission {
      let current = admissions.get(workspaceId);
      if (!current) {
        if (admissions.size >= MAX_WORKSPACE_LOG_SCOPES) admissions.delete(leastRecent(admissions)!);
        current = { token: Symbol(workspaceId), touched: ++sequence };
        admissions.set(workspaceId, current);
      } else {
        current.touched = ++sequence;
      }
      return { kind: "workspace", workspaceId, token: current.token };
    },
    record(input: Omit<LogEntry, "id" | "timestamp" | "scope" | "workspaceId">, scope: LogAdmission) {
      if (!validAdmission(scope)) return false;
      const target = buffer(scope, true)!;
      const entry: LogEntry = {
        ...input,
        id: `${instance}:${++sequence}`,
        timestamp: new Date().toISOString(), ...scopeFor(scope),
      };
      if (target.entries.length === capacity) { target.entries.shift(); target.evicted++; totalEntries--; }
      target.entries.push({ entry, sequence });
      target.touched = ++sequence;
      totalEntries++;
      evictTotal();
      return true;
    },
    snapshot(scope: LogScope = { kind: "global" }): LogSnapshot {
      const target = buffer(scope, false);
      const structuredScope = scopeFor(scope);
      return {
        ...structuredScope,
        entries: (target?.entries ?? []).map(({ entry }) => ({ ...entry, details: { ...entry.details } })).reverse(),
        capacity,
        evicted: target?.evicted ?? 0,
      };
    },
    clear(scope: LogAdmission = { kind: "global" }) {
      if (!validAdmission(scope)) return false;
      const target = buffer(scope, false);
      if (!target) return true;
      totalEntries -= target.entries.length;
      target.entries.length = 0;
      target.evicted = 0;
      target.touched = ++sequence;
      return true;
    },
    deleteWorkspace(workspaceId: string) {
      const scopeKey = `workspace:${workspaceId}`;
      const target = buffers.get(scopeKey);
      if (target) {
        totalEntries -= target.entries.length;
        buffers.delete(scopeKey);
      }
      admissions.delete(workspaceId);
    },
  };
}

type LogStore = ReturnType<typeof createLogStore>;
type LogRuntime = { __rawrouteLogs?: unknown };

function isCompatibleStore(value: unknown): value is LogStore {
  return typeof value === "object" && value !== null &&
    (value as { version?: unknown }).version === LOG_STORE_VERSION &&
    ["admitWorkspace", "record", "snapshot", "clear", "deleteWorkspace"].every((method) =>
      typeof (value as Record<string, unknown>)[method] === "function",
    );
}

/** Replace pre-scope HMR state instead of retaining a store with unsafe APIs. */
export function resolveLogStore(runtime: LogRuntime): LogStore {
  if (isCompatibleStore(runtime.__rawrouteLogs)) return runtime.__rawrouteLogs;
  const store = createLogStore();
  runtime.__rawrouteLogs = store;
  return store;
}

// Keep current-instance history across Bun development module reloads only when
// it has the current scoped-store contract.
const runtime = globalThis as typeof globalThis & LogRuntime;
export const logs = resolveLogStore(runtime);
