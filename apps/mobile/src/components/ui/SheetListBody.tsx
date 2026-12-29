import type { ReactNode } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useBarOverlap } from "./useBarInset";

/** A sheet's list over a footer that stays above the keyboard, such as a message and its buttons. */
export function SheetListBody(props: { readonly children: ReactNode; readonly footer: ReactNode }) {
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  return (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
      <View className="flex-1">{props.children}</View>
      <View
        className="gap-3 border-t border-border-subtle bg-sheet px-4 pt-3"
        style={{ paddingBottom: keyboardVisible ? 12 : Math.max(insets.bottom, 16) }}
      >
        {props.footer}
      </View>
    </KeyboardAvoidingView>
  );
}

/** What a sheet shows in place of its list; only scroll views clear the glass bar on their own. */
export function SheetStaticBody(props: { readonly children: ReactNode }) {
  const barOverlap = useBarOverlap();
  return (
    <View className="flex-1" style={{ paddingTop: barOverlap }}>
      {props.children}
    </View>
  );
}
