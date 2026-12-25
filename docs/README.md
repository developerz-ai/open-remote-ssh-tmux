# docs — open-remote-ssh-tmux

Where each kind of document lives. Read [`idea/`](idea/README.md) before designing a change.

| Path | What |
|---|---|
| [`idea/`](idea/README.md) | the why: the machine hand-off, the persistence model, why tmux and not mosh, the design principles, the roadmap |
| [`architecture.md`](architecture.md) | what each module owns, and `src/tmux/` by job |
| [`build-and-verify.md`](build-and-verify.md) | what CI runs, and the F5 acceptance records |
| [`troubleshooting.md`](troubleshooting.md) | reading the Remote - SSH log and fixing terminals that do not survive a disconnect |
| [`upstream-sync.md`](upstream-sync.md) | the fork point, which upstream files carry `Fork:` hunks, and how to merge upstream |
| [`plans/`](plans/) | dated execution plans, `plans/<YYYY>/<MM>/<DD>/<NNN>-<slug>/` |
| [`standards/`](standards/) | fleet-read rules, including one PR per plan (`pr-batching.md`) |
| [`images/`](images/) | images the README embeds |

Rules that bind every change are in [`../CLAUDE.md`](../CLAUDE.md); the maintainer bot's
configuration is in [`../.dz/`](../.dz/README.md).
