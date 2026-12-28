# Agent guide

- Before you plan or build anything, look for what already does the same job: hooks, settings, docs, open pull requests, and what mise or Vercel Skills can do by itself. Improve that where you can, instead of adding a second one next to it. In the pull request, say what exists today and what changes.
- Read [CONTRIBUTING.md](CONTRIBUTING.md) for the setup and the checks that have to pass.
- Put only source files in `src/`.
- Put only test files, with their fixtures and helpers, in `test/`.
- Put only end-to-end tests in `test/e2e/`.
- Do not store ADRs (architecture decision records) in the repository. Put what contributors need to know in the normal docs.
