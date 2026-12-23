/**
 * The lines headless has read and not yet carried out.
 *
 * Reading and working are separate: a run can last for hours, and `/pause` and
 * `/steer` must reach it. Every other line waits here and is carried out in the
 * order it was written, one at a time, by the one worker that calls `next`.
 */
export interface LineQueue {
  /** Put a line behind the ones that wait. */
  add(line: string): void;
  /** Put a line in front of them: it is taken also while they are held. */
  addFirst(line: string): void;
  /** The worker has finished its line and takes the next; undefined when there will be none. */
  next(): Promise<string | undefined>;
  /** The worker waits for a run: the one its line started, or one that is in its way. */
  waitsForRun(): void;
  /** The worker goes on with its line after such a wait. */
  goesOn(): void;
  /** Resolves once the worker is not in the middle of a line: it waits for a run or has nothing to do. */
  settled(): Promise<void>;
  /** Hold what waits: the person paused, and it is sent when they let go. */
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
  let first: string[] = [];
  let waiting: string[] = [];
  let take: ((line: string | undefined) => void) | undefined;
  let phase: "free" | "handing over" | "in a run" = "handing over";
  let holding = false;
  let ended = false;
  let watchers: Array<() => void> = [];
  const enter = (next: typeof phase): void => {
    phase = next;
    const list = watchers;
    watchers = [];
    for (const resolve of list) resolve();
  };
  // The hand-over is one synchronous step, so a line read right behind another
  // one already sees the worker busy with it.
  const pump = (): void => {
    if (take === undefined) return;
    const line = first.shift() ?? (holding ? undefined : waiting.shift());
    if (line === undefined && !ended) return;
    const taker = take;
    take = undefined;
    if (line !== undefined) enter("handing over");
    taker(line);
  };
  return {
    add(line) { waiting.push(line); pump(); },
    addFirst(line) { first.push(line); pump(); },
    next() {
      return new Promise((resolve) => {
        take = resolve;
        enter("free");
        pump();
      });
    },
    waitsForRun() { enter("in a run"); },
    goesOn() { enter("handing over"); },
    async settled() {
      while (phase === "handing over") await new Promise<void>((resolve) => { watchers.push(resolve); });
    },
    hold() { holding = true; },
    release() { holding = false; pump(); },
    held: () => holding,
    drop: () => waiting.splice(0).length,
    end() { ended = true; holding = false; pump(); },
    stop() { first = []; waiting = []; ended = true; holding = false; pump(); },
  };
}
