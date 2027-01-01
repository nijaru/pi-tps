# pi-tps

Pi’s footer shows how long you wait for the first visible text and how many output tokens the model produces per second. Both figures summarize the active session branch:

```text
15.50s · 44.0 tok/s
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

Timing is on by default. The extension reads one preference from `~/.pi/agent/extensions/pi-tps.json` (under Pi’s agent directory) when it loads. Toggles apply immediately here and on subsequent loads, not to other running instances. If saving fails, the setting stays unchanged. Older branch-specific toggles are ignored.

Turning timing off hides the footer and discards unfinished requests without losing completed measurements. Measurements and resets follow the active branch across `/reload` and `/tree`. After `/tps reset`, only requests started after the reset count.

## Metrics

- **Latency** — time from provider invocation (the assistant message timestamp) to the first observed non-blank visible text, whether it arrives as a delta or a completed text block. Thinking does not stop this clock, whether Pi shows or hides thinking blocks. It includes provider-side request preparation and the wait for reasoning, but not Pi’s earlier credential lookup.
- **Throughput** — total reported output tokens divided by total request time for the same responses. Pi times the full provider stream, including the wait before output starts. Reported reasoning tokens are already included in output.

Pi can finish timing a stream before extensions receive the first text. A 2-second request whose first text arrives after 3.5 seconds contributes 2 seconds to throughput and 3.5 seconds to latency. Only when Pi supplies no duration does pi-tps use the observed message end, which can include other extensions’ processing time.

The footer shows mean visible-text latency and pooled throughput for the active branch since the last reset. This is effective request throughput, not raw decode speed. Longer prompts and slower request setup can lower it even when the model generates text at the same speed.

Completed assistant requests with usable timing and positive output usage count toward throughput, including tool-only responses. Pi rounds durations to milliseconds, so pi-tps skips invalid durations and requests shorter than 10 ms. Only requests with observed visible text count toward latency. Until one qualifies, the footer stays hidden; `/tps status` still reports throughput and sample counts. Tool execution, nested calls, failed requests and aborted responses don’t count.

As a guard against inflated rates, pi-tps skips a request if the elapsed time to the last stream update exceeds twice Pi’s reported duration. At that point a queue delay could account for more than half the wait, and pi-tps can’t distinguish it from an incorrect duration. This can exclude genuine requests during long stalls. For saved measurements, only the recorded first-text or legacy first-output time is available for this check.

Older stream measurements now include the saved wait before first output. Older rows without visible-text timing contribute only to throughput. Tool-only requests that previous versions never recorded aren’t backfilled.

Antigravity bridge (`agy-bridge`) responses are excluded, including saved measurements. The bridge can report usage for an entire prompt across multiple model calls and tool round trips, while Pi sees individual messages. That usage cannot be matched to a per-request timing window.

## License

MIT
