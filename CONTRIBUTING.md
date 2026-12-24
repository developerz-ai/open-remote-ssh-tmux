# Contributing

:+1::tada: First off, thanks for taking the time to contribute! :tada::+1:

This document is intended for anyone considering opening an **issue**, **discussion** or **pull request**.

#### Table Of Contents

- [Code of Conduct](#code-of-conduct)
- [Use of AI](#use-of-ai)
- [I have a bug! / Something isn't working](#i-have-a-bug--something-isnt-working)
- [I have an idea for a feature](#i-have-an-idea-for-a-feature)
- [I want to make changes](#i-want-to-make-changes)
- [Development](#development)
- [Spread the word](#spread-the-word)

## Code of Conduct

This project and everyone participating in it is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## Use of AI

We welcome use of AI tools to help draft discussions, issues, or code, but please follow these rules:

- Use AI tools responsibly and disclose their use.
- Ensure all content passes a human review for authenticity and quality.
- Be concise. Do not write verbose discussions, issues or PR.

Discussions, issues or PR that consist solely of unvetted AI outputs may be closed at the maintainer's discretion.

## I have a bug! / Something isn't working

First, search the issue tracker for similar issues.<br />
Tip: also search for [closed issues]; your issue might have already been fixed!

> [!NOTE]
>
> If there is an _open_ issue that matches your problem, **please do not comment on it unless you have valuable insight to add**.
>
> Use the emoji reactions on issues, which are a visible yet non-disruptive way to show your support.

If your issue hasn't been reported already, open a new issue and make sure to fill in the template **completely**. They are vital for maintainers to figure out important details about your setup.

[closed issues]: https://github.com/developerz-ai/open-remote-ssh-tmux/issues?q=is%3Aissue%20state%3Aclosed

## I have an idea for a feature

Like bug reports, first search through issues and try to find if your feature has already been requested. Otherwise, open a new issue.

## I want to make changes

Small and trivial improvements can be submitted without any issues.

**For non-trivial changes**, pull requests should be associated with a **previously accepted issue**.<br />
It's always better to ask for prior approval and discuss what you want to do before doing it.

Discussing that you want to do something doesn't put any obligations on you. If you don't want to start the discussion just because you're afraid that you won't do it. Don't be afraid!

> [!NOTE]
>
> **Pull requests are NOT a place to discuss feature design.** Please do not open a WIP pull request to discuss a feature. Instead, use an issue and link to your branch.

### Code hygiene

When implementing features and bug fixes, please stick to the structure of the codebase as much as possible and do not take this as an opportunity to do some "refactoring along the way".

Similarly:
- **Make your changes** following our code standards
- **Test your changes** thoroughly
- **Update documentation** if needed
- **Commit your changes** with clear, descriptive commit messages

### Version

Do not bump the version number.

### Changelog

Do not add release notes (`docs/changelog/<version>.md`) or a `CHANGELOG.md` index line;
maintainers write both at release time.

For a vulnerability, do not open an issue — follow [SECURITY.md](SECURITY.md).

## Development

Start with [`CLAUDE.md`](CLAUDE.md) (stack, module map, commands, house rules) and
[`docs/idea/`](docs/idea/README.md) (why the fork exists and how persistence works).
Merging upstream `jeanp413/open-remote-ssh` follows
[`docs/upstream-sync.md`](docs/upstream-sync.md).

```sh
npm install            # Node 24.22.3 (.nvmrc), npm only
npm run compile:src    # type-check src/ and test/
npm run lint           # eslint
npm test               # unit tests (vitest), seconds
npm run test:tmux      # real tmux over real SSH in docker, every supported tmux version
npm run test:tmux:one  # the same, tmux 3.4 only
```

`npm run test:tmux` needs docker with the compose plugin; without it the run is
skipped locally and fails in CI. Any change to the terminal layer (`src/tmux/*`)
needs it green, plus a real connect from the Extension Development Host (`F5`):
disconnect, reconnect, same terminal; reopen the workspace, no duplicate.

### Building and installing a local VSIX

```bash
npm run package          # produces open-remote-ssh-tmux-<version>.vsix
```

> **Bump the version before reinstalling.** Installing a `.vsix` whose version
> matches the already-installed one is frequently a silent no-op — you keep
> running the old code while believing you upgraded. Either bump `version` in
> `package.json`, or uninstall the extension first.

### Local checks

On Linux or macOS, use Node **24.22.3** (`.nvmrc`) and npm, plus a
supported Python 3 and **pipx** for workflow linting. These are local developer
prerequisites, not requirements for using the extension. npm does **not**
install Python or pipx. Install pipx with your OS package manager (for example,
`brew install pipx` on macOS, or `sudo apt install pipx python3-venv` on
Debian/Ubuntu), then:

```sh
pipx ensurepath
# Open a new shell so the PATH update takes effect, then:
python3 --version
pipx --version
npm install
pipx run --spec zizmor==1.33.1 zizmor --version
npm run ci:lint
```

See [pipx installation](https://pipx.pypa.io/stable/installation/) for other
Unix distributions. Ensure `pipx` is on the PATH inherited by your editor's
Git hooks, not just an interactive shell. `pipx run --spec zizmor==1.33.1 zizmor`
acquires zizmor in an isolated cached environment; no global `zizmor` executable
is needed. The hook, the local scripts
and the weekly audit (`audit.yml`) pin the same version, and
`test/workflows.test.ts` keeps them equal: bump them together.
First use (and cache refresh) requires network access to the Python package
index and writable pipx/cache directories. An offline empty cache cannot run
this check; acquisition errors fail the hook rather than skipping it.

### Maintenance tools (Linux/macOS)

These tools maintain this repository; they are not extension requirements.
Complete maintenance setup requires **both** steps:

1. From the repository root, run `npm install` (also run by `bin/setup`) to
   install the pinned **project-local artifact** CLI, including devDependencies.
2. Install official **pinact**, a separate Go binary, not an npm dependency.
   With Homebrew on Linux/macOS, run `brew install pinact`. Alternatively,
   download the Linux/macOS release binary for your architecture and verify it
   using the upstream
   [installation and verification instructions](https://github.com/suzuki-shunsuke/pinact/blob/main/INSTALL.md).
   Place the verified executable in a directory on the **PATH inherited by npm**,
   not only behind an interactive shell alias. For example, if installed in
   `$HOME/.local/bin`, run `export PATH="$HOME/.local/bin:$PATH"` before invoking
   npm, and persist that PATH in the environment used by your editor or hooks.
   For Homebrew, ensure its binary directory is likewise on npm's PATH.

`npm install` (or `bin/setup`) alone does **not** install pinact; it completes
only step 1. After both steps, check installation from the repository root
without updating maintenance files:

```sh
./node_modules/.bin/artifact --help
npm run update:artifacts -- --help
pinact --version
pinact run --help
npm run update:ci -- --help
```

When deliberately refreshing maintenance files, run:

```sh
npm run update:artifacts
npm run update:ci
```

Installation and real updates require network access. Unlike the help/version
checks, real updates **modify repository files**: artifact refreshes files
managed by `.artifactrc.yml`, and pinact updates GitHub Actions pins in workflow
files. Review the resulting diff before committing. `update:ci` preserves
`PINACT_MIN_AGE=7 pinact run --update`: the seven-day release cooldown remains
in force. Neither update target runs automatically during installation.

### The gate, and what runs where

```sh
bin/check           # compile, lint and unit tests, all at once
bin/check --full    # then the real-tmux rig too (docker)
```

`bin/check` prints one line per step with its time, and the whole log of a step that
fails. Every step runs to the end, so one run names every failure.

[The pre-commit hook](.husky/pre-commit) runs lint-staged and then `bin/check --no-lint`.
[`.lintstagedrc.yml`](.lintstagedrc.yml) runs fixpack on a staged `package.json`, ESLint
(as strict as `npm run lint`) on staged TypeScript and JavaScript at any depth, and the
pinned zizmor on staged workflows. A tool that is missing fails the hook; nothing is
downloaded from npm by it. The commit message goes through commitlint.

Pull-request and `main` CI run [`.github/scripts/check.sh`](.github/scripts/check.sh):
fixpack, then the package (built, and its contents checked), the unit tests under the
coverage thresholds, and ESLint. A release runs the same script on the tagged commit.
Then commitlint reads the commits, and on a pull request the title too: it becomes the
subject on `main`. Edit a refused title; that repeats the check without the tests.

`npm audit` and zizmor judge the outside world, so neither can red a change that touched
nothing: they run weekly in `audit.yml`, and locally with `npm run lint:all`. An advisory
with no usable fix can be excepted by name in `.github/audit-exceptions.json`, with a
reason and an expiry date. An exception never covers a production dependency, and any
advisory that is not listed fails the audit. `npm run audit:fix` is the usual remedy.

## Spread the word

Do you like the project?

* Spread the word in social networks!
* Talk about it to your colleagues and friends
* Write a blogpost
* Record a YouTube video
