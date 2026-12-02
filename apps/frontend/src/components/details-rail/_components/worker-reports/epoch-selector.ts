/** The epochs of a list of worker reports, for the epoch pickers. */
import { asObject, numberValue, shortId, text, type JsonObject } from "@/lib/format";

export type EpochOption = { count: number; id: string; label: string; ordinal: number };

export const ALL_EPOCHS = "all";
export const CURRENT_EPOCH = "";

const UNKNOWN_EPOCH = "unknown";

function epochKey(record: JsonObject): string {
  return text(record.epochId) || text(asObject(record.activeClaim).epochId) || UNKNOWN_EPOCH;
}

function epochOrdinal(record: JsonObject): number {
  return numberValue(record.epochOrdinal ?? asObject(record.activeClaim).epochOrdinal, NaN);
}

function epochLabel(id: string, ordinal: number): string {
  if (id === UNKNOWN_EPOCH) return "Unknown Epoch";
  return Number.isFinite(ordinal) ? `Epoch ${ordinal}` : `Epoch ${shortId(id)}`;
}

export function epochOptionsFor(reports: JsonObject[], knownEpochRecords: JsonObject[] = []): EpochOption[] {
  const byId = new Map<string, EpochOption>();
  function add(record: JsonObject, count: number) {
    const id = epochKey(record);
    const existing = byId.get(id);
    const ordinal = epochOrdinal(record);
    if (existing) {
      existing.count += count;
      if (!Number.isFinite(existing.ordinal) && Number.isFinite(ordinal)) {
        existing.ordinal = ordinal;
        existing.label = epochLabel(id, ordinal);
      }
      return;
    }
    byId.set(id, { id, count, ordinal, label: epochLabel(id, ordinal) });
  }
  for (const record of knownEpochRecords) add(record, 0);
  for (const report of reports) add(report, 1);
  const options = [...byId.values()].sort((left, right) => {
    if (left.id === UNKNOWN_EPOCH) return 1;
    if (right.id === UNKNOWN_EPOCH) return -1;
    if (Number.isFinite(left.ordinal) && Number.isFinite(right.ordinal)) return right.ordinal - left.ordinal;
    if (Number.isFinite(left.ordinal)) return -1;
    if (Number.isFinite(right.ordinal)) return 1;
    return right.id.localeCompare(left.id);
  });
  return [{ id: ALL_EPOCHS, count: reports.length, ordinal: NaN, label: "All Epochs" }, ...options];
}

export function reportsForEpoch(reports: JsonObject[], selectedEpoch: string): JsonObject[] {
  if (selectedEpoch === ALL_EPOCHS) return reports;
  return reports.filter((report) => epochKey(report) === selectedEpoch);
}

export function currentEpochId(options: EpochOption[]): string {
  return options.find((option) => option.id !== ALL_EPOCHS)?.id ?? ALL_EPOCHS;
}
