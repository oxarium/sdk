# Security

## Reporting a vulnerability

Please report security problems privately through GitHub's **Report a vulnerability** button
(Security → Advisories) on this repository. Do not open a public issue.

## Practice

- Dependencies are pinned; `npm audit` runs on every change, and packages are installed without running their scripts.
- Changes to authentication, secrets, network-facing code and dependencies get a security review
  before release.

General documentation: [oxarium/oxarium](https://github.com/oxarium/oxarium).
