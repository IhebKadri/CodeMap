# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| 0.3.x | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately to the maintainer through GitHub Security Advisories (preferred) or another private channel listed in the repository profile.

Include:

- A clear description of the issue and impact.
- Steps to reproduce or a proof of concept.
- Affected versions/commit.
- Any suggested mitigation.

You can expect an initial response within 7 days.

## Security Notes

- CodeMap can send selected code context to a configured LLM provider when AI features are used.
- Secret redaction is best-effort and **not a guarantee**. Do not use remote providers on repositories containing secrets unless you have reviewed the risk.
- API keys are stored in VS Code Secret Storage.
- Workspace settings that affect privacy or file output are restricted in untrusted workspaces.
