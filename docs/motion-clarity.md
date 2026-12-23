# Checking desktop motion clarity

The High preset remains **14 Mbps average / 20 Mbps encoder peak**. The default is unchanged. At 75% of a 3840×2160 source the coded stream is 2880×1620, so details below its sample spacing cannot be recovered by a codec or bandwidth increase.

## Diagnose by layer

* The controller measures time from enqueue to the client's draw ACK. It includes WSS writing, delivery and decoding/rendering, not just tunnel RTT. Two late ACKs used to trigger a 25% reduction even after the pending work drained. Now a delay-only reduction additionally requires a fresh sample and overdue outstanding work: multiple frames or more than one baseline delivery window of bytes. Writer backpressure, the startup cap and excessive outstanding frames still cause immediate action. An overdue large IDR can still be congestion even if it is the only frame outstanding. Bitrate-cut logs include remaining bytes and oldest pending age.
* The encoder requests a one-second peak limit, but it is not a wire-rate shaper. Mirror admits at most 23 Mbps of **video messages including Mirror headers** per rolling second at the WebSocket writer, leaving nominal headroom on a 24 Mbps link. This does not meter TCP retransmissions or other traffic. Controls and audio can proceed during a pacing wait. A single message larger than the entire window cannot fit; the writer closes explicitly rather than splitting it or silently losing a reference. A queued frame can wait up to one budget window, in addition to network/socket time.
* Browser canvas backing size follows the decoded frame. Fit-to-viewport can independently shrink it. The controlled 1280×800, DPR2 viewport displayed 2560×1440 physical pixels from a 2880×1620 backing; portrait 800×1200 displayed 1600×900. Neither test showed a distorted aspect ratio.

## What the controlled reproduction showed

At a 188 ms baseline with 244 ms excess ACK delay and one small frame left, eight sparse bursts took the old controller from 14 to 1.4 Mbps. The corrected controller stayed at 14 Mbps. A separate control with a 600 kB overdue frame still backs off. This isolates a real false-cut condition; session logs did not previously contain enough information to classify every individual cut.

A four-second 60 Hz clip of generated fine text and a moving window, downsampled from 4K to 2880×1620, was encoded by the production VideoToolbox path. The table compares identical pixels and motion against the already-downsampled source, **not** a captured user desktop.

| Codec | Moving text PSNR at 1.26 / 14 Mbps targets | Settled PSNR at 1.26 / 14 | Measured High average / maximum 1-second payload |
| --- | --- | --- | --- |
| H.264 | 21.45 / 31.17 dB | 20.15 / 31.30 dB | 8.36 / 15.69 Mbps |
| HEVC 4:2:0 | 21.10 / 31.05 dB | 20.07 / 31.55 dB | 6.86 / 13.77 Mbps |

A forced 14→1.26→14 Mbps sequence in one session also degraded just the drag: 24.93 dB H.264 and 23.46 dB HEVC, recovering to 30.76 and 31.34 dB after the settle refresh. At constant low HEVC, 29 of 240 frames were dropped, versus zero at High. Replaying the High encoder byte traces through the limiter introduced no budget wait in this clip. Different content, devices, genuine congestion, and 4:2:0 chroma subsampling can change these results. The controlled render test is not a live WAN mouse-to-photon latency measurement.

## Reproduce without capturing a desktop

From the worktree root with existing dependencies and local Chrome:

```sh
npm --prefix web run build
cargo test --offline --locked --lib --test e2e_stream
cargo build --offline --locked --release --example quality_motion
python3 scripts/quality-motion.py target/motion-quality
(cd web && MIRROR_MOTION_PORT=19876 MIRROR_MOTION_TOKEN=$(openssl rand -hex 24) \
  npm run test:e2e -- --config playwright.motion.config.ts)
```

The encoder benchmark needs macOS VideoToolbox, Python Pillow and ffmpeg. Open `target/motion-quality/motion-vs-settled.png` at native pixels, and see `report.json` and each codec's frame-size CSV. The browser harness uses a separate loopback test server with only synthetic data and records its decoded dimensions/queue measurements in the Playwright output. Neither path needs Screen Recording, real input, clipboard, or an installed Mirror session.

Deployment is separate from verification. After installing a candidate deliberately, use the same client viewport, preset, scale, and drag pattern on the actual link; compare both visible text and the cut logs (pending bytes, oldest pending age, writer queue and delivery window). A real persistent backlog should still cut bitrate. Do not interpret continued congestion-driven reductions as instructions to disable the controller.
