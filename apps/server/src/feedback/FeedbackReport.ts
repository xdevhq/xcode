import { AgentFeedbackKind, AgentFeedbackTrace } from "@xcode/contracts";
import { resolveXcodeMcpToolId } from "@xcode/shared/xcodeMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "X Code tool name, `xcode-cli` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `xcode_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in X Code under Settings > Maintenance, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `xcode-cli feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `xcode-cli feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "xcode-cli feedback cli";

/** Listed `xcode-cli` command paths a report may name. */
const XCODEAPP_CLI_COMMANDS: ReadonlyArray<string> = [
  "xcode-cli",
  "xcode-cli help",
  "xcode-cli serve",
  "xcode-cli app",
  "xcode-cli pair",
  "xcode-cli auth",
  "xcode-cli auth pairing",
  "xcode-cli auth pairing create",
  "xcode-cli auth pairing list",
  "xcode-cli auth pairing revoke",
  "xcode-cli auth session",
  "xcode-cli auth session issue",
  "xcode-cli auth session list",
  "xcode-cli auth session revoke",
  "xcode-cli environment",
  "xcode-cli environment name",
  "xcode-cli environment link",
  "xcode-cli environment list",
  "xcode-cli environment lookup",
  "xcode-cli environment unlink",
  "xcode-cli mcp",
  "xcode-cli mcp url",
  "xcode-cli browser",
  "xcode-cli browser open",
  "xcode-cli browser setup",
  "xcode-cli project",
  "xcode-cli project add",
  "xcode-cli project remove",
  "xcode-cli project rename",
  "xcode-cli thread",
  "xcode-cli thread list",
  "xcode-cli thread start",
  "xcode-cli thread send",
  "xcode-cli thread show",
  "xcode-cli thread configure",
  "xcode-cli thread settle",
  "xcode-cli thread unsettle",
  "xcode-cli usage",
  "xcode-cli usage limits",
  "xcode-cli usage tokens",
  "xcode-cli usage cost",
  "xcode-cli feedback",
  "xcode-cli feedback list",
  "xcode-cli workflow",
  "xcode-cli workflow start",
  "xcode-cli workflow list",
  "xcode-cli workflow show",
  "xcode-cli workflow resume",
  "xcode-cli workflow cancel",
  "xcode-cli workflow signal",
  "xcode-cli workflow withdraw",
  "xcode-cli workflow questions",
  "xcode-cli workflow hooks",
  "xcode-cli workflow store",
  "xcode-cli workflow store list",
  "xcode-cli workflow store set",
  "xcode-cli workflow store delete",
  "xcode-cli up",
  "xcode-cli status",
  "xcode-cli service",
  "xcode-cli service install",
  "xcode-cli service restart",
  "xcode-cli service uninstall",
  "xcode-cli service status",
  "xcode-cli service protect",
  "xcode-cli update",
  "xcode-cli install",
  "xcode-cli uninstall",
  "xcode-cli theme",
  "xcode-cli theme set",
  "xcode-cli theme clear",
  "xcode-cli theme show",
  "xcode-cli trace",
  "xcode-cli trace summary",
  "xcode-cli doctor",
  "xcode-cli policy",
  "xcode-cli policy show",
  "xcode-cli policy check",
  "xcode-cli policy templates",
  "xcode-cli policy settings",
  "xcode-cli policy sign",
  "xcode-cli triage",
  "xcode-cli relay",
  "xcode-cli relay bootstrap-owner",
  "xcode-cli relay export",
  "xcode-cli relay move",
  "xcode-cli relay move abort",
  "xcode-cli relay move activate",
  "xcode-cli relay move begin",
  "xcode-cli relay move finalize",
  "xcode-cli relay move stage",
  "xcode-cli relay origin",
  "xcode-cli relay origin init",
  "xcode-cli relay origin register",
  "xcode-cli relay origin retire",
  "xcode-cli relay recover-owner",
  "xcode-cli relay recovery",
  "xcode-cli relay recovery activate",
  "xcode-cli relay restore",
  "xcode-cli relay serve",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `xcode-direct` for X Code tools it keeps out of Code Mode.
const XCODEAPP_PREFIX = /^(?:mcp[-_]{1,2})?xcode(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered X Code tool however a provider prefixed it, else undefined. */
export const resolveXcodeToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  // Most tools are named `xcode_…`, which reads like the prefix.
  if (toolNames.includes(name)) return name;
  const tool = resolveXcodeMcpToolId(name) ?? name.replace(XCODEAPP_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `xcode-<thread>_`, underscores and all: the longest name wins.
  if (!/^xcode-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: an X Code tool, an `xcode-cli` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (XCODEAPP_CLI_COMMANDS.includes(subject)) return subject;
  return resolveXcodeToolName(subject, toolNames) ?? "general";
};
