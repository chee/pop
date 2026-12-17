/**
 * Following a package to each new version, as the page's ModuleWatcher does
 * for the packages it can see. A push is a burst of changes, so a change
 * waits for the burst to settle; one read at a time, with any changes during
 * it collapsed into one more, so a slow read never lands after a newer one; a
 * failed read is tried again after a while rather than waiting for the next
 * push; and a watch that can't attach yet (the document isn't there yet)
 * keeps trying. Part of the eager tray: it imports nothing.
 */

export type Follower = {
  /** Read now, or once more after the read in flight. */
  check(): Promise<void>;
  stop(): void;
  /** The first read, applied or failed. */
  first: Promise<void>;
};

/** ModuleWatcher's `RETRY_DELAYS_MS`. */
const DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

export function follow<P extends { version: string }>(options: {
  /** For the logs. */
  name: string;
  /** Call `onChange` whenever the package moves; resolves to an unwatch. */
  watch(onChange: () => void): Promise<() => void>;
  /** The package as it is now. */
  read(): Promise<P>;
  /** Install a version not installed yet. */
  apply(pkg: P): Promise<void> | void;
  /** The last read's error, or undefined once one works. */
  onError?(error: unknown): void;
  log?: (...args: unknown[]) => void;
  delays?: number[];
  settleMs?: number;
}): Follower {
  const { name, delays = DELAYS_MS, settleMs = 250 } = options;
  const log = options.log ?? ((...args: unknown[]) => console.log(...args));

  let stopped = false;
  let version: string | undefined;
  let running: Promise<void> | undefined;
  let stale = false;
  let failures = 0;
  let attachFailures = 0;
  let unwatch: (() => void) | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, fn: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) fn();
    }, ms);
    timers.add(timer);
    return timer;
  };

  const readOnce = async () => {
    try {
      const pkg = await options.read();
      if (stopped) return;
      failures = 0;
      if (pkg.version !== version) {
        log(`pop: ${name} is at ${pkg.version}${version ? ` (was ${version})` : ""}, installing`);
        await options.apply(pkg);
        version = pkg.version;
      }
      options.onError?.(undefined);
    } catch (error) {
      if (stopped) return;
      options.onError?.(error);
      const delay = delays[failures++];
      if (delay === undefined) {
        log(`pop: ${name} couldn't be read, waiting for its next change: ${error}`);
        return;
      }
      log(`pop: ${name} couldn't be read, trying again in ${delay}ms: ${error}`);
      later(delay, () => void check());
    }
  };

  const check = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) {
      stale = true;
      return running;
    }
    running = (async () => {
      do {
        stale = false;
        await readOnce();
      } while (stale && !stopped);
    })().finally(() => (running = undefined));
    return running;
  };

  let settle: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (settle) {
      clearTimeout(settle);
      timers.delete(settle);
    }
    settle = later(settleMs, () => void check());
  };

  const attach = () => {
    options.watch(changed).then(
      (stop) => {
        if (stopped) return stop();
        unwatch = stop;
        attachFailures = 0;
        log(`pop: watching ${name} for new versions`);
        // anything that moved between the first read and the watch
        changed();
      },
      (error) => {
        if (stopped) return;
        const delay = delays[Math.min(attachFailures++, delays.length - 1)];
        log(`pop: couldn't watch ${name} yet, trying again in ${delay}ms: ${error}`);
        later(delay, attach);
      },
    );
  };

  const first = check();
  attach();

  return {
    check,
    first,
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      unwatch?.();
      unwatch = undefined;
    },
  };
}
