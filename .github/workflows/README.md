# GitHub Actions

This folder contains the following GitHub Actions:

- [CI][CI] - all CI jobs for the project
  - lints the code
  - typechecks both packages (including tests & stores)
  - runs unit & integration tests with coverage across Redis, Valkey, and Dragonfly
  - verifies publishable npm artifacts, examples, and benchmarks
  - runs on `ubuntu-latest`
- [Release][Release] - verifies build/tests and automates the release process & changelog generation

[CI]: ./ci.yml
[Release]: ./release.yml
