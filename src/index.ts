/**
 * Inline prompt snippets.
 *
 * Expand anywhere in a prompt:
 *   Review /concise this function, then /tests
 *
 * Define or redefine inline (definitions are saved and removed before sending):
 *   /concise='Answer in short sentences.' /tests='Add tests for changed behavior.'
 *
 * Definitions and uses can share one prompt. Expansion is a single pass: text
 * inside a snippet value is inserted literally and never expanded again.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";

export type SnippetMap = Record<string, string>;

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
const NAME_SOURCE = "[A-Za-z_][A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+)*";
const VALUE_SOURCE = String.raw`(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([^\s]+))`;

const LINE_DEFINITION = new RegExp(
	`^[ \\t]*\\/(${NAME_SOURCE})[ \\t]*=[ \\t]*${VALUE_SOURCE}[ \\t]*(?:\\r?\\n|$)`,
	"gm",
);
const INLINE_DEFINITION = new RegExp(`(^[ \\t]*|[ \\t]+)\\/(${NAME_SOURCE})[ \\t]*=[ \\t]*${VALUE_SOURCE}`, "gm");
const USE = new RegExp(String.raw`(?<![\w/])\/(${NAME_SOURCE})(?![\w=\-])(?!\.\w)`, "g");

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

/** Replace every defined `/name` token in `text`; unknown tokens stay untouched. */
export function expandSnippets(text: string, snippets: SnippetMap): string {
	if (Object.keys(snippets).length === 0) return text;
	return text.replace(USE, (token, name: string) => (Object.hasOwn(snippets, name) ? snippets[name] : token));
}

/** Collapse whitespace left behind by removed definition tokens. */
function tidyAfterDefinitions(text: string): string {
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

function listSnippets(snippets: SnippetMap): string {
	const names = Object.keys(snippets).sort();
	if (names.length === 0) {
		return "No snippets. Define one inline: /name='text with spaces'";
	}
	return names
		.map(name => {
			const value = snippets[name].replace(/\s+/g, " ").trim();
			return `/${name} = ${value.length > 60 ? `${value.slice(0, 60)}...` : value}`;
		})
		.join("\n");
}

function registerManagement(pi: ExtensionAPI): void {
	pi.registerCommand("snippets", {
		description: "List, define, or delete inline prompt snippets",
		handler: async (args, ctx) => {
			const file = path.join(getAgentDir(), "snippets.json");
			const loaded = loadStore(file);
			if (loaded.error) ctx.ui.notify(loaded.error, "warning");
			const snippets = loaded.snippets;

			const parsed = args.match(/^\s*(\S+)?(?:\s+([\s\S]*))?$/);
			const action = (parsed?.[1] ?? "list").toLowerCase();
			const rest = (parsed?.[2] ?? "").trim();

			switch (action) {
				case "list": {
					ctx.ui.notify(listSnippets(snippets), "info");
					return;
				}
				case "set": {
					const name = rest.split(/\s/, 1)[0] ?? "";
					if (!NAME_PATTERN.test(name)) {
						ctx.ui.notify("Usage: /snippets set <name> <text>", "warning");
						return;
					}
					const raw = rest.slice(name.length).replace(/^\s+/, "");
					const quote = raw[0];
					const value =
						raw.length >= 2 && (quote === "'" || quote === '"') && raw.endsWith(quote)
							? unescapeQuoted(raw.slice(1, -1))
							: raw;
					snippets[name] = value;
					try {
						saveStore(file, snippets);
					} catch (error) {
						ctx.ui.notify(`Cannot save snippets: ${String(error)}`, "error");
						return;
					}
					ctx.ui.notify(`Saved /${name}`, "info");
					return;
				}
				case "rm":
				case "delete": {
					const name = rest.split(/\s/, 1)[0] ?? "";
					if (!NAME_PATTERN.test(name) || !Object.hasOwn(snippets, name)) {
						ctx.ui.notify(`Unknown snippet: ${name ? `/${name}` : "(missing name)"}`, "warning");
						return;
					}
					delete snippets[name];
					try {
						saveStore(file, snippets);
					} catch (error) {
						ctx.ui.notify(`Cannot save snippets: ${String(error)}`, "error");
						return;
					}
					ctx.ui.notify(`Deleted /${name}`, "info");
					return;
				}
				case "clear": {
					try {
						saveStore(file, {});
					} catch (error) {
						ctx.ui.notify(`Cannot save snippets: ${String(error)}`, "error");
						return;
					}
					ctx.ui.notify("Deleted all snippets", "info");
					return;
				}
				default: {
					ctx.ui.notify(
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
		},
	});
}

function installSubmitTransform(pi: ExtensionAPI, ctx: ExtensionContext): (() => void) | undefined {
	const composer = ctx.ui.composer;
	if (!composer) return undefined;

	composer.setSubmitTransform(raw => {
		const file = path.join(getAgentDir(), "snippets.json");
		const loaded = loadStore(file);
		if (loaded.error) pi.logger.warn("prompt-snippets store error", { file, error: loaded.error });
		const snippets = loaded.snippets;

		const { text, definitions } = stripDefinitions(raw);

		if (definitions.length > 0) {
			for (const [name, value] of definitions) snippets[name] = value;
			try {
				saveStore(file, snippets);
			} catch (error) {
				ctx.ui.notify(`Cannot save snippets: ${String(error)}`, "error");
				return undefined;
			}
			ctx.ui.notify(
				`Saved ${definitions.map(([name]) => `/${name}`).join(", ")}`,
				"info",
			);
		}

		const source = definitions.length > 0 ? tidyAfterDefinitions(text) : text;
		const expanded = expandSnippets(source, snippets);

		if (expanded.trim() === "") {
			// Definitions-only submission: keep the definitions, leave no draft behind.
			ctx.ui.setEditorText("");
			return undefined;
		}
		return expanded;
	});

	return () => composer.setSubmitTransform(undefined);
}

export default function promptSnippets(pi: ExtensionAPI): void {
	registerManagement(pi);

	let uninstall: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		uninstall?.();
		uninstall = installSubmitTransform(pi, ctx);
	});
	pi.on("session_shutdown", () => {
		uninstall?.();
		uninstall = undefined;
	});
}
