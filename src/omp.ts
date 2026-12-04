/**
 * omp adapter: composer submit transform, session lifecycle, and `/snippets`.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { prepareSubmission, resolveSnippetsFile, runManagement } from "./core.ts";

function registerManagement(pi: ExtensionAPI): void {
	pi.registerCommand("snippets", {
		description: "List, define, or delete inline prompt snippets",
		handler: async (args, ctx) => {
			runManagement(args, resolveSnippetsFile(getAgentDir()), (message, level) =>
				ctx.ui.notify(message, level),
			);
		},
	});
}

function installSubmitTransform(pi: ExtensionAPI, ctx: ExtensionContext): (() => void) | undefined {
	const composer = ctx.ui.composer;
	if (!composer) return undefined;
	const file = resolveSnippetsFile(getAgentDir());

	composer.setSubmitTransform(raw => {
		const result = prepareSubmission(raw, file);
		if (!result.ok) {
			ctx.ui.notify(`Cannot save snippets: ${result.error}`, "error");
			return undefined;
		}
		const prepared = result.prepared;
		if (prepared.loadError) {
			pi.logger.warn("prompt-snippets store error", { file, error: prepared.loadError });
		}
		if (prepared.saved.length > 0) {
			ctx.ui.notify(`Saved ${prepared.saved.map(name => `/${name}`).join(", ")}`, "info");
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
	pi.on("session_start", (_event, ctx) => {
		uninstall?.();
		uninstall = installSubmitTransform(pi, ctx);
	});
	pi.on("session_shutdown", () => {
		uninstall?.();
		uninstall = undefined;
	});
}
