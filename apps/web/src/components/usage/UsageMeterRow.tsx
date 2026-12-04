import type { UsageMeter } from "@xcode/contracts";
import { formatUsageAmount } from "@xcode/shared/usageFormat";
import { balanceIsLow } from "@xcode/shared/usageLimits";
import { formatSpendMeter } from "@xcode/shared/usageLimitsCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";

import { cn } from "../../lib/utils";

/** A balance or spend reads as an amount; neither has a percent bar or a reset. */
export function UsageMeterRow(props: {
  readonly meter: UsageMeter;
  readonly accountLabel?: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { meter } = props;
  const low = meter.type === "balance" && balanceIsLow(meter);
  const value =
    meter.type === "balance"
      ? formatUsageAmount(meter.amount, meter.currency, locale)
      : formatSpendMeter(meter, m, locale);
  return (
    <div
      className={cn(
        "flex min-w-0 justify-between gap-3 text-sm text-muted-foreground",
        props.className,
      )}
    >
      <span className="min-w-0 truncate">
        {meter.label}
        {props.accountLabel ? ` · ${props.accountLabel}` : ""}
      </span>
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 tabular-nums",
          low && "font-medium text-warning-foreground",
        )}
      >
        {low ? <AlertTriangleIcon className="size-3.5" aria-hidden /> : null}
        {value}
        {low ? <span className="sr-only">{` · ${gt("Low balance")}`}</span> : null}
      </span>
    </div>
  );
}
