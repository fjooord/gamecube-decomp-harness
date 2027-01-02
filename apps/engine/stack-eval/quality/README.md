# Source-quality replay

This advisory rubric asks whether a stack-only rewrite improves the C++ source when the match score stays unchanged. It is separate from the unattended evidence gate.

The 24 checked cases are provisional source-quality labels. The tuning split has 12 cases. The held-out split has 12 cases. Both splits contain four accepts, four case-by-case reviews and four rejects. A case contains the real parent patch, archived facts and read-only inspection tools. It does not expose labels, old verdicts or final PR text.

Run the baseline and advisory prompts from the isolated replay directory.

```sh
python3 precheck.py tune-preflight
sh run.sh tune --rubric evidence --run --repeat 3 --out tune-evidence
sh run.sh tune --rubric quality --run --repeat 3 --out tune-quality
python3 precheck.py held-preflight
sh run.sh held --rubric evidence --run --repeat 3 --out held-evidence
sh run.sh held --rubric quality --run --repeat 3 --out held-quality
python3 -B apps/engine/stack-eval/quality_score.py RESULTS --cases apps/engine/stack-eval/quality
```

`accept` maps to a natural recommendation. `review` maps to an unsure or held recommendation. `reject` maps to a nudge recommendation. A combined pass requires both readers to agree. Repeated runs report per-reader variation. Ford verification is recorded separately on the review page and is currently zero.
