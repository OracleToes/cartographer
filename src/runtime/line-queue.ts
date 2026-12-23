/**
 * The lines headless has read and not yet carried out.
 *
 * Reading and working are separate: a run can last for hours, and `/pause` and
 * `/steer` must reach it. Every other line waits here and is carried out in the
 * order it was written, one at a time, by the one worker that calls `next`.
 *
 * A line stays in the queue until the moment it is carried out: `next` only
 * shows it, and `take` removes it. So a pause that comes while the worker waits
 * for a run holds that line like the ones behind it, and a wipe drops it.
 */
export interface WaitingLine {
  readonly text: string;
}

export interface LineQueue {
  add(text: string): void;
  /** The worker is free; resolves with the first line once none is held back, or with undefined when there will be none. */
  next(): Promise<WaitingLine | undefined>;
  /** Remove the line to carry it out now; false when it is held or was dropped meanwhile. */
  take(line: WaitingLine): boolean;
  /** The worker waits for a run: the one its line started, or one that is in its way. */
  waitsForRun(): void;
  /** Whether the worker is in the middle of a line: neither free nor waiting for a run. */
  busy(): boolean;
  /** How many lines wait, the one the worker was shown and has not taken included. */
  waiting(): number;
  /** Resolves when `busy` or `waiting` may have changed, or at the next `notify`. */
  changed(): Promise<void>;
  notify(): void;
  /** Hold what waits: the person paused, and it goes out when they let go. */
  hold(): void;
  release(): void;
  held(): boolean;
  /** Throw away the lines that wait; says how many there were. */
  drop(): number;
  /** No line comes any more; the ones that wait are still carried out. */
  end(): void;
  /** Drop what waits and send the worker home. */
  stop(): void;
}

export function createLineQueue(): LineQueue {
  let waiting: WaitingLine[] = [];
  let show: ((line: WaitingLine | undefined) => void) | undefined;
  let busy = true;
  let holding = false;
  let ended = false;
  let watchers: Array<() => void> = [];
  const notify = (): void => {
    const list = watchers;
    watchers = [];
    for (const resolve of list) resolve();
  };
  const setBusy = (now: boolean): void => {
    busy = now;
    notify();
  };
  // Showing a line is one synchronous step, so a line read right behind another
  // one already sees the worker busy with it.
  const pump = (): void => {
    if (show === undefined || holding) return;
    const line = waiting[0];
    if (line === undefined && !ended) return;
    const shown = show;
    show = undefined;
    if (line !== undefined) setBusy(true);
    shown(line);
  };
  return {
    add(text) { waiting.push({ text }); pump(); },
    next() {
      return new Promise((resolve) => {
        show = resolve;
        setBusy(false);
        pump();
      });
    },
    take(line) {
      if (holding || waiting[0] !== line) return false;
      waiting.shift();
      setBusy(true);
      return true;
    },
    waitsForRun() { setBusy(false); },
    busy: () => busy,
    waiting: () => waiting.length,
    notify,
    changed: () => new Promise((resolve) => { watchers.push(resolve); }),
    hold() { holding = true; },
    release() { holding = false; pump(); },
    held: () => holding,
    drop: () => waiting.splice(0).length,
    end() { ended = true; holding = false; pump(); },
    stop() { waiting = []; ended = true; holding = false; pump(); notify(); },
  };
}
