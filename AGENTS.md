# Project instructions

## Remote data and caching

- For reusable remote reads, check valid memory data first, then the permitted disk cache, and request the network only when local data is missing, expired, invalid, or insufficient. All directions of pagination, scrolling, and automatic fill use the same policy.
- Serve usable local data promptly. An explicit refresh or a live feed's freshness policy may revalidate with the source. Coalesce concurrent requests for the same data and respect the provider's cooldowns and rate limits.
- Define cache keys, account or permission scope, expiry, size limits, and cleanup when adding a cache. Keep rebuildable caches separate from workspace data, backups, and exports. Respect each source's rules for what may be persisted. For example, Feishu calendar content stays in memory. Credentials use their own protected storage.
- Authorization and remote writes are live operations. Reuse local state where applicable and confirm the outcome with the source.
- Mail providers share the application policy in `src/shared/mail-policy.ts`, including encrypted summary caching, expiry and refresh. Keep differences in provider adapters limited to protocol, authentication and source capabilities; new providers inherit the same management rules. See [Mail management and limits](docs/mail.md).

## Frontend visual consistency

- New widgets, components, controls, dialogs, settings, cards, empty states, and other frontend elements must fit the application's established global visual and interaction language. Before implementing them, inspect the global styles and the closest existing UI patterns rather than designing the feature in isolation.
- Reuse existing design tokens, shared primitives, CSS classes, and conventions for color, typography, spacing, sizing, borders, radii, shadows, icons, motion, content density, and visual hierarchy. Avoid one-off hard-coded values or a separate visual system when an established pattern can express the design.
- Use a consistent widget-card layout unless the user specifies an exception. Place the icon and title or descriptive label in the top left, the last update time in the bottom left when available, and the refresh button in the far bottom right when the card supports refresh. Reuse `WidgetScrollFooter` for footer status and actions.
- When designing a new card action beyond refresh, confirm the button placement with the user before implementation. A placement already specified by the user counts as confirmed.
- When a widget opens an expanded or full-screen view, reuse its visual style and accent palette across both views, including surfaces, controls, and interaction states. Verify the card and its expanded view together in the packaged app.
- Match the surrounding UI's interaction states and behavior, including hover, focus-visible, active, selected, disabled, loading, empty, error, and success states where applicable. Preserve keyboard access, visible focus, readable contrast, and the window-size behavior already expected by the application.
- When a genuinely new visual pattern is necessary, extend the global style system or a reusable shared primitive first, then consume it from the feature. Keep the extension compatible with existing screens and document or test the new convention when future components are expected to reuse it.
- Verify frontend additions in their real application context and at the relevant supported window sizes. Treat a feature as incomplete if it functions correctly but is visually inconsistent with the rest of the application.
- Use the shared `ChoicePicker` for in-app single-choice dropdowns, including filters and account forms. Its trigger owns icon spacing and its popover owns option and focus styles. In themed cards, the trigger and popover follow the card palette in their default, hover, open, selected, and focus states. Verify the open list inside cards and dialogs in the packaged app. See [Frontend style and verification](docs/frontend-style.md) for how to extend shared patterns and make new constraints testable.

## Runnable app artifact

- After every task that modifies project files, build a runnable macOS app artifact containing the completed changes before reporting the task as finished. Use `pnpm dist` unless the task establishes a more appropriate packaging command.
- Verify that the `.app` bundle was produced by the current task and exists under `release/` (normally `release/mac-arm64/All In One Workspace.app` on Apple Silicon). Do not link to a stale artifact from an earlier build.
- In the final response for every modification task, include a clearly labelled, clickable Finder link to the runnable `.app` bundle. Use the bundle's exact absolute path in a Markdown file link, for example: `[在访达中打开本次构建的 App](/absolute/path/to/release/mac-arm64/All In One Workspace.app)`.
- If a current runnable app cannot be produced, state the blocker explicitly in the final response instead of presenting an older artifact as the result.
- This requirement applies to tasks that change files. Read-only questions, reviews, and diagnostics do not require a new app build.

## Build artifact retention and worktrees

- After a modification task has packaged and verified the current version successfully, remove superseded versioned build artifacts so that the current worktree retains the current version and at most the two immediately preceding versions. Treat files belonging to one version, such as its `.dmg` and `.dmg.blockmap`, as one artifact set and keep or remove the whole set together.
- Scope cleanup to the `release/` directory beneath the current worktree root returned by `git rev-parse --show-toplevel`. Every worktree owns its own artifacts: never inspect, retain, link to, or delete build outputs in a sibling worktree, the primary checkout, or the shared Git common directory on behalf of the current worktree.
- Before cleanup, verify that the target `release/` is a real directory contained by the current worktree and is not a symlink that escapes it. If containment cannot be proven, skip deletion and report the issue.
- Run cleanup only after a successful package build and when no other packaging process is writing to that worktree's `release/`. Select explicit versioned artifact files, order versions by semantic version rather than modification time, and never use a broad recursive deletion of `release/`.
- Do not delete the current `.app` bundle, the retained version sets, or non-versioned builder metadata needed by the latest build. If a cleanup candidate is ambiguous, keep it and report it rather than risking another worktree's or version's output.

## Release workflow

- Before preparing a version, signing a build, creating a release tag, uploading assets, or publishing to GitHub, read [RELEASING.md](RELEASING.md) and follow its repository-specific procedure.
- Keep release instructions in `RELEASING.md`; link to them from user documentation instead of maintaining duplicate publishing steps.
- This documentation does not itself authorize publication. Carry out the release stages authorized by the user's request; preserve existing signing trust and never include private keys or account data in source or artifacts.
