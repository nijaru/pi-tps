# pi-tps

Per-request TTFT and tokens-per-second timing for Pi, with session averages in the footer.

## Stack

TypeScript, Bun, and the Pi extension API (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`).
Pi loads the TypeScript entrypoint directly; there is no build step.

## Architecture

- `extensions/index.ts` owns Pi lifecycle hooks, timing capture, the `/tps` command, and footer rendering.
- `tps-metric` entries and `tps-reset` markers persist timing and branch resets without rendering in the transcript. Count all completed requests with usable output and duration toward throughput, including tool-only requests. Only observed visible text contributes latency. Enablement is a global preference, not branch state.
- Use the assistant message timestamp for request timing; the global payload hook also fires for background cache warming and cannot correlate requests.
- Use full request duration for every measured response. Prefer Pi’s duration over handler dispatch time. Normalize older stream windows by adding the saved wait before first output exactly once.
- The extension never changes request handling; it only observes request/message events and renders.

## Testing

```bash
bun run check
```

Run `git diff --check` before committing. Keep tests deterministic; use temporary directories for global-state paths.

## Integration discipline

Merge only a coherent, independently usable change with a tested contract. Before merging, run `bun run check` and inspect the complete diff. When changing rate-basis or aggregation policy, test live and restored totals, legacy window conversion, and reset before turn persistence.
