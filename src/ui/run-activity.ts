// -> ADR-0010 -- §11: a late end of a submission must not hide a newer run
/** Whether the agent works: by the person's submissions, or by the run that pi reports. */
export class RunActivity {
  private submissions = 0;
  private live = false;
  /** Called when work begins: at each submission, and when pi reports a run where it reported none. */
  onWork: (() => void) | undefined;
  /** Called when `running` turns false. */
  onRest: (() => void) | undefined;

  get running(): boolean {
    return this.submissions > 0 || this.live;
  }

  beginSubmission(): void {
    this.submissions += 1;
    this.onWork?.();
  }

  endSubmission(): void {
    this.end(() => { this.submissions = Math.max(0, this.submissions - 1); });
  }

  observeRun(running: boolean): void {
    if (!running) this.end(() => { this.live = false; });
    else if (!this.live) {
      this.live = true;
      this.onWork?.();
    }
  }

  private end(act: () => void): void {
    const before = this.running;
    act();
    if (before && !this.running) this.onRest?.();
  }
}
