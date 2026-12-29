import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeHarnessSettingsSchema,
  TrimmedString,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
export const OmpSettings = makeHarnessSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ harnessSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("omp")
      .check(Schema.isPattern(/^[^\u0000\r\n]+$/))
      .pipe(
        Schema.annotateKey({
          title: "Command",
          description: "Program to run. OMP needs its source-bearing build.",
          harnessSettingsForm: { placeholder: "omp", clearWhenEmpty: "omit" },
        }),
      ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Profile, config, provider and model options for omp.",
        harnessSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ harnessSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "launchArgs"] },
);
export type OmpSettings = typeof OmpSettings.Type;
