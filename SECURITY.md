# Security Policy

## Reporting a Vulnerability

Report security vulnerabilities privately through GitHub Security Advisories (Private Vulnerability Reporting):

<https://github.com/ShipWorthyAI/mise-backend-plugin-skills/security/advisories/new>

Please do not open public GitHub issues or pull requests for security vulnerabilities. Include reproduction steps, affected versions, and impact details so the issue can be assessed and patched before public disclosure.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Security Model

- **Immutable cached Git revisions**: Skill sources are resolved from Git commits and materialized into mise's version cache with recorded commit SHA, directory tree hash, and SHA-256 payload digest provenance.
- **Symlink boundary verification**: Payload hashing and installation checks require every file and symlink inside a skill directory to resolve within that directory, and verify that agent symlinks resolve directly to the canonical skill payload.
- **Parent-directory symlink and scope checks**: Preflight checks reject agent destinations outside the active scope root (such as `CLAUDE_CONFIG_DIR`, `GROK_HOME`, or `XDG_CONFIG_HOME` pointing outside `$HOME`) and refuse symlinked parent agent directories to prevent path-traversal or redirect attacks.
- **Ownership snapshots**: Every managed canonical directory and agent link is recorded in state under mise's state directory. Preflight verification refuses unmanaged existing destinations, modified managed content, and foreign symlinks rather than overwriting or deleting them.
- **Transactional rollback**: Per-scope locks and journaled backups wrap manager additions and removals together with state publication, restoring previous files and ownership state if an operation fails or is interrupted.
- **No background daemon**: Reconciliation runs synchronously on interactive Zsh prompts only, with no background daemon and no public companion executable installed.
