// -> ADR-0010 -- §11: a late end of a submission must not hide a newer run
/** Whether the agent works: by the person's submissions, or by the run that pi reports. */
export class RunActivity {
  private submissions = 0;
  private live = false;

  get running(): boolean {
    return this.submissions > 0 || this.live;
  }

  beginSubmission(): void {
    this.submissions += 1;
  }

  endSubmission(): void {
    this.submissions = Math.max(0, this.submissions - 1);
  }

  observeRun(running: boolean): void {
    this.live = running;
  }
}
