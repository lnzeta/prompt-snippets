import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	completeSnippet,
	expandSnippets,
	loadSources,
	loadStore,
	mergeCompletions,
	prepareSubmission,
	resolveSnippetsFile,
	runManagement,
	saveStore,
	snippetPrefixAt,
	stripDefinitions,
} from "../src/core.ts";

const tempDirs: string[] = [];

function makeTempFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-"));
	tempDirs.push(dir);
	return path.join(dir, "snippets.json");
}

function makeProjectFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
	tempDirs.push(dir);
	return path.join(dir, "project", "snippets.json");
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("stripDefinitions", () => {
	test("removes line and inline definitions in order", () => {
		const input = "/tone='Be concise.'\n/tests=\"Add tests\"\nReview /tone this and /tests";
		expect(stripDefinitions(input)).toEqual({
			text: "Review /tone this and /tests",
			definitions: [
				["tone", "Be concise."],
				["tests", "Add tests"],
			],
		});
	});

	test("removes an inline definition between words", () => {
		expect(stripDefinitions("Review /tone='Be concise.' this")).toEqual({
			text: "Review this",
			definitions: [["tone", "Be concise."]],
		});
	});

	test("unescapes quoted values and accepts bare values", () => {
		expect(stripDefinitions(String.raw`/q='it\'s' /raw=fast`)).toEqual({
			text: "",
			definitions: [
				["q", "it's"],
				["raw", "fast"],
			],
		});
	});
});

describe("expandSnippets", () => {
	test("expands known tokens and leaves unknown tokens alone", () => {
		expect(expandSnippets("Review /concise this and /other", { concise: "short" })).toBe(
			"Review short this and /other",
		);
	});

	test("expands once, not recursively", () => {
		expect(expandSnippets("/a", { a: "/b", b: "B" })).toBe("/b");
	});

	test("does not expand relative paths or URLs", () => {
		expect(expandSnippets("src/tone http://x/tone", { tone: "T" })).toBe("src/tone http://x/tone");
	});

	test("does not expand absolute or dot-relative paths", () => {
		expect(expandSnippets("/usr/bin /tmp/x", { usr: "U", tmp: "T" })).toBe("/usr/bin /tmp/x");
		expect(expandSnippets("./foo ../bar", { foo: "F", bar: "B" })).toBe("./foo ../bar");
		expect(expandSnippets("C:/foo ~/bar", { foo: "F", bar: "B" })).toBe("C:/foo ~/bar");
		expect(expandSnippets("/concise/this", { concise: "short" })).toBe("/concise/this");
	});

	test("returns text unchanged when no snippets exist", () => {
		expect(expandSnippets("Review /x", {})).toBe("Review /x");
	});

	test("guards a leading snippet whose value starts with a slash", () => {
		const guarded: string[] = [];
		expect(expandSnippets("/rev src/a.ts", { rev: "/review" }, { onLeadingSlash: (name) => guarded.push(name) })).toBe(
			"/rev src/a.ts",
		);
		expect(guarded).toEqual(["rev"]);
		expect(expandSnippets("Use /rev", { rev: "/review" })).toBe("Use /review");
		expect(expandSnippets("/rev", { rev: "Review" })).toBe("Review");
	});
});

describe("snippetPrefixAt", () => {
	test("returns the token immediately before the cursor", () => {
		expect(snippetPrefixAt(["Review /con"], 0, 11)).toBe("/con");
		expect(snippetPrefixAt(["  /con"], 0, 6)).toBe("/con");
		expect(snippetPrefixAt(["/con"], 0, 4)).toBe("/con");
	});

	test("returns undefined outside a token", () => {
		expect(snippetPrefixAt(["Review con"], 0, 10)).toBeUndefined();
		expect(snippetPrefixAt(["/"], 0, 1)).toBeUndefined();
		expect(snippetPrefixAt([], 0, 0)).toBeUndefined();
	});
});

describe("completeSnippet", () => {
	test("suggests matching snippet names at a token", () => {
		expect(completeSnippet(["Review /con"], 0, 11, { concise: "Be concise.", con: "Short." })).toEqual({
			prefix: "/con",
			items: [
				{ value: "/con", label: "/con", description: "Short." },
				{ value: "/concise", label: "/concise", description: "Be concise." },
			],
		});
	});

	test("matches at the start of a line", () => {
		expect(completeSnippet(["/conc"], 0, 5, { concise: "Be concise." })).toEqual({
			prefix: "/conc",
			items: [{ value: "/concise", label: "/concise", description: "Be concise." }],
		});
	});

	test("ignores bare slashes, missing lines, and non-matches", () => {
		const snippets = { concise: "Be concise." };
		expect(completeSnippet(["/"], 0, 1, snippets)).toBeUndefined();
		expect(completeSnippet([], 2, 0, snippets)).toBeUndefined();
		expect(completeSnippet(["Review con"], 0, 10, snippets)).toBeUndefined();
		expect(completeSnippet(["/zzz"], 0, 4, snippets)).toBeUndefined();
	});

	test("normalizes and truncates descriptions", () => {
		expect(completeSnippet(["/long"], 0, 5, { long: "  a\n\nb  " })).toEqual({
			prefix: "/long",
			items: [{ value: "/long", label: "/long", description: "a b" }],
		});
		expect(completeSnippet(["/long"], 0, 5, { long: "x".repeat(70) })?.items[0].description).toBe(
			`${"x".repeat(60)}...`,
		);
	});
});

describe("mergeCompletions", () => {
	const snippets = {
		prefix: "/con",
		items: [
			{ value: "/con", label: "/con" },
			{ value: "/concise", label: "/concise" },
		],
	};
	const current = {
		prefix: "/con",
		items: [
			{ value: "/concise", label: "command" },
			{ value: "/config", label: "/config" },
		],
	};

	test("adds snippets and removes duplicate host items", () => {
		expect(mergeCompletions(current, snippets)).toEqual({
			prefix: "/con",
			items: [...snippets.items, { value: "/config", label: "/config" }],
		});
	});

	test("returns whichever side exists", () => {
		expect(mergeCompletions(null, snippets)).toEqual(snippets);
		expect(mergeCompletions(current, undefined)).toBe(current);
	});

	test("keeps host suggestions on prefix mismatch", () => {
		expect(mergeCompletions(current, { prefix: "/co", items: [] })).toBe(current);
	});

	test("accepts indented host prefixes", () => {
		const indented = { prefix: "  /con", items: [{ value: "/config", label: "/config" }] };
		expect(mergeCompletions(indented, snippets)).toEqual({
			prefix: "  /con",
			items: [...snippets.items, { value: "/config", label: "/config" }],
		});
		expect(mergeCompletions({ prefix: "x/con", items: [] }, snippets)).toEqual({
			prefix: "x/con",
			items: [],
		});
	});
});

describe("store", () => {
	test("round-trips snippets", () => {
		const file = makeTempFile();
		saveStore(file, { tone: "Be concise." });
		expect(loadStore(file)).toEqual({ snippets: { tone: "Be concise." } });
	});

	test("merges project snippets with user snippets taking precedence", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(user, { shared: "user", userOnly: "u" });
		saveStore(project, { shared: "project", projectOnly: "p" });

		const loaded = loadSources({ user, project });
		expect(loaded.snippets).toEqual({ shared: "user", userOnly: "u", projectOnly: "p" });
		expect(loaded.user).toEqual({ shared: "user", userOnly: "u" });
		expect(loaded.project).toEqual({ shared: "project", projectOnly: "p" });
	});

	test("reports project errors without discarding user snippets", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(user, { userOnly: "u" });
		fs.mkdirSync(path.dirname(project), { recursive: true });
		fs.writeFileSync(project, "{");

		const loaded = loadSources({ user, project });
		expect(loaded.snippets).toEqual({ userOnly: "u" });
		expect(loaded.projectError).toContain("cannot parse");
	});

	test("reports malformed and non-object stores", () => {
		const file = makeTempFile();
		fs.writeFileSync(file, "{");
		expect(loadStore(file).error).toContain("cannot parse");
		fs.writeFileSync(file, "[]");
		expect(loadStore(file).error).toBe("snippets file is not a JSON object");
	});

	test("filters invalid names and values", () => {
		const file = makeTempFile();
		fs.writeFileSync(file, JSON.stringify({ ok: "x", 1: "n", bad: 2 }));
		expect(loadStore(file)).toEqual({ snippets: { ok: "x" } });
	});

	test("reports unreadable paths", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-"));
		tempDirs.push(dir);
		expect(loadStore(dir).error).toBeDefined();
	});

	test("cleans up when the target cannot be replaced", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-"));
		tempDirs.push(dir);
		expect(() => saveStore(dir, { x: "y" })).toThrow();
		expect(fs.existsSync(`${dir}.${process.pid}.tmp`)).toBe(false);
	});

	test("honors PROMPT_SNIPPETS_FILE", () => {
		const previous = process.env.PROMPT_SNIPPETS_FILE;
		try {
			process.env.PROMPT_SNIPPETS_FILE = "/tmp/custom-snippets.json";
			expect(resolveSnippetsFile("/agent")).toBe("/tmp/custom-snippets.json");
			delete process.env.PROMPT_SNIPPETS_FILE;
			expect(resolveSnippetsFile("/agent")).toBe(path.join("/agent", "snippets.json"));
		} finally {
			if (previous === undefined) delete process.env.PROMPT_SNIPPETS_FILE;
			else process.env.PROMPT_SNIPPETS_FILE = previous;
		}
	});
});

describe("prepareSubmission", () => {
	test("saves definitions and expands in the same prompt", () => {
		const file = makeTempFile();
		expect(prepareSubmission("/tone='Be concise.'\nReview /tone this", { user: file })).toEqual({
			ok: true,
			prepared: {
				text: "Review Be concise. this",
				saved: ["tone"],
				guarded: [],
				empty: false,
			},
		});
		expect(loadStore(file).snippets).toEqual({ tone: "Be concise." });
	});

	test("treats a definitions-only prompt as empty", () => {
		const file = makeTempFile();
		const result = prepareSubmission("/tone='Be concise.'", { user: file });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.prepared.empty).toBe(true);
	});

	test("expands a definition used later in the same prompt", () => {
		const file = makeTempFile();
		const result = prepareSubmission("/x='A' /x", { user: file });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.prepared.text).toBe("A");
	});

	test("expands project snippets with user snippets taking precedence", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(user, { shared: "user" });
		saveStore(project, { shared: "project", extra: "E" });

		const result = prepareSubmission("/shared /extra", { user, project });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.prepared.text).toBe("user E");
	});

	test("saves definitions only to the user store", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(project, { shared: "project" });

		const result = prepareSubmission("/shared='user' /shared", { user, project });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.prepared.text).toBe("user");
		expect(loadStore(user).snippets).toEqual({ shared: "user" });
		expect(loadStore(project).snippets).toEqual({ shared: "project" });
	});

	test("returns project load errors", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(user, { tone: "T" });
		fs.mkdirSync(path.dirname(project), { recursive: true });
		fs.writeFileSync(project, "{");

		const result = prepareSubmission("Use /tone", { user, project });
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.prepared.text).toBe("Use T");
			expect(result.prepared.projectError).toContain("cannot parse");
		}
	});

	test("guards a leading slash only when asked", () => {
		const file = makeTempFile();
		saveStore(file, { rev: "/review" });

		const guarded = prepareSubmission("/rev src/a.ts", { user: file }, { guardLeadingSlash: true });
		expect(guarded.ok).toBe(true);
		if (guarded.ok) {
			expect(guarded.prepared.text).toBe("/rev src/a.ts");
			expect(guarded.prepared.guarded).toEqual(["rev"]);
		}

		const unguarded = prepareSubmission("/rev src/a.ts", { user: file });
		expect(unguarded.ok).toBe(true);
		if (unguarded.ok) expect(unguarded.prepared.text).toBe("/review src/a.ts");
	});

	test("returns a load error without blocking the prompt", () => {
		const file = makeTempFile();
		fs.writeFileSync(file, "{");
		const result = prepareSubmission("Use /tone", { user: file });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.prepared.loadError).toContain("cannot parse");
	});

	test("cancels when the store cannot be written", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-"));
		tempDirs.push(dir);
		const file = path.join(dir, "snippets.json");
		fs.writeFileSync(file, "{}");
		fs.mkdirSync(`${file}.${process.pid}.tmp`);

		const result = prepareSubmission("/tone='x'", { user: file });
		expect(result.ok).toBe(false);
	});

	test("refuses definitions when the store is unreadable", () => {
		const file = makeTempFile();
		fs.writeFileSync(file, "{ broken");
		const result = prepareSubmission("/new=value", { user: file });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("cannot parse");
		expect(fs.readFileSync(file, "utf8")).toBe("{ broken");
	});

	test("skips the store when the prompt has no slash", () => {
		const file = makeTempFile();
		fs.writeFileSync(file, "{ broken");
		expect(prepareSubmission("plain prompt", { user: file })).toEqual({
			ok: true,
			prepared: { text: "plain prompt", saved: [], guarded: [], empty: false },
		});
	});
});

describe("runManagement", () => {
	test("sets, lists, removes, and clears snippets", () => {
		const file = makeTempFile();
		const messages: Array<{ message: string; level: string }> = [];
		const notify = (message: string, level: string) => messages.push({ message, level });

		runManagement("set tone Be concise.", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Saved /tone", level: "info" });
		runManagement("list", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "/tone = Be concise.", level: "info" });
		runManagement("rm tone", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Deleted /tone", level: "info" });
		runManagement("clear", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Deleted all user snippets", level: "info" });
	});

	test("lists an empty store", () => {
		const messages: Array<{ message: string; level: string }> = [];
		runManagement("list", { user: makeTempFile() }, (message, level) => messages.push({ message, level }));
		expect(messages.pop()).toEqual({
			message: "No snippets. Define one inline: /name='text with spaces'",
			level: "info",
		});
	});

	test("sets quoted values with escapes", () => {
		const file = makeTempFile();
		runManagement(String.raw`set q 'it\'s'`, { user: file }, () => {});
		expect(loadStore(file).snippets).toEqual({ q: "it's" });
	});

	test("truncates long values in list output", () => {
		const file = makeTempFile();
		saveStore(file, { long: "x".repeat(70) });
		const messages: Array<{ message: string; level: string }> = [];
		runManagement("list", { user: file }, (message, level) => messages.push({ message, level }));
		expect(messages.pop()?.message).toBe(`/long = ${"x".repeat(60)}...`);
	});

	test("reports invalid names and unknown snippets", () => {
		const file = makeTempFile();
		const messages: Array<{ message: string; level: string }> = [];
		const notify = (message: string, level: string) => messages.push({ message, level });

		runManagement("set", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Usage: /snippets set <name> <text>", level: "warning" });
		runManagement("rm missing", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Unknown snippet: /missing", level: "warning" });
		runManagement("rm", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Unknown snippet: (missing name)", level: "warning" });
	});

	test("reports unknown actions", () => {
		const messages: Array<{ message: string; level: string }> = [];
		runManagement("bogus", { user: makeTempFile() }, (message, level) => messages.push({ message, level }));
		expect(messages.pop()?.message).toContain("Usage:");
	});

	test("reports save failures", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-"));
		tempDirs.push(dir);
		const blocked = path.join(dir, "blocked");
		fs.writeFileSync(blocked, "x");
		const file = path.join(blocked, "snippets.json");
		const messages: Array<{ message: string; level: string }> = [];
		const notify = (message: string, level: string) => messages.push({ message, level });

		runManagement("set tone calm", { user: file }, notify);
		expect(messages.some((entry) => entry.level === "error")).toBe(true);
		runManagement("clear", { user: file }, notify);
		expect(messages.filter((entry) => entry.level === "error")).toHaveLength(2);
	});

	test("refuses mutations but allows clear on an unreadable store", () => {
		const file = makeTempFile();
		fs.writeFileSync(file, "{ broken");
		const messages: Array<{ message: string; level: string }> = [];
		const notify = (message: string, level: string) => messages.push({ message, level });

		runManagement("set tone calm", { user: file }, notify);
		expect(messages.pop()).toEqual({
			message: expect.stringContaining("Cannot modify snippets:"),
			level: "error",
		});
		runManagement("rm tone", { user: file }, notify);
		expect(messages.pop()).toEqual({
			message: expect.stringContaining("Cannot modify snippets:"),
			level: "error",
		});
		expect(fs.readFileSync(file, "utf8")).toBe("{ broken");

		runManagement("list", { user: file }, notify);
		expect(messages.pop()?.message).toContain("No snippets");
		runManagement("clear", { user: file }, notify);
		expect(messages.pop()).toEqual({ message: "Deleted all user snippets", level: "info" });
		expect(loadStore(file).snippets).toEqual({});
	});

	test("lists merged snippets and refuses to remove project-only entries", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(user, { userOnly: "u" });
		saveStore(project, { projectOnly: "p" });
		const messages: Array<{ message: string; level: string }> = [];
		const notify = (message: string, level: string) => messages.push({ message, level });

		runManagement("list", { user, project }, notify);
		expect(messages.pop()?.message).toContain("/projectOnly = p");
		runManagement("rm projectOnly", { user, project }, notify);
		expect(messages.pop()).toEqual({
			message: `Cannot remove /projectOnly: defined in ${project}`,
			level: "warning",
		});
		runManagement("rm userOnly", { user, project }, notify);
		expect(messages.pop()).toEqual({ message: "Deleted /userOnly", level: "info" });
		runManagement("clear", { user, project }, notify);
		expect(messages.pop()).toEqual({ message: "Deleted all user snippets", level: "info" });
		expect(loadStore(user).snippets).toEqual({});
		expect(loadStore(project).snippets).toEqual({ projectOnly: "p" });
	});

	test("warns about project errors and writes only the user store", () => {
		const user = makeTempFile();
		const project = makeProjectFile();
		saveStore(user, { tone: "T" });
		fs.mkdirSync(path.dirname(project), { recursive: true });
		fs.writeFileSync(project, "{");
		const messages: Array<{ message: string; level: string }> = [];
		const notify = (message: string, level: string) => messages.push({ message, level });

		runManagement("set tone calm", { user, project }, notify);
		expect(messages).toContainEqual({
			message: expect.stringContaining("Project snippets:"),
			level: "warning",
		});
		expect(loadStore(user).snippets).toEqual({ tone: "calm" });
		expect(fs.readFileSync(project, "utf8")).toBe("{");
	});
});
