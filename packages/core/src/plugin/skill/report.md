<!--
  Built-in skill. Name and description are registered in code at
  packages/core/src/plugin/skill.ts. The body below becomes the skill's
  content.
-->

# Report an ocgnull Issue

Use this skill when the user wants to report an ocgnull issue or bug. Your job
is to turn the user's problem into a clear diagnostic report with standard
diagnostics plus the context needed to reproduce and resolve it.

## Sensitive reports

For suspected data exposure, unexpected network activity or a security issue,
follow SECURITY.md. Withhold details until you confirm a private reporting
channel and its recipients. Use a minimal synthetic example. Omit real prompts,
logs, network captures, identifiers, private paths, credentials and session
data. Do not open a public issue or collect the general diagnostics below for
these reports.

## Workflow

1. Check local configuration and behavior first. If ocgnull works as configured,
   explain the setting instead of drafting a bug report.
2. Collect the standard diagnostics below.
3. Ask only for missing details that are necessary to reproduce or understand
   impact.
4. Draft the issue report in the standard format below.

Do not publish or send an issue externally without explicit user confirmation.

## Standard Diagnostics

The runtime diagnostics snapshot at the end of this skill already has most of
these values. Use them, and only run commands for values it marks unavailable or
that the user says differ, for example when the bug is in another install.

Collect these values when possible:

- ocgnull version: run `ocgnull --version`.
- Client: the TUI, the desktop app, `ocgnull run`, the web app, or a server
  started with `ocgnull serve`.
- Model and provider: the provider and model ID in use when the problem
  happened, if the problem involves a model.
- Operating system: run `uname -srm` on Unix-like systems, or `ver` on Windows.
- Terminal: inspect `$TERM`, `$TERM_PROGRAM`, `$COLORTERM`, and any obvious
  terminal app context the user provides.
- Shell: use the executable name from `$SHELL` on Unix-like systems, or `%COMSPEC%`/`$ComSpec` on
  Windows when relevant.
- Install/channel context: include whether this appears to be local, dev, beta,
  or release if the version output or environment reveals it.
- Active plugins: the snapshot lists plugins from ocgnull config only. Also
  check terminal plugins in the active profile, respecting `OCGNULL_HOME`, and
  local plugin files under `.ocgnull/plugin/` or `.ocgnull/plugins/`. Record
  plugin names and versions, and note if plugin status could not be determined.

If a diagnostic command fails, include `Unavailable` with the reason instead of
guessing.

## Logs

Prefer a synthetic reproduction and a short description of the failure. If a
diagnostic is essential, quote only the smallest redacted error message.
Never attach a log or a session transcript.

## User-Specific Context

Capture the details that make the report actionable:

- What the user was trying to do.
- What happened.
- What the user expected to happen.
- Reproduction steps, ideally minimal and numbered.
- A short redacted error message or synthetic input that reproduces the problem.
- Whether the issue is reproducible consistently, intermittently, or only once.
- Recent changes that may be related, such as updating ocgnull, changing
  config, installing a plugin, changing terminal, or switching workspace.
- Workarounds tried and whether they helped.

Redact tokens, API keys, authorization headers, private URLs, usernames in paths,
and project-specific confidential data before sharing any report.

## Issue Format

```markdown
## Summary

<!-- One or two sentences describing the bug and impact. -->

## Environment

- ocgnull version: <!-- value or Unavailable: reason -->
- Client: <!-- TUI, desktop, run, web, or serve -->
- Model and provider: <!-- provider/model, or Not relevant -->
- OS: <!-- value or Unavailable: reason -->
- Terminal: <!-- value or Unavailable: reason -->
- Shell: <!-- value or Unavailable: reason -->
- Install/channel: <!-- value or Unavailable: reason -->
- Active plugins: <!-- list, none found, or Unavailable: reason -->

## Reproduction

1. <!-- step -->
2. <!-- step -->
3. <!-- step -->

## Expected Behavior

<!-- What should have happened. -->

## Actual Behavior

<!-- What happened instead. Summarize any errors without identifying details. -->

## Additional Context

<!-- Frequency, workarounds, related issues. -->
```
