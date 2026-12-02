import { runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

export const LocatorKind = Schema.Literals(["discord", "pr", "wiki", "attempt", "code"])
export type LocatorKind = typeof LocatorKind.Type

export const DiscordLocator = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("discord")),
  messageId: Schema.mutableKey(Schema.String)
})
export type DiscordLocator = typeof DiscordLocator.Type

export const PullRequestLocator = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("pr")),
  pullRequestId: Schema.mutableKey(Schema.String),
  commentNumber: Schema.mutableKey(Schema.optional(Schema.Number))
})
export type PullRequestLocator = typeof PullRequestLocator.Type

export const WikiLocator = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("wiki")),
  sectionId: Schema.mutableKey(Schema.String)
})
export type WikiLocator = typeof WikiLocator.Type

export const AttemptLocator = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("attempt")),
  runId: Schema.mutableKey(Schema.String),
  submissionSequence: Schema.mutableKey(Schema.optional(Schema.Number)),
  transcriptSpan: Schema.mutableKey(Schema.optional(Schema.String))
})
export type AttemptLocator = typeof AttemptLocator.Type

export const CodeLocator = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("code")),
  revision: Schema.mutableKey(Schema.String),
  path: Schema.mutableKey(Schema.String),
  startLine: Schema.mutableKey(Schema.Number),
  endLine: Schema.mutableKey(Schema.Number)
})
export type CodeLocator = typeof CodeLocator.Type

export const Locator = Schema.Union([DiscordLocator, PullRequestLocator, WikiLocator, AttemptLocator, CodeLocator])
export type Locator = typeof Locator.Type

const SEGMENT = "[^\\s/?#]+";
const DECIMAL = "(?:0|[1-9]\\d*)";
const POSITIVE_DECIMAL = "[1-9]\\d*";

const DISCORD_PATTERN = new RegExp(`^discord://message/(${SEGMENT})$`, "u");
const PR_PATTERN = new RegExp(
	`^pr://(${SEGMENT})(?:/comment/(${DECIMAL}))?$`,
	"u",
);
const WIKI_PATTERN = new RegExp(`^wiki://(${SEGMENT})$`, "u");
const ATTEMPT_PATTERN = new RegExp(
	`^attempt://run/(${SEGMENT})(?:/submission/(${DECIMAL}))?(?:/transcript/(${SEGMENT}))?$`,
	"u",
);
const CODE_PATTERN = new RegExp(
	`^code://(${SEGMENT})/([^\\s?#]+)#L(${POSITIVE_DECIMAL})-L(${POSITIVE_DECIMAL})$`,
	"u",
);

/** A locator string does not parse, or parses to another kind than expected. */
export class LocatorParseError extends Data.TaggedError("LocatorParseError")<{
	readonly message: string;
	readonly locator: string;
	readonly expectedKind?: LocatorKind | undefined;
}> {}

/** A locator value has a field that cannot be written into a locator string. */
export class LocatorFormatError extends Data.TaggedError("LocatorFormatError")<{ readonly message: string }> {}

const locatorParseError = (locator: string, expectedKind?: LocatorKind) =>
	new LocatorParseError({
		message: expectedKind === undefined
			? `Malformed locator: ${locator}`
			: `Malformed ${expectedKind} locator: ${locator}`,
		locator,
		expectedKind,
	});

function parseDecimal(value: string): number | undefined {
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : undefined;
}

const SEGMENT_PATTERN = new RegExp(`^${SEGMENT}$`, "u");

const assertSegment = (value: string, field: string): Effect.Effect<void, LocatorFormatError> =>
	SEGMENT_PATTERN.test(value)
		? Effect.void
		: Effect.fail(new LocatorFormatError({ message: `${field} is not a valid locator segment` }));

const assertDecimal = (value: number, field: string, positive = false): Effect.Effect<void, LocatorFormatError> =>
	!Number.isSafeInteger(value) || value < (positive ? 1 : 0)
		? Effect.fail(new LocatorFormatError({ message: `${field} must be a ${positive ? "positive " : ""}safe integer` }))
		: Effect.void;

/** The locator a string names, if it is well formed. */
function matchLocator(locator: string): Locator | undefined {
	let match: RegExpExecArray | null;
	if ((match = DISCORD_PATTERN.exec(locator)) !== null) {
		const [, messageId] = match;
		return messageId === undefined ? undefined : { kind: "discord", messageId };
	}
	if ((match = PR_PATTERN.exec(locator)) !== null) {
		const [, pullRequestId, comment] = match;
		const commentNumber = comment === undefined ? undefined : parseDecimal(comment);
		if (pullRequestId === undefined || (comment !== undefined && commentNumber === undefined)) return undefined;
		return { kind: "pr", pullRequestId, ...(commentNumber === undefined ? {} : { commentNumber }) };
	}
	if ((match = WIKI_PATTERN.exec(locator)) !== null) {
		const [, sectionId] = match;
		return sectionId === undefined ? undefined : { kind: "wiki", sectionId };
	}
	if ((match = ATTEMPT_PATTERN.exec(locator)) !== null) {
		const [, runId, submission, transcriptSpan] = match;
		const submissionSequence = submission === undefined ? undefined : parseDecimal(submission);
		if (runId === undefined || (submission !== undefined && submissionSequence === undefined)) return undefined;
		return {
			kind: "attempt",
			runId,
			...(submissionSequence === undefined ? {} : { submissionSequence }),
			...(transcriptSpan === undefined ? {} : { transcriptSpan }),
		};
	}
	if ((match = CODE_PATTERN.exec(locator)) !== null) {
		const [, revision, path, start, end] = match;
		const startLine = start === undefined ? undefined : parseDecimal(start);
		const endLine = end === undefined ? undefined : parseDecimal(end);
		if (revision === undefined || path === undefined || startLine === undefined || endLine === undefined) return undefined;
		return { kind: "code", revision, path, startLine, endLine };
	}
	return undefined;
}

export const parseLocatorEffect = (locator: string, expectedKind?: LocatorKind): Effect.Effect<Locator, LocatorParseError> =>
	Effect.suspend(() => {
		const parsed = matchLocator(locator);
		if (parsed === undefined || (expectedKind !== undefined && parsed.kind !== expectedKind)) {
			return Effect.fail(locatorParseError(locator, expectedKind));
		}
		return Effect.succeed(parsed);
	});

export function parseLocator(locator: string, expectedKind?: LocatorKind): Locator {
	return runSync(parseLocatorEffect(locator, expectedKind));
}

export const formatLocatorEffect = (locator: Locator): Effect.Effect<string, LocatorFormatError> =>
	Effect.gen(function* () {
		switch (locator.kind) {
			case "discord":
				yield* assertSegment(locator.messageId, "messageId");
				return `discord://message/${locator.messageId}`;
			case "pr":
				yield* assertSegment(locator.pullRequestId, "pullRequestId");
				if (locator.commentNumber === undefined) {
					return `pr://${locator.pullRequestId}`;
				}
				yield* assertDecimal(locator.commentNumber, "commentNumber");
				return `pr://${locator.pullRequestId}/comment/${locator.commentNumber}`;
			case "wiki":
				yield* assertSegment(locator.sectionId, "sectionId");
				return `wiki://${locator.sectionId}`;
			case "attempt": {
				yield* assertSegment(locator.runId, "runId");
				let formatted = `attempt://run/${locator.runId}`;
				if (locator.submissionSequence !== undefined) {
					yield* assertDecimal(locator.submissionSequence, "submissionSequence");
					formatted += `/submission/${locator.submissionSequence}`;
				}
				if (locator.transcriptSpan !== undefined) {
					yield* assertSegment(locator.transcriptSpan, "transcriptSpan");
					formatted += `/transcript/${locator.transcriptSpan}`;
				}
				return formatted;
			}
			case "code":
				yield* assertSegment(locator.revision, "revision");
				if (!/^[^\s?#]+$/u.test(locator.path)) {
					return yield* new LocatorFormatError({ message: "path is not a valid locator path" });
				}
				yield* assertDecimal(locator.startLine, "startLine", true);
				yield* assertDecimal(locator.endLine, "endLine", true);
				return `code://${locator.revision}/${locator.path}#L${locator.startLine}-L${locator.endLine}`;
		}
	});

export function formatLocator(locator: Locator): string {
	return runSync(formatLocatorEffect(locator));
}
