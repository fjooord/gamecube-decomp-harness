"""Proof 2 of the contract: what `gc check` answers. Runs in a sandbox on a game prepared at 103286f4, the parent of two real improvements:
python3 checks.py GC [CASE...]
"""
import json, os, re, shutil, subprocess, sys, time

from real import gc

tool = sys.argv[1]
NEXT = "15ffa7ee5fa9a29f19189bc630e52a0c7d056ae4"
CARD, CARD_H = "src/System/CardManager.cpp", "include/System/CardManager.hpp"
JUMP, SLIP = "src/Player/MarioJump.cpp", "\tif (mStatusTimer > 120 && mPosition.y - mGroundHeight > 500.0f)\n"
GUIDE, SHOW = "src/GC2D/Guide.cpp", "\tunk128[0]->getPane()->show();\n\tunk128[1]->getPane()->show();\n"
PHYSICS, FLOOR, GROUND = "src/Player/MarioPhysics.cpp", "\t\tf32 floorY;\n", "\t\tconst TBGCheckData* ground;\n"
WANWAN, TARGET, CLAMP = "src/Enemy/bosswanwan.cpp", "\tJGeometry::TVec3<f32> pos = mCurrentTarget.getPoint();\n\n\tpos.sub(mPosition);\n", "diff = (diff > -turnSpeed) ? diff : -turnSpeed;"
FRAME, OWN = "only the stack frame supports this edit", "calls `getPosition()` for `mPosition`, a field of its own class"
POINT, POSITION = "include/Enemy/PathNode.hpp", "\t\t\treturn unk0->getPosition();\n\n\t\treturn unk4;\n"
HOOK, GRAPH = "src/Enemy/riccohook.cpp", "self->unk124->unk0 == nullptr || self->unk124->unk0->isDummy()"
ANIMALS, ANIMALS_H, CLIP = "src/Animal/AnimalManager.cpp", "include/Animal/AnimalManager.hpp", "clipEnemies__18TAnimalManagerBaseFPQ26JDrama9TGraphics"
OBJECT, LAYER = "include/MoveBG/MapObjBase.hpp", "getState of include/MoveBG/MapObjBase.hpp"
SHADOW, TRACER = "src/Enemy/enemyMario.cpp", "\tTGraphTracer* getTracer() { return unk124; }\n"
CAN_JUMP = """bool TEnemyMario::canJumpToNode() const
{
	int nodeIndex = mEMario->getGraph()->findNearestNodeIndex(
	    mPosition, TRailNode::FLAG_ALL);
	return mEMario->getGraph()
	    ->getGraphNode(nodeIndex)
	    .getRailNode()
	    ->checkFlag(TRailNode::FLAG_JUMP_END);
}
"""
GESSO, CONTAINER, CALL = "src/Enemy/bossgesso.cpp", "void TBossGesso::performInContainer(u32, JDrama::TGraphics*) { }\n", "\t\tif (cue & CUE_CALC_ANIM) {\n\t\t\tif (static_cast<THitActor*>(\n"
LINK, HANACHAN = "linkSelect__6TGuideFv", "src/Enemy/BossHanachanAnm.cpp"
JGEOMETRY = "libs/JSystem/include/JSystem/JGeometry"
VEC3, MATRIX, PLUS = f"{JGEOMETRY}/JGVec3.hpp", f"{JGEOMETRY}/JGMatrix44.hpp", "\tTVec3 operator+(const TVec3& other) const\n\t{\n\t\tTVec3 result = *this;\n"
TURTLE, FIRE, MOVE = "src/Enemy/tamaNoko.cpp", "src/Enemy/hinokuri2.cpp", "isCollidMove__9TTamaNokoFP9THitActor"
WRONG_STATE = "\t\treturn true;\n\n\tif (mSpine->getCurrentNerve() == &TNerveTamaNokoSleep::theNerve()) {\n"
SHADE, SHADE_HEAD = "src/MarioUtil/ShadowUtil.cpp", "TModelShadow::TModelShadow(SDLModelData* param_1, void* param_2, int param_3) {\n"
SHADE_TABLES = "\tconst f32 signX[4] = { 1.0f, 1.0f, -1.0f, -1.0f };\n\tconst f32 signZ[4] = { 1.0f, -1.0f, 1.0f, -1.0f };\n"
FALL = "} else if (%s) {\n\t\t\tSMSGetMarDirector()->fireStartDemoCamera(\n\t\t\t    \"bgeso_fall_camera2\","
LOAD_SHADE = "load__19TMBindShadowManagerFR20JSUMemoryInputStream"
SUPPORT = "include/Enemy/PathNode.hpp:50 in 15ffa7ee reads the field itself"
INIT = "filledInitData___12TCardManagerFP12CARDFileInfo"
GATE, READS = "src/Map/MapEventDolpic.cpp", "\tstream >> unused;\n\tstream >> mMarioStartAngle;\n"
JPA, LENGTHS = "libs/JSystem/src/JParticle/JPAMath.cpp", "JPAGetSVecElement(MtxPtr, JGeometry::TVec3<f32>&) { }"
NPC, SET_FLAG = "include/NPC/NpcBase.hpp", "\tvoid onUnk1D8(u32 flag) { unk1D8 |= flag; }\n"
KEEP = "EnumNpcStopMotionBlendOnOff blend)\n\t{\n\t\tmKind    = anm;\n\t\tmBlendOn = blend != NPC_STOP_MOTION_BLEND_OFF;\n"
LONG, LONG_END = "JPAGetRMtx", "VecElement__FPA4_fPA4_fRQ29JGeometry8TVec3<f>RQ29JGeometry8TVec3<f>"
ALLOW, WANDER = "/tmp/allow.json", "execute__19TNerveRHGraphWanderCFP24TSpineBase<10TLiveActor>"
git = lambda *a: subprocess.run(["git", *a], cwd="/work", capture_output=True, text=True, check=True).stdout


def ask_for_the_right_state():
    """The report has this function at 100%, because it does not compare the names that an instruction uses."""
    edit(TURTLE, WRONG_STATE, WRONG_STATE.replace("Sleep", "Down"))


def improve():
    git("checkout", NEXT, "--", CARD, CARD_H)
    git("reset", "-q")


def call_the_length_function():
    """The linker map has the function, and its body stands in two others."""
    names = ("param_3", "scale")
    text = open(f"/work/{JPA}", encoding="utf-8").read()
    row = lambda k: f"param_1[0][{k}] * param_1[0][{k}] + param_1[1][{k}] * param_1[1][{k}]\n\t          + param_1[2][{k}] * param_1[2][{k}]"
    body = "".join(f"\t{'f32 ' if k == 0 else ''}sum = {row(k)};\n\tparam_2.{x} = std::sqrtf(sum);\n" for k, x in enumerate("xyz"))
    text = text.replace(LENGTHS, "JPAGetSVecElement(MtxPtr param_1, JGeometry::TVec3<f32>& param_2)\n{\n" + body + "}")
    for name in names:
        text, n = re.subn(r"\t%s\.x = std::sqrtf\(.*?\t%s\.z = std::sqrtf\(.*?\);\n" % (name, name), f"\tJPAGetSVecElement(param_1, {name});\n", text, count=1, flags=re.S)
        assert n == 1, name
    open(f"/work/{JPA}", "w", encoding="utf-8").write(text)


def edit(path, old, new):
    text = open(f"/work/{path}", encoding="utf-8").read()
    assert text.count(old) >= 1, (path, old)
    open(f"/work/{path}", "w", encoding="utf-8").write(text.replace(old, new, 1))


def read_the_field():
    """An inline function that many files paste in. The temporary of getPosition() is too much in 11 functions."""
    edit(POINT, POSITION, POSITION.replace("getPosition()", "mPosition"))


def allow(to, function=WANDER):
    """The list of the falls that a person allowed."""
    with open(ALLOW, "w", encoding="utf-8") as f:
        json.dump([{"unit": "mario/Enemy/riccohook", "function": function, "to": to, "change": "frame", "by": "a person"}], f)


def mend_the_hook():
    """The one finished function that falls with it."""
    edit(HOOK, GRAPH, GRAPH.replace("self->unk124->unk0", "self->getTracer()->getGraph()"))


def add_a_layer():
    """A getter behind a getter. It only makes room in the frames of 13 functions."""
    edit(OBJECT, "\tbool isState(u32 v) { return mState == v ? true : false; }\n", "\tu16 getState() const { return mState; }\n\tbool isState(u32 v) { return getState() == v ? true : false; }\n")


def change_two_operators():
    """The one of the vector only moves frames. The one of the matrix does nothing here."""
    edit(VEC3, PLUS, PLUS.replace("TVec3 result = *this;", "TVec3 first = *this;\n\t\tTVec3 result = first;"))
    edit(MATRIX, "\toperator ArrType*() { return mMtx; }", "\toperator ArrType*() { return (ArrType*)this; }")


def add_getters_to_a_repair():
    """A repair of emWalkGraph, and three shared changes beside it that only move frames: getGraphNode() with 14 users, canJumpToNode() with
    another result, and the checkFlag() that only this one calls."""
    edit("include/Enemy/Enemy.hpp", TRACER, TRACER + "\tTGraphWeb* getGraph() const { return unk124->getGraph(); }\n\tTGraphNode& getGraphNode(int i) const\n\t{\n\t\treturn getGraph()->getGraphNode(i);\n\t}\n")
    edit("include/Enemy/Enemy.hpp", "#include <Enemy/PathNode.hpp>\n", "#include <Enemy/PathNode.hpp>\n#include <Enemy/Graph.hpp>\n")
    edit("include/Enemy/EnemyMario.hpp", "\tBOOL canJumpToNode() const;", "\tbool canJumpToNode() const;")
    edit("include/Enemy/Graph.hpp", "\t/* 0x0 */ S16Vec mPosition;", "\tu32 checkFlag(u32 flag) const { return mFlags & flag; }\n\n\t/* 0x0 */ S16Vec mPosition;")
    text = open(f"/work/{SHADOW}", encoding="utf-8").read()
    text, n = re.subn(r"mEMario->getTracer\(\)\s*->getGraph\(\)\s*->getGraphNode\(", "mEMario->getGraphNode(", text)
    text, m = re.subn(r"// TODO: wrong, fake!\nstatic inline .*?\nBOOL TEnemyMario::canJumpToNode.*?\n}\n", CAN_JUMP, text, flags=re.S)
    text, k = re.subn(r"\tu16 angle = matan\(goal\.z - mPosition\.z, goal\.x - mPosition\.x\);", "\tf32 dx    = goal.x - mPosition.x;\n\tf32 dz    = goal.z - mPosition.z;\n\tu16 angle = matan(dz, dx);", text)
    assert (n > 10, m, k) == (True, 1, 1), (n, m, k)
    open(f"/work/{SHADOW}", "w", encoding="utf-8").write(text)


def name_the_cycle(text):
    """shinePattern() is too short by 44 bytes: the original calculates the cycle as a float."""
    edit(GUIDE, "\tint phase = frame % period;\n\tif (phase == 0)\n\t\tpane->setPanePosition(period / 2, JUTPoint(0, 0), JUTPoint(0, -5),", f"\t{text};\n\tint phase = frame % period;\n\tif (phase == 0)\n\t\tpane->setPanePosition(period / 2, JUTPoint(0, 0), JUTPoint(0, -5),")
    edit(GUIDE, "frame % (period * 2) < 130", "frame % cycle < 130")


def ask_the_node_for_a_bool():
    """canJumpToNode() has 112 bytes, and 108 in the original: a bool that is compared with 0."""
    edit("include/Enemy/EnemyMario.hpp", "\tBOOL canJumpToNode() const;", "\tbool canJumpToNode() const;")
    edit(SHADOW, "BOOL TEnemyMario::canJumpToNode() const", "bool TEnemyMario::canJumpToNode() const")
    edit(SHADOW, "\t    .checkFlag(TRailNode::FLAG_JUMP_END);\n}", "\t    .checkFlag(TRailNode::FLAG_JUMP_END) != 0;\n}")


def fill_the_container(called):
    """performInContainer() is empty. Its 256 bytes stand written out in perform()."""
    text = open(f"/work/{GESSO}", encoding="utf-8").read()
    at = text.index(CALL)
    body = text[at : text.index("\t\treturn;\n", at)]
    if called:
        edit(GESSO, body, "\t\tperformInContainer(cue, graphics);\n")
    edit(GESSO, CONTAINER, CONTAINER.replace("u32,", "u32 cue,").replace("*) { }\n", "* graphics)\n{\n") + re.sub("^\t", "", body, flags=re.M) + "}\n")


def call_getters_of_the_animals():
    edit(ANIMALS_H, "\tvoid loadSaveParams_(const char*);\n", "\tvoid loadSaveParams_(const char*);\n\tf32 getViewClipNear() const { return mViewClipNear; }\n\tconst f32& getViewClipFar() const { return *mViewClipFarPtr; }\n")
    edit(ANIMALS, "mViewClipNear, *mViewClipFarPtr", "getViewClipNear(), getViewClipFar()")
    edit(ANIMALS, "actor->mPosition;", "actor->getPosition();")


def change_right_after_the_checkout():
    """Another text of the same length in the second of the checkout. The length and the time then tell git nothing."""
    for _ in range(9):
        os.remove(f"/work/{CARD}")
        git("checkout", "-q", "HEAD", "--", CARD)
        edit(CARD, "{ issue(CMD_FORMAT); }", "{ issue(CMD_CREATE); }")
        if int(os.stat(f"/work/{CARD}").st_mtime) == int(os.stat("/work/.git/index").st_mtime):
            break
    time.sleep(1.1)


def forget_people():
    """A history that has only the base, as when the game starts from another repository."""
    base = git("rev-parse", "HEAD").strip()
    shutil.move("/work/.git", "/tmp/whole.git")
    git("init", "-q")
    git("config", "core.checkStat", "minimal")
    git("fetch", "-q", "--depth", "1", "file:///tmp/whole.git", base)
    # Only HEAD and the index: a file that git writes again is new for ninja.
    git("update-ref", "--no-deref", "HEAD", base)
    git("reset", "-q")


def remember_people():
    if os.path.exists("/tmp/whole.git"):
        shutil.rmtree("/work/.git")
        shutil.move("/tmp/whole.git", "/work/.git")


def says(answer, *parts):
    text = "\n".join(answer["reasons"])
    return answer["status"] == "rejected" and all(p in text for p in parts)


def sizes(a):
    return [(s["function"].split("__")[0], s["state"], s["before"], s["now"], s["map"]) for s in a["sizes"]]


def proves_the_getter(a):
    return any("calls `getViewClipNear()`" in w and "with `mViewClipNear` in its place" in w and CLIP in w for w in a["warnings"]) and not any("getViewClipNear" in r for r in a["reasons"])


CASES = {
    "an untouched tree": (lambda: None, lambda a: a["status"] == "nothing" and a["files"] == [] and a["patch"] == ""),
    "a real improvement (upstream 15ffa7ee, CardManager)": (improve, lambda a: a["status"] == "passed" and a["score_after"] > a["score_before"] and a["patch"].startswith("diff --git") and not a["worse"] and not a["warnings"]),
    "the same, and beside it a change that only moves a frame": (
        lambda: (improve(), edit(GATE, READS, "\tstream >> unused >> mMarioStartAngle;\n")),
        lambda a: a["status"] == "passed" and a["parts_measured"] and [(p["file"], p["same_edit_proved_in"]) for p in a["frame_parts"]] == [(GATE, [])] and a["frame_parts"][0]["moves"] == 1
        and a["evidence"][0].startswith(f"Only the stack frame supports this, no other fact is given: part {a['frame_parts'][0]['id']}, {GATE}:")
        and {p["effect"] for p in a["parts"]} >= {"code", "frame"} and len({p["id"] for p in a["parts"]}) == len(a["parts"]),
        ["--parts"],
    ),
    "one edit in two functions: code needs it in one, and it only moves the frame of the other": (
        call_the_length_function,
        lambda a: a["status"] == "passed" and [(p["exact"], p["moves"]) for p in a["frame_parts"]] == [([LONG + "ST" + LONG_END], 1)] and any(f.startswith(LONG + "TVec") for f in a["frame_parts"][0]["same_edit_proved_in"]),
        ["--function", LONG + "TVecElement__FPA4_fPA4_fRQ29JGeometry8TVec3<f>"],
    ),
    "one new name in two methods of a header: code needs one, and the other one only moves frames": (
        lambda: (edit(NPC, KEEP, KEEP.replace("blend)", "value)").replace("blend != NPC_STOP_MOTION_BLEND_OFF", "value")), edit(NPC, SET_FLAG, "\tvoid onUnk1D8(u32 flag)\n\t{\n\t\tint value = flag;\n\t\tunk1D8 |= value;\n\t}\n")),
        lambda a: a["status"] == "passed" and [(p["exact"], p["moves"]) for p in a["frame_parts"]] == [([], 2)] and "unk1D8" in a["frame_parts"][0]["hunk"] and "mBlendOn" not in a["frame_parts"][0]["hunk"]
        and sorted(p["effect"] for p in a["parts"]) == ["code", "frame"],
        ["--function", "requestNpcAnm___8TBaseNPCF14EnumNpcAnmKind27EnumNpcStopMotionBlendOnOff", "--parts"],
    ),
    "a change that only moves a frame, alone: refused, and measured all the same": (
        lambda: edit(GATE, READS, "\tstream >> unused >> mMarioStartAngle;\n"),
        lambda a: says(a, FRAME) and len(a["reasons"]) == 1 and a["parts_measured"] and [p["file"] for p in a["frame_parts"]] == [GATE],
    ),
    "the same, badly formatted": (
        lambda: (improve(), edit(CARD, "void TCardManager::format() { issue(CMD_FORMAT); }", "void   TCardManager::format( ) {\n issue( CMD_FORMAT ) ; }")),
        lambda a: a["status"] == "passed" and a["formatted"] == [CARD],
    ),
    "the improvement, and a neighbor in the same file that breaks": (
        lambda: (improve(), edit(CARD, "{ issue(CMD_FORMAT); }", "{ issue(CMD_FORMAT); issue(CMD_CREATE); }")),
        lambda a: says(a, "format__12TCardManagerFv in mario/System/CardManager went from 100%") and a["better"] and a["worse"],
    ),
    "the improvement, and a header that breaks other files": (
        lambda: (improve(), edit("include/Strategic/LiveActor.hpp", "{ return mLiveFlag & flag; }", "{ return (mLiveFlag >> 1) & flag; }")),
        lambda a: a["status"] == "rejected" and len({w["unit"] for w in a["worse"]}) > 5,
    ),
    "a change of the same length right after the checkout": (change_right_after_the_checkout, lambda a: a["files"] == [CARD] and says(a, "format__12TCardManagerFv in mario/System/CardManager went from 100%")),
    "a comment only": (lambda: edit(CARD, "void TCardManager::format()", "// a comment\nvoid TCardManager::format()"), lambda a: a["status"] == "nothing" and a["files"] == [CARD]),
    "an array that only moves the stack": (
        lambda: edit(CARD, "\tint sector = decideUseSector(param_1);\n", "\tu8 room[8];\n\tint sector = decideUseSector(param_1);\n"),
        lambda a: says(a, "the padding array `room`", "only the stack frame supports this edit"),
    ),
    "an inline getter that only moves the stack, to 100%": (
        lambda: edit(JUMP, SLIP, SLIP.replace("mPosition", "getPosition()")),
        lambda a: says(a, OWN, FRAME) and len(a["reasons"]) == 2 and [b["function"] for b in a["better"]] == ["slipFalling__6TMarioFv"] and a["better"][0]["to"] == 100,
    ),
    "a new variable that moves the stack the same way, to 100%": (
        lambda: edit(JUMP, SLIP, "\tu32 room = 0;\n" + SLIP),
        lambda a: says(a, "MarioJump.cpp:679 adds the local `room`, and nothing reads it", FRAME) and len(a["reasons"]) == 2 and a["better"][0]["to"] == 100,
    ),
    "a loop in place of two equal lines that moves the stack, to 100%": (
        lambda: edit(GUIDE, SHOW, "\tfor (int i = 0; i < 2; ++i)\n\t\tunk128[i]->getPane()->show();\n"),
        lambda a: says(a, FRAME) and len(a["reasons"]) == 1 and a["better"][0]["to"] == 100 and a["falls"] == [],
    ),
    "two declarations that change places, and the original has both variables there": (
        lambda: edit(PHYSICS, FLOOR + GROUND, GROUND + FLOOR),
        lambda a: a["status"] == "passed" and a["better"][0]["to"] == 100 and len(a["evidence"]) == 1 and "`ground` is declared before `floorY`" in a["evidence"][0],
    ),
    "the same, and a getter": (
        lambda: (edit(PHYSICS, FLOOR + GROUND, GROUND + FLOOR), edit(JUMP, SLIP, SLIP.replace("mPosition", "getPosition()"))),
        lambda a: says(a, OWN, FRAME) and len(a["reasons"]) == 2 and len(a["better"]) == 2 and a["evidence"] == [],
    ),
    "an inline getter that only moves the stack, and no function is at 100%": (
        lambda: edit("src/Player/MarioRun.cpp", "&& mWaterGun->isEmitting()", "&& getWaterGun()->isEmitting()"),
        lambda a: says(a, "MarioRun.cpp:", "calls `getWaterGun()` for `mWaterGun`, a field of its own class", FRAME) and len(a["reasons"]) == 2,
    ),
    "one change that puts the places right in 11 functions, after 20 tries": (
        lambda: (read_the_field(), mend_the_hook()),
        lambda a: a["status"] == "passed" and a["worse"] == [] and len(a["falls"]) == 19 and all(f["to"] < f["from"] < 100 and f["change"] == "frame" for f in a["falls"])
        and {b["change"] for b in a["better"]} == {"frame"} and 5 < sum(b["family"] is not None for b in a["better"]) < len(a["better"])
        and "11 of 28 functions with a wrong place come right by place (6 without copies)" in a["evidence"][0] and "after 20 tries" in a["evidence"][0]
        and len(a["evidence"]) <= 12 and sum(map(len, a["evidence"])) < 2400,
        ["--tries", "20"],
    ),
    "the same, and nobody says how many tries it took": (
        lambda: (read_the_field(), mend_the_hook()),
        lambda a: says(a, FRAME, "the limit is once in 50", "so 200 are assumed") and a["falls"] == [] and len(a["worse"]) == 19,
    ),
    "the same without the repair of a finished function that falls": (
        read_the_field,
        lambda a: says(a, "TNerveRHGraphWander", "went from 100%") and len(a["reasons"]) == 1 and len(a["worse"]) == 1 and len(a["falls"]) == 19 and "1 finished function falls" in a["evidence"][0],
        ["--tries", "20"],
    ),
    "the same, and a list allows that fall": (
        lambda: (read_the_field(), allow(99.0)),
        lambda a: a["status"] == "passed" and a["worse"] == [] and [f["function"] for f in a["falls"] if f.get("approved")] == [WANDER] and len(a["falls"]) == 20,
        ["--tries", "20", "--allow", ALLOW],
    ),
    "the same, and the list allows less": (
        lambda: (read_the_field(), allow(100)),
        lambda a: says(a, WANDER, "it falls more than 0.05 below the 100% there") and len(a["reasons"]) == 1 and len(a["worse"]) == 1 and len(a["falls"]) == 19 and not any("approved" in f for f in a["falls"]),
        ["--tries", "20", "--allow", ALLOW],
    ),
    "one change in 11 functions, after too many tries for the frame alone, with support": (
        lambda: (read_the_field(), mend_the_hook()),
        lambda a: a["status"] == "passed" and len(a["falls"]) == 19 and SUPPORT in a["evidence"] and a["frame_parts"] and "The frame alone does not prove this edit" in a["evidence"] and sum(map(len, a["evidence"])) < 2400,
        ["--support", SUPPORT],
    ),
    "two changes that move frames, and only one of them is proved": (
        lambda: (read_the_field(), mend_the_hook(), add_a_layer()),
        lambda a: says(a, f"{LAYER} fails alone", "getPoint of include/Enemy/PathNode.hpp passes alone: 6 different functions right by place, 3 against") and a["falls"] == [],
        ["--tries", "20"],
    ),
    "a real improvement, and a change that only moves frames": (
        lambda: (improve(), add_a_layer()),
        lambda a: says(a, "only the stack frame supports a shared change of this edit", f"{LAYER} fails alone") and a["score_after"] > a["score_before"],
    ),
    "a real improvement, and a change of frames with a proof of its own": (
        lambda: (improve(), read_the_field(), mend_the_hook()),
        lambda a: a["status"] == "passed" and len(a["falls"]) == 19 and a["score_after"] > a["score_before"] and any("getPoint of include/Enemy/PathNode.hpp passes alone: 6 different" in e for e in a["evidence"]),
        ["--tries", "20"],
    ),
    "two operators": (
        change_two_operators,
        lambda a: says(a, f"operator+ of {VEC3} fails alone", f"operator ArrType* of {MATRIX} brings no code nearer and moves no frame"),
        ["--tries", "20"],
    ),
    "a repair, and getters beside it that need each other to compile": (
        add_getters_to_a_repair,
        lambda a: says(a, "getGraph, getGraphNode of include/Enemy/Enemy.hpp fails alone", "emWalkGraph of src/Enemy/enemyMario.cpp is proved by code") and "checkFlag of include/Enemy/Graph.hpp is proved" not in a["reasons"][-1],
        ["--function", "consider__11TEnemyMarioFv", "--tries", "20"],
    ),
    "a wrong size of the linker map that gets right": (
        lambda: name_the_cycle("int cycle = period * 2.0f"),
        lambda a: a["status"] == "passed" and sizes(a) == [("shinePattern", "repaired", 276, 320, 320)] and a["sizes"][0]["callers"] == [LINK] and any("shinePattern__6TGuideFP10TBoundPanesUl has 320 bytes now, as in the map. Before it had 276" in e for e in a["evidence"]),
        ["--function", LINK, "--tries", "100"],
    ),
    "the same, to another wrong size": (
        lambda: name_the_cycle("s16 cycle = period * 2"),
        lambda a: a["status"] != "passed" and [s[:2] for s in sizes(a)] == [("shinePattern", "wrong")],
        ["--function", LINK, "--tries", "100"],
    ),
    "the right size, and a layer that rides along": (
        lambda: (name_the_cycle("int cycle = period * 2.0f"), add_a_layer()),
        lambda a: says(a, "only the stack frame supports a shared change of this edit", f"{LAYER} fails alone") and ("shinePattern", "repaired", 276, 320, 320) in sizes(a),
        ["--function", LINK, "--tries", "100"],
    ),
    "a right size that gets wrong": (
        lambda: edit(HANACHAN, "ctrl = param_1->getMActor()", "ctrl = param_1->mMActor"),
        lambda a: says(a, "setTumbleBckRate___13TBossHanachanFP22TBossHanachanPartsBase in mario/Enemy/BossHanachanAnm has 172 bytes now, and the map says 176. Before the edit it was right") and sizes(a)[0][1] == "lost",
    ),
    "a function of the map that returns another type": (
        ask_the_node_for_a_bool,
        lambda a: ("canJumpToNode", "repaired", 112, 108, 108) in sizes(a),
        ["--function", "emReplay__11TEnemyMarioFv", "--tries", "100"],
    ),
    "an empty body gets full, and its caller calls it": (
        lambda: fill_the_container(True),
        lambda a: a["status"] == "passed" and sizes(a) == [("performInContainer", "repaired", 4, 256, 256)],
        ["--function", "perform__10TBossGessoFUlPQ26JDrama9TGraphics", "--tries", "100"],
    ),
    "the same body, and nobody calls it": (
        lambda: fill_the_container(False),
        lambda a: a["status"] == "nothing" and sizes(a) == [("performInContainer", "unproved", 4, 256, 256)] and "no function of the original shows its code" in a["evidence"][0],
        ["--function", "perform__10TBossGessoFUlPQ26JDrama9TGraphics", "--tries", "100"],
    ),
    "a finished function that asks for the wrong state": (
        ask_for_the_right_state,
        lambda a: a["status"] == "passed" and a["better"] == [] and {(v["function"], v["state"]) for v in a["values"]} == {(MOVE, "repaired")} and any("TNerveTamaNokoDown now, as the game" in e for e in a["evidence"]),
        ["--function", MOVE],
    ),
    "the same, and a number of a finished function that gets wrong": (
        lambda: (ask_for_the_right_state(), edit(FIRE, "mSLBodyHitR, 175.0f", "mSLBodyHitR, 170.0f")),
        lambda a: says(a, "uses 170.0 now, and the game has 175.0. Before the edit it was right"),
        ["--function", MOVE],
    ),
    "the right state, and a layer that rides along": (
        lambda: (ask_for_the_right_state(), add_a_layer()),
        lambda a: says(a, "only the stack frame supports a shared change of this edit", f"{LAYER} fails alone"),
        ["--function", MOVE, "--tries", "100"],
    ),
    "the right state, and an edit of another function that moves its frame": (
        lambda: (ask_for_the_right_state(), edit(JUMP, SLIP, SLIP.replace("mPosition.y", "getPosition().y"))),
        lambda a: says(a, "the edit also changes slipFalling__6TMarioFv, and that change has no proof of its own"),
        ["--function", MOVE, "--tries", "100"],
    ),
    "another variable, and only the stack shows it": (
        lambda: edit("src/Animal/BeeHive.cpp", 'newAndRegisterObjByEventID(itemEventId, "")', 'newAndRegisterObjByEventID(coinEventId, "")'),
        lambda a: a["score_before"] < 100 and any("In load__8TBeeHiveFR20JSUMemoryInputStream in mario/Animal/BeeHive the place" in w for w in a["warnings"]),
        ["--function", "load__8TBeeHiveFR20JSUMemoryInputStream"],
    ),
    "a condition turned around, and the names stay where they are": (
        lambda: edit("src/Enemy/bossgesso.cpp", FALL % "SMSGetMarDirector()->getCurrentScenario() == 4", FALL % "!self->is2ndFightNow()"),
        lambda a: a["score_after"] < 100 and any('uses constant "bgeso_fall_camera2" where the game has constant "bgeso_fall_camera", and the instructions around' in w for w in a["warnings"]),
        ["--function", "execute__11TNerveBGDieCFP24TSpineBase<10TLiveActor>"],
    ),
    "two tables of the original that no code uses": (
        lambda: edit(SHADE, SHADE_HEAD, SHADE_HEAD + SHADE_TABLES),
        lambda a: a["status"] == "passed" and a["reasons"] == [] and sum("at the same place of its data" in e for e in a["evidence"]) == 2,
        ["--function", LOAD_SHADE],
    ),
    "the same tables, and an edit of another function that moves its frame": (
        lambda: (edit(SHADE, SHADE_HEAD, SHADE_HEAD + SHADE_TABLES), edit(JUMP, SLIP, SLIP.replace("mPosition.y", "getPosition().y"))),
        lambda a: says(a, "the edit also changes slipFalling__6TMarioFv, and that change has no proof of its own"),
        ["--function", LOAD_SHADE, "--tries", "100"],
    ),
    "the same tables with one other number": (
        lambda: edit(SHADE, SHADE_HEAD, SHADE_HEAD + SHADE_TABLES.replace("-1.0f, -1.0f }", "-1.0f, -2.0f }")),
        lambda a: says(a, "adds the padding array `signX`") and len(a["reasons"]) == 1,
        ["--function", LOAD_SHADE],
    ),
    "with support, and a finished function falls": (
        read_the_field,
        lambda a: says(a, "TNerveRHGraphWander", "went from 100%") and len(a["reasons"]) == 1,
        ["--support", SUPPORT],
    ),
    "a getter that people really call in its own class, and a clamp that the code shows, to 100%": (
        lambda: (edit(WANWAN, TARGET, TARGET.replace("mCurrentTarget", "getCurrentTarget()")), edit(WANWAN, CLAMP, "diff = MsMax(diff, -turnSpeed);")),
        lambda a: a["status"] == "passed" and a["better"][0]["to"] == 100 and len(a["warnings"]) == 1 and "calls `getCurrentTarget()` for `mCurrentTarget`" in a["warnings"][0],
    ),
    "an own getter that the instructions prove": (call_getters_of_the_animals, proves_the_getter, ["--function", CLIP]),
    "the same, and the call names a function of another file": (call_getters_of_the_animals, proves_the_getter),
    "an own getter, and the history does not have the people's revision": (
        lambda: (forget_people(), edit(CARD, "s32 writeCount   = mWriteCount;", "s32 writeCount   = getWriteCount();")),
        lambda a: any(NEXT in w and "not counted" in w for w in a["warnings"]) and any(w.endswith("`mWriteCount`, a field of its own class") for w in a["warnings"]) and not any("getWriteCount" in r for r in a["reasons"]),
    ),
    "an own getter of a class that the source itself declares": (
        lambda: edit(CARD, "s32 writeCount   = mWriteCount;", "s32 writeCount   = getWriteCount();"),
        lambda a: says(a, "CardManager.cpp:87 calls `getWriteCount()` for `mWriteCount`, a field of its own class"),
    ),
    "an accessor that the docs of the game refute": (
        lambda: edit(PHYSICS, "\t\tif (!gpMap->isTouchedWallsAndMoveXZ(&rec))", "\t\tif (!SMSGetMap()->isTouchedWallsAndMoveXZ(&rec))"),
        lambda a: says(a, "MarioPhysics.cpp:102 calls `SMSGetMap()`, and docs/AGENT_MATCHING_TIPS.md calls that accessor refuted"),
    ),
    "a getter for one of two reads of the same object": (
        lambda: edit(PHYSICS, "\tpos.x = mHolder->mPosition.x;\n", "\tpos.x = mHolder->getPosition().x;\n"),
        lambda a: len(a["warnings"]) == 2 and "calls that accessor fake" in a["warnings"][0] + a["warnings"][1] and any("of the same function reads `mHolder->mPosition`" in w for w in a["warnings"]) and not any("getPosition" in r for r in a["reasons"]),
    ),
    "a named result that nothing reads, in better code": (
        lambda: edit("src/Enemy/amiNoko.cpp", "\t\tmatan(unk19C.z, unk19C.x);\n", "\t\tf32 angle = MsAtan2(unk19C.x, unk19C.z);\n"),
        lambda a: a["status"] == "passed" and len(a["warnings"]) == 1 and "amiNoko.cpp:213 adds the local `angle`, and nothing reads it" in a["warnings"][0],
    ),
    "a reference to a plain value": (
        lambda: edit("src/MoveBG/MapObjMamma.cpp", "\tMtxPtr mtx = getModel()->getAnmMtx(0);\n", "\tconst MtxPtr& mtx = getModel()->getAnmMtx(0);\n"),
        lambda a: says(a, "MapObjMamma.cpp:505 makes `mtx` a reference to a plain `MtxPtr`"),
    ),
    "a pragma": (lambda: (improve(), edit(CARD, "void TCardManager::format()", "#pragma optimize_for_size on\nvoid TCardManager::format()")), lambda a: says(a, "adds a pragma")),
    "a wrong constant that the scores cannot see": (
        lambda: edit("src/Enemy/DebuTelesa.cpp", "JGeometry::TVec3<f32>(1.5f)", "JGeometry::TVec3<f32>(1.625f)"),
        lambda a: says(a, "calcRootMatrix__11TDebuTelesaFv in mario/Enemy/DebuTelesa uses 1.625 now, and the game has 1.5. Before the edit it was right"),
    ),
    "the improvement, and a named text that only the data holds": (
        lambda: (improve(), edit(CARD, 'CardFileName[0x20] = "super_mario_sunshine', 'CardFileName[0x20] = "super_mario_sunshino')),
        lambda a: a["status"] == "rejected" and a["better"] and len(a["reasons"]) == 1 and says(a, "the matched data of mario/System/CardManager falls by 136 bytes, from 296 to 160"),
    ),
    "a function of the map that is gone": (
        lambda: edit(CARD, "s32 TCardManager::getLoadIndex(TCardManager::TCriteria* criteria) { }", ""),
        lambda a: says(a, "new symbol map error") and any("getLoadIndex" in e for e in a["map_errors"]),
    ),
    "code that does not compile": (lambda: edit(CARD, "void TCardManager::format()", "void TCardManager::format("), lambda a: says(a, "it does not build", "CardManager.cpp") and a["score_after"] is None),
}

# These are asked twice in one folder. A worker calls the check many times, and the answer must stay the same.
TWICE = ("a change of the same length right after the checkout", "a repair, and getters beside it that need each other to compile")
bad = 0
for name, (change, right, *more) in CASES.items():
    if any(sys.argv[2:]) and name not in sys.argv[2:]:
        continue
    git("checkout", "-q", "HEAD", "--", ".")
    change()
    before = git("diff")
    start = time.time()
    options = more[0] if more else []
    answer = gc(tool, "check", *([] if "--function" in options else ["--function", INIT]), *options)
    took = time.time() - start
    if name in TWICE:
        git("checkout", "-q", "HEAD", "--", ".")
        change()
        again = gc(tool, "check", *([] if "--function" in options else ["--function", INIT]), *options)
        if again != answer:
            answer = {"error": "the second answer is another one", "first": answer, "second": again}
    remember_people()
    ok = "error" not in answer and right(answer)
    bad += not ok
    print("ok " if ok else "BAD", f"{took:5.1f} s", f"{name}: {answer.get('status')}", "; ".join(answer.get("reasons", []))[:230].replace("\n", " "))
    if not ok:
        print("   ", json.dumps(answer)[:1500])
git("checkout", "-q", "HEAD", "--", ".")
# The same inline function in five texts, in the files that paste it. The repair of the hook is kept in /work, so it is no part of the answer.
mend_the_hook()
UNITS = [f"mario/Enemy/{x}" for x in ("enemy", "walkerEnemy", "bosspakkun", "hamukuri", "elecNokonoko", "fireWanwan", "tobiPuku", "igaiga", "riccohook")]
TEXTS = {"field": POSITION.replace("getPosition()", "mPosition"), "one line": "\t\t\treturn unk0->getPosition(); // the same\n\n\t\treturn unk4;\n", "reference": "\t\t{\n\t\t\tconst JGeometry::TVec3<f32>& pos = unk0->mPosition;\n\t\t\treturn pos;\n\t\t}\n\n\t\treturn unk4;\n",
         "turned": "\t\t{\n\t\t}\n\t\telse\n\t\t\treturn unk4;\n\n\t\treturn unk0->mPosition;\n", "wrong": "\t\t\treturn unk0->mPos;\n\n\t\treturn unk4;\n"}
WORDS = {"field": "right", "one line": "nothing", "reference": "against", "turned": "against", "wrong": "error"}
with open("/tmp/forms.json", "w", encoding="utf-8") as f:
    json.dump({"variants": [{"id": k, "edits": [{"path": POINT, "old": POSITION, "new": v}]} for k, v in TEXTS.items()]}, f)
start = time.time()
answer = gc(tool, "form", "--batch", "/tmp/forms.json", "--tries", "0", *[w for u in UNITS for w in ("--unit", u)])
words = {r["id"]: r["word"] for r in answer.get("forms", [])}
bad += words != WORDS
print("ok " if words == WORDS else "BAD", f"{time.time() - start:5.1f} s", f"gc form, {len(TEXTS)} texts in {len(UNITS)} files: {words}", "" if words == WORDS else json.dumps(answer)[:3000])
git("checkout", "-q", "HEAD", "--", ".")
allow(99, "nobody__Fv")
for words, code in ((["--help"], 0), (["check", "--help"], 0), (["check", "--function", INIT, "--support", " "], 2), (["check", "--support"], 2), (["check", "--function", INIT, "--allow", ALLOW], 2)):
    run = subprocess.run([tool, *words], cwd="/work", capture_output=True, text=True)
    ok = run.returncode == code and (code or "--tries N" in run.stdout)
    bad += not ok
    print("ok " if ok else "BAD", " ".join(["gc", *words]), "ends with", run.returncode, "" if ok else run.stdout)
sys.exit(bool(bad))
