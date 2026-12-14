# pi-tps

Per-request latency and throughput timing for [pi](https://github.com/earendil-works/pi).

When enabled, pi-tps shows timing averages in Pi’s footer without adding rows to the transcript:

```text
⏱ 8.82s · 27.2 tok/s (stream)
```

## Metrics

- **Latency** — time from provider invocation (the assistant message timestamp) to the first observed non-blank visible text, whether it arrives as a delta or a completed text block. Thinking does not stop this clock, whether Pi shows or hides thinking blocks. It includes provider-side request preparation and the wait for reasoning, but not Pi’s earlier credential lookup.
- **Throughput** — reported output tokens divided by the elapsed time. `stream` starts at the first text, thinking, or tool-call output. `request` starts at provider invocation when the provider reports a positive reasoning token count: even a streamed thinking block may be a summary, so pi-tps cannot tell how much reasoning happened before the first output. It also uses `request` unless output spans at least 100 ms and stays at or below 500 tokens/s through the stream window. Those guards treat short, fast bursts as buffered delivery, even if Pi splits them into several chunks. The output count already includes any reported reasoning tokens.

These throughput windows measure different things; neither is a visible-text-only generation rate.

The footer shows mean visible-text latency and pooled throughput (total output tokens divided by total measured time) for the active branch since the last reset. Provider-reported stream duration anchors completion, so slow extension event handlers do not skew throughput. A `mixed` footer combines both timing windows; don’t use it to compare raw generation speeds.

Previously saved metrics retain their original latency to the first thinking or text delta. The footer uses that older latency only until visible-text measurements exist; it never blends the two definitions. Throughput includes both old and new metrics.

Responses with both prose and tool calls count toward the footer. Tool-only responses, tool execution, nested model calls, and failed or aborted responses do not.

Antigravity bridge (`agy-bridge`) responses are excluded, including saved measurements. The bridge can report usage for an entire prompt across multiple model calls and tool round trips, while Pi sees individual messages. That usage cannot be matched to a per-request timing window.

## Usage

```text
/tps          Toggle timing on or off
/tps on       Enable timing
/tps off      Disable timing
/tps status   Show timing status
/tps reset    Clear session averages
```

Timing state and measurements persist with the session and follow the active branch after `/reload` or `/tree` navigation. `/tps reset` clears the session averages and stays cleared across reloads and branch navigation. The last on/off value is also saved under the agent config directory (`~/.pi/agent/extensions/pi-tps.json` by default), so new sessions start with timing as it was last set. If that default cannot be saved, the toggle reports an error and leaves the session unchanged.

Turning timing off discards any unfinished measurement and clears the footer. Saved measurements still count when timing is enabled again.

## Install

```text
pi install npm:@nijaru/pi-tps
```

## License

MIT
