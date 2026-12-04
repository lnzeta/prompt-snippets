# prompt-snippets

Inline prompt snippets for omp. Expand saved text anywhere in a prompt and define shortcuts inline.

## Install

```bash
omp plugin install github:lnzeta/prompt-snippets
```

Restart omp after installing.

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

Store: `~/.omp/agent/snippets.json`.

## Notes

- omp only.
- Expansion is one pass; inserted snippet text is not expanded again.
- Unknown `/tokens` are left alone.
- Paths and URLs (`src/foo`, `http://x/y`) are not expanded.
- Extension modules load at startup; restart after install or upgrade.

## License

GPL-3.0-only.
