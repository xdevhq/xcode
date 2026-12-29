import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeHarnessSettingsSchema,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const KiroSettings = makeHarnessSettingsSchema(
  {
    // Off by default like Grok: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ harnessSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("kiro-cli").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        harnessSettingsForm: { placeholder: "kiro-cli", clearWhenEmpty: "omit" },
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
export type KiroSettings = typeof KiroSettings.Type;
