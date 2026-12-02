import { openState } from "@server/core/harness-runtime/run-state";
import { getJob } from "@server/core/job-queue/kernel";
import { getDispatchStateEffect } from "@server/core/harness-state/lease.js";
import { DaytonaSandboxProvider } from "@server/core/job-queue/sandbox";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { readFileSync } from "node:fs";
import { Console, Effect, Schema } from "effect";

const ClaimRow = Schema.NullOr(Schema.Struct({ status: Schema.String }));

const main = Effect.gen(function* () {
  const env = yield* fromSync(() => readFileSync("local.env", "utf8"));
  // The Daytona SDK reads its key from process.env itself.
  applyProcessEnvPatch({ DAYTONA_API_KEY: /DAYTONA_API_KEY\s*=\s*"?([^"\n]+)/.exec(env)?.[1] ?? "" });
  const store = yield* fromSync(() => openState("/Users/Ford/Github Repos/Codecaine/gamecube-decomp-harness/games/melee/state"));
  yield* Effect.gen(function* () {
    const provider = new DaytonaSandboxProvider();
    const sandboxes = yield* fromPromise(() => provider.listByLabels({ game_id: "melee" }));
    yield* Console.log("listByLabels count:", sandboxes.length);
    for (const sb of sandboxes.slice(0, 2)) {
      yield* Console.log("== sandbox", sb.sandboxId);
      yield* Console.log("labels:", JSON.stringify(sb.labels));
      const jobId = sb.labels.job_id;
      const job = jobId ? yield* fromSync(() => getJob(store, jobId)) : null;
      yield* Console.log("job:", job?.jobId, "status:", job?.status, "gameId:", job?.gameId, "runId:", job?.runId);
      yield* Console.log("payload.sandbox_id match:", job?.payload?.sandbox_id === sb.sandboxId, "(payload:", job?.payload?.sandbox_id, ")");
      const hs = yield* getDispatchStateEffect(store, "melee");
      yield* Console.log("active_workflow:", JSON.stringify(hs?.active_workflow ?? null));
      const claim = yield* fromSync(() => Schema.decodeUnknownSync(ClaimRow)(store.db.query("SELECT status FROM target_claims WHERE id = ?").get(sb.labels.claim_id ?? "")));
      yield* Console.log("claim status:", claim?.status, "label claim:", sb.labels.claim_id);
    }
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

await runPromise(main);
