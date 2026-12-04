import type { UsageMeter } from "@xcode/contracts";
import { formatUsageAmount } from "@xcode/shared/usageFormat";
import { balanceIsLow } from "@xcode/shared/usageLimits";
import { formatSpendMeter } from "@xcode/shared/usageLimitsCopy";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** A balance or spend reads as an amount; neither has a percent bar or a reset. */
export function UsageMeterRow(props: {
  readonly meter: UsageMeter;
  readonly accountLabel?: string;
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
    <View className="flex-row justify-between gap-3">
      <Text className="shrink text-sm text-foreground-muted">
        {meter.label}
        {props.accountLabel ? ` · ${props.accountLabel}` : ""}
      </Text>
      <Text
        className={
          low
            ? "text-sm font-xcode-medium tabular-nums text-warning-foreground"
            : "text-sm tabular-nums text-foreground-muted"
        }
      >
        {low ? gt("{amount} · Low balance", { amount: value }) : value}
      </Text>
    </View>
  );
}
