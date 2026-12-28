# Contributing to RedRelay

Thank you for your interest in contributing to RedRelay.

RedRelay welcomes thoughtful contributions that improve reliability, compatibility, security, documentation, and developer experience.

## Before You Start

1. Check existing issues and pull requests.
2. For major changes, open an issue first to discuss the proposal.
3. Read the repository `LICENSE` before contributing.
4. Make sure you have the right to submit all code and third-party dependencies included in your contribution.

RedRelay is licensed under the Apache License 2.0 (`LICENSE` and `NOTICE`). Under Section 5 of the Apache License 2.0, any contribution intentionally submitted for inclusion in this repository is licensed under the same terms without additional conditions. Under Section 6, no trademark rights to the "RedRelay" name or logos are granted.

## Contribution Workflow

1. Fork the official repository.
2. Create a dedicated feature or fix branch.
3. Keep changes focused and avoid unrelated modifications.
4. Follow the existing project architecture and coding style.
5. Add or update tests where appropriate.
6. Run the relevant checks for the packages you modified (Node 22 LTS recommended):
   - `redrelay`: `npm test`
   - `redrelay-sdk`: `npm test`
   - `central-hub`: `npm test` (checks `RRM1` security, federation, 14-language i18n parity, and version parity)
   - `redrelay-py`: `python -m unittest discover -s tests -v` (or `pytest`)
   - `redrelay-go`: `go vet ./... && go test -race ./...`
   - `redrelay-rust`: `cargo test`
   - `redrelay-java`: `mvn -B -q test-compile && java -cp target/classes:target/test-classes com.redrelay.UriTest && java -cp target/classes:target/test-classes com.redrelay.ConformanceTest`
   - `android-app`: `./gradlew :app:testDebugUnitTest assembleDebug`
7. Submit a pull request against the official repository.

## Branch Naming

Use descriptive branch names:

- `feat/short-feature-name`
- `fix/short-bug-name`
- `docs/short-documentation-name`
- `test/short-test-name`
- `perf/short-performance-name`

## Pull Request Requirements

Every pull request should include:

- A clear explanation of the problem.
- A summary of the proposed changes.
- Relevant test commands and their actual results.
- Any compatibility or migration considerations.
- Screenshots or logs when they help explain the change.
- Disclosure of significant AI-assisted code generation, where applicable.

Do not claim tests passed unless they were actually run.

## Code Quality

- Preserve backward compatibility where practical.
- Avoid unnecessary dependencies.
- Never commit secrets, API keys, tokens, or credentials.
- Do not introduce undocumented breaking changes.
- Keep security-sensitive changes independently reviewable.
- Do not modify unrelated components without justification.

## Security Contributions

Do not publish exploitable vulnerability details in public GitHub issues or pull requests.

Report security issues privately via GitHub's **Security -> Report a vulnerability** advisory tool or through https://redrelay.onrender.com/support. Public recognition of security researchers will only be given with their permission and after coordinated disclosure.

## Recognition

RedRelay values contributions beyond code.

Accepted improvements in testing, documentation, architecture, integrations, and developer experience may be recognized in `CONTRIBUTORS.md` and release notes.

Original project authorship remains separately documented in `AUTHORS.md` and `CITATION.cff`.

## Review and Acceptance

Every contribution is subject to maintainer review. A submitted pull request is not guaranteed to be merged; maintainers may request revisions, additional tests, or clarification before acceptance.

Thank you for helping improve RedRelay.
