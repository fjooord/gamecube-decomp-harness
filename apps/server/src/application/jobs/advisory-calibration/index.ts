// `bun run server:job -- advisory-calibration <command> …` (plan §5 M12, §6.9):
// grouped held-out calibration of the llm_review advisory decision, the
// frozen replay fixture, and the offline replay of the shadow handler's code
// path. Command modules load on first use, so job-runner stays cheap to start.
// `--engine live` makes model calls and needs MODEL_NODES_LIVE=1.
//
//   build-dataset --source-root <dir> [--game <g>] [--dir <out>]
//   shadow-export --source-root <dir> [--game <g>] [--dir <out>]
//   extract --engine live|replay|fake [--dir <d>] [--limit <n>] [--db <path>]
//   bootstrap-labels --engine live|replay|fake [--dir <d>] [--limit <n>] [--synthesize <n>] [--db <path>]
//   review [--dir <d>] [--reviewer <name>]
//   split [--dir <d>] [--salt <s>]
//   calibrate --engine live|replay|fake [--dir <d>] [--dry-run] [--write] [--config <file>] [--model <ref>] [--run <file>]
//             [--limit <n>] [--db <path>] [--max-false-accept-upper <x>]
//   freeze-replay --source-root <dir> --run <id> --worker-state <id> --attempt <n> --out <dir> [--game <g>] [--probability <p>]
//   replay --fixture <dir> --engine live|replay|fake [--db <path>]   (an existing --db reopens the same replay and reuses its results)
import { fromPromise, runPromise } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import { parseCalibrationArgsEffect } from "./args.js";

export const ADVISORY_CALIBRATION_COMMANDS = [
  "build-dataset",
  "shadow-export",
  "extract",
  "bootstrap-labels",
  "review",
  "split",
  "calibrate",
  "freeze-replay",
  "replay",
] as const;

/** The command is not an advisory-calibration command. */
export class UnknownCalibrationCommand extends Data.TaggedError("UnknownCalibrationCommand")<{ readonly message: string }> {}

export function advisoryCalibration(argv: readonly string[]): Promise<void> {
  return runPromise(advisoryCalibrationEffect(argv));
}

export const advisoryCalibrationEffect = (argv: readonly string[]) => Effect.gen(function* () {
  const args = yield* parseCalibrationArgsEffect(argv);
  switch (args.command) {
    case "build-dataset":
      yield* (yield* fromPromise(() => import("./build-dataset.js"))).buildDatasetCommandEffect(args);
      return;
    case "shadow-export":
      yield* (yield* fromPromise(() => import("./shadow-export.js"))).shadowExportCommandEffect(args);
      return;
    case "extract":
      yield* (yield* fromPromise(() => import("./extract.js"))).extractCommandEffect(args);
      return;
    case "bootstrap-labels":
      yield* (yield* fromPromise(() => import("./bootstrap-labels.js"))).bootstrapLabelsCommandEffect(args);
      return;
    case "review":
      yield* (yield* fromPromise(() => import("./review.js"))).reviewCommandEffect(args);
      return;
    case "split":
      yield* (yield* fromPromise(() => import("./split.js"))).splitCommandEffect(args);
      return;
    case "calibrate":
      yield* (yield* fromPromise(() => import("./calibrate.js"))).calibrateCommandEffect(args);
      return;
    case "freeze-replay":
      yield* (yield* fromPromise(() => import("./freeze-replay.js"))).freezeReplayCommandEffect(args);
      return;
    case "replay":
      yield* (yield* fromPromise(() => import("./replay.js"))).replayCommandEffect(args);
      return;
    default:
      return yield* new UnknownCalibrationCommand({ message: `advisory-calibration: unknown command ${args.command} (${ADVISORY_CALIBRATION_COMMANDS.join(", ")})` });
  }
});
