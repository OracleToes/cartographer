// -> ADR-0003 -- §11: the agent reads a name, not a role
import { userInfo } from "node:os";

/** Used only when nothing names the person: no setting and no login name. */
export const UNNAMED_PERSON = "someone";

/** The first login variable that holds something; undefined when none does. */
function fromEnvironment(environment: NodeJS.ProcessEnv): string | undefined {
  for (const key of ["USER", "LOGNAME", "USERNAME"]) {
    const value = environment[key]?.trim();
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

/** Reads the account that runs the process; may throw for a uid with no passwd entry. */
export type LoginReader = () => { username: string };

// -> ADR-0003 -- §11: the OS knows which account really ran the process; the environment is the fallback
/** The launching account's name. `read` is a parameter so that a test can exercise the fallback. */
export function launchingUserName(environment: NodeJS.ProcessEnv = process.env, read: LoginReader = userInfo): string {
  try {
    const name = read().username.trim();
    if (name.length > 0) return name;
  } catch {
    // -> ADR-0003 -- §11: a uid with no passwd entry
  }
  return fromEnvironment(environment) ?? UNNAMED_PERSON;
}

// -> ADR-0003 -- §11: a name, never a role word
/** The configured name; the launching account's when that is absent or blank. */
export function personName(
  configured?: string,
  environment: NodeJS.ProcessEnv = process.env,
  read: LoginReader = userInfo,
): string {
  const trimmed = configured?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : launchingUserName(environment, read);
}
