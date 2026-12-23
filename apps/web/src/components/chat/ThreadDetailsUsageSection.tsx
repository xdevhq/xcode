import {
  AuthHarnessesManageScope,
  type EnvironmentId,
  type HarnessInstanceId,
  type ServerHarness,
  type UsageLimitSourceSnapshots,
} from "@xcode/contracts";
import {
  collectLimitAccounts,
  type LimitAccount,
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  resolveThreadQuotas,
  resolveUsageLimitDriver,
  usageWindows,
  usageLimitDisplayPercent,
  type UsageWindow,
} from "@xcode/shared/usageLimits";
import { formatDuration, formatSpendMeter, limitsNotice } from "@xcode/shared/usageLimitsCopy";

import { shortPlanLabel, usageSummaryWindows } from "@xcode/client-runtime/state/thread-details";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings, useEnvironmentSettings, usePrimarySettings } from "~/hooks/useSettings";
import { formatUpcomingTimestamp } from "~/timestampFormat";

import { harnessClients } from "../settings/harnessDriverMeta";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { barColor } from "../usage/UsageLimits";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { UsageMeterRow } from "../usage/UsageMeterRow";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HarnessInstanceIcon } from "./HarnessInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsRing } from "./ThreadDetailsRing";
import { ThreadDetailsSection, ThreadDetailsSummary } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadUsage,
} from "./ThreadDetailsUsage.logic";

/** Limits that need X Code to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  driver,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: HarnessInstanceId;
  readonly driver: ServerHarness["driver"];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  return (
    <>
      <div className="flex h-6 items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

/** One window as room left or used over a bar; the tick marks even pace, and the row opens the usage page. */
function UsageBarRow(props: {
  readonly label: string;
  readonly left: number;
  readonly color: string;
  readonly resetsIn: string | null;
  /** Time left in the window, where the bar would sit at an even pace. */
  readonly tick?: number | null;
  readonly title: string;
  /** Tooltip details a screen reader reads after the title, as part of the row's name. */
  readonly description: readonly string[];
}) {
  const gt = useGT();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const displayed = usageLimitDisplayPercent(props.left, showUsed);
  const tick = props.tick == null ? null : usageLimitDisplayPercent(props.tick, showUsed);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            // A description is only read on focus, so NVDA browse mode would skip these details.
            aria-label={[props.title, ...props.description].join(". ")}
            className="group -mx-1.5 flex flex-col gap-1 rounded-md px-1.5 py-0.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        <span className="flex items-center gap-2 text-xs">
          <span className="min-w-0 truncate text-muted-foreground group-hover:text-foreground">
            {props.label}
          </span>
          <span className="ms-auto shrink-0 font-medium text-foreground/85 tabular-nums">
            {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining: displayed }}% left`}
          </span>
          {props.resetsIn ? (
            <span className="shrink-0 text-muted-foreground tabular-nums">{props.resetsIn}</span>
          ) : null}
        </span>
        <span aria-hidden className="relative block h-1.5 rounded-full bg-muted">
          <span
            className="block h-full rounded-full"
            style={{ width: `${displayed}%`, backgroundColor: props.color }}
          />
          {tick !== null ? (
            <span
              className="absolute -top-[2px] h-[10px] w-px -translate-x-1/2 bg-foreground/75"
              style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
            />
          ) : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">{props.title}</span>
          {props.description.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
          <span className="text-muted-foreground">{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function LimitWindowRow(props: {
  readonly window: UsageWindow;
  readonly color: string;
  readonly now: number;
  readonly accountLabel?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const { window } = props;
  const left = remainingPercent(window);
  const pace = paceOf(window, props.now);
  const timeLeft = paceRemainingPercent(window, props.now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const resetsIn =
    window.resetsAt && resetsAt > props.now ? formatDuration(resetsAt - props.now, m) : null;
  const details = [
    props.accountLabel || null,
    window.spend ? formatSpendMeter(window.spend, m, locale) : null,
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    window.resetsAt && resetsIn
      ? gt`Resets in ${{ duration: resetsIn }} · ${{ time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, props.now, undefined, m) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageBarRow
      label={window.label}
      left={left}
      color={props.color}
      resetsIn={resetsIn}
      tick={timeLeft}
      title={
        showUsed
          ? gt`${{ label: window.label }}: ${{ used: usageLimitDisplayPercent(left, true) }}% used`
          : gt`${{ label: window.label }}: ${{ left }}% left`
      }
      description={details}
    />
  );
}

/** A hub's pooled window: the accounts it routes this thread's model to, read as one. */
function PoolWindowRow(props: {
  readonly window: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const { window } = props;
  const left = window.remainingPercent;
  const used = usageLimitDisplayPercent(left, true);
  const accounts = window.members.length;
  const from = poolSources(window);
  const sourceLabels = [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])];
  const next = nextPoolReset(window, props.now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - props.now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, props.now, undefined, m),
        }
      : null;
  const details = [
    window.pace ? m(PACE_LABEL[window.pace]) : null,
    next && reset
      ? accounts > 1
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageBarRow
      label={window.label}
      left={left}
      tick={window.paceRemainingPercent}
      color={props.color}
      resetsIn={reset?.duration ?? null}
      title={
        showUsed
          ? accounts > 1
            ? gt`${{ label: window.label }}: ${{ used }}% used across ${{ accounts }} accounts`
            : gt`${{ label: window.label }}: ${{ used }}% used`
          : accounts > 1
            ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
            : gt`${{ label: window.label }}: ${{ left }}% left`
      }
      description={details}
    />
  );
}

function AccountHeader(props: {
  readonly driver: ServerHarness["driver"];
  readonly name: string | null;
  readonly plan: string | undefined;
}) {
  const driverLabel = harnessClients.get(props.driver)?.label ?? String(props.driver);
  const plan = props.plan ? shortPlanLabel(props.plan, driverLabel) : null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <HarnessInstanceIcon
        driverKind={props.driver}
        displayName={driverLabel}
        className="size-4"
        iconClassName="size-3.5 text-foreground/80"
      />
      <span className="min-w-0 truncate text-sm font-medium text-foreground/85">
        {props.name ?? driverLabel}
      </span>
      {plan ? (
        <span className="ms-auto shrink-0 text-2xs text-muted-foreground">{plan}</span>
      ) : null}
    </div>
  );
}

function AccountLimits(props: { readonly account: LimitAccount; readonly now: number }) {
  const { account } = props;
  return (
    <div className="flex flex-col gap-1.5">
      <AccountHeader driver={account.driver} name={account.displayName} plan={account.plan} />
      {usageWindows(account.limits).map((window) => (
        <LimitWindowRow
          key={window.id}
          window={window}
          color={barColor(account.driver)}
          now={props.now}
        />
      ))}
    </div>
  );
}

/** The thread provider's plan limits first; the environment's other accounts behind a toggle. */
export default function ThreadDetailsUsageSection(props: {
  readonly environmentId: EnvironmentId;
  readonly harnesses: readonly ServerHarness[];
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly harnessInstanceId: HarnessInstanceId | null;
  /** The thread's model: a hub routes accounts, and Antigravity reads limits, per model. */
  readonly model: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const mapping = useEnvironmentSettings(props.environmentId, (settings) =>
    props.harnessInstanceId === null
      ? undefined
      : settings.usageLimitMappings[props.harnessInstanceId],
  );
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const [showAll, setShowAll] = useState(false);
  // The minute tick is a UTC ISO prefix without a zone; parse it as UTC.
  const now = Date.parse(`${useNowMinute()}Z`);
  const accounts = collectLimitAccounts(
    new Map([
      [
        props.environmentId,
        {
          entry: { target: { label: "" } },
          serverConfig: { harnesses: props.harnesses, usageLimitSources: props.usageLimitSources },
        },
      ],
    ]),
  ).filter((account) => usageWindows(account.limits).length > 0);
  const harness = props.harnesses.find((entry) => entry.instanceId === props.harnessInstanceId);
  const resolved = resolveThreadDetailsLimits(
    props.harnessInstanceId,
    props.model,
    props.harnesses,
    props.usageLimitSources,
    now,
  );
  const quotas = resolveThreadQuotas(props.harnessInstanceId, props.usageLimitSources);
  const needsUsageAccess = resolved?.kind === "instance" && resolved.limits.needsUsageAccess;
  const usage = resolveThreadUsage(needsUsageAccess ? [] : accounts, {
    environmentId: props.environmentId,
    instanceId: props.harnessInstanceId,
    driver: resolveUsageLimitDriver({ harness, mapping }),
    ownLimits: resolved,
    quotas,
    now,
  });
  const threadAccount = usage.account;
  const pool = usage.pool;
  const ownNotice = usage.notice === null ? null : limitsNotice(usage.notice, m);
  const threadDriver = threadAccount?.driver ?? harness?.driver ?? null;
  const showsThread = usage.shown || needsUsageAccess;
  const summaryWindows = usageSummaryWindows(usage.summaryWindows);
  const others = showsThread
    ? accounts.filter((account) => account.key !== threadAccount?.key)
    : [];
  const threadDriverLabel =
    threadDriver === null
      ? null
      : (harnessClients.get(threadDriver)?.label ?? String(threadDriver));
  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt({ context: "thread details section: plan usage limits" })`Usage`}
      collapsedSummary={
        threadDriver && threadDriverLabel && summaryWindows.length > 0 ? (
          <ThreadDetailsSummary>
            <HarnessInstanceIcon
              driverKind={threadDriver}
              displayName={threadDriverLabel}
              className="size-3.5"
              iconClassName="size-3 text-foreground/80"
            />
            {summaryWindows.map((window) => {
              const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
              const left = remainingPercent(window);
              const used = usageLimitDisplayPercent(left, true);
              return (
                <span key={window.id} className="flex shrink-0 items-center gap-1">
                  <ThreadDetailsRing
                    percent={showUsed ? used : left}
                    color={barColor(threadDriver)}
                    label={
                      showUsed
                        ? gt`${{ provider: threadDriverLabel }} ${{ window: window.label }}: ${{ used }}% used`
                        : gt`${{ provider: threadDriverLabel }} ${{ window: window.label }}: ${{ left }}% left`
                    }
                  />
                  {Number.isFinite(resetsAt) ? (
                    <span>{formatDuration(resetsAt - now, m)}</span>
                  ) : null}
                </span>
              );
            })}
          </ThreadDetailsSummary>
        ) : null
      }
    >
      {!showsThread && accounts.length === 0 ? (
        <p className="px-2.5 py-1 text-2xs text-muted-foreground">
          <T>No harness here reports plan limits.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-3 px-2.5 pt-0.5">
          {showsThread && threadDriver !== null ? (
            <div className="flex flex-col gap-1.5">
              <AccountHeader
                driver={threadDriver}
                name={threadAccount?.displayName ?? harness?.displayName ?? null}
                plan={threadAccount?.plan}
              />
              {pool !== null ? (
                pool.map((window) => (
                  <PoolWindowRow
                    key={window.id}
                    window={window}
                    color={barColor(threadDriver)}
                    now={now}
                  />
                ))
              ) : needsUsageAccess && harness ? (
                <UsageAccessRow
                  environmentId={props.environmentId}
                  instanceId={harness.instanceId}
                  driver={harness.driver}
                />
              ) : ownNotice !== null ? (
                <Link
                  to="/usage"
                  onClick={openUsageLimits}
                  className="rounded-md text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  {ownNotice}
                </Link>
              ) : (
                usage.windows.map((window) => (
                  <LimitWindowRow
                    key={window.id}
                    window={window}
                    color={barColor(threadDriver)}
                    now={now}
                  />
                ))
              )}
              {quotas.windows.map(({ key, accountLabel, window }) => (
                <LimitWindowRow
                  key={key}
                  window={window}
                  accountLabel={accountLabel}
                  color={barColor(threadDriver)}
                  now={now}
                />
              ))}
              {quotas.meters.map(({ key, accountLabel, meter }) => (
                <UsageMeterRow key={key} meter={meter} accountLabel={accountLabel} />
              ))}
            </div>
          ) : null}
          {(showsThread ? (showAll ? others : []) : accounts).map((account) => (
            <AccountLimits key={account.key} account={account} now={now} />
          ))}
          {showsThread && others.length > 0 ? (
            <ThreadDetailsControl
              part="meta"
              className="self-start"
              aria-expanded={showAll}
              onClick={() => setShowAll((current) => !current)}
            >
              {showAll ? (
                <T>Show less</T>
              ) : (
                <T>
                  Show <Var>{others.length}</Var> more
                </T>
              )}
            </ThreadDetailsControl>
          ) : null}
        </div>
      )}
    </ThreadDetailsSection>
  );
}
