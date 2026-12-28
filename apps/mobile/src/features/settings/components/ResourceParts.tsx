import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import { Notice } from "../../../components/ui/Notice";

export function RowMenu<Id extends string>(props: {
  readonly label: string;
  readonly actions: ReadonlyArray<{
    readonly id: Id;
    readonly title: string;
    readonly destructive?: boolean;
  }>;
  readonly onSelect: (id: Id) => void;
}) {
  const gt = useGT();
  if (props.actions.length === 0) return null;
  const actions: MenuAction[] = props.actions.map((action) => ({
    id: action.id,
    title: action.title,
    ...(action.destructive ? { attributes: { destructive: true } } : {}),
  }));
  return (
    <Menu
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const picked = props.actions.find(({ id }) => id === nativeEvent.event);
        if (picked) props.onSelect(picked.id);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Actions for ${{ title: props.label }}`}
        hitSlop={8}
        className="px-1 py-1 active:opacity-60"
      >
        <SymbolView
          name="ellipsis.circle"
          size={20}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </Pressable>
    </Menu>
  );
}

/** A failed read says what failed and offers a retry instead of loading forever. */
export function QueryFailure({ message, onRetry }: { message: string; onRetry: () => void }) {
  const gt = useGT();
  return (
    <View className="gap-2">
      <Notice tone="danger" icon="exclamationmark.triangle" message={message} />
      <View className="flex-row">
        <Button label={gt`Retry`} tone="secondary" onPress={onRetry} />
      </View>
    </View>
  );
}
