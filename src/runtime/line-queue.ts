// -> ADR-0006 -- §13: reading and working are apart, and a line stays here until it is carried out
export interface WaitingLine {
  readonly text: string;
  readonly question?: Question | undefined;
}

// -> ADR-0006 -- §13: the order in which the lines are read decides, not when they act
/** What must be confirmed before it is done. The line that asks it and the line that confirms it both carry it. */
export interface Question {
  readonly about: "wipe" | "scratch clear";
  asked: boolean;
  calledOff: boolean;
}

export interface LineQueue {
  add(text: string, question?: Question): void;
  /** The worker is free. Resolves with the first line once none is held, or undefined when none will come. */
  next(): Promise<WaitingLine | undefined>;
  /** Remove the line to carry it out now; false when it is held or was dropped meanwhile. */
  take(line: WaitingLine): boolean;
  /** The worker waits for a run: the one its line started, or one that is in its way. */
  waitsForRun(): void;
  /** Whether the worker is in the middle of a line: neither free nor waiting for a run. */
  busy(): boolean;
  /** How many lines wait, the one the worker was shown and has not taken included. */
  waiting(): number;
  /** Those lines, first the one that is carried out next. */
  list(): readonly WaitingLine[];
  /** Take back a line that waits; false when it does not wait here any more. */
  remove(line: WaitingLine): boolean;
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

/** `onChange` is called when a line was added, when `busy` may have changed, and at each `notify`. */
export function createLineQueue(onChange: () => void): LineQueue {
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
    onChange();
  };
  const setBusy = (now: boolean): void => {
    busy = now;
    notify();
  };
  // -> ADR-0006 -- §13: one synchronous step, so the next line read sees the worker busy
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
    add(text, question) { waiting.push({ text, question }); pump(); notify(); },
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
    list: () => [...waiting],
    remove(line) {
      const index = waiting.indexOf(line);
      if (index >= 0) waiting.splice(index, 1);
      return index >= 0;
    },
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
