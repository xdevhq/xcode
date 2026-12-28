import * as Haptics from "expo-haptics";
import { cloneElement, isValidElement, type ReactElement } from "react";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import type { MenuProps } from "./Menu.types";
import type { PressableProps } from "react-native";
import { isHeldPress } from "../../lib/heldPress";

export function Menu(props: MenuProps) {
  if (props.shouldOpenOnLongPress && isValidElement(props.children)) {
    const child = props.children as ReactElement<
      Pick<PressableProps, "android_disableSound" | "onLongPress" | "onPress">
    >;
    return (
      <AndroidAnchoredMenu
        actions={props.actions}
        className={props.className}
        title={props.title}
        style={props.style}
        onPressAction={props.onPressAction}
      >
        {(open) => {
          const { onPress } = child.props;
          const openFromHold = () => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            open();
          };
          return cloneElement(child, {
            // A child without a press of its own stays silent when tapped.
            android_disableSound: onPress ? child.props.android_disableSound : true,
            onLongPress: openFromHold,
            onPress: (event) => {
              if (isHeldPress(event)) openFromHold();
              else onPress?.(event);
            },
          });
        }}
      </AndroidAnchoredMenu>
    );
  }
  return (
    <AndroidAnchoredMenu
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole={props.accessibilityRole}
      accessibilityState={props.accessibilityState}
      accessibilityValue={props.accessibilityValue}
      accessible={props.accessible}
      actions={props.actions}
      className={props.className}
      title={props.title}
      style={props.style}
      onPressAction={props.onPressAction}
    >
      {props.children}
    </AndroidAnchoredMenu>
  );
}
