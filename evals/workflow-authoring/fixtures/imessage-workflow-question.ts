const { ask, workflow } = Xcode;

export default workflow(
  "ship-check",
  { version: 1, payload: Schema.Null, returns: Schema.String },
  () =>
    Effect.gen(function* () {
      const answer = yield* ask("approval", {
        title: "Release now?",
        choices: ["Ship", { value: "Hold", requireReason: true }],
        recipient: "release-team",
        timeout: "1 day",
      });
      return Option.match(answer, {
        onNone: () => "No answer",
        onSome: ({ choice }) => choice,
      });
    }),
);
