# Contributing

## Prerequisites

- [mise](https://mise.jdx.dev/) 2026.10.23+
- Globally configured Bun 1.4.5+ and Vercel Skills 1.7.6+:

  ```sh
  mise use --global bun@1.4.5 npm:skills@1.7.6
  ```

- Git and Zsh on macOS arm64 or Ubuntu amd64

## Local setup

1. Trust the repository configuration and install development tools:

   ```sh
   mise trust
   mise install
   ```

2. Install TypeScript development dependencies:

   ```sh
   bun install --frozen-lockfile
   ```

3. Link your checkout as the local `skills` backend plugin when testing manually with mise:

   ```sh
   mise plugins link skills .
   ```

4. Optionally install read-only pre-commit Git hooks:

   ```sh
   mise exec -- hk install --mise
   ```

## Checks and tests

- Run all read-only linters, formatters, type checks, and shell syntax checks:

  ```sh
  mise run check
  ```

- Apply supported formatting and lint fixes:

  ```sh
  mise run fix
  ```

- Run strict TypeScript type checking directly:

  ```sh
  bun run typecheck
  ```

- Run isolated Git, mise, Vercel Skills, and Zsh integration tests:

  ```sh
  mise run test
  ```

## Pull request guidelines

- Keep changes focused and preserve the repository's zero-runtime-dependency design: TypeScript runs directly on Bun using built-in YAML and TOML parsers, and Lua hooks target Lua 5.1.
- Preserve existing safety invariants around ownership snapshots, symlink boundaries, parent-directory checks, and transactional rollback.
- Add or update test coverage under `tests/` for behavioral changes and bug fixes.
- Ensure `mise run check` and `mise run test` pass before opening a pull request. CI runs both suites on Ubuntu amd64 and macOS arm64.
- Do not open public issues or pull requests for security bugs; follow [SECURITY.md](SECURITY.md) instead.
