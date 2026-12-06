# DSH packs

Private source snapshot for reusable DeepSeek Harness packages and profile examples.

## Included

- DSH video bundle in [packages/video](packages/video/README.md).
- A sanitized video-profile values example in [profiles/video](profiles/video/README.md).

This repository intentionally excludes live credentials, DSH auth stores, machine-specific paths, private project specifications, source media, generated renders, deployment state, and unrelated workspace rules. The profile template contains placeholders and must be reviewed and configured locally before use.

## Privacy boundary

Keep this repository private. DSH provider credentials and subscription OAuth data belong in the DSH credential store outside the repository; never add .credentials.yaml, .env, tokens, API keys, or private certificates here. The OAuth credential store must remain separate from profile/package files.

There is no public export in this repository. Review the allowlist again before changing visibility or creating a public package.
