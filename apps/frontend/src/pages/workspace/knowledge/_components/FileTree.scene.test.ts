import { Subscription } from "@effect/ui";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { SourceFile } from "../browser-model";
import { FileTree, FileTreeEvents, FileTreeMessage as M } from "./FileTree.ts";

const file = (path: string): SourceFile => ({ path, unit: null, targets: 0, facts: 0, lines: 1 });
const files = [file("src/melee/cm/camera.c"), file("src/melee/it/item.c"), file("src/sysdolphin/hsd.h")];

describe("FileTree", () => {
  it.effect("scene: folders open to the selected file, a folder toggles, and a file asks to open", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(FileTree, { aliases: { "src/melee/cm/camera.c": "camera · 90% confidence" }, files, selected: "src/melee/it/item.c" });
      s.subscription(Subscription.keyOf("selectedFile", "src/melee/it/item.c"), M.ChangedSelectedFile({ path: "src/melee/it/item.c" }))
        .expect(HtmlLocator.role("button", { name: "⌄it" })).toHaveAttribute("aria-expanded", "true")
        .expect(HtmlLocator.role("button", { name: "›sysdolphin" })).toHaveAttribute("aria-expanded", "false")
        .click(HtmlLocator.role("button", { name: "⌄cm" }))
        .expect(HtmlLocator.role("button", { name: "›cm" })).toHaveAttribute("aria-expanded", "false")
        .click(HtmlLocator.role("button", { name: "citem.c" }))
        .emitted(FileTreeEvents.RequestedFile({ file: files[1]! }))
        .type(HtmlLocator.role("textbox", { name: "Filter files" }), "zzz")
        .expect(HtmlLocator.role("status")).toHaveText("No matching files.");
    }));
});
