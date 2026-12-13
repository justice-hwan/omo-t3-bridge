# Privacy and security

## Trust boundary

Run the bridge only with a trusted T3 Code host, OmO binary, Bun executable and Pi extension. The wrapper starts OmO with the process environment and forwards RPC traffic. OmO handles model authentication. A model request or a delegated task can transmit instructions and workspace data to the selected provider. Review the provider and permissions before using a real project.

T3 workers typically share the parent's checkout. Give each writer a separate target. Avoid putting secrets in plans, titles, completion markers or examples. Use a disposable directory for the first test. The included synthetic tests do not need production credentials.

## Local data

The workflow journal under `$HOME/.t3/omo-bridge-workflows` can contain instructions, task plans, model identifiers, thread references, saved graphs and results. The DAG view can reveal project details through titles, labels, timings and model names even when the task body is omitted. Treat the entire directory and generated views as private.

The bridge creates workflow directories with mode `0700` and files with mode `0600`. These files contain plaintext. Other processes running under your account may read them. Check backups and sync settings. T3, OmO and the model provider may also store separate records.

## Before publishing

- Share only the reviewed source files. Exclude live configuration, account exports, environment files, logs, journals, generated panels, recordings, screenshots and backups.
- The ignore file limits which new paths Git normally stages. Run `bun run check:public` to check the Git index, including files added by force. Add new source paths to both manifests after reviewing them.
- Review staged content, commit messages and author metadata. Scan the entire history with a secret scanner such as [Gitleaks](https://github.com/gitleaks/gitleaks). No automated check covers every possible disclosure.
- Build archives from a reviewed commit, inspect the file list and test extraction in a clean directory. Keep local audit reports outside the archive.

## Reporting

Use the repository's private security reporting option when available. Otherwise, request a private contact channel with a minimal description. Reproduce issues with synthetic data. Do not post real links, tokens, logs, account details or local paths in a public issue. If a credential was exposed, revoke or rotate it with its issuer promptly.
