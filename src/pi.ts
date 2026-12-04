/**
 * pi adapter: `input` transform and `/snippets`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { prepareSubmission, resolveSnippetsFile, runManagement } from "./core.ts";

export default function promptSnippets(pi: ExtensionAPI): void {
	const file = resolveSnippetsFile(getAgentDir());

	pi.registerCommand("snippets", {
		description: "List, define, or delete inline prompt snippets",
		handler: async (args, ctx) => {
			runManagement(args, file, (message, level) => ctx.ui.notify(message, level));
		},
	});

	pi.on("input", (event, ctx) => {
		// Extension-injected messages are not user drafts; leave them untouched.
		if (event.source === "extension") return { action: "continue" };

		const result = prepareSubmission(event.text, file, { guardLeadingSlash: true });
		if (!result.ok) {
			ctx.ui.notify(`Cannot save snippets: ${result.error}`, "error");
			return { action: "handled" };
		}

		const prepared = result.prepared;
		if (prepared.loadError) {
			ctx.ui.notify(`Snippet store error: ${prepared.loadError}`, "warning");
		}
		if (prepared.saved.length > 0) {
			ctx.ui.notify(`Saved ${prepared.saved.map(name => `/${name}`).join(", ")}`, "info");
		}
		if (prepared.guarded.length > 0) {
			const names = prepared.guarded.map(name => `/${name}`).join(", ");
			ctx.ui.notify(
				`Left ${names} unexpanded: a leading "/" would be treated as a command`,
				"warning",
			);
		}
		if (prepared.empty) {
			// Definitions-only submission: keep the definitions, send nothing.
			if (event.source === "interactive") ctx.ui.setEditorText("");
			return { action: "handled" };
		}
		const text =
			prepared.guarded.length > 0 && prepared.text.startsWith("/")
				? ` ${prepared.text}`
				: prepared.text;
		if (text === event.text) return { action: "continue" };
		return { action: "transform", text };
	});
}
