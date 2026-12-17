# Changelog

All notable changes to this project will be documented in this file.

## [0.3.0] - 2026-12-16

### Added
- Open-source project hygiene files (contributing guide, security policy, code of conduct, CI workflow).
- Safer documentation export guards and generated-file marker.

### Changed
- Restricted workspace-overridable settings in untrusted workspaces.
- Hardened documentation output path handling to prevent unsafe writes.
- Improved secret redaction patterns and documentation.
- Reduced GitHub clone auth friction by clarifying when sign-in is required.

### Fixed
- API key rotation no longer reuses a cached backend when the key changes but has the same length.
- JS/TS exported `const`/`let`/`var` symbols are detected as exported correctly.
- Webview CSP allows required inline styles for dynamic graph UI elements.
- Large-repo safety improvements (safer max-value calculations, cache pruning, reduced unnecessary reindex triggers).
