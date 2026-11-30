/**
 * File loading for the viewer: binary/size guards, CRLF normalization and a
 * bounded line list. Highlighting happens lazily in the component because it
 * depends on the active theme.
 */
import { Buffer } from "node:buffer";
import { open, stat } from "node:fs/promises";
import { getLanguageFromPath } from "@earendil-works/pi-coding-agent";
import { expandTabs } from "./layout.ts";

export interface DocumentData {
	absPath: string;
	/** Source lines without line terminators (tabs preserved). */
	lines: string[];
	/** Lines with tabs expanded to spaces; the layout and search coordinate system. */
	plainLines: string[];
	language: string | undefined;
	size: number;
	truncated: boolean;
	binary: boolean;
	error?: string;
}

export interface LoadOptions {
	maxBytes?: number;
	maxLines?: number;
	tabWidth?: number;
}

export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_LINES = 20000;

function decode(buffer: Buffer): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		return new TextDecoder("utf-8", { fatal: false }).decode(buffer);
	}
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Replace control characters that would corrupt terminal rendering. */
function sanitizeLine(line: string): string {
	return line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ");
}

/** Load a file for display. Never throws for ordinary filesystem problems. */
export async function loadDocument(absPath: string, options: LoadOptions = {}): Promise<DocumentData> {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const tabWidth = options.tabWidth ?? 4;
	const empty = (error: string, size = 0): DocumentData => ({
		absPath,
		lines: [],
		plainLines: [],
		language: undefined,
		size,
		truncated: false,
		binary: false,
		error,
	});

	let info;
	try {
		info = await stat(absPath);
	} catch {
		return empty("File not found");
	}
	if (info.isDirectory()) return empty("Path is a directory");
	if (!info.isFile()) return empty("Not a regular file");

	const readSize = Math.min(info.size, maxBytes + 1);
	let buffer: Buffer;
	try {
		if (readSize === 0) {
			buffer = Buffer.alloc(0);
		} else {
			const handle = await open(absPath, "r");
			try {
				buffer = Buffer.alloc(readSize);
				const { bytesRead } = await handle.read(buffer, 0, readSize, 0);
				buffer = buffer.subarray(0, bytesRead);
			} finally {
				await handle.close();
			}
		}
	} catch {
		return empty("Could not read file", info.size);
	}

	const truncated = info.size > maxBytes;
	if (truncated) buffer = buffer.subarray(0, maxBytes);

	const head = buffer.subarray(0, Math.min(buffer.length, 8192));
	if (head.includes(0)) {
		return { ...empty("Binary file"), size: info.size, binary: true };
	}

	const text = stripBom(decode(buffer)).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	const allLines = text.split("\n");
	if (allLines.length > 0 && allLines[allLines.length - 1] === "" && !truncated) allLines.pop();

	const lines = allLines.slice(0, maxLines);
	const plainLines = lines.map((line) => sanitizeLine(expandTabs(line, tabWidth)));

	return {
		absPath,
		lines,
		plainLines,
		language: getLanguageFromPath(absPath),
		size: info.size,
		truncated: truncated || allLines.length > maxLines,
		binary: false,
	};
}
