/**
 * omp adapter: composer submit transform, session lifecycle, and `/snippets`.
 */

import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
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
		project: ctx.isProjectTrusted() ? path.join(cwd, ".omp", "snippets.json") : undefined,
	};
}

function installAutocomplete(ctx: ExtensionContext, seen: WeakSet<object>): void {
	if (seen.has(ctx.ui)) return;
	seen.add(ctx.ui);

	ctx.ui.addAutocompleteProvider((current) => ({
		async getSuggestions(lines, line, col, signal, onPartial) {
			const suggestions = await current.getSuggestions(lines, line, col, signal, onPartial);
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
		getForceFileSuggestions: current.getForceFileSuggestions?.bind(current),
		getInlineHint: current.getInlineHint?.bind(current),
		trySyncModelMentionCompletion: current.trySyncModelMentionCompletion?.bind(current),
		trySyncInlineReplace: current.trySyncInlineReplace?.bind(current),
	}));
}

function registerManagement(pi: ExtensionAPI): void {
	pi.registerCommand("snippets", {
		description: "List, define, or delete inline prompt snippets",
		handler: async (args, ctx) => {
			runManagement(args, sourcesFor(ctx), (message, level) => ctx.ui.notify(message, level));
		},
	});
}

function installSubmitTransform(pi: ExtensionAPI, ctx: ExtensionContext): (() => void) | undefined {
	const composer = ctx.ui.composer;
	if (!composer) return undefined;

	composer.setSubmitTransform((raw) => {
		const sources = sourcesFor(ctx);
		const result = prepareSubmission(raw, sources);
		if (!result.ok) {
			ctx.ui.notify(`Cannot save snippets: ${result.error}`, "error");
			return undefined;
		}
		const prepared = result.prepared;
		if (prepared.loadError) {
			pi.logger.warn("prompt-snippets store error", { file: sources.user, error: prepared.loadError });
		}
		if (prepared.projectError) {
			pi.logger.warn("prompt-snippets project store error", {
				file: sources.project,
				error: prepared.projectError,
			});
		}
		if (prepared.saved.length > 0) {
			ctx.ui.notify(`Saved ${prepared.saved.map((name) => `/${name}`).join(", ")}`, "info");
		}
		if (prepared.empty) {
			// Definitions-only submission: keep the definitions, leave no draft behind.
			ctx.ui.setEditorText("");
			return undefined;
		}
		return prepared.text;
	});

	return () => composer.setSubmitTransform(undefined);
}

export default function promptSnippets(pi: ExtensionAPI): void {
	registerManagement(pi);

	let uninstall: (() => void) | undefined;
	const autocompleteContexts = new WeakSet<object>();
	pi.on("session_start", (_event, ctx) => {
		uninstall?.();
		uninstall = installSubmitTransform(pi, ctx);
		installAutocomplete(ctx, autocompleteContexts);
	});
	pi.on("session_shutdown", () => {
		uninstall?.();
		uninstall = undefined;
	});
}
