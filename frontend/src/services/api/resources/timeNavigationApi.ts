import { TF_SECONDS, type Timeframe } from "@/types";
import { getJson, postJson } from "../client";

const RANGE_SHORTCUTS = ["1D", "5D", "1M", "3M", "6M", "YTD", "1Y", "5Y", "All"] as const;

export type TimeRangeShortcut = (typeof RANGE_SHORTCUTS)[number];

export type TimeNavigationShortcut = {
  id: TimeRangeShortcut;
  timeframe: Timeframe;
  tooltip: string;
};

export type TimeNavigationCatalog = {
  shortcuts: TimeNavigationShortcut[];
  goTo: {
    hotkey: { label: string; key: string; altKey: boolean };
    specificTimeTimeframes: string[];
  };
  /**
   * The backend-owned display timezone for the Exchange option. Candle and
   * drawing timestamps remain Unix seconds (UTC); this value only controls
   * how those timestamps are rendered by the chart UI.
   */
  timeZone?: {
    exchange: string;
    data: "UTC";
  };
};

export type TimeNavigationResolution = {
  shortcut: TimeRangeShortcut;
  timeframe: Timeframe;
  tooltip: string;
  mode: "range" | "all";
  from?: number;
  to?: number;
};

function isShortcut(value: unknown): value is TimeNavigationShortcut {
  const item = value as Partial<TimeNavigationShortcut> | null;
  return (
    RANGE_SHORTCUTS.some((id) => id === item?.id) &&
    typeof item?.timeframe === "string" &&
    Object.hasOwn(TF_SECONDS, item.timeframe) &&
    typeof item.tooltip === "string"
  );
}

/**
 * The catalog, or an error when the answer is something else: `{}` once took
 * the whole page down. Ranges this page does not know are left out.
 */
export function decodeTimeNavigationCatalog(value: unknown): TimeNavigationCatalog {
  const answer = value as Partial<TimeNavigationCatalog> | null;
  const shortcuts = Array.isArray(answer?.shortcuts) ? answer.shortcuts.filter(isShortcut) : [];
  const { hotkey, specificTimeTimeframes } = answer?.goTo ?? {};
  if (
    shortcuts.length === 0 ||
    !hotkey?.key ||
    typeof hotkey.key !== "string" ||
    !Array.isArray(specificTimeTimeframes)
  ) {
    throw new Error("Unexpected answer for the time navigation catalog");
  }
  const zone = answer?.timeZone;
  return {
    shortcuts,
    goTo: { hotkey: { ...hotkey, altKey: hotkey.altKey === true }, specificTimeTimeframes },
    ...(typeof zone?.exchange === "string" ? { timeZone: { exchange: zone.exchange, data: "UTC" } } : {}),
  };
}

export async function getTimeNavigationCatalog(): Promise<TimeNavigationCatalog> {
  return decodeTimeNavigationCatalog(await getJson<unknown>("chart/time-navigation/shortcuts"));
}

export function resolveTimeNavigationShortcut(
  shortcut: TimeRangeShortcut,
  anchorTime: number,
  signal?: AbortSignal,
): Promise<TimeNavigationResolution> {
  return postJson<TimeNavigationResolution>("chart/time-navigation/resolve", {
    shortcut,
    anchorTime,
  }, { signal });
}
