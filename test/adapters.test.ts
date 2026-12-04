import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	InputEvent,
	InputEventResult,
	ExtensionAPI as PiAPI,
	ExtensionCommandContext as PiCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI as OmpAPI, ExtensionContext as OmpContext } from "@oh-my-pi/pi-coding-agent";
import { loadStore, saveStore } from "../src/core.ts";
import ompAdapter from "../src/omp.ts";
import piAdapter from "../src/pi.ts";

const tempDirs: string[] = [];
const initialStoreEnv = process.env.PROMPT_SNIPPETS_FILE;

function makeStoreFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-adapter-"));
	tempDirs.push(dir);
	const file = path.join(dir, "snippets.json");
	process.env.PROMPT_SNIPPETS_FILE = file;
	return file;
}

function makeBlockedStoreFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-adapter-"));
	tempDirs.push(dir);
	const blocked = path.join(dir, "blocked");
	fs.writeFileSync(blocked, "x");
	const file = path.join(blocked, "snippets.json");
	process.env.PROMPT_SNIPPETS_FILE = file;
	return file;
}

afterEach(() => {
	if (initialStoreEnv === undefined) delete process.env.PROMPT_SNIPPETS_FILE;
	else process.env.PROMPT_SNIPPETS_FILE = initialStoreEnv;
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type PiCommandHandler = (args: string, ctx: PiCommandContext) => Promise<void>;
type PiInputHandler = (event: InputEvent, ctx: PiCommandContext) => InputEventResult;
type PiSessionStart = (event: unknown, ctx: PiCommandContext) => void;

interface TestCompletionItem {
	value: string;
	label: string;
	description?: string;
}

interface TestSuggestions {
	prefix: string;
	items: TestCompletionItem[];
}

interface TestAutocompleteProvider {
	getSuggestions(
		lines: string[],
		line: number,
		col: number,
		optionsOrSignal?: unknown,
		onPartial?: unknown,
	): Promise<TestSuggestions | null>;
	applyCompletion(
		lines: string[],
		line: number,
		col: number,
		item: TestCompletionItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number };
	shouldTriggerFileCompletion?(lines: string[], line: number, col: number): boolean;
	getForceFileSuggestions?(
		lines: string[],
		line: number,
		col: number,
		signal?: AbortSignal,
	): Promise<TestSuggestions | null>;
	getInlineHint?(lines: string[], line: number, col: number): string | null;
	trySyncInlineReplace?(textBeforeCursor: string): { replaceLen: number; insert: string } | null;
	trySyncModelMentionCompletion?(lines: string[], line: number, col: number): unknown;
}

type TestAutocompleteFactory = (current: TestAutocompleteProvider) => TestAutocompleteProvider;

function makePiHarness() {
	const commands: Record<string, PiCommandHandler> = {};
	const handlers: { input?: PiInputHandler; session_start?: PiSessionStart } = {};
	const pi = {
		registerCommand(name: string, options: { handler: PiCommandHandler }) {
			commands[name] = options.handler;
		},
		on(event: string, handler: unknown) {
			if (typeof handler !== "function") return;
			if (event === "input") handlers.input = handler as PiInputHandler;
			if (event === "session_start") handlers.session_start = handler as PiSessionStart;
		},
	} as unknown as PiAPI; // mock exposes only the hooks this adapter uses
	piAdapter(pi);
	return { commands, handlers, pi };
}

function makePiContext(options: { cwd?: string; trusted?: boolean } = {}) {
	const notices: Array<{ message: string; level: string }> = [];
	const state = { editor: "draft", cwd: options.cwd ?? process.cwd() };
	const autocompleteFactories: TestAutocompleteFactory[] = [];
	const ctx = {
		cwd: state.cwd,
		isProjectTrusted: () => options.trusted ?? false,
		sessionManager: { getCwd: () => state.cwd },
		ui: {
			notify(message: string, level: string) {
				notices.push({ message, level });
			},
			setEditorText(text: string) {
				state.editor = text;
			},
			addAutocompleteProvider(factory: TestAutocompleteFactory) {
				autocompleteFactories.push(factory);
			},
		},
	} as unknown as PiCommandContext; // mock exposes only the hooks this adapter uses
	return { ctx, notices, state, autocompleteFactories };
}

describe("pi adapter", () => {
	test("saves definitions and expands input", () => {
		const file = makeStoreFile();
		const { handlers } = makePiHarness();
		const { ctx, notices } = makePiContext();

		const result = handlers.input!(
			{ type: "input", source: "interactive", text: "/tone='Be concise.'\nReview /tone this" },
			ctx,
		);

		expect(result).toEqual({ action: "transform", text: "Review Be concise. this" });
		expect(notices).toContainEqual({ message: "Saved /tone", level: "info" });
		expect(loadStore(file).snippets).toEqual({ tone: "Be concise." });
	});

	test("sends nothing for definitions-only and blank input", () => {
		const file = makeStoreFile();
		const { handlers } = makePiHarness();
		const { ctx, state } = makePiContext();

		expect(handlers.input!({ type: "input", source: "interactive", text: "/only='saved'" }, ctx)).toEqual({
			action: "handled",
		});
		expect(state.editor).toBe("");
		expect(loadStore(file).snippets).toEqual({ only: "saved" });

		expect(handlers.input!({ type: "input", source: "interactive", text: "   " }, ctx)).toEqual({
			action: "handled",
		});

		state.editor = "keep me";
		expect(handlers.input!({ type: "input", source: "rpc", text: "/rpc='value'" }, ctx)).toEqual({
			action: "handled",
		});
		expect(state.editor).toBe("keep me");
	});

	test("leaves extension messages untouched", () => {
		makeStoreFile();
		const { handlers } = makePiHarness();
		const { ctx } = makePiContext();
		expect(handlers.input!({ type: "input", source: "extension", text: "/rev" }, ctx)).toEqual({
			action: "continue",
		});
	});

	test("reads trusted project snippets and ignores untrusted ones", () => {
		const user = makeStoreFile();
		saveStore(user, { tone: "user" });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
		tempDirs.push(cwd);
		saveStore(path.join(cwd, ".pi", "snippets.json"), { tone: "project", extra: "E" });
		const { handlers } = makePiHarness();

		const trusted = makePiContext({ cwd, trusted: true });
		expect(handlers.input!({ type: "input", source: "interactive", text: "/tone /extra" }, trusted.ctx)).toEqual({
			action: "transform",
			text: "user E",
		});

		const untrusted = makePiContext({ cwd, trusted: false });
		expect(handlers.input!({ type: "input", source: "interactive", text: "/extra" }, untrusted.ctx)).toEqual({
			action: "continue",
		});
	});

	test("reports project store errors", () => {
		makeStoreFile();
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
		tempDirs.push(cwd);
		const project = path.join(cwd, ".pi", "snippets.json");
		fs.mkdirSync(path.dirname(project), { recursive: true });
		fs.writeFileSync(project, "{");
		const { handlers } = makePiHarness();
		const { ctx, notices } = makePiContext({ cwd, trusted: true });

		expect(handlers.input!({ type: "input", source: "interactive", text: "Use /tone" }, ctx)).toEqual({
			action: "continue",
		});
		expect(notices).toContainEqual({
			message: expect.stringContaining("Project snippets error:"),
			level: "warning",
		});
	});

	test("guards a leading slash and warns", () => {
		const file = makeStoreFile();
		saveStore(file, { rev: "/review" });
		const { handlers } = makePiHarness();
		const { ctx, notices } = makePiContext();

		expect(handlers.input!({ type: "input", source: "interactive", text: "/rev src/a.ts" }, ctx)).toEqual({
			action: "transform",
			text: " /rev src/a.ts",
		});
		expect(notices).toContainEqual({
			message: 'Left /rev unexpanded: a leading "/" would be treated as a command',
			level: "warning",
		});
	});

	test("reports a load error without blocking input", () => {
		const file = makeStoreFile();
		fs.writeFileSync(file, "{");
		const { handlers } = makePiHarness();
		const { ctx, notices } = makePiContext();

		expect(handlers.input!({ type: "input", source: "interactive", text: "Use /tone" }, ctx)).toEqual({
			action: "continue",
		});
		expect(notices.some((entry) => entry.message.startsWith("Snippet store error:"))).toBe(true);
	});

	test("cancels when the store cannot be written", () => {
		makeBlockedStoreFile();
		const { handlers } = makePiHarness();
		const { ctx, notices } = makePiContext();

		expect(handlers.input!({ type: "input", source: "interactive", text: "/x='y'" }, ctx)).toEqual({
			action: "handled",
		});
		expect(notices.some((entry) => entry.level === "error")).toBe(true);
	});

	test("registers the management command", async () => {
		const file = makeStoreFile();
		const { commands } = makePiHarness();
		const { ctx } = makePiContext();
		await commands.snippets("set tone calm", ctx);
		expect(loadStore(file).snippets).toEqual({ tone: "calm" });
	});

	test("adds snippet completions and delegates host autocomplete", async () => {
		const file = makeStoreFile();
		saveStore(file, { concise: "Be concise.", con: "Short." });
		const { handlers } = makePiHarness();
		const { ctx, autocompleteFactories } = makePiContext();
		handlers.session_start!({}, ctx);
		handlers.session_start!({}, ctx);
		expect(autocompleteFactories).toHaveLength(1);

		const current: TestAutocompleteProvider = {
			async getSuggestions(lines) {
				if (lines[0]?.startsWith("@")) {
					return { prefix: "@", items: [{ value: "@x", label: "@x" }] };
				}
				return {
					prefix: "/con",
					items: [
						{ value: "/concise", label: "command" },
						{ value: "/config", label: "/config" },
					],
				};
			},
			applyCompletion() {
				return { lines: ["applied"], cursorLine: 0, cursorCol: 7 };
			},
			shouldTriggerFileCompletion() {
				return false;
			},
		};
		const provider = autocompleteFactories[0](current);
		expect(await provider.getSuggestions(["/con"], 0, 4)).toEqual({
			prefix: "/con",
			items: [
				{ value: "/con", label: "/con", description: "Short." },
				{ value: "/concise", label: "/concise", description: "Be concise." },
				{ value: "/config", label: "/config" },
			],
		});
		expect(await provider.getSuggestions(["@file"], 0, 5)).toEqual({
			prefix: "@",
			items: [{ value: "@x", label: "@x" }],
		});
		expect(provider.applyCompletion([], 0, 0, { value: "/x", label: "/x" }, "/x")).toEqual({
			lines: ["applied"],
			cursorLine: 0,
			cursorCol: 7,
		});
		expect(provider.shouldTriggerFileCompletion!([], 0, 0)).toBe(false);

		const noHost: TestAutocompleteProvider = {
			async getSuggestions() {
				return null;
			},
			applyCompletion() {
				return { lines: [], cursorLine: 0, cursorCol: 0 };
			},
		};
		const fallback = autocompleteFactories[0](noHost);
		expect(await fallback.getSuggestions(["/con"], 0, 4)).toEqual({
			prefix: "/con",
			items: [
				{ value: "/con", label: "/con", description: "Short." },
				{ value: "/concise", label: "/concise", description: "Be concise." },
			],
		});
		expect(fallback.shouldTriggerFileCompletion!([], 0, 0)).toBe(true);

		const mismatch: TestAutocompleteProvider = {
			async getSuggestions() {
				return { prefix: "/co", items: [{ value: "/config", label: "/config" }] };
			},
			applyCompletion() {
				return { lines: [], cursorLine: 0, cursorCol: 0 };
			},
		};
		expect(await autocompleteFactories[0](mismatch).getSuggestions(["/con"], 0, 4)).toEqual({
			prefix: "/co",
			items: [{ value: "/config", label: "/config" }],
		});
	});
});

type OmpCommandHandler = (args: string, ctx: OmpContext) => Promise<void>;
type OmpSessionStart = (event: unknown, ctx: OmpContext) => void;
type OmpSessionShutdown = () => void;

function makeOmpHarness() {
	const commands: Record<string, OmpCommandHandler> = {};
	const handlers: { session_start?: OmpSessionStart; session_shutdown?: OmpSessionShutdown } = {};
	const warnings: unknown[][] = [];
	const pi = {
		registerCommand(name: string, options: { handler: OmpCommandHandler }) {
			commands[name] = options.handler;
		},
		on(event: string, handler: unknown) {
			if (typeof handler !== "function") return;
			if (event === "session_start") handlers.session_start = handler as OmpSessionStart;
			if (event === "session_shutdown") handlers.session_shutdown = handler as OmpSessionShutdown;
		},
		logger: {
			warn(...args: unknown[]) {
				warnings.push(args);
			},
		},
	} as unknown as OmpAPI; // mock exposes only the hooks this adapter uses
	ompAdapter(pi);
	return { commands, handlers, warnings, pi };
}

function makeOmpContext(withComposer = true, options: { cwd?: string; trusted?: boolean } = {}) {
	const notices: Array<{ message: string; level: string }> = [];
	const state: { editor: string; cwd: string; transform?: (raw: string) => string | undefined } = {
		editor: "draft",
		cwd: options.cwd ?? process.cwd(),
	};
	const autocompleteFactories: TestAutocompleteFactory[] = [];
	const ui: {
		notify: (message: string, level: string) => void;
		setEditorText: (text: string) => void;
		addAutocompleteProvider: (factory: TestAutocompleteFactory) => void;
		composer?: { setSubmitTransform: (transform: ((raw: string) => string | undefined) | undefined) => void };
	} = {
		notify(message: string, level: string) {
			notices.push({ message, level });
		},
		setEditorText(text: string) {
			state.editor = text;
		},
		addAutocompleteProvider(factory: TestAutocompleteFactory) {
			autocompleteFactories.push(factory);
		},
	};
	if (withComposer) {
		ui.composer = {
			setSubmitTransform(transform) {
				state.transform = transform;
			},
		};
	}
	const ctx = {
		cwd: state.cwd,
		isProjectTrusted: () => options.trusted ?? false,
		sessionManager: { getCwd: () => state.cwd },
		ui,
	} as unknown as OmpContext; // mock exposes only the UI hooks
	return { ctx, notices, state, autocompleteFactories };
}

describe("omp adapter", () => {
	test("handles a host without a composer", () => {
		const { handlers } = makeOmpHarness();
		const { ctx } = makeOmpContext(false);
		expect(handlers.session_start!({}, ctx)).toBeUndefined();
		handlers.session_shutdown!();
	});

	test("installs, expands, saves, and unsets on shutdown", () => {
		const file = makeStoreFile();
		const { handlers } = makeOmpHarness();
		const { ctx, notices, state } = makeOmpContext();

		handlers.session_start!({}, ctx);
		expect(state.transform).toBeTypeOf("function");
		expect(state.transform!("/tone='Be concise.'\nReview /tone this")).toBe("Review Be concise. this");
		expect(notices).toContainEqual({ message: "Saved /tone", level: "info" });
		expect(loadStore(file).snippets).toEqual({ tone: "Be concise." });

		handlers.session_shutdown!();
		expect(state.transform).toBeUndefined();
	});

	test("sends nothing for definitions-only and blank input", () => {
		makeStoreFile();
		const { handlers } = makeOmpHarness();
		const { ctx, state } = makeOmpContext();
		handlers.session_start!({}, ctx);

		expect(state.transform!("/only='saved'")).toBeUndefined();
		expect(state.editor).toBe("");
		expect(state.transform!("   ")).toBeUndefined();
	});

	test("does not guard a leading slash", () => {
		const file = makeStoreFile();
		saveStore(file, { rev: "/review" });
		const { handlers } = makeOmpHarness();
		const { ctx, state } = makeOmpContext();
		handlers.session_start!({}, ctx);
		expect(state.transform!("/rev src/a.ts")).toBe("/review src/a.ts");
	});

	test("logs a load error", () => {
		const file = makeStoreFile();
		fs.writeFileSync(file, "{");
		const { handlers, warnings } = makeOmpHarness();
		const { ctx, state } = makeOmpContext();
		handlers.session_start!({}, ctx);

		expect(state.transform!("Use /tone")).toBe("Use /tone");
		expect(warnings).toHaveLength(1);
	});

	test("reads trusted project snippets and ignores untrusted ones", () => {
		const user = makeStoreFile();
		saveStore(user, { tone: "user" });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
		tempDirs.push(cwd);
		saveStore(path.join(cwd, ".omp", "snippets.json"), { tone: "project", extra: "E" });
		const { handlers } = makeOmpHarness();

		const trusted = makeOmpContext(true, { cwd, trusted: true });
		handlers.session_start!({}, trusted.ctx);
		expect(trusted.state.transform!("/tone /extra")).toBe("user E");

		const untrusted = makeOmpContext(true, { cwd, trusted: false });
		handlers.session_start!({}, untrusted.ctx);
		expect(untrusted.state.transform!("/extra")).toBe("/extra");
	});

	test("reloads project snippets when the session cwd changes", () => {
		makeStoreFile();
		const first = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
		const second = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
		tempDirs.push(first, second);
		saveStore(path.join(first, ".omp", "snippets.json"), { one: "ONE" });
		saveStore(path.join(second, ".omp", "snippets.json"), { two: "TWO" });
		const { handlers } = makeOmpHarness();
		const { ctx, state } = makeOmpContext(true, { cwd: first, trusted: true });
		handlers.session_start!({}, ctx);

		expect(state.transform!("/one")).toBe("ONE");
		state.cwd = second;
		expect(state.transform!("/two")).toBe("TWO");
	});

	test("logs project store errors", () => {
		const user = makeStoreFile();
		saveStore(user, { tone: "T" });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-snippets-project-"));
		tempDirs.push(cwd);
		const project = path.join(cwd, ".omp", "snippets.json");
		fs.mkdirSync(path.dirname(project), { recursive: true });
		fs.writeFileSync(project, "{");
		const { handlers, warnings } = makeOmpHarness();
		const { ctx, state } = makeOmpContext(true, { cwd, trusted: true });
		handlers.session_start!({}, ctx);

		expect(state.transform!("Use /tone")).toBe("Use T");
		expect(warnings.some((args) => args[0] === "prompt-snippets project store error")).toBe(true);
	});

	test("cancels when the store cannot be written", () => {
		makeBlockedStoreFile();
		const { handlers } = makeOmpHarness();
		const { ctx, notices, state } = makeOmpContext();
		handlers.session_start!({}, ctx);

		expect(state.transform!("/x='y'")).toBeUndefined();
		expect(notices.some((entry) => entry.level === "error")).toBe(true);
	});

	test("reinstalls on a new session", () => {
		makeStoreFile();
		const { handlers } = makeOmpHarness();
		const first = makeOmpContext();
		const second = makeOmpContext();
		handlers.session_start!({}, first.ctx);
		handlers.session_start!({}, second.ctx);
		expect(first.state.transform).toBeUndefined();
		expect(second.state.transform).toBeTypeOf("function");
	});

	test("registers the management command", async () => {
		const file = makeStoreFile();
		const { commands } = makeOmpHarness();
		const { ctx } = makeOmpContext();
		await commands.snippets("set tone calm", ctx);
		expect(loadStore(file).snippets).toEqual({ tone: "calm" });
	});

	test("adds snippet completions and delegates host autocomplete", async () => {
		const file = makeStoreFile();
		saveStore(file, { concise: "Be concise.", con: "Short." });
		const { handlers } = makeOmpHarness();
		const { ctx, autocompleteFactories } = makeOmpContext();
		handlers.session_start!({}, ctx);
		handlers.session_start!({}, ctx);
		expect(autocompleteFactories).toHaveLength(1);

		const current: TestAutocompleteProvider = {
			async getSuggestions(lines) {
				if (lines[0]?.startsWith("@")) {
					return { prefix: "@", items: [{ value: "@x", label: "@x" }] };
				}
				return {
					prefix: "/con",
					items: [
						{ value: "/concise", label: "command" },
						{ value: "/config", label: "/config" },
					],
				};
			},
			applyCompletion() {
				return { lines: ["applied"], cursorLine: 0, cursorCol: 7 };
			},
			shouldTriggerFileCompletion() {
				return false;
			},
			async getForceFileSuggestions() {
				return { prefix: "@", items: [{ value: "@x", label: "@x" }] };
			},
			getInlineHint() {
				return "hint";
			},
		};
		const provider = autocompleteFactories[0](current);
		expect(await provider.getSuggestions(["/con"], 0, 4)).toEqual({
			prefix: "/con",
			items: [
				{ value: "/con", label: "/con", description: "Short." },
				{ value: "/concise", label: "/concise", description: "Be concise." },
				{ value: "/config", label: "/config" },
			],
		});
		expect(await provider.getSuggestions(["@file"], 0, 5)).toEqual({
			prefix: "@",
			items: [{ value: "@x", label: "@x" }],
		});
		expect(provider.applyCompletion([], 0, 0, { value: "/x", label: "/x" }, "/x")).toEqual({
			lines: ["applied"],
			cursorLine: 0,
			cursorCol: 7,
		});
		expect(provider.shouldTriggerFileCompletion!([], 0, 0)).toBe(false);
		expect(await provider.getForceFileSuggestions!([], 0, 0)).toEqual({
			prefix: "@",
			items: [{ value: "@x", label: "@x" }],
		});
		expect(provider.getInlineHint!([], 0, 0)).toBe("hint");

		const noHost: TestAutocompleteProvider = {
			async getSuggestions() {
				return null;
			},
			applyCompletion() {
				return { lines: [], cursorLine: 0, cursorCol: 0 };
			},
		};
		const fallback = autocompleteFactories[0](noHost);
		expect(await fallback.getSuggestions(["/con"], 0, 4)).toEqual({
			prefix: "/con",
			items: [
				{ value: "/con", label: "/con", description: "Short." },
				{ value: "/concise", label: "/concise", description: "Be concise." },
			],
		});
		expect(fallback.shouldTriggerFileCompletion!([], 0, 0)).toBe(true);

		const mismatch: TestAutocompleteProvider = {
			async getSuggestions() {
				return { prefix: "/co", items: [{ value: "/config", label: "/config" }] };
			},
			applyCompletion() {
				return { lines: [], cursorLine: 0, cursorCol: 0 };
			},
		};
		expect(await autocompleteFactories[0](mismatch).getSuggestions(["/con"], 0, 4)).toEqual({
			prefix: "/co",
			items: [{ value: "/config", label: "/config" }],
		});
	});
});
