import type { LocalFile, LocalStore, SyncResult } from "./sync/types";

/** How long sync's own vault events may lag behind the filesystem call that caused them. */
export const SYNC_EVENT_GRACE_MS = 30_000;

/** Max consecutive follow-ups for local_changed_during_sync without a new user change. */
export const MAX_LOCAL_CHANGED_FOLLOW_UPS = 2;

export interface FileStatLike {
  size?: number;
  mtime?: number;
}

export interface SyncOnSaveDeps {
  getDelayMs: () => number;
  isSyncing: () => boolean;
  isSkippedPath: (path: string, size: number) => boolean;
  /** Returns false when a path is known to be absent (expires overwrite-delete suppression). */
  pathExists: (path: string) => boolean;
  triggerSync: () => void;
  setTimer: (fn: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
  now?: () => number;
}

type DeferredEvent =
  { kind: "write"; size?: number; mtime?: number } | { kind: "delete" };

/**
 * Coordinates sync-on-save debouncing, suppression of sync's own vault events,
 * and bounded delayed follow-ups for local_changed_during_sync skips.
 */
export class SyncOnSave {
  private timerID?: number;
  private pending = false;
  private stopped = false;
  private followUpCount = 0;
  /** Start time of the last successful non-pull sync (to ignore older delayed modify events). */
  private lastOkSyncStartedMs?: number;
  private writesInFlight = new Map<string, number>();
  private deletesInFlight = new Map<string, number>();
  private written = new Map<
    string,
    { size: number; mtimeMs: number; expiresAtMs: number }
  >();
  private deleted = new Map<
    string,
    { overwrite: boolean; expiresAtMs: number }
  >();
  private deferred = new Map<string, DeferredEvent[]>();

  constructor(private readonly deps: SyncOnSaveDeps) {}

  get isEnabled(): boolean {
    return !this.stopped && this.deps.getDelayMs() > 0;
  }

  private now(): number {
    return this.deps.now !== undefined ? this.deps.now() : Date.now();
  }

  private clearTimer() {
    if (this.timerID !== undefined) {
      this.deps.clearTimer(this.timerID);
      this.timerID = undefined;
    }
  }

  private bumpInFlight(map: Map<string, number>, key: string, delta: number) {
    const next = (map.get(key) ?? 0) + delta;
    if (next <= 0) {
      map.delete(key);
    } else {
      map.set(key, next);
    }
  }

  private pruneTouched(now: number) {
    for (const [k, v] of this.written) {
      if (v.expiresAtMs <= now) {
        this.written.delete(k);
      }
    }
    for (const [k, v] of this.deleted) {
      if (v.expiresAtMs <= now) {
        this.deleted.delete(k);
      }
    }
  }

  private matchesSyncWrite(key: string, stat?: FileStatLike): boolean {
    const rec = this.written.get(key);
    if (rec === undefined) {
      return false;
    }
    if (rec.expiresAtMs <= this.now()) {
      this.written.delete(key);
      return false;
    }
    return (
      stat !== undefined && stat.size === rec.size && stat.mtime === rec.mtimeMs
    );
  }

  private matchesSyncDelete(key: string): boolean {
    const rec = this.deleted.get(key);
    if (rec === undefined) {
      return false;
    }
    if (rec.expiresAtMs <= this.now()) {
      this.deleted.delete(key);
      return false;
    }
    if (rec.overwrite && !this.deps.pathExists(key)) {
      this.deleted.delete(key);
      return false;
    }
    return true;
  }

  private flushDeferred(
    key: string,
    isUserChange: (ev: DeferredEvent) => boolean
  ) {
    if (this.writesInFlight.has(key) || this.deletesInFlight.has(key)) {
      return;
    }
    const events = this.deferred.get(key);
    if (events === undefined) {
      return;
    }
    this.deferred.delete(key);
    if (events.some(isUserChange)) {
      this.followUpCount = 0;
      this.schedule();
    }
  }

  private scheduleTimer() {
    const delay = this.deps.getDelayMs();
    if (this.stopped || delay <= 0) {
      return;
    }
    this.clearTimer();
    this.timerID = this.deps.setTimer(() => {
      this.timerID = undefined;
      if (!this.isEnabled) {
        return;
      }
      if (this.deps.isSyncing()) {
        this.pending = true;
        return;
      }
      this.pending = false;
      this.deps.triggerSync();
    }, delay);
  }

  private schedule() {
    if (!this.isEnabled) {
      return;
    }
    if (this.deps.isSyncing()) {
      this.pending = true;
      return;
    }
    this.scheduleTimer();
  }

  private wrapCall<F extends (...args: any[]) => Promise<any>>(
    map: Map<string, number>,
    key: string,
    fn: F,
    target: LocalStore,
    args: Parameters<F>,
    onFinish: (ok: boolean, value: Awaited<ReturnType<F>> | undefined) => void
  ): ReturnType<F> {
    this.bumpInFlight(map, key, 1);
    let finished = false;
    const finish = (ok: boolean, value: Awaited<ReturnType<F>> | undefined) => {
      if (finished) {
        return;
      }
      finished = true;
      this.bumpInFlight(map, key, -1);
      try {
        onFinish(ok, value);
      } catch {
        // Bookkeeping must never alter what write or trash returns or throws.
      }
    };
    let result: Promise<any>;
    try {
      result = Reflect.apply(fn, target, args);
    } catch (e) {
      finish(false, undefined);
      throw e;
    }
    return result.then(
      (value) => {
        finish(true, value);
        return value;
      },
      (e) => {
        finish(false, undefined);
        throw e;
      }
    ) as ReturnType<F>;
  }

  /**
   * Returns `local` unchanged when sync on save is off. When on, wraps only
   * `write` and `trash` via a Proxy so `this`, all members, return values,
   * and thrown errors are preserved verbatim.
   */
  wrapLocalStore(local: LocalStore): LocalStore {
    if (!this.isEnabled) {
      return local;
    }
    return new Proxy(local, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") {
          return value;
        }
        if (prop === "write") {
          return (...args: Parameters<LocalStore["write"]>) => {
            const [key, , opts] = args;
            const isOverwrite =
              opts?.expect !== null && opts?.expect !== undefined;
            return this.wrapCall(
              this.writesInFlight,
              key,
              value as LocalStore["write"],
              target,
              args,
              (ok, after: LocalFile | undefined) => {
                if (
                  ok &&
                  after !== undefined &&
                  after !== null &&
                  typeof after.size === "number" &&
                  typeof after.mtimeMs === "number"
                ) {
                  const now = this.now();
                  this.pruneTouched(now);
                  const expiresAtMs = now + SYNC_EVENT_GRACE_MS;
                  this.written.set(key, {
                    size: after.size,
                    mtimeMs: after.mtimeMs,
                    expiresAtMs,
                  });
                  if (isOverwrite) {
                    this.deleted.set(key, { overwrite: true, expiresAtMs });
                  }
                  this.flushDeferred(key, (ev) =>
                    ev.kind === "write"
                      ? !(ev.size === after.size && ev.mtime === after.mtimeMs)
                      : !isOverwrite
                  );
                } else {
                  this.flushDeferred(key, () => true);
                }
              }
            );
          };
        }
        if (prop === "trash") {
          return (...args: Parameters<LocalStore["trash"]>) => {
            const [key] = args;
            return this.wrapCall(
              this.deletesInFlight,
              key,
              value as LocalStore["trash"],
              target,
              args,
              (ok) => {
                if (ok) {
                  const now = this.now();
                  this.pruneTouched(now);
                  this.written.delete(key);
                  this.deleted.set(key, {
                    overwrite: false,
                    expiresAtMs: now + SYNC_EVENT_GRACE_MS,
                  });
                  this.flushDeferred(key, (ev) => ev.kind === "write");
                } else {
                  this.flushDeferred(key, () => true);
                }
              }
            );
          };
        }
        return value.bind(target);
      },
    });
  }

  onFileChange(
    path: string,
    kind: "create" | "modify" | "delete",
    stat?: FileStatLike
  ) {
    if (!this.isEnabled) {
      return;
    }
    if (this.deps.isSkippedPath(path, stat?.size ?? 0)) {
      return;
    }
    this.pruneTouched(this.now());
    if (this.writesInFlight.has(path) || this.deletesInFlight.has(path)) {
      const queue = this.deferred.get(path) ?? [];
      queue.push(
        kind === "delete"
          ? { kind }
          : { kind: "write", size: stat?.size, mtime: stat?.mtime }
      );
      this.deferred.set(path, queue);
      return;
    }
    if (kind === "delete") {
      if (this.matchesSyncDelete(path)) {
        return;
      }
      this.written.delete(path);
      this.deleted.delete(path);
    } else {
      const hadWrite = this.written.has(path);
      if (this.matchesSyncWrite(path, stat)) {
        return;
      }
      this.written.delete(path);
      this.deleted.delete(path);
      if (
        kind === "modify" &&
        !hadWrite &&
        this.lastOkSyncStartedMs !== undefined &&
        typeof stat?.mtime === "number" &&
        stat.mtime > 0 &&
        stat.mtime <= this.lastOkSyncStartedMs
      ) {
        return;
      }
    }
    this.followUpCount = 0;
    this.schedule();
  }

  onRename(newPath: string, oldPath: string, stat?: FileStatLike) {
    this.onFileChange(oldPath, "delete");
    this.onFileChange(newPath, "create", stat);
  }

  onSyncResult(result: SyncResult | undefined, stoppedByUser: boolean) {
    if (result?.status === "ok" && !stoppedByUser && result.mode !== "pull") {
      this.lastOkSyncStartedMs = result.startedAtMs;
    }
    if (result === undefined || stoppedByUser || !this.isEnabled) {
      return;
    }
    const localChanged = result.runtimeSkips.filter(
      (s) => s.reason === "local_changed_during_sync"
    );
    if (localChanged.length === 0) {
      if (result.status === "ok" && !this.pending) {
        this.followUpCount = 0;
      }
      return;
    }
    for (const skip of localChanged) {
      this.written.delete(skip.key);
      this.deleted.delete(skip.key);
    }
    if (this.pending) {
      return;
    }
    if (this.followUpCount < MAX_LOCAL_CHANGED_FOLLOW_UPS) {
      this.followUpCount++;
      this.pending = true;
    }
  }

  onSyncStopped() {
    this.cancel();
  }

  onSyncDone() {
    if (!this.isEnabled || !this.pending || this.deps.isSyncing()) {
      return;
    }
    this.pending = false;
    this.scheduleTimer();
  }

  cancel() {
    this.clearTimer();
    this.pending = false;
    this.followUpCount = 0;
    this.deferred.clear();
  }

  dispose() {
    this.stopped = true;
    this.cancel();
  }
}
