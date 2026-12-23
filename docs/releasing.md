# Releasing kmalu

<!-- package.json uses 0.0.0 because npm SemVer rejects the leading zero in months 01–09. -->

Release versions use CalVer `YYYY.0M.MICRO` and Git tags add a `v` prefix.
The UTC month always has two digits. MICRO starts at 0 each month and increments
from the highest existing MICRO in that month. For example, `v2026.01.3` is the
fourth January 2026 release.

Each build in the release workflow uses its GitHub Actions run number. All
binaries from that run share the number. The CLI reports both the release version
and the build number, along with an abbreviated Git commit.

```text
kmalu 2026.12.0 (build 57, abc1234)
```

1. Check out `main` and run `git pull --ff-only origin main`. Ensure the worktree
   is clean.
2. Run `bun scripts/release.ts --dry-run` to print the next tag from your local
   tags. Run `git fetch --tags origin` first if you need to refresh the preview.
3. Run `bun scripts/release.ts` to fetch current tags and `main`, verify the
   local branch, and create and push the annotated tag.
4. The tag starts the release workflow, which tests the source and attaches
   standalone macOS arm64 and Linux x64 binaries to the GitHub release.

For a local standalone build, run `bun scripts/generate-version.ts` followed by
`bun build --compile src/cli.ts --outfile dist/kmalu`. Regenerate the metadata
before rebuilding. The version defaults to the nearest `v*` tag or `dev`, and
the build number is `local` outside CI. Use `kmalu --version` or `kmalu version`
to print the metadata.
