/**
 * pi adapter: `input` transform and `/snippets`.
 */

import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	completeSnippet,
	loadSources,
	mergeCompletions,
	prepareSubmission,
	resolveSnippetsFile,
	runManagement,
	type SnippetSources,
	snippetPrefixAt,
} from "./core.ts";

function sourcesFor(ctx: ExtensionContext): SnippetSources {
	const cwd = ctx.sessionManager.getCwd();
	return {
		user: resolveSnippetsFile(getAgentDir()),
		project: ctx.isProjectTrusted() ? path.join(cwd, CONFIG_DIR_NAME, "snippets.json") : undefined,
	};
}

function installAutocomplete(ctx: ExtensionContext, seen: WeakSet<object>): void {
	if (seen.has(ctx.ui)) return;
	seen.add(ctx.ui);

	ctx.ui.addAutocompleteProvider((current) => ({
		async getSuggestions(lines, line, col, options) {
			const suggestions = await current.getSuggestions(lines, line, col, options);
			if (!snippetPrefixAt(lines, line, col)) return suggestions;
			const sources = sourcesFor(ctx);
			return mergeCompletions(suggestions, completeSnippet(lines, line, col, loadSources(sources).snippets));
		},
		applyCompletion(lines, line, col, item, prefix) {
			return current.applyCompletion(lines, line, col, item, prefix);
		},
		shouldTriggerFileCompletion(lines, line, col) {
			return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
		},
	}));
}

export default function promptSnippets(pi: ExtensionAPI): void {
	const autocompleteContexts = new WeakSet<object>();

	pi.registerCommand("snippets", {
		description: "List, define, or delete inline prompt snippets",
		handler: async (args, ctx) => {
			runManagement(args, sourcesFor(ctx), (message, level) => ctx.ui.notify(message, level));
		},
	});

	pi.on("session_start", (_event, ctx) => {
		installAutocomplete(ctx, autocompleteContexts);
	});

	pi.on("input", (event, ctx) => {
		// Extension-injected messages are not user drafts; leave them untouched.
		if (event.source === "extension") return { action: "continue" };

		const result = prepareSubmission(event.text, sourcesFor(ctx), { guardLeadingSlash: true });
		if (!result.ok) {
			ctx.ui.notify(`Cannot save snippets: ${result.error}`, "error");
			return { action: "handled" };
		}

		const prepared = result.prepared;
		if (prepared.loadError) {
			ctx.ui.notify(`Snippet store error: ${prepared.loadError}`, "warning");
		}
		if (prepared.projectError) {
			ctx.ui.notify(`Project snippets error: ${prepared.projectError}`, "warning");
		}
		if (prepared.saved.length > 0) {
			ctx.ui.notify(`Saved ${prepared.saved.map((name) => `/${name}`).join(", ")}`, "info");
		}
		if (prepared.guarded.length > 0) {
			const names = prepared.guarded.map((name) => `/${name}`).join(", ");
			ctx.ui.notify(`Left ${names} unexpanded: a leading "/" would be treated as a command`, "warning");
		}
		if (prepared.empty) {
			// Definitions-only submission: keep the definitions, send nothing.
			if (event.source === "interactive") ctx.ui.setEditorText("");
			return { action: "handled" };
		}
		const text = prepared.guarded.length > 0 && prepared.text.startsWith("/") ? ` ${prepared.text}` : prepared.text;
		if (text === event.text) return { action: "continue" };
		return { action: "transform", text };
	});
}
