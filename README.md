# CodeMap

CodeMap is a VS Code extension that turns a local workspace or GitHub repository into an interactive code map. It helps you understand a codebase visually, generate documentation, and ask grounded questions with citations.

## Features

- **Interactive graph** — Explore files, symbols, imports, and call relationships with Cytoscape.
- **Search and navigation** — Jump to files/symbols and open them in the editor.
- **Blast radius / impact view** — See what may be affected by a change.
- **Health report** — Heuristic signals for cycles, hotspots, dead code, and structural risks.
- **Onboarding tour** — Guided walkthrough of key project areas.
- **Documentation generation** — Generate Markdown docs from static analysis, optionally enriched by an LLM.
- **Ask the codebase** — Ask natural-language questions and get answers with cited sources.

## Supported Languages (static analysis)

TypeScript/JavaScript, Python, Go, Java, Rust, C/C++, C#, and Ruby (via Tree-sitter grammars).

> Coverage is best-effort and depends on language grammar support and project structure. Dynamic/runtime behavior may not be fully captured by static analysis.

## AI Providers

CodeMap supports:

- Google Gemini (API key)
- Groq (API key)
- OpenRouter (API key)
- Ollama (local)
- VS Code Language Model (e.g., Copilot models available in VS Code)
- Custom OpenAI-compatible endpoint

API keys are stored in **VS Code Secret Storage** (not in workspace settings).

## Privacy & Security

- **Redaction is best-effort.** CodeMap masks common secret patterns before sending code to a remote LLM, but it cannot guarantee every secret will be detected.
- **Use local providers for sensitive code.** Prefer Ollama or a trusted internal endpoint when working with confidential repositories.
- **Workspace trust.** In untrusted workspaces, privacy/output-related settings are restricted.
- **No shell-based git command composition.** Git is invoked with argument arrays.
- **Webview safety.** The webview uses a restrictive CSP and avoids unsafe HTML injection.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## Commands

- `CodeMap: Open Graph for This Workspace`
- `CodeMap: Open GitHub Repository…`
- `CodeMap: Re-index`
- `CodeMap: Generate Documentation`
- `CodeMap: Ask About Selection`
- `CodeMap: Configure AI Provider (free options)`
- `CodeMap: Set API Key`
- `CodeMap: Select Model`
- `CodeMap: Clear Cloned Repos and Caches`

## Settings

| Setting | Description |
| --- | --- |
| `codemap.llm.provider` | LLM provider (machine-scoped). |
| `codemap.llm.model` | Model name (machine-scoped). |
| `codemap.llm.fallbackModel` | Optional fallback model (machine-scoped). |
| `codemap.llm.baseUrl` | Custom OpenAI-compatible base URL (machine-scoped). |
| `codemap.privacy.redactSecrets` | Mask likely secrets before sending code to an LLM (machine-scoped). |
| `codemap.index.maxFiles` | Maximum number of files to index. |
| `codemap.index.maxFileSizeKB` | Skip files larger than this size. |
| `codemap.index.exclude` | Extra ignore patterns. |
| `codemap.docs.outputDir` | Output folder for generated docs (safe relative path only). |
| `codemap.docs.maxAiFiles` | Max central files to summarize with AI. |

## Development

### Prerequisites

- Node.js 20+
- npm
- VS Code 1.90+

### Setup

```bash
npm ci
npm run build
```

### Scripts

```bash
npm run typecheck   # TypeScript checks
npm test            # Build + tests
npm run package     # Build and create VSIX
```

## Project Structure

```text
src/
  core/    # parsing, graph, search, health, impact, tour
  ext/     # VS Code extension host / commands / webview bridge
  llm/     # LLM client and provider presets
  docs/    # documentation generation
webview/   # graph UI
test/      # tests and fixtures
```

## Planned Improvements

- **Stronger chat guardrails (scheduled):** the Ask/Chat feature is already codebase-grounded (retrieval + source-cited answers + "don't guess" prompt rules), but a stricter off-topic guard is planned. The next update will add an explicit codebase-only refusal rule and a relevance gate to skip LLM calls when a question is not related to the indexed project.

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
