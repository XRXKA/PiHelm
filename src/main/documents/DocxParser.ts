import { readFile } from "node:fs/promises";
import { unzipSync, type Unzipped } from "fflate";
import type {
	DocxBlock,
	DocxOutlineItem,
	DocxTableRow,
	ParsedDocxDocument,
	SearchMatchHit,
} from "../../shared/documentTypes";

const MAX_DOCX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_PARSE_MS = 5_000;
const MAX_BLOCKS = 12_000;
const MAX_CACHE_ENTRIES = 16;

function decodeXmlEntities(raw: string): string {
	return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
		switch (entity) {
			case "amp":
				return "&";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			default:
				if (entity.startsWith("#x")) {
					const code = Number.parseInt(entity.slice(2), 16);
					return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
				}
				if (entity.startsWith("#")) {
					const code = Number.parseInt(entity.slice(1), 10);
					return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
				}
				return "";
		}
	});
}

function isSafeZipPath(entryName: string): boolean {
	if (!entryName || entryName.includes("\0")) return false;
	const normalized = entryName.replace(/\\/g, "/");
	if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return false;
	const parts = normalized.split("/");
	return !parts.some((p) => p === "..");
}

function extractAttr(tag: string, attrName: string): string | undefined {
	const re = new RegExp(`(?:\\s|^)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
	const m = re.exec(tag);
	return m ? decodeXmlEntities(m[1] ?? m[2] ?? "") : undefined;
}

/**
 * Parse style ID -> heading level mapping from `word/styles.xml`.
 * Supports English (`Heading 1`), compact (`Heading1`), `Title`, and Chinese (`标题 1`).
 */
function parseStyleHeadingLevels(stylesXml: string | undefined): Map<string, number> {
	const map = new Map<string, number>();
	if (!stylesXml) return map;
	const styleRe = /<w:style\b[^>]*>([\s\S]*?)<\/w:style>/gi;
	let m: RegExpExecArray | null;
	while ((m = styleRe.exec(stylesXml)) !== null) {
		const openTagEnd = m[0].indexOf(">");
		const openTag = openTagEnd >= 0 ? m[0].slice(0, openTagEnd) : "";
		const styleId = extractAttr(openTag, "w:styleId");
		if (!styleId) continue;
		const body = m[1];
		const nameMatch = /<w:name\b[^>]*\/?>/i.exec(body);
		const name = nameMatch ? extractAttr(nameMatch[0], "w:val") ?? "" : "";
		const outlineMatch = /<w:outlineLvl\b[^>]*\/?>/i.exec(body);
		if (outlineMatch) {
			const lvlStr = extractAttr(outlineMatch[0], "w:val");
			const lvl = lvlStr !== undefined ? Number.parseInt(lvlStr, 10) : NaN;
			if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) {
				map.set(styleId.toLowerCase(), lvl + 1);
				continue;
			}
		}
		const fromText = detectHeadingLevel(name) ?? detectHeadingLevel(styleId);
		if (fromText !== null) {
			map.set(styleId.toLowerCase(), fromText);
		}
	}
	return map;
}

function detectHeadingLevel(raw: string | undefined): number | null {
	if (!raw) return null;
	const s = raw.trim().toLowerCase();
	if (s === "title") return 1;
	const en = /^heading\s*([1-6])$/.exec(s);
	if (en) return Number.parseInt(en[1], 10);
	const zh = /^标题\s*([1-6])$/.exec(s);
	if (zh) return Number.parseInt(zh[1], 10);
	return null;
}

function extractParagraphText(pBody: string): string {
	let out = "";
	const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(?:tab|br|cr)\b[^>]*\/?>/gi;
	let m: RegExpExecArray | null;
	while ((m = tokenRe.exec(pBody)) !== null) {
		if (m[1] !== undefined) {
			out += decodeXmlEntities(m[1]);
		} else if (/^<w:tab/i.test(m[0])) {
			out += "\t";
		} else {
			out += "\n";
		}
	}
	return out;
}

function extractParagraphMeta(
	pBody: string,
	styleHeadingLevels: Map<string, number>,
): { headingLevel: number | null; numbering?: string; isCodeLike: boolean } {
	const pPrMatch = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/i.exec(pBody);
	let headingLevel: number | null = null;
	let numbering: string | undefined;
	let isCodeLike = false;

	if (pPrMatch) {
		const pPr = pPrMatch[1];
		const styleMatch = /<w:pStyle\b[^>]*\/?>/i.exec(pPr);
		if (styleMatch) {
			const val = extractAttr(styleMatch[0], "w:val");
			if (val) {
				headingLevel = styleHeadingLevels.get(val.toLowerCase()) ?? detectHeadingLevel(val);
				if (/code|preformat|verbatim|mono/i.test(val)) {
					isCodeLike = true;
				}
			}
		}
		if (headingLevel === null) {
			const outlineMatch = /<w:outlineLvl\b[^>]*\/?>/i.exec(pPr);
			if (outlineMatch) {
				const lvlStr = extractAttr(outlineMatch[0], "w:val");
				const lvl = lvlStr !== undefined ? Number.parseInt(lvlStr, 10) : NaN;
				if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) {
					headingLevel = lvl + 1;
				}
			}
		}
		const numPrMatch = /<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/i.exec(pPr);
		if (numPrMatch) {
			const ilvlMatch = /<w:ilvl\b[^>]*\/?>/i.exec(numPrMatch[1]);
			const numIdMatch = /<w:numId\b[^>]*\/?>/i.exec(numPrMatch[1]);
			const ilvl = ilvlMatch ? extractAttr(ilvlMatch[0], "w:val") ?? "0" : "0";
			const numId = numIdMatch ? extractAttr(numIdMatch[0], "w:val") ?? "" : "";
			if (numId && numId !== "0") {
				numbering = `${numId}.${ilvl}`;
			}
		}
	}

	if (!isCodeLike) {
		const fontMatch = /<w:rFonts\b[^>]*\/?>/i.exec(pBody);
		if (fontMatch) {
			const ascii = extractAttr(fontMatch[0], "w:ascii") ?? "";
			const hAnsi = extractAttr(fontMatch[0], "w:hAnsi") ?? "";
			if (/(?:consolas|courier|cascadia|menlo|monaco|mono|fira code|jetbrains)/i.test(`${ascii} ${hAnsi}`)) {
				isCodeLike = true;
			}
		}
	}

	return { headingLevel, numbering, isCodeLike };
}

function findMatchingCloseTag(xml: string, startIndex: number, tagName: string): number {
	const openRe = new RegExp(`<${tagName}\\b[^>]*?(\\/?)>`, "gi");
	const closeRe = new RegExp(`</${tagName}\\s*>`, "gi");
	let depth = 1;
	let pos = startIndex;
	while (pos < xml.length && depth > 0) {
		openRe.lastIndex = pos;
		closeRe.lastIndex = pos;
		const nextOpen = openRe.exec(xml);
		const nextClose = closeRe.exec(xml);
		if (!nextClose) return -1;
		if (nextOpen && nextOpen.index < nextClose.index) {
			if (nextOpen[1] !== "/") depth += 1;
			pos = openRe.lastIndex;
		} else {
			depth -= 1;
			pos = closeRe.lastIndex;
			if (depth === 0) return nextClose.index;
		}
	}
	return -1;
}

function parseTableRows(tableXml: string): DocxTableRow[] {
	const rows: DocxTableRow[] = [];
	const rowRe = /<w:tr\b[^>]*>/gi;
	let rowIdx = 0;
	let pos = 0;
	while (pos < tableXml.length) {
		rowRe.lastIndex = pos;
		const rowOpen = rowRe.exec(tableXml);
		if (!rowOpen) break;
		const rowContentStart = rowRe.lastIndex;
		const rowClose = findMatchingCloseTag(tableXml, rowContentStart, "w:tr");
		if (rowClose === -1) break;
		const rowBody = tableXml.slice(rowContentStart, rowClose);
		pos = rowClose + "</w:tr>".length;

		const cells: Array<{ colIndex: number; text: string }> = [];
		const cellRe = /<w:tc\b[^>]*>/gi;
		let colIdx = 0;
		let cPos = 0;
		while (cPos < rowBody.length) {
			cellRe.lastIndex = cPos;
			const cellOpen = cellRe.exec(rowBody);
			if (!cellOpen) break;
			const cellContentStart = cellRe.lastIndex;
			const cellClose = findMatchingCloseTag(rowBody, cellContentStart, "w:tc");
			if (cellClose === -1) break;
			const cellBody = rowBody.slice(cellContentStart, cellClose);
			cPos = cellClose + "</w:tc>".length;

			const paras: string[] = [];
			const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi;
			let pm: RegExpExecArray | null;
			while ((pm = pRe.exec(cellBody)) !== null) {
				const t = extractParagraphText(pm[1]).trim();
				if (t) paras.push(t);
			}
			cells.push({ colIndex: colIdx, text: paras.join("\n") });
			colIdx += 1;
		}
		if (cells.length > 0) {
			rows.push({ rowIndex: rowIdx, cells });
			rowIdx += 1;
		}
	}
	return rows;
}

/**
 * Parse a `.docx` buffer into structured headings, cross-style coalesced paragraphs,
 * and coordinate-indexed tables with strict security bounds (no DTD/macros/zip-slip).
 */
export function parseDocxBuffer(
	buffer: Uint8Array,
	meta: { workspaceId: string; relativePath: string; fileVersion: string },
): ParsedDocxDocument {
	const startedAt = Date.now();
	const emptyStats = { paragraphCount: 0, tableCount: 0, entryCount: 0, uncompressedBytes: 0, parseMs: 0 };

	if (buffer.byteLength > MAX_DOCX_FILE_BYTES) {
		return {
			...meta,
			size: buffer.byteLength,
			blocks: [],
			outline: [],
			stats: { ...emptyStats, parseMs: Date.now() - startedAt },
			truncated: false,
			error: `DOCX exceeds ${MAX_DOCX_FILE_BYTES / (1024 * 1024)} MiB parsing limit`,
		};
	}

	let entryCount = 0;
	let declaredBytes = 0;
	let files: Unzipped;
	try {
		files = unzipSync(buffer, {
			filter: (file) => {
				if (!isSafeZipPath(file.name)) {
					throw new Error(`Unsafe zip entry path rejected: ${file.name}`);
				}
				entryCount += 1;
				if (entryCount > MAX_ZIP_ENTRIES) {
					throw new Error(`DOCX zip entry limit exceeded (>${MAX_ZIP_ENTRIES})`);
				}
				declaredBytes += file.originalSize || 0;
				if (declaredBytes > MAX_UNCOMPRESSED_BYTES) {
					throw new Error(`DOCX uncompressed size limit exceeded (>${MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MiB)`);
				}
				const lower = file.name.replace(/\\/g, "/").toLowerCase();
				return lower === "word/document.xml" || lower === "word/styles.xml";
			},
		});
	} catch (error) {
		return {
			...meta,
			size: buffer.byteLength,
			blocks: [],
			outline: [],
			stats: { ...emptyStats, entryCount, uncompressedBytes: declaredBytes, parseMs: Date.now() - startedAt },
			truncated: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}

	const actualBytes = Object.values(files).reduce((sum, u) => sum + u.byteLength, 0);
	if (actualBytes > MAX_UNCOMPRESSED_BYTES) {
		return {
			...meta,
			size: buffer.byteLength,
			blocks: [],
			outline: [],
			stats: { ...emptyStats, entryCount, uncompressedBytes: actualBytes, parseMs: Date.now() - startedAt },
			truncated: false,
			error: `DOCX extracted XML exceeds ${MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MiB limit`,
		};
	}

	const docBytes = files["word/document.xml"] ?? files["word\\document.xml"];
	if (!docBytes) {
		return {
			...meta,
			size: buffer.byteLength,
			blocks: [],
			outline: [],
			stats: { ...emptyStats, entryCount, uncompressedBytes: actualBytes, parseMs: Date.now() - startedAt },
			truncated: false,
			error: "Invalid DOCX archive: missing word/document.xml",
		};
	}

	const decoder = new TextDecoder("utf-8", { fatal: false });
	const docXml = decoder.decode(docBytes);
	const stylesBytes = files["word/styles.xml"] ?? files["word\\styles.xml"];
	const stylesXml = stylesBytes ? decoder.decode(stylesBytes) : undefined;
	const styleHeadingLevels = parseStyleHeadingLevels(stylesXml);

	const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(docXml);
	const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

	const blocks: DocxBlock[] = [];
	const outline: DocxOutlineItem[] = [];
	let paragraphIndex = 0;
	let tableIndex = 0;
	let truncated = false;

	const topRe = /<(w:p|w:tbl)\b[^>]*?(\/?)>/gi;
	let pos = 0;
	while (pos < bodyXml.length) {
		if (Date.now() - startedAt > MAX_PARSE_MS) {
			truncated = true;
			break;
		}
		if (blocks.length >= MAX_BLOCKS) {
			truncated = true;
			break;
		}
		topRe.lastIndex = pos;
		const open = topRe.exec(bodyXml);
		if (!open) break;
		const tagName = open[1].toLowerCase();
		if (open[2] === "/") {
			pos = topRe.lastIndex;
			continue;
		}
		const contentStart = topRe.lastIndex;
		const closeIdx = findMatchingCloseTag(bodyXml, contentStart, tagName);
		if (closeIdx === -1) break;
		const inner = bodyXml.slice(contentStart, closeIdx);
		pos = closeIdx + `</${tagName}>`.length;

		if (tagName === "w:p") {
			const text = extractParagraphText(inner).trim();
			if (!text) continue;
			const pMeta = extractParagraphMeta(inner, styleHeadingLevels);
			const id = `docx-p-${paragraphIndex}`;
			if (pMeta.headingLevel !== null) {
				blocks.push({
					type: "heading",
					id,
					level: pMeta.headingLevel,
					text,
					paragraphIndex,
					...(pMeta.numbering ? { numbering: pMeta.numbering } : {}),
				});
				outline.push({ id, level: pMeta.headingLevel, text, paragraphIndex });
			} else {
				blocks.push({
					type: "paragraph",
					id,
					text,
					paragraphIndex,
					...(pMeta.numbering ? { numbering: pMeta.numbering } : {}),
					...(pMeta.isCodeLike ? { isCodeLike: true } : {}),
				});
			}
			paragraphIndex += 1;
		} else if (tagName === "w:tbl") {
			const rows = parseTableRows(inner);
			if (rows.length > 0) {
				blocks.push({
					type: "table",
					id: `docx-t-${tableIndex}`,
					tableIndex,
					rows,
				});
				tableIndex += 1;
			}
		}
	}

	return {
		...meta,
		size: buffer.byteLength,
		blocks,
		outline,
		stats: {
			paragraphCount: paragraphIndex,
			tableCount: tableIndex,
			entryCount,
			uncompressedBytes: actualBytes,
			parseMs: Date.now() - startedAt,
		},
		truncated,
	};
}

function buildSnippet(text: string, matchIdx: number, matchLen: number): { snippet: string; matchStart: number } {
	const radius = 60;
	const start = Math.max(0, matchIdx - radius);
	const end = Math.min(text.length, matchIdx + matchLen + radius);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < text.length ? "…" : "";
	return {
		snippet: `${prefix}${text.slice(start, end).replace(/\r?\n/g, " ")}${suffix}`,
		matchStart: prefix.length + (matchIdx - start),
	};
}

/** Search a parsed DOCX document using coalesced paragraph & table-cell coordinates. */
export function searchParsedDocx(
	doc: ParsedDocxDocument,
	query: string,
	options?: { caseSensitive?: boolean; maxHits?: number },
): SearchMatchHit[] {
	const trimmed = query;
	if (!trimmed) return [];
	const caseSensitive = Boolean(options?.caseSensitive);
	const maxHits = options?.maxHits ?? 5;
	const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
	const hits: SearchMatchHit[] = [];
	let currentHeadingId: string | undefined;
	let currentHeadingText: string | undefined;

	for (const block of doc.blocks) {
		if (hits.length >= maxHits) break;
		if (block.type === "heading") {
			currentHeadingId = block.id;
			currentHeadingText = block.text;
		}
		if (block.type === "heading" || block.type === "paragraph") {
			const hay = caseSensitive ? block.text : block.text.toLowerCase();
			let idx = hay.indexOf(needle);
			if (idx >= 0) {
				const { snippet, matchStart } = buildSnippet(block.text, idx, needle.length);
				hits.push({
					hitId: `${doc.workspaceId}:${doc.relativePath}:p:${block.paragraphIndex}:${idx}`,
					workspaceId: doc.workspaceId,
					relativePath: doc.relativePath,
					fileVersion: doc.fileVersion,
					kind: "docx",
					snippet,
					matchStart,
					matchLength: needle.length,
					paragraphIndex: block.paragraphIndex,
					headingId: currentHeadingId,
					headingText: currentHeadingText,
				});
			}
		} else if (block.type === "table") {
			for (const row of block.rows) {
				if (hits.length >= maxHits) break;
				for (const cell of row.cells) {
					if (hits.length >= maxHits) break;
					const hay = caseSensitive ? cell.text : cell.text.toLowerCase();
					const idx = hay.indexOf(needle);
					if (idx >= 0) {
						const { snippet, matchStart } = buildSnippet(cell.text, idx, needle.length);
						hits.push({
							hitId: `${doc.workspaceId}:${doc.relativePath}:t:${block.tableIndex}:${row.rowIndex}:${cell.colIndex}:${idx}`,
							workspaceId: doc.workspaceId,
							relativePath: doc.relativePath,
							fileVersion: doc.fileVersion,
							kind: "docx",
							snippet,
							matchStart,
							matchLength: needle.length,
							tableIndex: block.tableIndex,
							rowIndex: row.rowIndex,
							colIndex: cell.colIndex,
							headingId: currentHeadingId,
							headingText: currentHeadingText,
						});
					}
				}
			}
		}
	}
	return hits;
}

/** Bounded LRU cache for parsed DOCX documents keyed strictly by `(workspaceId, relativePath, fileVersion)`. */
export class DocxParserCache {
	private readonly cache = new Map<string, ParsedDocxDocument>();

	async parseFile(input: {
		workspaceId: string;
		relativePath: string;
		absPath: string;
		fileVersion: string;
	}): Promise<ParsedDocxDocument> {
		const key = `${input.workspaceId}::${input.relativePath}::${input.fileVersion}`;
		const cached = this.cache.get(key);
		if (cached) {
			// Refresh LRU order.
			this.cache.delete(key);
			this.cache.set(key, cached);
			return cached;
		}
		const buf = await readFile(input.absPath);
		const parsed = parseDocxBuffer(buf, {
			workspaceId: input.workspaceId,
			relativePath: input.relativePath,
			fileVersion: input.fileVersion,
		});
		this.cache.set(key, parsed);
		while (this.cache.size > MAX_CACHE_ENTRIES) {
			const oldest = this.cache.keys().next().value;
			if (!oldest) break;
			this.cache.delete(oldest);
		}
		return parsed;
	}

	invalidateWorkspace(workspaceId: string): void {
		const prefix = `${workspaceId}::`;
		for (const key of Array.from(this.cache.keys())) {
			if (key.startsWith(prefix)) this.cache.delete(key);
		}
	}

	clear(): void {
		this.cache.clear();
	}
}
