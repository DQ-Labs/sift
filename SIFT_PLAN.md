# Sift plan

The October 2026 fix-and-improve plan (workstreams W1 to W4) is done; it is in this file's git history. What is left is the 1.0 release and a short list of ideas.

## Decisions that still hold

- Windows x64 only. The target is the studio PC running FL Studio.
- The audience is the owner and their studio. Unsigned builds are fine.
- Keep the stack: Electron, a local Node server, vanilla ES modules with no build step, Essentia.js, FFmpeg with Rubber Band.
- GitHub ([DQ-Labs/sift](https://github.com/DQ-Labs/sift)) is the home. Work on a branch, open a pull request against `main`, and merge only with green CI.
- Inspired by Aria Labs' Upcycle. Never copy its code, assets or text.

## 1.0 release

- [x] Studio test of the `main` CI build with seamless reroll (#14) and the In key preview (#15)
- [x] Drop the Playwright UI test; this plan reduced to a checklist; README screenshots
- [x] `v1.0.0-rc.1` published, then withdrawn: the updater skips `-rc` labels (see [Releasing](docs/RELEASING.md))
- [x] Tag `v1.0.0-beta.1` and let the release workflow publish it
- [x] An installed `0.4.0-alpha.2` offers the beta, installs it after the restart prompt and keeps the library
- [x] Studio check of the beta with FL Studio ([Studio setup](docs/STUDIO-SETUP.md))
- [ ] Set the version to `1.0.0` and tag `v1.0.0` with no other changes
- [ ] The installed beta offers 1.0.0 and installs it

See [Releasing](docs/RELEASING.md) for how to tag and publish.

## After 1.0

- Roll from the current library filter (search, type, tempo) rather than the whole source
- A high-pass on the clean mix to keep the low end clear
- A browser test for the front end, if UI regressions start slipping past the unit tests and `npm run test:playback`
