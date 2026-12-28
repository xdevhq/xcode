import * as HarnessOps from "./HarnessOps.ts";
import { HarnessEvents } from "./HarnessEvents.ts";
import * as Runner from "./Runner.ts";
import * as Step from "./Step.ts";

export { Thread } from "./ThreadCommands.ts";
export type { StoryOptions, StoryRunner } from "./Runner.ts";
export type { Steps } from "./Step.ts";
export type { StoryHarnessConfig } from "./StubAdapter.ts";

export const Story = {
  make: Runner.make,
  when: Step.when,
  whenBeforeEffects: Step.whenBeforeEffects,
  rejected: Step.rejected,
  call: Step.call,
  tag: Step.tag,
  succeed: Step.succeed,
  fail: Step.fail,
  emit: Step.emit,
  projection: Step.projection,
  shell: Step.shell,
  events: Step.events,
  runs: Step.runs,
  absent: Step.absent,
  browserFocus: Step.browserFocus,
  resumeQueuedRuns: Step.resumeQueuedRuns,
  use: Step.use,
  failWrites: Step.failWrites,
  advance: Step.advance,
  reconcile: Step.reconcile,
  runningTurn: Step.runningTurn,
  turnStarts: Step.turnStarts,
  turnInterrupts: Step.turnInterrupts,
};

/** The provider boundary: operation tokens matching any instance, error builders, and events. */
export const Provider = {
  ...Step.anyHarness,
  ...HarnessEvents,
  steerError: HarnessOps.steerError,
  rollbackError: HarnessOps.rollbackError,
  steerDeclined: HarnessOps.steerDeclined,
  startError: HarnessOps.startError,
  openSessionError: HarnessOps.openSessionError,
  ensureThreadError: HarnessOps.ensureThreadError,
  interruptError: HarnessOps.interruptError,
  forkError: HarnessOps.forkError,
};
