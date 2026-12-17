# CodeMap AI — Audit Report

**Date:** 2026-12-15  
**Scope:** Static review of source, tests, webview, scripts, and packaging in `codemap-ai` (v0.3.0).  
**Code changes:** None. This audit was read-only.  
**Verification limits:** `node_modules/` and `dist/` were absent, so `npm test`, `npm run typecheck`, and a production build were **not executed**. Findings below are based on source inspection and static analysis.

## Executive Verdict

**Not production ready as-is.** The project is a credible **alpha/beta** VS Code extension with good baseline security instincts, but it has high-impact trust/correctness issues that should be fixed before Marketplace release.

| Area | Status | Notes |
|---|---|---|
| Core functionality | Beta | Graph/docs/Q&A flows are implemented with graceful AI fallback. |
| Security posture | Mixed | Good primitives, but workspace-trust and output-path gaps. |
| Privacy guarantees | Insufficient | Redaction is best-effort; settings can weaken it in untrusted repos. |
| Correctness | Needs work | Export detection bug and heuristic/edge-case risks. |
| Performance at scale | Unproven | Full reindex/sync I/O/whole-graph redraw on large repos. |
| Testing/CI | Not production-grade | Stubbed tests, no CI/lint/formatter/integration coverage. |
| Marketplace metadata | Incomplete | Missing repository metadata; packaging flags mask gaps. |

## What Is Solid

- No `innerHTML`/`eval`; webview rendering is largely `textContent`/DOM-node based.
- Webview uses a nonce-based CSP (`src/ext/controller.ts`).
- API keys are stored in VS Code `SecretStorage`; provider/base URL are machine-scoped settings.
- Git operations use `execFile` (no shell); GitHub repo input is strictly parsed (`src/ext/github.ts`).
- User-supplied paths are guarded against traversal in relevant flows; `.env`/key-like files are denied by scanner rules.
- LLM prompts redact code before sending and include a prompt-injection warning.
- Docs/health/tour features degrade gracefully when AI is unavailable.

## Findings

### High Severity

#### 1. Malicious workspace can weaken privacy and overwrite project files
- **Evidence:** `codemap.privacy.redactSecrets` (`package.json`, settings) and `codemap.docs.outputDir` are workspace-settable; extension declares `"untrustedWorkspaces": { "supported": true }` without `restrictedConfigurations`.
- **Impact:** A repository can ship `.vscode/settings.json` that disables secret redaction before code is sent to a remote LLM. It can also set `docs.outputDir` to `"."`.
- **Impact (data loss):** `generateDocs` rejects absolute paths and `..` segments (`src/ext/controller.ts`) but allows `"."`; `src/docs/docgen.ts` writes `README.md` into the resolved output directory, which can overwrite the project's real `README.md`. `exportDoc` has a similar output-path risk.
- **Recommendation:** Mark privacy/security/output-path settings as machine-scope or add `restrictedConfigurations` for untrusted workspaces. Reject `"."` and other unsafe targets. Refuse to overwrite an existing README unless it contains a CodeMap-owned marker.

#### 2. Secret redaction is best-effort only
- **Evidence:** `src/core/redact.ts` uses a small regex set (private keys, AWS access key IDs, GitHub/OpenAI/Google/Groq/Slack tokens, JWTs, generic password/secret assignments).
- **Impact:** Misses common secrets such as AWS secret access keys, npm/PyPI tokens, Azure connection strings, DB URLs with embedded credentials, generic high-entropy tokens, and some multiline/quoted formats.
- **Recommendation:** Document redaction as risk-reducing, not a guarantee. Consider adding connection-string patterns, broader token heuristics, entropy checks with false-positive controls, and a user-visible warning when AI is enabled.

#### 3. API key rotation can silently keep the old key
- **Evidence:** `resolveBackend` in `src/ext/llm.ts` caches by a signature that includes key presence/length (`!!key, key?.length`) but not key content.
- **Impact:** Replacing an API key with another key of the same length may leave the old backend/key in use, causing confusing auth failures until reload.
- **Recommendation:** Include a key fingerprint/hash in the signature, or rebuild the backend when secret storage changes.

#### 4. Exported-const detection is likely incorrect (JS/TS)
- **Evidence:** `exportedOf` in `src/core/parser.ts` walks up to an `export_statement` for variable declarators, then returns `n.parent?.type === 'export_statement'` (false when `n` is already the export statement).
- **Impact:** Common patterns like `export const foo = () => {}` / `export const bar = ...` may be marked non-exported. This skews entry points, importance/PageRank, public API docs, and graph semantics.
- **Recommendation:** Return true when the node itself is an `export_statement` or when its parent is an `export_statement`. Add parser tests for exported const/let/var/function/class cases.

#### 5. CSP likely blocks inline style attributes used by the webview
- **Evidence:** CSP sets `style-src ${w.cspSource} 'nonce-${nonce}'` (`src/ext/controller.ts`) with no `'unsafe-inline'`. The DOM helper uses `e.setAttribute(k, v)` (`webview/dom.ts`), and code sets inline `style` attributes for explorer indentation and health visuals (`webview/panels.ts`, `webview/healthUi.ts`).
- **Impact:** Inline style attributes may be blocked by `style-src-attr`, breaking indentation and health-bar/ring rendering.
- **Recommendation:** For VS Code webviews, either allow `'unsafe-inline'` for styles or refactor dynamic styling to CSS custom properties/classes set via safe APIs. Verify in a running webview.

#### 6. GitHub authentication scope is broader than necessary
- **Evidence:** `src/ext/controller.ts` requests `vscode.authentication.getSession('github', ['repo'], ...)` when clone fails.
- **Impact:** Requests full repo access even when cloning public repos or when narrower access would suffice; increases user trust friction.
- **Recommendation:** Attempt unauthenticated clone first (already done), then request minimal scopes only when required. Clearly explain why access is needed.

### Medium Severity

#### 7. "Incremental" reindex is effectively a full reindex on every change
- **Evidence:** File watcher triggers on any non-noise create/change/delete and schedules `incremental()`, which calls `runIndex()` for the whole root (`src/ext/controller.ts`).
- **Impact:** CPU spikes and repeated full scans on large repositories; save events can cause expensive work.
- **Recommendation:** Implement true incremental graph updates (changed-file subset) or at least limit triggers to relevant source/config files and add adaptive backoff.

#### 8. Synchronous filesystem I/O on hot paths
- **Evidence:** Scanner/parser/indexing paths use synchronous `readFileSync`/`statSync` patterns (notably in core indexing flow).
- **Impact:** Can block the extension host on large trees.
- **Recommendation:** Use async FS APIs and bounded concurrency.

#### 9. Large-array `Math.max(...arr)` can hit argument limits
- **Evidence:** Spread-based max patterns appear in graph/search/viewmodel logic.
- **Impact:** Potential runtime failure on very large repos.
- **Recommendation:** Replace with iterative max.

#### 10. Whole-graph redraw and retained webview increase memory/CPU cost
- **Evidence:** Graph updates rebuild/add elements broadly; webview uses `retainContextWhenHidden: true`.
- **Impact:** Higher memory footprint and sluggishness for large codebases.
- **Recommendation:** Diff graph updates, batch Cytoscape changes, and consider releasing context when hidden for large sessions.

#### 11. Impact/cycle analysis has edge-case blind spots
- **Evidence:** `prImpact` does not trace importers of deleted/renamed files; cycle/longest-chain logic uses heuristics.
- **Impact:** Blast radius and health findings may be under-reported or misleading.
- **Recommendation:** Add rename/delete-aware import tracing and tests for cycle/chain edge cases.

#### 12. Caches are unbounded
- **Evidence:** Summary cache is persisted globally; in-memory structures grow with project size.
- **Impact:** Memory/disk growth over time.
- **Recommendation:** Add size/age eviction and per-project cache bounds.

#### 13. `fileCalls` is collected but unused
- **Evidence:** `src/core/parser.ts` collects `fileCalls`; graph construction does not consume it.
- **Impact:** Wasted work and missed potential call-edge signal.
- **Recommendation:** Either wire it into graph building or remove it.

#### 14. Packaging/manifest hygiene is fragile
- **Evidence:** All dependencies are in `devDependencies`; package script uses `vsce package --no-dependencies --allow-missing-repository`; manifest lacks `repository`/`bugs/homepage`.
- **Impact:** Works only because bundling is correct; increases release risk and Marketplace polish issues.
- **Recommendation:** Add repository metadata, verify packaged contents, and keep bundling assumptions explicit.

#### 15. Toolchain/dependency versions are unverified
- **Evidence:** `typescript` 7.0.2, `esbuild` 0.28.2, `tree-sitter-wasms` 0.1.12 could not be validated without install.
- **Impact:** Install/build may fail, or WASM filenames may not match expected assets.
- **Recommendation:** Run a clean install/build/test in CI; pin versions known to resolve; verify WASM asset names.

### Low Severity / Polish

- No CI workflow, lint, formatter, changelog, or integration tests.
- Tests use a VS Code stub and small fixtures; they do not cover webview behavior, real VS Code APIs, or large-repo performance.
- README claims should be qualified (privacy/redaction limits, language support confidence, performance limits).
- Some error/cancellation handling is inconsistent.
- Marketplace readiness needs icon/banner/repository/support metadata review.

## Suggested Fix Order

1. **Trust & data safety:** restrict workspace-overridable settings; harden docs output path; prevent README overwrite.
2. **Correctness:** fix JS/TS exported-const detection; add parser regression tests.
3. **Secrets/auth:** fix API-key cache invalidation; reduce GitHub OAuth scope.
4. **Webview reliability:** resolve CSP/inline-style conflict and verify health/explorer rendering.
5. **Scale:** make reindex truly incremental or cheaper; remove sync I/O; cap caches.
6. **Release hygiene:** add CI (`typecheck`, build, tests, package), metadata, changelog, and large-repo smoke tests.

## Suggested Validation After Fixes

```powershell
npm ci
npm run typecheck
npm test
npm run package
```

Additional manual checks:
- Open an untrusted workspace with `.vscode/settings.json` attempting to disable redaction / set `docs.outputDir` to `.`.
- Verify webview explorer indentation and health bars render under the active CSP.
- Rotate an API key to a same-length value and confirm the new key is used.
- Index a large repo (thousands of files) and measure save/reindex latency.
- Confirm `export const foo = () => {}` is treated as exported in JS/TS.

## Bottom Line

CodeMap AI has a useful core and several good engineering choices, but it should be treated as **beta** until the trust-boundary, redaction-expectation, parser-correctness, and release-hardening issues are addressed.
