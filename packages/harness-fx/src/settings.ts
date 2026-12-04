/**
 * fx instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module harness-fx/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeHarnessSettingsSchema,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FxSettings = makeHarnessSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ harnessSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("fx").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the fx binary. All fx instances on this machine share its fx login.",
        harnessSettingsForm: { placeholder: "fx", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ harnessSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type FxSettings = typeof FxSettings.Type;
