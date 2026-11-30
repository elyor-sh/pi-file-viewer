/**
 * Viewer layout selection: a right-hand sidebar panel by default, fullscreen on demand.
 * Kept free of Pi imports so the math is unit-testable.
 */

export type ViewerLayout = "sidebar" | "fullscreen";

/** The panel never becomes narrower than this. */
export const MIN_SIDEBAR_COLUMNS = 40;
/** Keep at least this many columns for the conversation behind the panel. */
export const MIN_CHAT_COLUMNS = 40;

export function resolveViewerLayout(requested: ViewerLayout, columns: number): ViewerLayout {
	if (requested === "fullscreen") return "fullscreen";
	if (!Number.isFinite(columns) || columns <= 0) return "sidebar";
	return columns - MIN_CHAT_COLUMNS < MIN_SIDEBAR_COLUMNS ? "fullscreen" : "sidebar";
}

export function sidebarColumns(columns: number, share = 0.55): number {
	const target = Math.round(columns * share);
	return Math.max(MIN_SIDEBAR_COLUMNS, Math.min(target, Math.max(MIN_SIDEBAR_COLUMNS, columns - MIN_CHAT_COLUMNS)));
}

/**
 * Strip leading layout flags from a /view argument list. Flags may only appear
 * before the path so that paths containing spaces keep working.
 */
export function parseViewerArgs(raw: string): { layout?: ViewerLayout; path: string } {
	let value = raw.trim();
	let layout: ViewerLayout | undefined;
	for (;;) {
		const match = /^(--full|--fullscreen|--side|--sidebar)(?:\s+|$)/.exec(value);
		if (!match) break;
		layout = match[1] === "--full" || match[1] === "--fullscreen" ? "fullscreen" : "sidebar";
		value = value.slice(match[0].length).trim();
	}
	return { layout, path: value };
}

/** Accept "55%" or an absolute column count from PI_FILE_VIEWER_WIDTH. */
export function parseWidthOption(value: string | undefined): number | `${number}%` | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	const percent = /^(\d{1,2})%$/.exec(trimmed);
	if (percent?.[1]) {
		const amount = Number(percent[1]);
		if (amount >= 20 && amount <= 90) return `${amount}%` as `${number}%`;
		return undefined;
	}
	const columns = Number(trimmed);
	if (Number.isFinite(columns) && columns >= 30 && columns <= 400) return Math.round(columns);
	return undefined;
}

export function viewerLayoutFromEnv(value: string | undefined): ViewerLayout | undefined {
	const normalized = value?.trim().toLowerCase();
	if (normalized === "full" || normalized === "fullscreen") return "fullscreen";
	if (normalized === "side" || normalized === "sidebar") return "sidebar";
	return undefined;
}
