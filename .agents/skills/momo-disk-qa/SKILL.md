---
name: momo-disk-qa
description: Use for momo QA worktrees, Open Design downloads, disk quota or oversized .git diagnosis. Check storage before builds and report real before/after measurements.
---

# Momo QA disk guard

- Before checkout or install, run `df -h . /tmp` and `df -i . /tmp`. If the target volume is nearly full or quota is exhausted, stop new clones and concurrent builds.
- Do not recursively initialize submodules. For routing or catalog QA, use `bun run build:fast` and the isolated OpenCode QA harness. Open Design is not a dependency of that build.
- Reserve `bun run build` for complete packaging checks. It obtains the small verified Open Design document set, not the upstream Git history. Report whether it used the cache or downloaded documents.
- Diagnose Git storage with `git rev-parse --git-common-dir`, `git count-objects -vH` and scoped `du`. Check worktree submodule object directories separately from the main object store.
- Never delete packfiles, prune worktrees blindly, or force-remove one under disk pressure. An absent checkout can retain staged changes, reflogs or a detached commit. Only clean task-owned, reproducible, idle files without a separately approved recovery plan.
- Report the filesystem, before/after free space, what changed and what was preserved. Free space on `/tmp` does not increase free space on `/home` when they are separate mounts.
