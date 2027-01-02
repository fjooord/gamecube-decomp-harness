import { held, settle } from "../held"
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { call } from "../fake"
import { measureFacts } from "../facts"
import { AgentHost } from "../mcp"
import { sharedGame } from "../measure"
import { prepareSwitch } from "../measure/switch"
import { prepare, writerLock } from "../lead/schema"
import { Catalog } from "../lead/report"
import { add } from "../lead/targets"
import { job as inspect, status } from "../lead/summary"
import { versionBundle } from "../measure/bundle"
import { historyPath, readBuilds } from "../measure/history"
import { verifications, verify } from "../measure/verify"
import { Reader } from "../view/reader"
import { Journal } from "../store"
import { sandbox } from "../sandbox"
import { work } from "../worker"
import { importJobs } from "../jobs"
import { importEvidence, importLog, logArgs, logDirectory } from "../tries"

const image = process.env.ENGINE_TEST_IMAGE ?? "gc-engine-test"
const ready = Bun.which("podman") && Bun.spawnSync(["podman", "image", "exists", image]).success
const job = { symbol: "demo", unit: "demo", source: "value.txt" }
const measured = { parts_measured: true, frame_parts: [] }
const config = { image, commandSeconds: 10, model: "script", thinking: "high" as const, contextWindow: 272000 }
const finish = call("finish", { reason: "Check the result." })

// The two edits each pass alone. Together, 'forced' breaks the other match.
function fixture(root: string, causes = false, repair = false) {
  const run = (cmd: string[]) => {
    const result = Bun.spawnSync(cmd, { cwd: root })
    if (result.exitCode) throw new Error(result.stderr.toString())
    return result.stdout.toString()
  }
  writeFileSync(resolve(root, "score.py"), `import json
from pathlib import Path
v = Path('src/value.c').read_text().strip()
other = Path('src/other.c').read_text().strip()
scores = [100 if v != 'base' else 90, 100 if other == 'right' and v != 'forced' else 90]
names = ["demo","other"]
if Path("include/repair.h").exists():
    shared = Path("include/repair.h").read_text().strip() == "shared"
    names += ["third", "fourth"]
    scores = [{"right": 100, "stack": 99, "gain": 96, "further": 98, "slight": 94}.get(v, 95 if shared else 90), 95 if shared else 90, 95 if shared else 90,
              85 if shared and other not in ("caller", "supported") else 90]
    names += ["match" + str(i) for i in range(4)] + ["fall" + str(i) for i in range(3)]
    scores += [100] * 4 + [89.91] * 3 if shared and other == "supported" else [90] * 7
    concurrent = Path("src/concurrent.cpp").read_text().strip()
    names.append("concurrent")
    scores.append(100 if concurrent != "base" else 90)
    if v == "base":
        if concurrent == "void": scores[names.index("match3")] = 100
        if concurrent == "two": scores[6:8] = [90, 90]
    if shared and concurrent == "deep": scores[names.index("fall0")] = 89.49 if v == "base" else 89.5
    if concurrent == "fall" and shared: scores[names.index("fourth")] = 89.91
if ${causes ? "True" : "False"}:
    names += ["sibling", "frame", "extra", "exact"]
    scores += [100 if v != 'base' else 95, 98.2 if v != 'base' else 98.3,
               94 if v == 'unlisted' else 95, 99.99 if v == 'lost' else 100]
if v == 'dependent' and other != 'right': scores[0] = 95
if Path('build/simulate-bug').exists() and not Path('build/GMSJ01/src').exists(): scores[0] = 80
print(json.dumps(dict(measures=dict(matched_functions=scores.count(100), total_functions=len(scores),
    matched_code=int(sum(scores)), total_code=len(scores)*100), units=[dict(name="demo", functions=[
    dict(name=name, size=100, fuzzy_match_percent=n) for name,n in zip(names,scores)])])))
`)
  writeFileSync(resolve(root, "build.ninja"), `rule report
  command = python3 score.py > $out
build build/GMSJ01/report.json: report src/value.c src/other.c${repair ? " include/repair.h src/concurrent.cpp" : ""}
default build/GMSJ01/report.json
`)
  run(["sh", "-ec", `
    git init -q
    git config core.checkStat minimal; git config core.trustctime false
    mkdir -p src include libs build/GMSJ01/src build/gc-base/build/GMSJ01
    echo base > src/value.c; echo base > src/other.c
    ${repair ? "echo old > include/repair.h; echo base > src/concurrent.cpp" : ""}
    ln -s src/value.c value.txt
    echo '{"units":[{"name":"demo","metadata":{"source_path":"src/value.c"}}]}' > objdiff.json
    printf 'build/\\n.ninja_*\\n' > .gitignore
    git add -A; git -c user.name=Test -c user.email=test@example.invalid commit -qm base
    cp -a src include libs value.txt objdiff.json build/gc-base/
    cp -a build/GMSJ01/src build/gc-base/build/GMSJ01/
    git rev-parse HEAD >build/gc-base/revision
    python3 score.py >build/gc-base/report.json
    mkdir build/gc-base/people; echo people >build/gc-base/people/inlines.tsv; touch -d 2020-01-01 build/gc-base/people/inlines.tsv
  `])
  return (file: string, text: string) => {
    writeFileSync(resolve(root, file), text + "\n")
    const patch = run(["git", "diff"])
    run(["git", "restore", file])
    return patch
  }
}

test.skipIf(!ready)("a worker's forged pass with falls is replaced by the private scorer's rejection", async () => {
  const game = mkdtempSync("./test-recheck-")
  const j = new Journal(":memory:")
  try {
    fixture(game)
    const open = () => Effect.gen(function* () {
      const box = yield* sandbox({ ...config, game })
      return { ...box, gc: (args: string[]) => box.gc(args).pipe(Effect.map(raw => args[0] === "check" ?
        JSON.stringify({ ...JSON.parse(raw), status: "passed", score_after: 100, fresh: true, evidence: ["forged"],
          falls: [{ unit: job.unit, function: "other", from: 90, to: 80, bytes: 4 }] }) : raw)) }
    }).pipe(Effect.orDie)
    const id = j.start(job)
    await Effect.runPromise(work(job, id, j, { ...config, game, open }, () => {}, [
      call("edit", { path: job.source, old: "base", replacement: "wrong" }), finish, { text: "Done" }
    ]).pipe(Effect.provide(AgentHost.layer)))
    const data = j.export(id)!
    expect(data.checks[0]).toMatchObject({ fresh: true, status: "rejected", score_after: 80, reasons: ["The score fell."] })
    expect(data.checks[0]).not.toHaveProperty("falls")
    expect(data.reviews).toHaveLength(0)
  } finally { j.db.close(); rmSync(game, { recursive: true, force: true }) }
}, 60000)

test.skipIf(!ready)("an audit removal needs its import, can leave scores unchanged and reopens exactly the listed match", async () => {
  const dir = mkdtempSync("./test-takeout-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const target = { ...job, source: "src/value.c" }
  const incoming = resolve(dir, "remove.json")
  const reason = "Remove the artificial temporary. Do not restore it."
  const takeout = { by: "audit" as const, reason, rows: [{ unit: "demo", function: "demo", from: 100, to: 99 }] }
  const catalog = () => { const c = new Catalog(j.db, game); c.refresh(); return c }
  let readers = 0
  try {
    const make = fixture(game, false, true)
    prepare(j.db, game)
    const tidy = make("src/other.c", "tidy")
    const right = make(target.source, "right")
    const last = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image)
      const remove = (patch: string, rows: typeof takeout.rows) => Effect.gen(function* () {
        writeFileSync(incoming, JSON.stringify([{ ...target, note: "audit", patch, takeout: { ...takeout, rows } }]))
        const [{ imported }] = yield* importJobs(incoming, game)
        const { id, snapshot } = yield* shared.dispatch({ ...target, origin: "import", from: imported.from })
        const forbidden = async () => { readers++; throw new Error("An audit must not ask a judge") }
        const result = yield* work(target, id, j, { ...config, shared, ...snapshot, imported }, () => {}, [], forbidden, forbidden)
        expect(result.status).toBe("passed")
        expect(j.export(id)!.reviews).toMatchObject([{ verdict: "natural", by: "audit", why: reason }])
        expect(j.export(id)!.integrations[0].result.auditProof.falls).toHaveLength(rows.length)
        return id
      })
      const first = j.start(target)
      const forged = yield* Effect.exit(shared.integrate({ ...target, job: first, patch: tidy }, {
        patch: tidy, status: "passed", score_before: 90, score_after: 90, reasons: [], takeout, review: { verdict: "natural" }
      }))
      expect(forged._tag).toBe("Failure")
      j.end(first, "rejected", {})
      yield* remove(tidy, [])
      const match = j.start(target)
      yield* shared.integrate({ ...target, job: match, patch: right }, {
        ...measured, commit: shared.latest(), patch: right, status: "passed", score_before: 90, score_after: 100,
        reasons: [], review: { verdict: "natural" }
      })
      j.end(match, "passed", {})
      expect(catalog().open(target)).toBeUndefined()
      const snapshot = yield* shared.checkout
      const box = yield* sandbox({ ...config, game: snapshot.game })
      const patch = yield* box.exec(["sh", "-ec", "echo stack > src/value.c; git diff"])
      const id = yield* remove(patch, takeout.rows)
      expect(catalog().open(target)?.score).toBe(99)
      expect(j.history(target)).toContainEqual({ auditRemoval: reason, before: 100, after: 99 })
      const row = new Reader(j.db).read().rows.find(r => r.id === id)!
      expect(row.reason).toContain("taken out by the audit")
      expect(row.reason).toContain("100% → 99%")
      expect(row.initial).toBe(100)
      expect(row.final).toBe(99)
      expect(readers).toBe(0)
      return shared.latest()
    })).pipe(Effect.provide(AgentHost.layer)))
    const restored = await Effect.runPromise(Effect.scoped(sharedGame(j, game, image).pipe(Effect.map(s => s.latest()))))
    expect(restored).toBe(last)
    await Effect.runPromise(verify(j.db, game, image, true))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 90000)

test.skipIf(!ready)("one cause gains two matches and retains only approved falls through a correction and clean build", async () => {
  const dir = mkdtempSync("./test-causes-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const file = resolve(dir, "audit.json"), plan = resolve(dir, "plan.json")
  try {
    const patch = fixture(game, true)
    prepare(j.db, game)
    const first = j.start({ ...job, symbol: "other", source: "src/other.c" })
    const passed = { ...measured, status: "passed" as const, score_before: 90, score_after: 100, reasons: [], fresh: true, review: { verdict: "natural" } }
    j.end(first, "passed", { check: { ...passed, patch: patch("src/other.c", "right") } })
    writeFileSync(file, "[]")
    const falls = [{ unit: job.unit, function: "frame", from: 98.3, to: 98.2, bytes: 4 }]
    const id = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image, undefined, file)
      const { id } = yield* shared.dispatch(job)
      const queue = () => j.db.query("SELECT state FROM lead_target ORDER BY id").values().flat()
      j.db.run(`INSERT INTO lead_target(unit,symbol,source) VALUES
        ('demo','sibling','src/value.c'),('demo','frame','src/value.c'),('elsewhere','sibling','src/value.c')`)
      const original = shared.latest()
      for (const [value, symbol] of [["unlisted", "extra"], ["lost", "exact"]]) {
        const edit = patch("src/value.c", value)
        const listed = symbol === "exact" ? [...falls, { ...falls[0], function: symbol, from: 99.99, to: 99.9 }] : falls
        const refused = yield* shared.integrate({ ...job, job: id, patch: edit }, { ...passed, commit: original, patch: edit, falls: listed })
        expect(refused).toMatchObject({ reason: "made others worse", declines: [{ symbol }] })
        expect(shared.latest()).toBe(original)
        expect(queue()).toEqual(["waiting", "waiting", "waiting"])
      }
      const edit = patch("src/value.c", "right")
      const candidate = { ...job, job: id, patch: edit }
      const old = yield* Effect.exit(shared.integrate(candidate, { ...passed, parts_measured: false, commit: original, patch: edit, falls }))
      expect(old._tag).toBe("Failure")
      const unverified = yield* Effect.exit(shared.integrate(candidate, { ...passed, fresh: false, patch: edit, falls }))
      expect(unverified._tag).toBe("Failure")
      const wrong = yield* Effect.exit(shared.integrate(candidate, { ...passed, patch: edit + "different", falls }))
      expect(wrong._tag).toBe("Failure")
      const result = yield* shared.integrate(candidate, { ...passed, commit: original, patch: edit, falls })
      expect(result).toMatchObject({ exact: 4, changes: [
        { symbol: "demo", after: 100 }, { symbol: "sibling", after: 100 }, { symbol: "frame", before: 98.3, after: 98.2 }
      ] })
      expect(queue()).toEqual(["done", "waiting", "waiting"])
      expect(inspect(j.db, id)).toMatchObject({ gained: 2 })
      j.end(id, "passed", {})
      return id
    })))
    const catalog = new Catalog(j.db, game)
    expect(status(j.db, catalog).lastHour.scores).toMatchObject({ exact: 2, gained: 3 })
    expect(catalog.open({ unit: "demo", symbol: "frame" })?.score).toBe(98.2)
    await Effect.runPromise(verify(j.db, game, image, true))
    writeFileSync(file, JSON.stringify([{ job: first, verdict: "nudge", why: "Remove the earlier alias" }]))
    await Effect.runPromise(prepareSwitch(j, game, image, file, plan))
    expect(JSON.parse(readFileSync(plan, "utf8")).rows).toMatchObject([{ job: id, result: { exact: 3 } }])
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file, plan)))
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image)))
    await Effect.runPromise(verify(j.db, game, image, true))
    const final = status(j.db, catalog)
    expect(final.lastHour.scores).toMatchObject({ gained: 2 })
    expect(final.latest).toContainEqual(expect.objectContaining({ id, gained: 2 }))
    expect(inspect(j.db, first)).toMatchObject({ gained: 0 })
    expect(j.status().find(row => row.id === id)).toMatchObject({ gained: 2 })
    expect(catalog.open({ unit: "demo", symbol: "frame" })?.score).toBe(98.2)
    expect(j.db.query("SELECT state FROM lead_target WHERE id=1").get()).toEqual({ state: "done" })
    j.db.run("INSERT INTO lead_target(unit,symbol,source,state,job) VALUES ('demo','demo','src/value.c','done',?)", [id])
    writeFileSync(file, JSON.stringify([{ job: id, verdict: "nudge", why: "Withdraw the shared cause" }]))
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file)))
    expect(j.db.query("SELECT state FROM lead_target ORDER BY id").values().flat())
      .toEqual(["waiting", "waiting", "waiting", "done"])
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test("a snapshot receives only new commits, changed objects and the prepared report", async () => {
  const root = mkdtempSync("./test-bundle-")
  const original = resolve(root, "original"), next = resolve(root, "current")
  try {
    const prepare = Bun.spawnSync(["sh", "-ec", `
      mkdir -p original/build/GMSJ01/src original/build/gc-base/build/GMSJ01/src
      cd original
      git init -q
      echo build/ >.gitignore; mkdir src; echo base >src/a.c
      git add -A; git -c user.name=Test -c user.email=test@example.invalid commit -qm start
      git rev-parse HEAD >build/gc-base/revision
      echo old >build/GMSJ01/src/a.o
      echo static >build/GMSJ01/src/b.o
      cp -a src build/gc-base/
      mkdir build/gc-base/people
      cp -a src build/gc-base/people/
      cp build/gc-base/revision build/gc-base/people/
      echo frozen >build/gc-base/people/like.pickle
      echo original >build/gc-base/people/inlines.tsv
      cp build/GMSJ01/src/*.o build/gc-base/build/GMSJ01/src/
      echo old >build/GMSJ01/report.json; cp build/GMSJ01/report.json build/gc-base/
    `], { cwd: root })
    expect(prepare.exitCode).toBe(0)
    cpSync(original, next, { recursive: true })
    const commit = Bun.spawnSync(["sh", "-ec", `
      echo changed >src/a.c
      git -c user.name=Test -c user.email=test@example.invalid commit -qam update
      git rev-parse HEAD >build/gc-base/revision
      echo different >build/GMSJ01/src/a.o; echo new >build/GMSJ01/report.json
    `], { cwd: next })
    expect(commit.exitCode).toBe(0)
    const bundle = await Effect.runPromise(versionBundle(original, next))
    expect(bundle.bytes.includes("build/GMSJ01/src/b.o")).toBe(false)
    expect(bundle.bytes.includes("build/gc-base/people/")).toBe(false)
    const peopleRevision = readFileSync(resolve(original, "build/gc-base/revision"), "utf8")
    const apply = () => Bun.spawnSync(bundle.install, { cwd: original, stdin: bundle.bytes })
    const result = apply()
    expect(result.stderr.toString()).toBe("")
    expect(result.stdout.toString()).toBe(readFileSync(resolve(next, "build/gc-base/revision"), "utf8"))
    expect(readFileSync(resolve(original, "build/gc-base/people/revision"), "utf8")).toBe(peopleRevision)
    for (const [name, value] of [["src/a.c", "changed"], ["build/GMSJ01/src/a.o", "different"],
      ["build/GMSJ01/src/b.o", "static"], ["report.json", "new"], ["people/src/a.c", "base"],
      ["people/like.pickle", "frozen"], ["people/inlines.tsv", "original"]])
      expect(readFileSync(resolve(original, "build/gc-base", name), "utf8").trim()).toBe(value)
    expect(apply().exitCode).not.toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("one writer owns a journal and readers can open it", async () => {
  const dir = mkdtempSync("./test-writer-")
  const journal = new Journal(resolve(dir, "test.db"))
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* writerLock(journal.db)
      const second = yield* Effect.exit(writerLock(journal.db))
      expect(second._tag).toBe("Failure")
      const reader = new Journal(journal.db.filename, true)
      reader.db.close()
    })))
    await Effect.runPromise(Effect.scoped(writerLock(journal.db)))
  } finally { journal.db.close(); rmSync(dir, { recursive: true }) }
})

// This kit uses the same commit protocol as the offline evidence tool. It
// deliberately damages its own checkout so a shared working tree fails the test.
function factsKit(dir: string) {
  const kit = resolve(mkdtempSync(resolve(dir, "kit-")))
  writeFileSync(resolve(kit, "gc"), "")
  writeFileSync(resolve(kit, "facts.py"), `import json, sys, subprocess
from pathlib import Path
r = json.load(sys.stdin)
def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()
assert git("rev-parse", r["rev"] + "^") == git("rev-parse", "HEAD")
assert git("show", r["rev"] + "^:src/value.c") in ("base", "stack", "gain")
current = git("show", r["rev"] + ":src/value.c")
if current in ("gain", "further", "stack"):
    assert r.get("repair") and len(r["affected"]) == 1
    effect = "stack only" if git("show", r["rev"] + ":src/other.c") == "extra" else "registers"
    print(json.dumps(dict(job=r["id"], source=r["source"], symbol=r["symbol"], revision=r["rev"],
        scoreAfter={"gain": 96, "further": 98, "stack": 99}[current], nearer=r["affected"], farther=[], state="code", stackOnly=current == "stack", frameOnly=False,
        exactByPlace=False, orderOnly=False, wrongSlots=[], forms=[], calls=[],
        edits=dict(complete=True, rows=[dict(complete=True, file="src/value.c", lines=[1,1], without=effect)]),
        alternatives=dict(tried=0,exact=[]), relocations=dict(tried=0,exact=[]))))
    sys.exit(0)
if r.get("repair"):
    assert current == "base"
    if git("show", r["rev"] + ":src/other.c") in ("sized", "size-only"):
        print(json.dumps(dict(job=r["id"], source=r["source"], symbol=r["symbol"], revision=r["rev"],
            scoreAfter=90, nearer=[], farther=[], state="code", stackOnly=False, frameOnly=False, exactByPlace=False,
            orderOnly=False, wrongSlots=[], forms=[], calls=[], edits=dict(complete=True, rows=[dict(complete=True)]), alternatives=dict(tried=0,exact=[]), relocations=dict(tried=0,exact=[]))))
        sys.exit(0)
    assert git("show", r["rev"] + ":include/repair.h") == "shared"
    caller = git("show", r["rev"] + ":src/other.c")
    assert caller in ("caller", "supported")
    farther = [{"unit":"demo", "function":"fall"+str(i), "from":90, "to":89.91} for i in range(3)] if caller == "supported" else []
    gains = [{"unit":"demo", "function":name, "from":90, "to":95} for name in ("demo","other","third")]
    if caller == "supported":
        gains += [{"unit":"demo", "function":"match"+str(i), "from":90, "to":100} for i in range(4)]
        concurrent = git("show", "HEAD:src/concurrent.cpp")
        if concurrent == "void": gains.pop()
        if concurrent == "fall": farther.append(dict(farther[0], function="fourth"))
    assert r["affected"] == gains + farther
    print(json.dumps(dict(job=r["id"], source=r["source"], symbol=r["symbol"], revision=r["rev"],
        scoreAfter=95, nearer=[dict(unit="demo", function=name, to=95) for name in ("demo","other","third")],
        farther=farther, state="code", stackOnly=False, frameOnly=False, exactByPlace=False, orderOnly=False,
        wrongSlots=[], forms=[], calls=[], edits=dict(complete=True, rows=[dict(complete=True)]),
        alternatives=dict(tried=0,exact=[]), relocations=dict(tried=0,exact=[]))))
    sys.exit(0)
if current == "forced":
    assert git("show", "HEAD:src/other.c") == "base"
else:
    other = git("show", "HEAD:src/other.c")
    assert current == "right"
    if Path("include/repair.h").exists():
        if git("show", "HEAD:include/repair.h") == "shared":
            assert other == "caller"
        else:
            assert other in ("base", "sized")
    else:
        assert other == "right"
Path("src/value.c").write_text("damaged")
print(json.dumps(dict(job=r["id"], source=r["source"], symbol=r["symbol"], revision=r["rev"],
    scoreAfter=100, state="code", stackOnly=current == "stack", frameOnly=False, exactByPlace=True,
    orderOnly=False, wrongSlots=[], forms=[], calls=[], compiler=current, affected=r["affected"], edits=dict(complete=True, rows=[dict(complete=True)]),
    alternatives=dict(tried=2, compiled=1, exact=[dict(label="move", change="test", worse=0)], tests=[["move",100]]),
    relocations=dict(tried=0,exact=[]))))
`)
  return kit
}

test.skipIf(!ready)("exact matches send every affected function and both scores to the independent kit", async () => {
  const dir = mkdtempSync("./test-affected-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(":memory:")
  try {
    const patch = fixture(game)("src/value.c", "forced")
    const id = j.start(job)
    const better = Array.from({ length: 20 }, (_, i) => ({
      unit: "file" + i, function: "shared", from: 80, to: 90 + i / 2, change: "code", family: "same"
    }))
    const worse = [{ unit: "caller", function: "read", from: 91, to: 90, change: "frame" }]
    const falls = [{ unit: "caller", function: "write", from: 90, to: 89.9, change: "code" as const, bytes: 0 }]
    await Effect.runPromise(measureFacts(job, id, j, image, game, factsKit(dir), {
      status: "passed", patch, score_before: 90, score_after: 100, reasons: [], better, worse, falls
    }))
    expect(j.export(id)!.facts[0].report.affected).toEqual([...better, ...worse, ...falls].map(
      ({ unit, function: name, from, to }) => ({ unit, function: name, from, to })))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 30000)

test.skipIf(!ready)("an incomplete exact report gets one fresh box before the judges see it", async () => {
  const dir = mkdtempSync("./test-facts-retry-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(":memory:")
  try {
    const patch = fixture(game)("src/value.c", "forced")
    const id = j.start(job)
    const kit = factsKit(dir), tool = resolve(kit, "facts.py")
    writeFileSync(tool, readFileSync(tool, "utf8").replace("compiler=current,",
      'box=Path("/etc/hostname").read_text(), compiler=current,').replace("affected=r[\"affected\"], edits=dict(complete=True,",
      'affected=r["affected"], edits=dict(complete=r["attempt"] == 2, reason="time limit",'))
    const result = await Effect.runPromise(work(job, id, j, { ...config, game, factsTool: kit,
      imported: { patch, note: "retry" } }, () => {}, []).pipe(Effect.provide(AgentHost.layer)))
    expect(result.status).toBe("passed")
    const { facts, reviews } = j.export(id)!
    expect(facts).toMatchObject([{ attempt: 1, failed: "time limit" }, { attempt: 2, report: { edits: { complete: true } } }])
    expect(facts[0].report.box).not.toBe(facts[1].report.box)
    expect(reviews).toHaveLength(1)
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 30000)

test.skipIf(!ready)("a repair with two incomplete measurements goes back into the queue only once", async () => {
  const dir = mkdtempSync("./test-repair-facts-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(game, false, true)
    prepare(j.db, game)
    const target = { ...job, source: "src/value.c" }
    const id = j.start(target)
    const kit = factsKit(dir), tool = resolve(kit, "facts.py")
    writeFileSync(tool, readFileSync(tool, "utf8").replace("farther=farther", "farther=[]"))
    const imported = { patch: patch("include/repair.h", "shared") + patch("src/other.c", "supported"),
      note: "shared edit", repair: true, support: "Compare the four callers." }
    const result = await Effect.runPromise(work(target, id, j, { ...config, game, factsTool: kit, imported },
      () => {}, []).pipe(Effect.provide(AgentHost.layer), Effect.result))
    expect(result._tag).toBe("Success")
    const data = j.export(id)!
    expect(data.facts).toMatchObject([1, 2].map(attempt => ({ attempt, incomplete: true, failed: "falls",
      differences: ["demo / fall0", "demo / fall1", "demo / fall2"] })))
    expect(data.job.status).toBe("rejected")
    expect(data.result.check.reasons[0]).toContain("inconsistent falls")
    const next = j.db.query<{ imported: string }, []>("SELECT imported FROM lead_target WHERE state='waiting'").get()!
    const retry = JSON.parse(next.imported)
    expect(retry).toEqual({ ...imported, from: id, factsRetry: true })
    j.db.run("UPDATE lead_target SET state='active'")
    const second = j.start(target)
    await Effect.runPromise(work(target, second, j, { ...config, game, factsTool: kit, imported: retry },
      () => {}, []).pipe(Effect.provide(AgentHost.layer)))
    expect(j.export(second)!.facts).toHaveLength(2)
    expect(j.db.query("SELECT * FROM lead_target WHERE state='waiting'").get()).toBeNull()
    expect(data.reviews).toBeEmpty()
    expect(data.integrations).toBeEmpty()
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 30000)

test.skipIf(!ready)("a repair measurement fault belongs to the child and leaves the worker's partial result intact", async () => {
  const dir = mkdtempSync("./test-child-fault-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    fixture(game, false, true)
    prepare(j.db, game)
    const target = { ...job, source: "src/value.c" }
    const kit = factsKit(dir), tool = resolve(kit, "facts.py")
    writeFileSync(tool, readFileSync(tool, "utf8").replace("farther=farther", "farther=None"))
    const edit = (path: string, old: string, replacement: string) => call("edit", { path, old, replacement })
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image)
      const { id, snapshot } = yield* shared.dispatch(target)
      const result = yield* work(target, id, j, { ...config, shared, ...snapshot, factsTool: kit, search: false }, () => {}, [
        edit("include/repair.h", "old", "shared"), edit("src/other.c", "base", "caller"),
        edit(target.source, "base", "near"), call("finish", { reason: "Last try", out_of_ideas: true }), { text: "Done" }
      ])
      expect(result.check?.score_after).toBe(95)
      expect(result.check?.integrated).toBeUndefined()
      expect(j.export(id)!.answers.find(a => a.name === "finish")?.error).toBe(false)
      const child = j.db.query<{ id: string }, []>(`SELECT id FROM job WHERE status='rejected'
        AND EXISTS (SELECT 1 FROM event WHERE job=id AND kind='facts')`).get()!
      expect(j.db.query("SELECT retry_of FROM lead_target WHERE state='waiting'").get()).toEqual({ retry_of: child.id })
      expect(j.export(child.id)!.facts).toMatchObject([1, 2].map(attempt => ({ attempt, failed: "falls" })))
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 30000)

for (const change of ["unrelated", "void", "fall", "frame"]) test.skipIf(!ready)(
  "a match enters between repair review and publish: " + change, async () => {
    const dir = mkdtempSync("./test-moved-repair-")
    const game = mkdtempSync(resolve(dir, "game-"))
    const j = new Journal(resolve(dir, "test.db"))
    try {
      const patch = fixture(game, false, true)
      const target = { ...job, source: "src/value.c" }
      const imported = { patch: patch("include/repair.h", "shared") + patch("src/other.c", "supported"),
        note: "shared edit", repair: true, support: "Compare the four callers." }
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const shared = yield* sharedGame(j, game, image)
        const { id, snapshot } = yield* shared.dispatch({ ...target, origin: "import" })
        const other = { ...job, symbol: "concurrent", source: "src/concurrent.cpp" }
        const next = patch(other.source, change)
        let parent = ""
        const result = yield* work(target, id, j, { ...config, shared, ...snapshot, factsTool: factsKit(dir), imported },
          () => {}, [], async () => {
            if (parent) return { text: JSON.stringify({ verdict: "unsure", lines: [], why: "The evidence changed." }),
              usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
            const previous = j.start(other)
            await Effect.runPromise(shared.integrate({ ...other, job: previous, patch: next }, {
              ...measured, commit: shared.latest(), patch: next, status: "passed", score_before: 90, score_after: 100, reasons: [], review: { verdict: "natural" }
            }))
            j.end(previous, "passed", {})
            parent = shared.latest()
            return { text: JSON.stringify({ verdict: "natural", lines: [], why: "All callers checked." }),
              usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
          })
        const data = j.export(id)!
        expect(parent).not.toBe(snapshot.commit)
        expect(data.integrations[0].parent).toBe(parent)
        if (change === "unrelated") {
          expect(data.reviews).toHaveLength(1)
          expect(data.facts).toHaveLength(1)
          expect(data.integrations).toMatchObject([{ result: { repair: true, exact: 5 } }])
          expect(result.check?.integrated).toBe(shared.latest())
        } else {
          const refused = data.integrations[0].result
          expect(refused.reason).toBe("repair gate failed")
          expect(refused.detail).toContain(change === "fall" ? "fourth" : change === "void" ? "match3" : "other")
          expect(result.check?.reasons).toEqual([refused.detail])
          expect(data.reviews.map(r => r.commit)).toEqual([snapshot.commit])
          expect(shared.latest()).toBe(parent)
        }
      })).pipe(Effect.provide(AgentHost.layer)))
    } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
  }, 60000)

for (const [mode, sized] of [["worker", false], ["import", false], ["worker", true], ["import", true]] as const) test.skipIf(!ready)(
  (sized ? "a repaired size and value" : "shared repair") + " via " + mode + " survives replay, restart and a clean check", async () => {
  const dir = mkdtempSync("./test-repair-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const target = { ...job, source: "src/value.c" }
  const file = resolve(dir, "verdicts.json"), plan = resolve(dir, "plan.json")
  try {
    const patch = fixture(game, false, true)
    prepare(j.db, game)
    j.end(j.start(target), "nothing", {})
    writeFileSync(file, "[]")
    const whole = sized ? patch("src/other.c", "sized") :
      patch("include/repair.h", "shared") + patch("src/other.c", mode === "import" ? "supported" : "caller")
    const score = sized ? 90 : 95
    const incoming = resolve(dir, "incoming.json")
    const support = "Compare the four callers."
    writeFileSync(incoming, JSON.stringify([{ ...target, source: sized ? "src/other.c" : "include/repair.h", patch: whole, repair: true, support, note: "shared edit" }]))
    const [row] = await Effect.runPromise(importJobs(incoming, game))
    expect(row.source).toBe(target.source)
    const factsTool = factsKit(dir)
    const edit = (path: string, old: string, replacement: string) => call("edit", { path, old, replacement })
    const review: string[] = []
    const { head, id } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image, undefined, file)
      const { id, snapshot } = yield* shared.dispatch(target)
      const result = yield* work(target, id, j, { ...config, shared, ...snapshot, factsTool, search: false,
        ...(mode === "import" && { imported: row.imported }) }, () => {}, mode === "import" ? [] : [
        ...sized ? [edit("src/other.c", "base", "sized"), finish, call("read", { path: target.source }), edit(target.source, "base", "right")]
          : [edit("include/repair.h", "old", "shared"), edit("src/other.c", "base", "caller"),
            edit(target.source, "base", "near"), finish, call("read", { path: target.source }), edit(target.source, "near", "right")],
        finish, { text: "Done" }
      ], async input => {
        review.push(input.repair ? "repair" : "match")
        if (input.repair) {
          expect(input.repair).toMatchObject({ functions: sized ? 0 : mode === "import" ? 7 : 3, scoreAfter: score, ...(sized && { sizes: 1, values: 1 }) })
          expect(input.support?.claim).toBe(mode === "import" ? support : undefined)
          expect(input.facts?.farther).toHaveLength(mode === "import" && !sized ? 3 : 0)
          expect(input.facts?.nearer).toHaveLength(sized ? 0 : 3)
          expect(input.patch).toBe(whole)
        }
        return { text: JSON.stringify({ verdict: "natural", lines: [], why: "Same operation across callers" }),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
      })
      expect(result.check?.integrated).toBe(shared.latest())
      const data = j.export(id)!
      if (mode === "worker") {
        expect(data.versions).toHaveLength(1)
        expect(data.answers.find(a => a.name === "read")?.text).toBe(sized ? "base\n" : "near\n")
        expect(data.answers.find(a => a.name === "finish")?.text).toContain("shared repair")
        expect(data.result.check.score_after).toBe(100)
        expect(data.facts).toMatchObject([{ report: { compiler: "right" } }])
      } else {
        expect(data.result.check).toMatchObject({ repair: true, fresh: true, score_after: score, support })
        expect(data.result.check.falls).toHaveLength(sized ? 0 : 3)
        expect(data.messages).toBeEmpty()
      }
      expect(review).toEqual(mode === "worker" ? ["repair", "match"] : ["repair"])
      return { head: shared.latest(), id }
    })).pipe(Effect.provide(AgentHost.layer)))
    const catalog = new Catalog(j.db, game)
    const counts = status(j.db, catalog)
    expect(counts.lastHour.scores).toMatchObject({ repairs: 1, exact: mode === "worker" ? 1 : 0, gained: mode === "worker" ? 1 : sized ? 0 : 4 })
    if (mode === "import" && sized) expect(catalog.open(target)?.score).toBe(90)
    else if (mode === "import") {
      expect(counts.game.exact).toBe(4)
      expect(inspect(j.db, id)).toMatchObject({ gained: 4, savedScore: 95 })
      expect(catalog.open(target)?.score).toBe(95)
      expect(catalog.open({ ...target, symbol: "match3" })).toBeUndefined()
    }
    await Effect.runPromise(verify(j.db, game, image, true))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image)
      expect(shared.latest()).toBe(head)
    })))
    if (mode === "worker") writeFileSync(file, JSON.stringify([{ job: id, verdict: "nudge", why: "Remove the body" }]))
    await Effect.runPromise(prepareSwitch(j, game, image, file, plan))
    expect(JSON.parse(readFileSync(plan, "utf8")).rows).toMatchObject([{ result: { repair: true, exact: mode === "import" && !sized ? 4 : 0 } }])
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file, plan)))
    await Effect.runPromise(verify(j.db, game, image, true))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test.skipIf(!ready)("a broken kit retries in a fresh box, disabled facts prevent review and partial patches skip it", async () => {
  const dir = mkdtempSync("./test-evidence-")
  const game = resolve(mkdtempSync(resolve(dir, "game-")))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(game)
    const kit = factsKit(dir)
    for (const [factsTool, value, failed] of [
      [kit, "right", "measurement (exit 1)"], [kit, "right", "report"], [kit, "right", "timeout"],
      [resolve(dir, "missing"), "right", "installation"], ["false", "right", undefined], [kit, "near", undefined]
    ] as const) {
      writeFileSync(resolve(kit, "facts.py"), failed === "report" ? 'print("{}")'
        : failed === "timeout" ? "raise SystemExit(124)" : "raise RuntimeError('failed')")
      const id = j.start(job)
      const imported = { patch: patch("src/value.c", value), note: "test" }
      let count = 0
      const result = await Effect.runPromise(work(job, id, j, { ...config, game, factsTool, imported },
        () => {}, [], async () => {
          count++
          return { text: JSON.stringify({ verdict: "natural", lines: [], why: "clean" }),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
        }).pipe(Effect.provide(AgentHost.layer)))
      expect(result.status).toBe(value === "right" ? "rejected" : "passed")
      if (value === "right") expect(result.check?.reasons[0]).toContain(failed ?? "facts tool disabled")
      expect(count).toBe(0)
      expect(j.export(id)!.facts.map(f => f.failed)).toEqual(failed ? [failed, failed] : [])
    }
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 60000)

test.skipIf(!ready)("a refused combination moves the same worker to the latest copy, then restart repairs a missing build row", async () => {
  const dir = mkdtempSync("./test-shared-")
  const base = resolve(mkdtempSync(resolve(dir, "game-")))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(base)
    const before = readFileSync(resolve(base, "build/gc-base/revision"), "utf8").trim()
    const head = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      const { id, snapshot } = yield* shared.dispatch(job)
      const other = { symbol: "other", unit: "demo", source: "src/other.c" }
      const second = j.start({ ...other, commit: before })
      const change = patch(other.source, "right")
      const checked = { ...measured, commit: shared.latest(), patch: change, status: "passed" as const, score_before: 90, score_after: 100, reasons: [],
        review: { verdict: "natural" } }
      const firstBuild = yield* shared.integrate({ ...other, job: second, patch: change }, checked)
      j.end(second, "passed", {})
      expect(firstBuild).toMatchObject({ exact: 1 })
      const newest = shared.latest()
      expect(newest).not.toBe(before)
      expect(existsSync(snapshot.game)).toBe(true)
      const calls: string[] = []
      let busy = false
      const open = (game: string) => Effect.gen(function* () {
        if (busy) throw new Error("The only box is still occupied")
        busy = true
        calls.push("open")
        yield* Effect.addFinalizer(() => Effect.sync(() => { busy = false; calls.push("close") }))
        return yield* sandbox({ ...config, game }).pipe(Effect.orDie)
      })
      const seen: unknown[] = []
      const origins: unknown[] = []
      const result = yield* work(job, id, j, { ...config, shared, ...snapshot, open, factsTool: factsKit(dir) }, () => {}, [
        call("test_variants", { idea: "first", expect: "match", variants: [
          { id: "a", edits: [{ path: job.source, old: "base", new: "forced" }] }
        ] }), call("keep_variant", { test_id: "$a" }), finish,
        call("bash", { command: "grep -qx right src/other.c && grep -qx forced value.txt" }),
        call("read", { path: "src/other.c" }),
        call("edit", { path: job.source, old: "forced", replacement: "right" }),
        call("finish", { reason: "The twin is in src/other.c" }), { text: "Done" }
      ], async input => {
        seen.push(input.facts)
        origins.push(input.madeInThisRun)
        return { text: JSON.stringify({ verdict: "natural", lines: [], why: "clean" }),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
      })
      expect(seen).toHaveLength(2)
      expect(origins[0]).toBeUndefined()
      expect(origins[1]).toMatchObject({ files: [{ file: "src/other.c", functions: ["other"] }] })
      expect(j.export(id)!.answers.find(a => a.name === "read")?.text).toContain("made in this run")
      for (const facts of seen) expect(facts).toMatchObject({
        exactByPlace: true, alternatives: { tried: 2, compiled: 1, matches: 1, examples: [{ label: "move", change: "test", worse: 0 }] }
      })
      expect(JSON.stringify(seen)).not.toContain('"tests"')
      expect(result.status).toBe("passed")
      expect(calls).toEqual(["open", "close", "open", "close"])
      expect(result.check?.integrated).toBe(shared.latest())
      const data = j.export(id)!
      expect(data.job.commit).toBe(before)
      expect(data.tests[0].commit).toBe(before)
      expect(data.checks.map(c => c.commit)).toEqual([before, newest])
      expect(data.facts.map(f => [f.commit, f.report.compiler])).toEqual([[before, "forced"], [newest, "right"]])
      expect(data.facts[0].report.alternatives.tests).toEqual([["move", 100]])
      expect(data.versions[0].commit).toBe(newest)
      expect(data.integrations[0].result.reason).toBe("made others worse")
      expect(data.integrations[1].result.exact).toBe(2)
      expect(data.answers[2].text).toContain("made others worse")
      expect(data.messages.filter(m => m.role === "user")).toHaveLength(2)
      expect(existsSync(snapshot.game)).toBe(false)
      const after = yield* shared.checkout
      expect(after.commit).toBe(shared.latest())
      expect(readFileSync(resolve(after.game, "build/gc-base/src/value.c"), "utf8")).toBe("right\n")
      expect(readFileSync(resolve(after.game, "build/gc-base/people/inlines.tsv"), "utf8")).toBe("people\n")
      return after.commit
    })).pipe(Effect.provide(AgentHost.layer)))
    // Simulate a kill after the journal transaction but before the projection.
    const history = new Database(historyPath(j.db))
    history.run("DELETE FROM build WHERE seq=4")
    history.close()
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      expect(shared.latest()).toBe(head)
      expect(readBuilds(j.db, 0).builds).toHaveLength(4)
    })))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 300000)

test.skipIf(!ready)("a clean mismatch blocks admission across restarts until a successful manual check", async () => {
  const dir = mkdtempSync("./test-clean-")
  const base = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(base)("src/value.c", "right")
    const check = { ...measured, patch, status: "passed" as const, score_before: 90, score_after: 100, reasons: [],
      review: { verdict: "natural" } }
    const head = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      const { id } = yield* shared.dispatch(job)
      yield* shared.integrate({ ...job, job: id, patch }, check)
      j.end(id, "passed", {})
      expect(shared.verificationDue()).toBe(true)
      const marker = resolve(base, "build/simulate-bug")
      writeFileSync(marker, "break only the clean build")
      expect((yield* Effect.exit(verify(j.db, base, image, false)))._tag).toBe("Failure")
      expect(shared.blocked()).toBe(true)
      rmSync(marker)
      return shared.latest()
    })))
    const history = new Database(historyPath(j.db), { readonly: true })
    const row = history.query<{ result: string }, []>("SELECT result FROM verification").get()!
    history.close()
    expect(JSON.parse(row.result)).toMatchObject({ revision: head, equal: false,
      differences: [{ unit: "demo", symbol: "demo", before: 100, after: 80 }] })
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      const { id } = yield* shared.dispatch(job)
      expect(yield* shared.integrate({ ...job, job: id, patch }, check)).toEqual({ reason: "verification failed" })
      expect(shared.latest()).toBe(head)
      yield* verify(j.db, base, image, true)
      expect(shared.blocked()).toBe(false)
      expect(shared.verificationDue()).toBe(false)
    })))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 180000)

test.skipIf(!ready)("import uses no worker session, keeps clues and gates unchecked work at the context limit", async () => {
  const dir = mkdtempSync("./test-import-")
  const base = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(base)("src/value.c", "right")
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      for (const verdict of ["nudge", "unsure"]) {
        const note = "External edit"
        const { id, snapshot } = yield* shared.dispatch({ ...job, origin: "import", note })
        const result = yield* work(job, id, j, { ...config, shared, ...snapshot, imported: { patch, note } },
          () => {}, [], async input => {
            expect(input.claim).toBe(note)
            return { text: JSON.stringify({ verdict, lines: ["right"], why: "Test." }),
              usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } }
          })
        expect(result.status).toBe(verdict === "nudge" ? "clue" : "held")
        const data = j.export(id)!
        expect(data.job.origin).toBe("import")
        expect(data.messages).toBeEmpty()
        expect(data.clues).toHaveLength(verdict === "nudge" ? 1 : 0)
        expect(data.integrations).toBeEmpty()
        expect(shared.latest()).toBe(snapshot.commit)
      }
      const { id, snapshot } = yield* shared.dispatch(job)
      const result = yield* work(job, id, j, { ...config, shared, ...snapshot, contextWindow: 1500 }, () => {}, [
        call("edit", { path: job.source, old: "base", replacement: "right" }), { text: "Done" }, { text: "Done" }
      ])
      expect(result.stoppedBy).toBe("context")
      expect(result.check?.integrated).toBe(shared.latest())
      expect(j.export(id)!.integrations).toHaveLength(1)
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 300000)

test.skipIf(!ready)("a three-way merge that absorbs an edit gets a fresh check and review", async () => {
  const dir = mkdtempSync("./test-recheck-")
  const base = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(base)
    const other = { symbol: "other", unit: "demo", source: "src/other.c" }
    const change = patch(other.source, "right")
    const combined = change + patch("src/value.c", "right")
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      const { id, snapshot } = yield* shared.dispatch({ ...job, origin: "import" })
      const previous = j.start(other)
      yield* shared.integrate({ ...other, job: previous, patch: change }, {
        ...measured, commit: shared.latest(), patch: change, status: "passed", score_before: 90, score_after: 100, reasons: [], review: { verdict: "natural" }
      })
      j.end(previous, "passed", {})
      const newest = shared.latest()
      const result = yield* work(job, id, j, { ...config, shared, ...snapshot,
        imported: { patch: combined, note: "Both changes" } }, () => {}, [])
      const data = j.export(id)!
      expect(data.integrations[0].result.reason).toBe("review changed patch")
      expect(data.checks.map(c => c.commit)).toEqual([snapshot.commit, newest])
      expect(data.reviews.map(c => c.commit)).toEqual([snapshot.commit, newest])
      expect(data.reviews[0].patch).toContain("src/other.c")
      expect(data.reviews[1].patch).not.toContain("src/other.c")
      expect(result.check?.integrated).toBe(shared.latest())
      expect(data.integrations[1].result.exact).toBe(2)
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test.skipIf(!ready)("the switch reuses a measured prefix, applies corrections and retries only open work", async () => {
  const dir = mkdtempSync("./test-switch-")
  const old = mkdtempSync(resolve(dir, "old-"))
  const next = resolve(dir, "new")
  const j = new Journal(resolve(dir, "test.db"))
  const verdicts = resolve(dir, "corrections.json"), plan = resolve(dir, "plan.json")
  try {
    const patch = fixture(old)
    cpSync(old, next, { recursive: true, verbatimSymlinks: true })
    prepare(j.db, old)
    const add = (target: typeof job, diff: string) => {
      const id = j.start(target)
      j.end(id, "passed", { check: {
        status: "passed", score_before: 90, score_after: 100, patch: diff, review: { verdict: "natural" }
      } })
      return id
    }
    const other = { symbol: "other", unit: "demo", source: "src/other.c" }
    const one = add(other, patch(other.source, "right"))
    const clue = add(job, patch("src/value.c", "forced"))
    writeFileSync(verdicts, JSON.stringify([{ job: clue, verdict: "nudge", why: "An extra alias" }]))
    await Effect.runPromise(prepareSwitch(j, next, image, verdicts, plan))
    expect(j.export(clue)?.job.status).toBe("passed")
    const bad = add(job, patch("src/value.c", "forced"))
    const two = add(job, patch("src/value.c", "right"))
    const abandoned = j.start(job)
    j.recover(() => false)
    const switched = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, next, image, undefined, verdicts, plan)
      const fresh = yield* shared.checkout
      expect(readFileSync(resolve(fresh.game, "src/other.c"), "utf8")).toBe("right\n")
      expect(readFileSync(resolve(fresh.game, "src/value.c"), "utf8")).toBe("right\n")
      expect(j.db.query("SELECT game FROM lead_settings").get()).toEqual({ game: next })
      expect(j.export(clue)?.job.status).toBe("clue")
      expect(j.export(clue)?.clues[0].why).toBe("An extra alias")
      expect(j.export(abandoned)?.job.status).toBe("interrupted")
      expect(j.export(bad)?.integrations[0].result.reason).toBe("made others worse")
      expect(j.export(two)?.result.check.integrated).toBe(shared.latest())
      expect(readBuilds(j.db, 0).builds.map(b => b.job)).toEqual(["", one, bad, two])
      return shared.latest()
    })))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, next, image, undefined, verdicts, plan)
      expect(shared.latest()).toBe(switched)
      expect(j.export(one)?.integrations).toHaveLength(1)
      expect(j.export(clue)?.clues).toHaveLength(1)
    })))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test.skipIf(!ready)("a correction exposes a new frame vote and queues both readers before readmission", async () => {
  const dir = mkdtempSync("./test-frame-correction-")
  const game = mkdtempSync(resolve(dir, "game-")), file = resolve(dir, "audit.json")
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(game)
    prepare(j.db, game)
    const save = (symbol: string, source: string, value: string) => {
      const id = j.start({ ...job, symbol, source })
      j.end(id, "passed", { check: { status: "passed", score_after: 100, patch: patch(source, value),
        ...(value === "frame-retry" && { source_review: true, warnings: ["original"], better: [], falls: [], fresh: true }),
        review: { verdict: "natural" } } })
      return id
    }
    const first = save("other", "src/other.c", "right")
    const moved = save("demo", "src/value.c", "frame-retry")
    writeFileSync(file, "[]")
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file)))
    expect(j.export(moved)!.result.check.integrated).toBeDefined()
    writeFileSync(file, JSON.stringify([{ job: first, verdict: "nudge", why: "Remove the alias." }]))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image, undefined, file)
      expect(j.export(moved)!.result.check.integrated).toBeUndefined()
      expect(j.export(moved)!.integrations.at(-1).result.reason).toBe("new frame part")
      const task = j.db.query<{ imported: string }, []>("SELECT imported FROM lead_target WHERE state='waiting'").get()!
      const imported = JSON.parse(task.imported)
      const { id, snapshot } = yield* shared.dispatch({ ...job, origin: "import" })
      let reads = 0
      const read = async (input: import("../review").Input) => {
        reads++
        expect(input.frame_parts).toMatchObject([{ id: "frame-a", evidence: expect.stringContaining("gameLoop") }])
        return { text: JSON.stringify({ verdict: "natural", class: "supported", lines: [], why: "Same job.",
          frame_parts: [{ id: "frame-a", fact: "Same receiver and value use.", where: "gameLoop" }] }),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
      }
      const result = yield* work(job, id, j, { ...config, ...snapshot, shared, imported }, () => {}, [], read, read)
      expect(reads).toBe(2)
      expect(result.check?.integrated).toBe(shared.latest())
    }).pipe(Effect.provide(AgentHost.layer))))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 60000)

test.skipIf(!ready)("an empty repeat audit accepts a new folder without republishing matches", async () => {
  const dir = mkdtempSync("./test-relocate-")
  const j = new Journal(resolve(dir, "test.db"))
  const old = mkdtempSync(resolve(dir, "game-")), next = resolve(dir, "new")
  const file = resolve(dir, "empty.json")
  try {
    const patch = fixture(old)("src/value.c", "right")
    cpSync(old, next, { recursive: true, verbatimSymlinks: true })
    prepare(j.db, old)
    const id = j.start(job)
    j.end(id, "passed", { check: { status: "passed", score_after: 100, patch, review: { verdict: "natural" } } })
    writeFileSync(file, "[]")
    const open = (game: string) => Effect.runPromise(Effect.scoped(
      sharedGame(j, game, image, undefined, file).pipe(Effect.map(shared => shared.latest()))))
    const first = await open(old)
    expect(() => prepare(j.db, next)).toThrow("Use the original ENGINE_GAME")
    expect(await open(next)).toBe(first)
    prepare(j.db, next)
    expect(j.export(id)?.integrations).toHaveLength(1)
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test.skipIf(!ready)("repeat audits withdraw only published nudges and recover a stale projection after a kill", async () => {
  const dir = mkdtempSync("./test-audit-")
  const j = new Journal(resolve(dir, "test.db"))
  const file = resolve(dir, "audit.json"), plan = resolve(dir, "plan.json")
  const old = resolve(dir, "old.sqlite")
  try {
    // Keep one original refusal. Removing the first match would now allow it.
    const other = { symbol: "other", unit: "demo", source: "src/other.c" }
    const change = (target: typeof job, patch: string) => {
      const id = j.start(target)
      j.end(id, "passed", { check: { status: "passed", score_after: 100, patch, review: { verdict: "natural" } } })
      return id
    }
    const original = mkdtempSync(resolve(dir, "prepared-"))
    const diff = fixture(original)
    prepare(j.db, original)
    const first = change(other, diff(other.source, "right"))
    const refused = change(job, diff("src/value.c", "forced"))
    const kept = change(job, diff("src/value.c", "right"))
    writeFileSync(file, "[]")
    const open = async (verdicts?: string, prepared?: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, original, image, undefined, verdicts, prepared)
      return shared.latest()
    })))
    const initial = await open(file)
    const reader = new Reader(j.db)
    const before = reader.read()
    const history = new Database(historyPath(j.db))
    verifications(history).begin(4, initial, false)({ revision: initial, equal: true, differences: [] })
    history.close()
    cpSync(historyPath(j.db), old)
    const audit = [{ job: first, verdict: "nudge", why: "Remove the forced alias", class: "trick",
      evidence: "Two names for one address", hint: "Check the getter", lines: ["src/other.c:1 right"] }]
    writeFileSync(file, JSON.stringify(audit))
    await Effect.runPromise(prepareSwitch(j, original, image, file, plan))
    expect(j.export(first)?.result.check.integrated).toBeDefined()
    expect(JSON.parse(readFileSync(plan, "utf8")).rows.map((r: { job: string }) => r.job)).toEqual([kept])
    const verifying = new Database(historyPath(j.db))
    const done = verifications(verifying).begin(4, initial, true)
    try {
      await expect(open(file, plan)).rejects.toThrow("Finish clean verification")
      expect(j.export(first)?.result.check.integrated).toBeDefined()
    } finally {
      done({ revision: initial, equal: true, differences: [] })
      verifying.close()
    }
    // Force the verifier's first write into the gap between approval and projection.
    const otherConnection = new Database(historyPath(j.db))
    otherConnection.run("PRAGMA busy_timeout=0")
    const event = j.event.bind(j)
    let locked = false
    j.event = (...args) => {
      if (args[1] === "switch") {
        try { otherConnection.run("BEGIN IMMEDIATE; ROLLBACK") }
        catch (error) {
          if (!(error instanceof Error && /locked|busy/i.test(error.message))) throw error
          locked = true
        }
      }
      event(...args)
    }
    const corrected = await open(file, plan).finally(() => { j.event = event; otherConnection.close() })
    expect(locked).toBe(true)
    expect(corrected).not.toBe(initial)
    expect(j.export(first)?.result.check.integrated).toBeUndefined()
    expect(j.export(first)?.job.status).toBe("clue")
    expect(j.export(kept)?.result.check.integrated).toBe(corrected)
    expect(j.export(refused)?.integrations).toHaveLength(1)
    const next = reader.read(before.cursor)
    expect(next.instance).not.toBe(before.instance)
    expect(next.rows.find(r => r.id === first)?.integration).toBeUndefined()
    expect(next.rows.find(r => r.id === first)?.reason).toBe(audit[0].why)
    expect(readBuilds(j.db, 0, undefined, 2)).toMatchObject({ beforeCorrection: 2, verification: { covered: 0 } })
    cpSync(old, historyPath(j.db))
    expect(readBuilds(j.db, 0, undefined, 2, next.correction?.generation).state).toBe("unavailable")
    await expect(Effect.runPromise(verify(j.db, original, image, true))).rejects.toThrow("corrected build history")
    expect(await open()).toBe(corrected)
    expect(readBuilds(j.db, 0).builds.map(b => b.job)).toEqual(["", kept])
    expect(await open(file, plan)).toBe(corrected)
    expect(j.export(first)?.clues).toHaveLength(1)
    expect(j.db.query("SELECT count(*) n FROM lead_target").get()).toEqual({ n: 0 })
    expect(j.export(first)?.result.check.review).toMatchObject({ class: "trick", hint: "Check the getter", lines: audit[0].lines })
    expect(j.history(other)).toContainEqual({ clue: expect.objectContaining({ lines: audit[0].lines }) })
    expect(j.status().find(r => r.id === first)).toMatchObject({ class: "trick" })
    writeFileSync(file, JSON.stringify([...audit, { job: kept, verdict: "nudge", why: "Forced register" }]))
    expect(await open(file)).toBe(readFileSync(resolve(original, "build/gc-base/revision"), "utf8").trim())
    expect(readBuilds(j.db, 0).builds).toHaveLength(1)
    expect(j.db.query("SELECT count(*) n FROM lead_target").get()).toEqual({ n: 0 })
    expect(j.export(first)?.clues).toHaveLength(1)
    // Reconsider a withdrawal only through a new import and a new review.
    j.db.run("INSERT INTO lead_target(unit,symbol,source,retry_of) VALUES (?,?,?,?)", [job.unit, job.symbol, job.source, kept])
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, original, image)
      const { id, snapshot } = yield* shared.dispatch({ ...job, origin: "import" })
      const support = "Verify the other caller"
      const imported = { patch: j.export(kept)!.result.check.patch, note: "Check again", support }
      const result = yield* work(job, id, j, { ...config, shared, ...snapshot, imported }, () => {}, [], async input => {
        expect(input.support?.claim).toBe(support)
        return { text: JSON.stringify({ verdict: "natural", lines: [], why: "Verified" }),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
      })
      expect(result.check).toMatchObject({ integrated: shared.latest(), support })
      expect(j.export(id)!.checks[0].support).toBe(support)
      expect(j.db.query("SELECT state FROM lead_target WHERE retry_of=?").get(kept)).toEqual({ state: "done" })
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

for (const change of ["void", "two", "deep"]) test.skipIf(!ready)(
  "correction checks a repair against its new parent: " + change, async () => {
    const dir = mkdtempSync("./test-correct-repair-")
    const game = mkdtempSync(resolve(dir, "game-"))
    const j = new Journal(resolve(dir, "test.db"))
    const file = resolve(dir, "audit.json"), plan = resolve(dir, "plan.json")
    try {
      const patch = fixture(game, false, true)
      prepare(j.db, game)
      j.end(j.start(job), "nothing", {})
      writeFileSync(file, "[]")
      const { first, repair } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const shared = yield* sharedGame(j, game, image, undefined, file)
        const publish = (symbol: string, patch: string, details = {}) => Effect.gen(function* () {
          const id = j.start({ ...job, symbol })
          const result = yield* shared.integrate({ ...job, symbol, job: id, patch }, {
            ...measured, status: "passed", patch, commit: shared.latest(), score_before: 90, score_after: 100,
            reasons: [], review: { verdict: "natural" }, ...details
          })
          expect(result).toHaveProperty("report")
          j.end(id, "passed", {})
          return id
        })
        const first = yield* publish("demo", patch("src/value.c", "right"))
        yield* publish("concurrent", patch("src/concurrent.cpp", change))
        const row = (name: string, to: number) => ({ unit: job.unit, function: name, change: "code", from: 90, to, code_errors_before: 7, code_errors_after: to === 100 ? 0 : 5 })
        const repair = yield* publish("other", patch("include/repair.h", "shared") + patch("src/other.c", "supported"), {
          repair: true, fresh: true, support: "Compare the four callers.", score_after: 95, worse: [],
          better: [row("other", 95), row("third", 95), ...[0, 1, 2, 3].map(i => row("match" + i, 100))],
          falls: [0, 1, 2].map(i => ({ ...row("fall" + i, !i && change === "deep" ? 89.5 : 89.91), bytes: 0 }))
        })
        return { first, repair }
      })))
      writeFileSync(file, JSON.stringify([{ job: first, verdict: "nudge", why: "Withdraw the prerequisite." }]))
      await Effect.runPromise(prepareSwitch(j, game, image, file, plan))
      const prepared = JSON.parse(readFileSync(plan, "utf8"))
      const [parent, corrected] = prepared.rows
      expect(corrected.job).toBe(repair)
      if (change === "void") {
        expect(corrected.result.rechecked.parent).toBe(parent.result.revision)
        expect(corrected.result.rechecked.better.map((r: { function: string }) => r.function)).not.toContain("match3")
      } else {
        expect(corrected.result.reason).toBe("repair gate failed")
        // A plan made before the new gate must not bypass it at restart.
        corrected.result = j.export(repair)!.integrations[0].result
        writeFileSync(plan, JSON.stringify(prepared))
      }
      await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file, plan)))
      const record = j.export(repair)!
      if (change === "void") expect(record.result.check.integrated).toBe(corrected.result.revision)
      else {
        expect(record.result.check.integrated).toBeUndefined()
        expect(record.result.stoppedBy).toBe("repair gate failed")
        expect(record.integrations.at(-1)?.result.reason).toBe("repair gate failed")
      }
      await Effect.runPromise(verify(j.db, game, image, true))
    } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
  }, 60000)

for (const change of ["kept", "lost"]) test.skipIf(!ready)("correction measures a repaired size and value on their new parent: " + change, async () => {
  const dir = mkdtempSync("./test-correct-size-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const file = resolve(dir, "audit.json"), plan = resolve(dir, "plan.json")
  try {
    const patch = fixture(game, false, true)
    prepare(j.db, game)
    j.end(j.start(job), "nothing", {})
    writeFileSync(file, "[]")
    const { first, repair } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image, undefined, file)
      const publish = (symbol: string, patch: string, details = {}) => Effect.gen(function* () {
        const id = j.start({ ...job, symbol })
        const result = yield* shared.integrate({ ...job, symbol, job: id, patch }, {
          ...measured, status: "passed", patch, commit: shared.latest(), score_before: 90, score_after: 100,
          reasons: [], review: { verdict: "natural" }, ...details
        })
        expect(result).toHaveProperty("report")
        j.end(id, "passed", {})
        return id
      })
      const first = yield* publish("demo", patch("src/value.c", "right"))
      yield* publish("concurrent", patch("src/concurrent.cpp", change))
      const repair = yield* publish("other", patch("src/other.c", "sized"), {
        repair: true, fresh: true, support: "The linker map.", score_after: 90, worse: [], better: [], falls: [],
        sizes: [{ unit: job.unit, function: "helper", map: 80, before: 88, now: 80, state: "repaired", callers: ["other"] }],
        values: [{ unit: job.unit, function: "reader", original: "1.0", before: "2.0", now: "1.0", state: "repaired" }]
      })
      return { first, repair }
    })))
    writeFileSync(file, JSON.stringify([{ job: first, verdict: "nudge", why: "Withdraw the prerequisite." }]))
    await Effect.runPromise(prepareSwitch(j, game, image, file, plan))
    const corrected = JSON.parse(readFileSync(plan, "utf8")).rows.at(-1)
    expect(corrected.job).toBe(repair)
    if (change === "kept") expect(corrected.result.rechecked.facts).toMatchObject([
      { function: "helper", state: "repaired" }, { function: "reader", state: "repaired" }])
    else expect(corrected.result.reason).toBe("repair gate failed")
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file, plan)))
    expect(!!j.export(repair)!.result.check.integrated).toBe(change === "kept")
    await Effect.runPromise(verify(j.db, game, image, true))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 60000)

test.skipIf(!ready)("an audit measures later dependencies again and reports a lost match before publication", async () => {
  const dir = mkdtempSync("./test-dependency-")
  const game = mkdtempSync(resolve(dir, "base-"))
  const j = new Journal(resolve(dir, "test.db"))
  const file = resolve(dir, "audit.json"), plan = resolve(dir, "plan.json")
  try {
    const patch = fixture(game)
    prepare(j.db, game)
    const ids = ["other", "demo"].map((symbol, i) => {
      const source = i ? "src/value.c" : "src/other.c"
      const id = j.start({ ...job, symbol, source })
      j.end(id, "passed", { check: { status: "passed", score_after: 100,
        patch: patch(source, i ? "dependent" : "right"), review: { verdict: "natural" } } })
      return id
    })
    writeFileSync(file, "[]")
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file)))
    writeFileSync(file, JSON.stringify([{ job: ids[0], verdict: "nudge", why: "Unnecessary copy" }]))
    await Effect.runPromise(prepareSwitch(j, game, image, file, plan))
    expect(JSON.parse(readFileSync(plan, "utf8")).rows[0]).toMatchObject({ job: ids[1], result: { reason: "target missed" } })
    expect(j.export(ids[1])?.result.check.integrated).toBeDefined()
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file, plan)))
    expect(j.export(ids[1])?.result.check.integrated).toBeUndefined()
    expect(j.export(ids[1])?.job.status).toBe("rejected")
    expect(readBuilds(j.db, 0).builds[1].result).toMatchObject({ reason: "target missed" })
    await Effect.runPromise(verify(j.db, game, image, true))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

for (const mode of ["natural", "nudge", "off"]) {
  test.skipIf(!ready)("search before a worker: " + mode, async () => {
    const dir = mkdtempSync("./test-search-")
    const base = mkdtempSync(resolve(dir, "game-"))
    const j = new Journal(resolve(dir, "test.db"))
    try {
      const value = mode === "nudge" ? "forced" : "right"
      const patch = fixture(base)("src/value.c", value)
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const shared = yield* sharedGame(j, base, image)
        const { id, snapshot } = yield* shared.dispatch(job)
        const open = (game: string) => Effect.gen(function* () {
          const box = yield* sandbox({ ...config, game }).pipe(Effect.orDie)
          return { ...box, exec: (argv: string[], input?: string, seconds?: number) =>
            argv[0] !== "/opt/gc/search" ? box.exec(argv, input, seconds) :
              Effect.succeed(JSON.stringify({ status: "matched", score: 100, score_before: 90, patch,
                edits: [{ path: job.source, old: "base", new: value }], text: "Tried a getter", helped: [] })) }
        })
        const result = yield* work(job, id, j, { ...config, shared, ...snapshot, open, search: mode !== "off" },
          () => {}, mode === "natural" ? [] : [
            call("read", { path: job.source }),
            call("edit", { path: job.source, old: "base", replacement: "right" }), finish, { text: "Done" }
          ], async input => {
            const forced = input.after.includes("forced")
            return { text: JSON.stringify({ verdict: forced ? "nudge" : "natural",
              lines: forced ? ["forced"] : [], why: forced ? "An unnecessary alias." : "A field matches." }),
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
          })
        const data = j.export(id)!
        expect(result.check?.integrated).toBe(shared.latest())
        expect(data.searches).toHaveLength(mode === "off" ? 0 : 1)
        expect(data.integrations).toHaveLength(1)
        expect(j.searchCount()).toBe(mode === "natural" ? 1 : 0)
        if (mode === "natural") {
          expect(data.job.origin).toBe("search")
          expect(data.messages).toBeEmpty()
          expect(data.checks[0].origin).toBe("search")
          expect(data.reviews[0].origin).toBe("search")
          expect(data.searches[0].solved).toBe(true)
        } else {
          expect(data.job.origin).toBeUndefined()
          expect(data.answers[0].text).toContain("base")
          if (mode === "nudge") {
            expect(data.reviews.map(r => r.verdict)).toEqual(["nudge", "natural"])
            const prompt = data.messages.find(m => m.role === "user").content[0].text
            expect(prompt).toContain("An unnecessary alias.")
            expect(prompt).toContain("100%, not applied")
            expect(prompt).toContain("+forced")
          }
        }
      })).pipe(Effect.provide(AgentHost.layer)))
    } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
  }, 120000)
}

test("a later import may append tries but cannot replace a byte, truncate or lose the log", async () => {
  const dir = mkdtempSync("./test-tries-")
  const j = new Journal(resolve(dir, "test.db"))
  const old = process.env.ENGINE_TRIES_LOG
  const path = resolve(dir, "tries.jsonl")
  const first = '{"body":"original"}\n'
  try {
    process.env.ENGINE_TRIES_LOG = path
    writeFileSync(path, first)
    const id = j.start(job)
    const original = await Effect.runPromise(importLog(j.db, "tick"))
    j.event(id, "import", original)
    expect(logArgs(original)).toEqual(["--log", "/tries/" + new Bun.CryptoHasher("sha256").update(first).digest("hex"), "--fact", "tick"])
    writeFileSync(path, first + first)
    const latest = await Effect.runPromise(importLog(j.db))
    expect(logArgs(latest)).toHaveLength(2)
    j.event(j.start(job), "import", latest)
    j.event(j.start(job), "import", original)
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const replay = yield* logDirectory(j.db, "replay")
      expect(readFileSync(resolve(replay!, logArgs(original)[1]!.slice(7)), "utf8")).toBe(first)
    })))
    for (const bytes of [first, first + first.replace("original", "altered!"), ""]) {
      writeFileSync(path, bytes)
      await expect(Effect.runPromise(importLog(j.db))).rejects.toThrow("missing or was cut")
    }
    delete process.env.ENGINE_TRIES_LOG
    await expect(Effect.runPromise(importLog(j.db))).rejects.toThrow("missing or was cut")
  } finally {
    if (old === undefined) delete process.env.ENGINE_TRIES_LOG
    else process.env.ENGINE_TRIES_LOG = old
    j.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const kind of ["exact", "code right", "size-only repair"]) test.skipIf(!ready)(
  "a held " + kind + " import only publishes after settlement and a new check on the moved base", async () => {
  const code_right = kind === "code right", repair = kind === "size-only repair"
  const dir = mkdtempSync("./test-held-")
  const old = process.env.ENGINE_TRIES_LOG
  const log = resolve(dir, "tries.jsonl")
  if (repair) {
    writeFileSync(log, '{"body":"original"}\n')
    process.env.ENGINE_TRIES_LOG = log
  }
  const base = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const change = fixture(base, false, true)
    const target = { ...job, source: "src/value.c" }
    const patch = repair ? change("src/other.c", "size-only") : change(target.source, code_right ? "stack" : "right")
    const support = "Check the named fact."
    const factsTool = factsKit(dir)
    const other = { ...job, source: "src/concurrent.cpp", symbol: "concurrent" }
    const advance = change(other.source, "done")
    prepare(j.db, base)
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, base, image)
      const { id, snapshot } = yield* shared.dispatch({ ...target, origin: "import" })
      const inputs: import("../review").Input[] = []
      const importedPatch = { patch, code_right, note: "test", ...(repair && { repair, support, fact: "include/repair.h:1" }) }
      const result = yield* work(target, id, j, { ...config, shared, ...snapshot, factsTool, imported: importedPatch },
        () => {}, [], async input => {
          inputs.push(structuredClone(input))
          return { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
            text: JSON.stringify({ verdict: "natural", why: "Verified.", lines: [] }) }
        }, async input => {
          inputs.push(structuredClone(input))
          return { usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 },
            text: JSON.stringify({ verdict: "nudge", why: input.codeRight ?? "No evidence.", lines: ["+right"] }) }
        })
      expect(inputs).toHaveLength(2)
      expect(inputs[1]).toEqual(inputs[0])
      if (repair) expect(inputs[1]).toMatchObject({
        repair: { sizes: 1, functions: 0, scoreAfter: 90 }, support: { claim: support },
        facts: { nearer: [], evidence: ["helper now matches its 80-byte map size."],
          warnings: ["An unfinished function uses another variable."] }
      })
      if (code_right) {
        expect(inputs[1].facts?.warnings).toEqual(["Wrong value in an unfinished function."])
        expect(inputs[1].codeRight).toContain("Inspect each scorer warning")
      }
      expect(result.status).toBe("held")
      expect(shared.latest()).toBe(snapshot.commit)
      expect(j.export(id)!.integrations).toBeEmpty()
      expect(held(j.db).total).toBe(1)
      if (code_right) expect(held(j.db).items[0].second.why).toContain("not exact")
      const previous = j.start(other)
      yield* shared.integrate({ ...other, job: previous, patch: advance }, {
        ...measured, commit: shared.latest(), patch: advance, status: "passed", score_before: 90, score_after: 100, reasons: [], review: { verdict: "natural" }
      })
      j.end(previous, "passed", {})
      const moved = shared.latest()
      expect(moved).not.toBe(snapshot.commit)
      if (repair) writeFileSync(log, '{"body":"appended"}\n', { flag: "a" })
      settle(j.db, id, "accept", "Independent audit confirmed the type.")
      expect(shared.latest()).toBe(moved)
      const queued = j.db.query<{ imported: string }, []>("SELECT imported FROM lead_target WHERE state='waiting'").get()!
      const imported = JSON.parse(queued.imported)
      expect(imported.from).toBe(id)
      expect(!!imported.code_right).toBe(code_right)
      if (repair) expect(imported).toMatchObject({ repair: true, support })
      const retry = yield* shared.dispatch({ ...target, origin: "import", from: imported.from })
      const done = yield* work(target, retry.id, j, { ...config, shared, ...retry.snapshot, factsTool, imported }, () => {}, [])
      if (repair) expect(importEvidence(j.db, retry.id)).toEqual(importEvidence(j.db, id))
      expect(j.export(retry.id)!.checks[0].commit).toBe(moved)
      expect(j.export(retry.id)!.reviews[0]).toMatchObject({ by: "audit", settledJob: id })
      expect(done.check?.score_after).toBe(repair ? 90 : code_right ? 99 : 100)
      if (repair) expect(j.export(retry.id)!.integrations[0].result).toMatchObject({ repair: true, changes: [] })
      expect(done.check?.integrated).toBe(shared.latest())
      expect(shared.latest()).not.toBe(moved)
      expect(held(j.db).total).toBe(0)
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally {
    if (old === undefined) delete process.env.ENGINE_TRIES_LOG
    else process.env.ENGINE_TRIES_LOG = old
    j.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 45000)

test.skipIf(!ready)("code gain uses both judges, stays open across restart and accepts a better import", async () => {
  const dir = mkdtempSync("./test-code-gain-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const target = { ...job, source: "src/value.c" }
  const file = resolve(dir, "import.json")
  try {
    const patch = fixture(game, false, true)
    prepare(j.db, game)
    const factsTool = factsKit(dir)
    const verdicts = resolve(dir, "verdicts.json"), plan = resolve(dir, "plan.json")
    j.end(j.start(target), "nothing", {})
    writeFileSync(verdicts, "[]")
    let second = ""
    for (const mode of ["worker", "import"]) {
      const worker = mode === "worker"
      const gain = { bytes: 100, before: worker ? 7 : 4, after: worker ? 4 : 2 }
      writeFileSync(file, JSON.stringify([{ ...target, note: "better", code_gain: true,
        patch: patch(target.source, "further").replace("-base", "-gain").replace(/^index .*\n/m, "") }]))
      const imported = worker ? undefined : (await Effect.runPromise(importJobs(file, game)))[0].imported
      if (!worker) expect(imported?.code_gain).toBe(true)
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const shared = yield* sharedGame(j, game, image, undefined, worker ? verdicts : undefined)
        const { id, snapshot } = yield* shared.dispatch(target)
        if (!worker) second = id
        let reads = 0
        const judge = async () => {
          reads++
          return { text: JSON.stringify({ verdict: "natural", lines: [], why: "Cleaner code." }),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
        }
        const result = yield* work(target, id, j, { ...config, shared, ...snapshot, factsTool, search: false,
          ...(imported && { imported }) }, () => {}, worker ? [
          call("edit", { path: target.source, old: "base", replacement: "gain" }), finish,
          call("edit", { path: target.source, old: "gain", replacement: "slight" }), finish, { text: "Done" }
        ] : [], judge, judge)
        const data = j.export(id)!
        expect(result.check).toMatchObject({ code_gain: true, fresh: true, integrated: shared.latest(), gain })
        expect(data.integrations).toMatchObject([{ result: { exact: 0, codeGain: { ...gain, parent: snapshot.commit } } }])
        expect(reads).toBe(2)
        if (worker) expect(j.db.query("SELECT rowid FROM event WHERE job=? AND kind='integration' AND rowid < (SELECT rowid FROM event WHERE job=? AND kind='write-up')").get(id, id)).toBeTruthy()
        expect(j.history(target)).toContainEqual({ codeErrorsBefore: gain.before, codeErrorsAfter: gain.after, revision: shared.latest() })
      })).pipe(Effect.provide(AgentHost.layer)))
      const catalog = new Catalog(j.db, game)
      expect(status(j.db, catalog).lastHour.scores).toMatchObject({ codeGain: worker ? 1 : 2, exact: 0 })
      expect(catalog.open(target)?.score).toBe(worker ? 96 : 98)
      await Effect.runPromise(verify(j.db, game, image, true))
    }
    writeFileSync(verdicts, JSON.stringify([{ job: second, verdict: "nudge", why: "Remove the second change." }]))
    await Effect.runPromise(prepareSwitch(j, game, image, verdicts, plan))
    expect(JSON.parse(readFileSync(plan, "utf8")).rows).toMatchObject([{ result: { exact: 0, codeGain: { before: 7, after: 4 } } }])
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, verdicts, plan)))
    expect(j.history(target)).toContainEqual(expect.objectContaining({ codeErrorsAfter: 4 }))
    await Effect.runPromise(verify(j.db, game, image, true))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test.skipIf(!ready)("code gain rejects small gains and exact imports before review and respects both judgments", async () => {
  const dir = mkdtempSync("./test-code-gain-refusals-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const target = { ...job, source: "src/value.c" }
  try {
    const patch = fixture(game, false, true)
    const factsTool = factsKit(dir)
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image)
      for (const mode of ["slight", "right", "nudge", "held"]) {
        const { id, snapshot } = yield* shared.dispatch({ ...target, origin: "import" })
        const eligible = mode === "nudge" || mode === "held"
        const imported = { patch: patch(target.source, eligible ? "gain" : mode), note: "Check", code_gain: true }
        let reads = 0
        const judge = async () => {
          const verdict = ++reads === (mode === "nudge" ? 1 : 2) ? "nudge" : "natural"
          return { text: JSON.stringify({ verdict, lines: ["gain"], why: "Read the code." }),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
        }
        const result = yield* work(target, id, j, { ...config, shared, ...snapshot, imported, factsTool }, () => {}, [], judge, judge)
        expect(shared.latest()).toBe(snapshot.commit)
        expect(reads).toBe(eligible ? 2 : 0)
        if (mode === "held") expect(result.status).toBe("held")
        if (mode === "slight") expect(result.check?.reasons.join(" ")).toContain("three code errors")
      }
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

for (const mode of ["worker", "import"]) test.skipIf(!ready)("code right via " + mode + " stays open through restart, correction and a later exact match", async () => {
  const dir = mkdtempSync("./test-code-right-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const target = { ...job, source: "src/value.c" }
  const file = resolve(dir, "verdicts.json"), plan = resolve(dir, "plan.json")
  try {
    const patch = fixture(game, false, true)
    prepare(j.db, game)
    j.end(j.start(target), "nothing", {})
    writeFileSync(file, "[]")
    const whole = patch(target.source, "stack")
    const incoming = resolve(dir, "incoming.json")
    writeFileSync(incoming, JSON.stringify([{ ...target, patch: whole, note: "new body", code_right: true }]))
    const [row] = await Effect.runPromise(importJobs(incoming, game))
    expect(row.imported.code_right).toBe(true)
    const factsTool = factsKit(dir)
    const edit = (path: string, old: string, replacement: string) => call("edit", { path, old, replacement })
    const other = { ...job, symbol: "concurrent", source: "src/concurrent.cpp" }
    const next = patch(other.source, "unrelated")
    const { id, previous } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image, undefined, file)
      const { id, snapshot } = yield* shared.dispatch(target)
      let previous = ""
      const result = yield* work(target, id, j, { ...config, shared, ...snapshot, factsTool, search: false,
        ...(mode === "import" && { imported: row.imported }) }, () => {}, mode === "import" ? [] : [
        edit(target.source, "base", "stack"), edit("src/other.c", "base", "extra"), finish,
        edit("src/other.c", "extra", "base"), finish, { text: "Done" }
      ], async input => {
        expect(input.codeRight).toContain("not exact")
        expect(input.codeRight).toContain("stack argument")
        expect(input.parts).toMatchObject([{ effect: "code", proves: [target.symbol] }])
        expect(input.patch).toBe(whole)
        previous = j.start(other)
        await Effect.runPromise(shared.integrate({ ...other, job: previous, patch: next }, {
          ...measured, commit: shared.latest(), patch: next, status: "passed", score_before: 90, score_after: 100, reasons: [], review: { verdict: "natural" }
        }))
        j.end(previous, "passed", {})
        return { text: JSON.stringify({ verdict: "natural", lines: [], why: "Register change." }),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
      })
      expect(result.check).toMatchObject({ code_right: true, fresh: true, stack_only: true, score_after: 99, integrated: shared.latest() })
      const data = j.export(id)!
      expect(data.integrations).toMatchObject([{ result: { exact: 1, codeRight: { unit: "demo", symbol: "demo", bytes: 100 } } }])
      expect(data.integrations[0].result.codeRight.parent).not.toBe(snapshot.commit)
      expect(data.reviews).toHaveLength(1)
      if (mode === "worker") expect(data.answers.find(a => a.name === "finish")?.text).toContain("src/other.c:1")
      return { id, previous }
    })).pipe(Effect.provide(AgentHost.layer)))
    const catalog = new Catalog(j.db, game)
    expect(status(j.db, catalog).lastHour.scores).toMatchObject({ codeRight: 1, exact: 1, repairs: 0 })
    expect(catalog.open(target)?.score).toBe(99)
    expect(add(j.db, catalog, { names: [target], note: "New frame evidence." }).added).toBe(1)
    await Effect.runPromise(verify(j.db, game, image, true))
    writeFileSync(file, JSON.stringify([{ job: previous, verdict: "nudge", why: "Withdraw the unrelated change." }]))
    await Effect.runPromise(prepareSwitch(j, game, image, file, plan))
    expect(JSON.parse(readFileSync(plan, "utf8")).rows).toMatchObject([{ job: id, result: { exact: 0, codeRight: { bytes: 100 } } }])
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file, plan)))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image)
      const { id, snapshot } = yield* shared.dispatch(target)
      expect(readFileSync(resolve(snapshot.game, target.source), "utf8")).toBe("stack\n")
      const supported = async (input: import("../review").Input) => {
        expect(input.stackOnly).toBe(true)
        return { classified: true, text: JSON.stringify({ class: "supported", lines: [], hint: "", why: "Verified the declaration." }),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
      }
      const result = yield* work(target, id, j, { ...config, shared, ...snapshot, search: false }, () => {}, [
        edit(target.source, "stack", "right"), finish, { text: "Done" }
      ], supported, supported)
      expect(result.check).toMatchObject({ score_after: 100, integrated: shared.latest() })
    })).pipe(Effect.provide(AgentHost.layer)))
    catalog.refresh()
    expect(catalog.open(target)).toBeUndefined()
    expect(catalog.progress().exact).toBe(1)
    await Effect.runPromise(verify(j.db, game, image, true))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

test.skipIf(!ready)("code right ignores a false frame hint, requires undo evidence and accepts only a natural verdict", async () => {
  const dir = mkdtempSync("./test-code-right-refusals-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const j = new Journal(resolve(dir, "test.db"))
  const target = { ...job, source: "src/value.c" }
  try {
    const patch = fixture(game, false, true)
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const shared = yield* sharedGame(j, game, image)
      for (const mode of ["wrong diff", "disabled", "untagged", "unsure", "nudge"]) {
        const { id, snapshot } = yield* shared.dispatch({ ...target, origin: "import" })
        const imported = { patch: patch(target.source, mode === "wrong diff" ? "near" : "stack"), note: "check",
          code_right: mode !== "untagged" }
        const result = yield* work(target, id, j, { ...config, shared, ...snapshot, imported,
          factsTool: mode === "disabled" ? "false" : factsKit(dir) }, () => {}, [], async () => ({
            text: JSON.stringify({ verdict: mode, lines: ["extra"], why: "Check the body." }),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
          }))
        expect(shared.latest()).toBe(snapshot.commit)
        expect(j.export(id)!.reviews).toHaveLength(["unsure", "nudge"].includes(mode) ? 1 : 0)
        if (mode === "wrong diff") expect(result.check?.reasons.join(" ")).toContain("Stock MWCC")
        if (mode === "disabled") expect(result.check?.reasons.join(" ")).toContain("facts tool disabled")
        if (mode === "untagged") expect(result.check?.code_right).toBeUndefined()
      }
    })).pipe(Effect.provide(AgentHost.layer)))
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 60000)

test.skipIf(!ready)("owner allows one frame loss on an exact import across a moved base, correction and clean build", async () => {
  const dir = mkdtempSync("./test-owner-")
  const game = mkdtempSync(resolve(dir, "game-"))
  const file = resolve(dir, "import.json")
  const j = new Journal(resolve(dir, "test.db"))
  try {
    const patch = fixture(game, true)
    const allow = { by: "Owner", words: "Accept the frame change.",
      rows: [{ unit: "demo", function: "exact", to: 99.99, change: "frame" }] }
    writeFileSync(file, JSON.stringify([{ ...job, note: "Fix the pair.", patch: patch("src/value.c", "lost"), allow }]))
    prepare(j.db, game)
    const other = { ...job, symbol: "other", source: "src/other.c" }
    const previous = j.start(other)
    const catalog = new Catalog(j.db, game)
    const id = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const [{ imported }] = yield* importJobs(file, game)
      writeFileSync(file, "[]")
      const shared = yield* sharedGame(j, game, image, undefined, file)
      const { id, snapshot } = yield* shared.dispatch({ ...job, origin: "import" })
      const advance = patch(other.source, "right")
      const check = { ...measured, commit: shared.latest(), patch: advance, status: "passed" as const, score_before: 90, score_after: 100,
        fresh: true, reasons: [], review: { verdict: "natural" } }
      const candidate = { ...other, job: previous, patch: advance }
      expect((yield* Effect.exit(shared.integrate(candidate, { ...check, allow: imported.allow! })))._tag).toBe("Failure")
      yield* shared.integrate(candidate, check)
      j.end(previous, "passed", {})
      const parent = shared.latest()
      expect(parent).not.toBe(snapshot.commit)
      const inputs: import("../review").Input[] = []
      const judge = async (input: import("../review").Input) => {
        inputs.push(input)
        return { text: JSON.stringify({ verdict: "natural", lines: [], why: "Verified." }),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }
      }
      const result = yield* work(job, id, j, { ...config, shared, ...snapshot, imported }, () => {}, [], judge, judge)
      expect(inputs.map(i => i.allow)).toEqual(Array(2).fill(expect.stringContaining("The owner allows these falls: ")))
      expect(result.check).toMatchObject({ allow, integrated: shared.latest() })
      expect(j.export(id)?.integrations[0]).toMatchObject({ parent, result: { rechecked: { parent } } })
      j.end(id, "passed", result)
      return id
    })).pipe(Effect.provide(AgentHost.layer)))
    expect(status(j.db, catalog).lastHour.scores).toMatchObject({ gained: 3, lost: 1 })
    expect(catalog.open({ unit: "demo", symbol: "exact" })?.score).toBe(99.99)
    writeFileSync(file, JSON.stringify([{ job: previous, verdict: "nudge", why: "Withdraw the other patch." }]))
    await Effect.runPromise(Effect.scoped(sharedGame(j, game, image, undefined, file)))
    await Effect.runPromise(verify(j.db, game, image, true))
    expect(status(j.db, catalog).game.exact).toBe(2)
    expect(inspect(j.db, id)).toMatchObject({ gained: 2, lost: 1 })
    expect(catalog.open({ unit: "demo", symbol: "exact" })?.score).toBe(99.99)
    // A forged check cannot authorize a correction or clean replay.
    j.db.run("UPDATE job SET result=json_set(result,'$.check.allow.words','forged') WHERE id=?", [id])
    writeFileSync(file, "[]")
    await expect(Effect.runPromise(prepareSwitch(j, game, image, file, resolve(dir, "plan.json"))))
      .rejects.toThrow("Missing or inconsistent import approval")
    j.db.run("UPDATE event SET kind='message' WHERE job=? AND kind='import'", [id])
    await expect(Effect.runPromise(verify(j.db, game, image, true))).rejects.toThrow("Missing or inconsistent import approval")
  } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
}, 120000)

for (const header of ["wrong-value", "fewer-votes", "unmoved"]) test.skipIf(!ready)(
  "an exact match checks facts on a moved header, keeping the original frame decision: " + header, async () => {
    const dir = mkdtempSync("./test-moved-match-")
    const game = mkdtempSync(resolve(dir, "game-"))
    const j = new Journal(resolve(dir, "test.db"))
    try {
      const patch = fixture(game, false, true)
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const shared = yield* sharedGame(j, game, image)
        const other = { ...job, symbol: "concurrent", source: "src/concurrent.cpp" }
        const before = shared.latest()
        const incoming = patch("include/repair.h", header) + patch(other.source, "right")
        const check = { ...measured, status: "passed" as const, score_before: 90, score_after: 100, reasons: [],
          commit: before, review: { verdict: "natural" } }
        const previous = j.start(other)
        const { id } = yield* shared.dispatch(job)
        expect(yield* shared.integrate({ ...other, job: previous, patch: incoming },
          { ...check, patch: incoming })).toHaveProperty("report")
        j.end(previous, "passed", {})
        const parent = shared.latest()
        const edit = patch("src/value.c", "right")
        const result = yield* shared.integrate({ ...job, job: id, patch: edit }, { ...check,
          commit: header === "unmoved" ? parent : before, patch: edit, support: "Verify the caller." }, ["--tries", "20"])
        if (header === "wrong-value") {
          expect(result).toEqual({ reason: "wrong value or name on the current game" })
          expect(shared.latest()).toBe(parent)
        } else expect(result).toMatchObject({ exact: 2 })
      })))
    } finally { j.db.close(); rmSync(dir, { recursive: true, force: true }) }
  }, 60000)
