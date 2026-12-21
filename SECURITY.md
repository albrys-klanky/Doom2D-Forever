# Security Policy — Web-Doom2D-Forever

## Supported Branch

Security fixes and updates are maintained on the default `web-master` branch and tagged `v*` releases.

## Reporting a Vulnerability

Please do not disclose security vulnerabilities in public pull requests or discussions. Report issues privately via GitHub Private Vulnerability Reporting or by contacting the repository maintainers directly.

## Architecture Security Controls

- **`d2df-bridge` proxy**: blocks loopback and RFC1918 private destinations by default (`--allow-private=false`) to prevent SSRF. Always configure `D2DF_BRIDGE_TOKEN` and/or an explicit `--allow-server` allowlist on public deployments.
- **Browser test hook (`__d2dfTest`)**: stripped at build time from production bundles (enabled only in `dev` mode or when `VITE_ENABLE_TEST_HOOK=1` is explicitly set).
- **CI/CD supply chain**: all GitHub Actions are pinned to full 40-character commit SHAs (`sha_pinning_required: true`), with CodeQL, Dependabot, Secret Scanning, and Push Protection enabled.
