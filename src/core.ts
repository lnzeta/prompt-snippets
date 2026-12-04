/**
 * Host-agnostic prompt snippets: parsing, expansion, storage, and management.
 *
 * Agent adapters supply the host API, UI notifications, and the submission hook.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type SnippetMap = Record<string, string>;

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
const NAME_SOURCE = "[A-Za-z_][A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+)*";
const VALUE_SOURCE = String.raw`(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([^\s]+))`;

const LINE_DEFINITION = new RegExp(
	`^[ \\t]*\\/(${NAME_SOURCE})[ \\t]*=[ \\t]*${VALUE_SOURCE}[ \\t]*(?:\\r?\\n|$)`,
	"gm",
);
const INLINE_DEFINITION = new RegExp(`(^[ \\t]*|[ \\t]+)\\/(${NAME_SOURCE})[ \\t]*=[ \\t]*${VALUE_SOURCE}`, "gm");
const USE = new RegExp(String.raw`(?<![\w/.:~])\/(${NAME_SOURCE})(?![\w=\-/])(?!\.\w)`, "g");

function unescapeQuoted(value: string): string {
	return value.replace(/\\([\\'"])/g, "$1");
}

function takeDefinition(
	definitions: Array<[string, string]>,
	name: string,
	single: string | undefined,
	double: string | undefined,
	bare: string | undefined,
): void {
	const quoted = single ?? double;
	definitions.push([name, quoted === undefined ? (bare ?? "") : unescapeQuoted(quoted)]);
}

/** Remove definition tokens from `input` and return them in order. */
export function stripDefinitions(input: string): { text: string; definitions: Array<[string, string]> } {
	const definitions: Array<[string, string]> = [];
	let text = input.replace(LINE_DEFINITION, (_match, name, single, double, bare) => {
		takeDefinition(definitions, name, single, double, bare);
		return "";
	});
	text = text.replace(INLINE_DEFINITION, (_match, _lead, name, single, double, bare) => {
		takeDefinition(definitions, name, single, double, bare);
		return "";
	});
	return { text, definitions };
}

export interface ExpandOptions {
	/**
	 * Called when a snippet at the start of the prompt is left unexpanded
	 * because its value starts with `/` and the host would treat it as a command.
	 */
	onLeadingSlash?: (name: string) => void;
}

/** Replace every defined `/name` token in `text`; unknown tokens stay untouched. */
export function expandSnippets(text: string, snippets: SnippetMap, options: ExpandOptions = {}): string {
	if (Object.keys(snippets).length === 0) return text;
	return text.replace(USE, (token, name: string, offset: number) => {
		if (!Object.hasOwn(snippets, name)) return token;
		const value = snippets[name];
		if (options.onLeadingSlash && offset === 0 && value.startsWith("/")) {
			options.onLeadingSlash(name);
			return token;
		}
		return value;
	});
}

export interface SnippetCompletionItem {
	value: string;
	label: string;
	description?: string;
}

export interface SnippetCompletions {
	prefix: string;
	items: SnippetCompletionItem[];
}

const SNIPPET_TOKEN = /(?:^|[ \t])\/([A-Za-z_][A-Za-z0-9_.-]*)$/;

/** The `/name` token immediately before the cursor, if any. */
export function snippetPrefixAt(lines: string[], line: number, column: number): string | undefined {
	const before = (lines[line] ?? "").slice(0, column);
	const match = before.match(SNIPPET_TOKEN);
	return match ? `/${match[1]}` : undefined;
}

/** Suggest snippet names for the `/token` before the cursor. */
export function completeSnippet(
	lines: string[],
	line: number,
	column: number,
	snippets: SnippetMap,
): SnippetCompletions | undefined {
	const prefix = snippetPrefixAt(lines, line, column);
	if (!prefix) return undefined;
	const partial = prefix.slice(1);
	const names = Object.keys(snippets)
		.filter((name) => NAME_PATTERN.test(name) && name.startsWith(partial))
		.sort();
	if (names.length === 0) return undefined;
	return {
		prefix,
		items: names.map((name) => {
			const value = snippets[name].replace(/\s+/g, " ").trim();
			return {
				value: `/${name}`,
				label: `/${name}`,
				description: value.length > 60 ? `${value.slice(0, 60)}...` : value,
			};
		}),
	};
}

/** Merge snippet completions into the host's suggestions without duplicate values. */
export function mergeCompletions(
	current: SnippetCompletions | null,
	snippets: SnippetCompletions | undefined,
): SnippetCompletions | null {
	if (!snippets) return current;
	if (!current) return snippets;
	if (!current.prefix.endsWith(snippets.prefix)) return current;
	const leading = current.prefix.slice(0, -snippets.prefix.length);
	if (leading.trim() !== "") return current;
	const snippetValues = new Set(snippets.items.map((item) => item.value));
	return {
		prefix: current.prefix,
		items: [...snippets.items, ...current.items.filter((item) => !snippetValues.has(item.value))],
	};
}

/** Collapse whitespace left behind by removed definition tokens. */
export function tidyAfterDefinitions(text: string): string {
	return text
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export interface LoadedStore {
	snippets: SnippetMap;
	error?: string;
}

export function loadStore(file: string): LoadedStore {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { snippets: {} };
		return { snippets: {}, error: String(error) };
	}

	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { snippets: {}, error: "snippets file is not a JSON object" };
		}
		const snippets: SnippetMap = {};
		for (const [name, value] of Object.entries(parsed)) {
			if (typeof value === "string" && NAME_PATTERN.test(name)) snippets[name] = value;
		}
		return { snippets };
	} catch (error) {
		return { snippets: {}, error: `cannot parse snippets file: ${String(error)}` };
	}
}

export function saveStore(file: string, snippets: SnippetMap): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(snippets, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temp, file);
	} finally {
		if (fs.existsSync(temp)) fs.unlinkSync(temp);
	}
}

/** Resolve the snippets file for an agent, honoring a user override. */
export function resolveSnippetsFile(agentDir: string): string {
	const override = process.env.PROMPT_SNIPPETS_FILE?.trim();
	return override ? override : path.join(agentDir, "snippets.json");
}

export interface SnippetSources {
	user: string;
	project?: string;
}

export interface LoadedSources {
	snippets: SnippetMap;
	user: SnippetMap;
	project: SnippetMap;
	userError?: string;
	projectError?: string;
}

/** Load the user store and an optional read-only project overlay. User snippets win. */
export function loadSources(sources: SnippetSources): LoadedSources {
	const user = loadStore(sources.user);
	const project: LoadedStore = sources.project ? loadStore(sources.project) : { snippets: {} };
	return {
		snippets: { ...project.snippets, ...user.snippets },
		user: user.snippets,
		project: project.snippets,
		...(user.error ? { userError: user.error } : {}),
		...(project.error ? { projectError: project.error } : {}),
	};
}

function listSnippets(snippets: SnippetMap): string {
	const names = Object.keys(snippets).sort();
	if (names.length === 0) {
		return "No snippets. Define one inline: /name='text with spaces'";
	}
	return names
		.map((name) => {
			const value = snippets[name].replace(/\s+/g, " ").trim();
			return `/${name} = ${value.length > 60 ? `${value.slice(0, 60)}...` : value}`;
		})
		.join("\n");
}

export type NotifyLevel = "info" | "warning" | "error";
export type Notify = (message: string, level: NotifyLevel) => void;

function saveStoreError(file: string, snippets: SnippetMap): string | undefined {
	try {
		saveStore(file, snippets);
		return undefined;
	} catch (error) {
		return String(error);
	}
}

function saveOrNotify(file: string, snippets: SnippetMap, notify: Notify): boolean {
	const error = saveStoreError(file, snippets);
	if (error) {
		notify(`Cannot save snippets: ${error}`, "error");
		return false;
	}
	return true;
}

/** Run `/snippets` against the user store, reporting through `notify`. */
export function runManagement(args: string, sources: SnippetSources, notify: Notify): void {
	const loaded = loadSources(sources);
	const parsed = args.match(/^\s*(\S+)?(?:\s+([\s\S]*))?$/);
	const action = (parsed?.[1] ?? "list").toLowerCase();
	const rest = (parsed?.[2] ?? "").trim();

	if (loaded.userError) {
		if (action === "set" || action === "rm" || action === "delete") {
			notify(`Cannot modify snippets: ${loaded.userError}`, "error");
			return;
		}
		notify(loaded.userError, "warning");
	}
	if (loaded.projectError) notify(`Project snippets: ${loaded.projectError}`, "warning");
	const snippets = loaded.snippets;

	switch (action) {
		case "list": {
			notify(listSnippets(snippets), "info");
			return;
		}
		case "set": {
			const name = rest.split(/\s/, 1)[0] ?? "";
			if (!NAME_PATTERN.test(name)) {
				notify("Usage: /snippets set <name> <text>", "warning");
				return;
			}
			const raw = rest.slice(name.length).replace(/^\s+/, "");
			const quote = raw[0];
			const value =
				raw.length >= 2 && (quote === "'" || quote === '"') && raw.endsWith(quote)
					? unescapeQuoted(raw.slice(1, -1))
					: raw;
			loaded.user[name] = value;
			if (!saveOrNotify(sources.user, loaded.user, notify)) return;
			notify(`Saved /${name}`, "info");
			return;
		}
		case "rm":
		case "delete": {
			const name = rest.split(/\s/, 1)[0] ?? "";
			if (!NAME_PATTERN.test(name)) {
				notify(`Unknown snippet: ${name ? `/${name}` : "(missing name)"}`, "warning");
				return;
			}
			if (Object.hasOwn(loaded.user, name)) {
				delete loaded.user[name];
				if (!saveOrNotify(sources.user, loaded.user, notify)) return;
				notify(`Deleted /${name}`, "info");
				return;
			}
			if (Object.hasOwn(loaded.project, name)) {
				notify(`Cannot remove /${name}: defined in ${sources.project ?? "project snippets"}`, "warning");
				return;
			}
			notify(`Unknown snippet: /${name}`, "warning");
			return;
		}
		case "clear": {
			if (!saveOrNotify(sources.user, {}, notify)) return;
			notify("Deleted all user snippets", "info");
			return;
		}
		default: {
			notify(
				[
					"Usage:",
					"  /snippets — list",
					"  /snippets set <name> <text>",
					"  /snippets rm <name>",
					"  /snippets clear",
					"Inline: /name='text' or /name=\"text\"",
				].join("\n"),
				"info",
			);
		}
	}
}

export interface PreparedSubmission {
	text: string;
	saved: string[];
	guarded: string[];
	empty: boolean;
	loadError?: string;
	projectError?: string;
}

export type PrepareResult = { ok: true; prepared: PreparedSubmission } | { ok: false; error: string };

export interface PrepareOptions {
	/** Leave a leading snippet unexpanded when its value starts with `/`. */
	guardLeadingSlash?: boolean;
}

/** Strip and persist definitions, then expand snippets in one pass. */
export function prepareSubmission(raw: string, sources: SnippetSources, options: PrepareOptions = {}): PrepareResult {
	if (!raw.includes("/")) {
		return {
			ok: true,
			prepared: { text: raw, saved: [], guarded: [], empty: raw.trim() === "" },
		};
	}

	const loaded = loadSources(sources);
	const snippets = loaded.snippets;
	const { text, definitions } = stripDefinitions(raw);
	const saved: string[] = [];

	if (definitions.length > 0 && loaded.userError) {
		return { ok: false, error: loaded.userError };
	}

	if (definitions.length > 0) {
		for (const [name, value] of definitions) loaded.user[name] = value;
		const error = saveStoreError(sources.user, loaded.user);
		if (error) return { ok: false, error };
		for (const [name, value] of definitions) {
			snippets[name] = value;
			saved.push(name);
		}
	}

	const source = definitions.length > 0 ? tidyAfterDefinitions(text) : text;
	const guarded: string[] = [];
	const expanded = expandSnippets(source, snippets, {
		onLeadingSlash: options.guardLeadingSlash ? (name) => guarded.push(name) : undefined,
	});

	return {
		ok: true,
		prepared: {
			text: expanded,
			saved,
			guarded,
			empty: expanded.trim() === "",
			...(loaded.userError ? { loadError: loaded.userError } : {}),
			...(loaded.projectError ? { projectError: loaded.projectError } : {}),
		},
	};
}
