import {
  type UnifiedSettings,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@xcode/contracts";

function uniqueSourceId(
  kind: UsageLimitSourceConfig["kind"],
  name: string,
  sources: UnifiedSettings["usageLimitSources"],
): UsageLimitSourceId {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different source must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

export function sourceIdFromUrl(
  url: string,
  sources: UnifiedSettings["usageLimitSources"],
  kind: "http" | "cliproxy" = "cliproxy",
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  return uniqueSourceId(kind, host, sources);
}

export function sourceIdFromCommand(
  command: string,
  sources: UnifiedSettings["usageLimitSources"],
): UsageLimitSourceId {
  return uniqueSourceId("command", commandName(command), sources);
}

export function commandName(command: string): string {
  return command.split(/[\\/]/).at(-1) || command;
}

/** One argument per line, so arguments may contain spaces without shell quoting. */
export function parseCommandArgs(text: string): readonly string[] {
  return text.split(/\r?\n/).filter((line) => line.length > 0);
}

function sameArgs(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((arg, index) => arg === b[index]);
}

/** Whether the form still points where the saved source does, so its saved token stays. */
export function sameSourceAddress(
  saved: UsageLimitSourceConfig,
  form: { readonly url: string; readonly command: string; readonly args: string },
) {
  return saved.kind === "command"
    ? form.command.trim() === (saved.command ?? "") &&
        sameArgs(parseCommandArgs(form.args), saved.args ?? [])
    : form.url.trim() === (saved.url ?? "");
}

/** The settings row's address: a URL, or the command line as typed. */
export function usageSourceTarget(source: UsageLimitSourceConfig): string {
  return source.kind === "command"
    ? [source.command ?? "", ...(source.args ?? [])].join(" ")
    : (source.url ?? "");
}
