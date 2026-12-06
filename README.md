# DSH packs

Public, sanitized allowlist snapshot for DeepSeek Harness packages and profile examples.

## Included

- DSH video bundle in [packages/video](packages/video/README.md).
- Generic video-profile values in [profiles/video](profiles/video/README.md).

## Public content boundary

Everything in this repository is public. Only allowlisted source, synthetic test fixtures, and generic configuration placeholders belong here. This export excludes live credentials, DSH auth stores, machine-specific paths, private project specifications, source media, generated renders, deployment state, and unrelated workspace rules.

Never add .credentials.yaml, .env files, tokens, API keys, private certificates, home-network configuration, project data, or filled-in profile values. Keep OAuth credentials in the external DSH credential store and keep local paths in private profiles or environment variables.

The profile example contains placeholders; replace them locally before use and do not commit the resulting private values. Public visibility does not itself grant a software license; no license is declared by this repository.
