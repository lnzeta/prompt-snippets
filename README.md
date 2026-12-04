# prompt-snippets

Inline prompt snippets for omp and pi. Expand saved text anywhere in a prompt and define shortcuts inline.

## Install

omp:

```bash
omp plugin install github:lnzeta/prompt-snippets
```

pi:

```bash
pi install git:github.com/lnzeta/prompt-snippets
```

Restart the agent after installing or upgrading.

## Usage

Define or redefine:

```text
/concise='Answer in short sentences.'
```

Use:

```text
Review /concise this patch.
```

Sends:

```text
Review Answer in short sentences. this patch.
```

Definitions are stripped from the prompt, saved, and usable in the same prompt. Values can use single or double quotes; `\'`, `\"`, and `\\` escape. Unquoted values end at whitespace.

## Management

```text
/snippets
/snippets set <name> <text>
/snippets rm <name>
/snippets clear
```

Store: `<agent dir>/snippets.json`.

- omp: `~/.omp/agent/snippets.json`
- pi: `~/.pi/agent/snippets.json`

Override the store for either agent with `PROMPT_SNIPPETS_FILE=/absolute/path/snippets.json`.

Trusted projects can add snippets in their config directory:

- omp: `<cwd>/.omp/snippets.json`
- pi: `<cwd>/.pi/snippets.json`

Project snippets are read-only from `/snippets`; definitions and `/snippets set` write the user store. User snippets override project snippets. `/snippets rm` refuses project-only names, and `/snippets clear` clears only the user store.

## Notes

- Expansion is one pass; inserted snippet text is not expanded again.
- Unknown `/tokens` are left alone.
- Snippet names appear in `/` autocomplete once you start typing a name.
- Paths and URLs (`src/foo`, `./foo`, `/usr/bin`, `C:/foo`, `~/bar`, `http://x/y`) are not expanded.
- pi leaves a snippet at the very start of a prompt unexpanded when its value starts with `/`, and shows a warning. This avoids accidentally invoking a pi skill or prompt template. omp expands it.
- Extension modules load at startup; restart after install or upgrade.

## Development

```bash
bun install
bun run check
bun run lint
bun run format
```

`bun run check` typechecks, lints with Biome, and runs the tests with Bun's native coverage threshold: 99% lines and functions per file, configured in `bunfig.toml` under `[test] coverageThreshold`.

## License

GPL-3.0-only.
