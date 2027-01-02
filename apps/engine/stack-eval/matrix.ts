import { secondModel } from "../pair"
import { defaultReviewer, reviewerEffort } from "../review"

type Reader = { model: string; effort: "low" | "medium" | "high" | "xhigh" }
export type Panel = readonly [Reader, Reader]

const sol = "gpt-6.1-sol"

// Each reader sees a fresh session, with the same input and no other vote.
// Grouping two Sol settings in a run measures them individually. It does
// not endorse the same model as both readers for unattended submission.
export function panel(name?: string): Panel {
  switch (name) {
    case undefined:
      return [{ model: defaultReviewer, effort: reviewerEffort(defaultReviewer) },
        { model: secondModel, effort: reviewerEffort(secondModel) }]
    case "low":
    case "medium":
    case "xhigh":
      return [{ model: defaultReviewer, effort: name }, { model: secondModel, effort: name }]
    case "sol-low":
      return [{ model: sol, effort: "low" }, { model: sol, effort: "medium" }]
    case "sol-high":
      return [{ model: sol, effort: "high" }, { model: sol, effort: "xhigh" }]
    default: throw new Error("Expected --panel low, medium, xhigh, sol-low or sol-high")
  }
}
