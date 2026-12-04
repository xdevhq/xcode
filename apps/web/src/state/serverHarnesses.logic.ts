import type { ServerHarness } from "@xcode/contracts";

const CHECKED_AT_ONLY_KEYS = new Set(["usageLimits", "versionAdvisory"]);

function sameIgnoringCheckedAt(previous: object, next: object, nested: boolean): boolean {
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) => {
    if (key === "checkedAt") return key in before;
    const left = before[key];
    const right = after[key];
    if (Object.is(left, right)) return true;
    return (
      !nested &&
      CHECKED_AT_ONLY_KEYS.has(key) &&
      typeof left === "object" &&
      typeof right === "object" &&
      left !== null &&
      right !== null &&
      sameIgnoringCheckedAt(left, right, true)
    );
  });
}

/** Ignores checkedAt; requires config projection to preserve unchanged nested references. */
export function reuseHarnessesIgnoringCheckedAt(
  previous: ReadonlyArray<ServerHarness> | null,
  next: ReadonlyArray<ServerHarness>,
): ReadonlyArray<ServerHarness> {
  if (previous === null) return next;
  const previousById = new Map(previous.map((harness) => [harness.instanceId, harness]));
  let same = previous.length === next.length;
  const merged = next.map((harness, index) => {
    const before = previousById.get(harness.instanceId);
    const kept =
      before !== undefined && sameIgnoringCheckedAt(before, harness, false) ? before : harness;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? previous : merged;
}
