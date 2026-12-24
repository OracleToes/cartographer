// -> ADR-0013 -- §3: one class, so no book reads the keys in its own way
import { matchesKey } from "@earendil-works/pi-tui";

export type RecordAction = "archive" | "delete";

export class RecordControls {
  /** Called for `a` and `d`. `now` is true when `!` armed it, and the mark spends the arming. */
  onMark?: (id: string, action: RecordAction, now: boolean) => void;
  /** Called for `u`. The mark goes, whoever placed it. */
  onWithdraw?: (id: string) => void;

  private armed = false;

  get nowArmed(): boolean {
    return this.armed;
  }

  /** Returns whether the next mark applies now. */
  toggleApplyNow(): boolean {
    this.armed = !this.armed;
    return this.armed;
  }

  mark(id: string | undefined, action: RecordAction): void {
    if (id === undefined) return;
    const now = this.armed;
    this.armed = false;
    this.onMark?.(id, action, now);
  }

  withdraw(id: string | undefined): void {
    if (id === undefined) return;
    this.armed = false;
    this.onWithdraw?.(id);
  }

  /** True when the key was one of the marks' keys, also when no record is selected. */
  handleKey(data: string, id: string | undefined): boolean {
    if (matchesKey(data, "!")) {
      this.toggleApplyNow();
      return true;
    }
    if (matchesKey(data, "a")) {
      this.mark(id, "archive");
      return true;
    }
    if (matchesKey(data, "d")) {
      this.mark(id, "delete");
      return true;
    }
    if (matchesKey(data, "u")) {
      this.withdraw(id);
      return true;
    }
    return false;
  }
}
