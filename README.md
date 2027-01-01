# pi-tps

Pi’s footer shows how long you wait for the first visible text and how many output tokens the model produces per second. Both figures summarize the active session branch:

```text
8.82s · 27.2 tok/s
```

## Install

```sh
pi install npm:@nijaru/pi-tps
```

## Usage

```text
/tps          Toggle timing on or off
/tps on       Enable timing
/tps off      Disable timing
/tps status   Show timing state, response count, output tokens, and request time
/tps reset    Clear session averages
```

Timing state and measurements persist with the session and follow the active branch after `/reload` or `/tree` navigation. `/tps reset` clears the session averages and stays cleared across reloads and branch navigation. The last on/off value is also saved under the agent config directory (`~/.pi/agent/extensions/pi-tps.json` by default), so new sessions start with timing as it was last set. If that default cannot be saved, the toggle reports an error and leaves the session unchanged.

Turning timing off discards any unfinished measurement and clears the footer. Saved measurements still count when timing is enabled again.

## Metrics

- **Latency** — time from provider invocation (the assistant message timestamp) to the first observed non-blank visible text, whether it arrives as a delta or a completed text block. Thinking does not stop this clock, whether Pi shows or hides thinking blocks. It includes provider-side request preparation and the wait for reasoning, but not Pi’s earlier credential lookup.
- **Throughput** — total reported output tokens divided by total request time for the same responses. Pi times the full provider stream, including the wait before output starts. If Pi supplies no duration, pi-tps measures from the assistant timestamp to the observed message end. Reported reasoning tokens are already included in output.

The footer shows mean latency and pooled throughput for the active branch since the last reset. This is effective request throughput, not raw decode speed. Longer prompts and slower request setup can lower it even when the model generates text at the same speed.

Older stream measurements now include the saved wait before first output, so restored rates may be lower. Existing full-request measurements are unchanged. Older latency measurements that counted thinking as first output are used only until visible-text measurements exist.

Responses with both prose and tool calls count toward the footer. Tool-only responses, tool execution, nested model calls, and failed or aborted responses do not.

Antigravity bridge (`agy-bridge`) responses are excluded, including saved measurements. The bridge can report usage for an entire prompt across multiple model calls and tool round trips, while Pi sees individual messages. That usage cannot be matched to a per-request timing window.

## License

MIT
