# Contributing to CodeMap AI

Thanks for considering a contribution.

## Development Setup

### Prerequisites

- Node.js 20+
- npm
- VS Code 1.90+

### Install and build

```bash
npm ci
npm run build
```

### Useful commands

```bash
npm run typecheck   # TypeScript type checking
npm test            # Build + tests
npm run package     # Create a VSIX package
```

## Project Structure

- `src/core/` — language parsing, graph building, search, impact, health, and tour logic.
- `src/ext/` — VS Code extension host, commands, webview bridge, settings, GitHub cloning.
- `src/llm/` — LLM client and provider presets.
- `src/docs/` — documentation generation.
- `webview/` — graph UI (Cytoscape) and side panels.
- `test/` — automated tests and fixtures.

## Guidelines

- Keep changes focused and easy to review.
- Prefer small, well-named functions over clever abstractions.
- Do not weaken privacy or workspace-trust defaults.
- Add or update tests for behavior changes when practical.
- Avoid adding dependencies unless they provide clear value.

## Pull Requests

1. Create a branch.
2. Make your change.
3. Run `npm run typecheck` and `npm test`.
4. Open a PR with:
   - What changed.
   - Why it changed.
   - How it was tested.
   - Screenshots/GIFs for UI changes.

## Reporting Bugs

Please include:

- VS Code version
- OS
- CodeMap version
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs/errors (redact secrets)

## Security Issues

For vulnerabilities, see [SECURITY.md](SECURITY.md).
