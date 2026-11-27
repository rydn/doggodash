# 0.4 Recording container spike: results

Status: SYNTHETIC source only. Re-run against go2rtc loopback and the real Tapo C530WS before deciding for good (`node run.mjs --input rtsp://127.0.0.1:8554/<cam>_main`). Browser playback is NOT yet checked (see below).

- Date: 2026-11-27
- Machine: Apple M4 Pro, macOS 26.5.1, ffmpeg 8.0.1, Node 25 (dev Mac)
- Command: `node run.mjs --duration 120 --segment 10` (segments are 10 s here, 60 s in phase 1)
- Source: ffmpeg lavfi testsrc2 2880x1620@15, libx264 yuv420p 2 Mbit/s GOP 30, plus a sine tone as pcm_alaw 8 kHz mono. It is encoded once, pushed over real RTSP (TCP) with `-re`, and recorded by a second ffmpeg in `-rtsp_flags listen`. The recorder uses `-c:v copy` and a segment muxer with `-reset_timestamps 1`. CPU is `/usr/bin/time -l` user+sys of the recorder ffmpeg alone.
- Raw JSON: the table below is read from `out/2026-11-27T13-11-14-230Z-recording-container.json` (the 120 s run; gitignored). A later 30 s run (`out/2026-11-27T13-24-59-004Z-recording-container.json`) overwrote that run's `variant-*/` segments and `player.html`, so the 120 s segments are gone. Since then `run.mjs` writes every run into its own `out/<timestamp>/` directory (JSON, `variant-*/`, `player.html`), so runs no longer replace each other; the two JSON files above predate that and sit directly in `out/`.
- CPU figures are single runs and noisy, see "CPU reconciliation" below.

| Variant | Container / audio | ffmpeg ok | Audio in output | Segments | Sum video / audio s (120 s in) | Max A/V drift per segment | CPU s per media minute | Size (kbit/s) | Concat -c copy, decodes clean |
|---|---|---|---|---|---|---|---|---|---|
| a | fMP4, pcm_alaw copy | NO (exit 234: "Could not find tag for codec pcm_alaw", cannot write header) | none | 0 usable | n/a | n/a | n/a | n/a | n/a |
| b | fMP4, AAC 64k 16 kHz | yes | aac 16 kHz | 12 | 120.06 / 120.44 | 0.061 s | 0.905 | 2066 | yes (120.44 s, 0 errors) |
| c | MPEG-TS, pcm_alaw copy | yes (exit 0) | NONE (ffprobe shows only the h264 stream, the audio was silently lost) | 12 | 120.00 / 0 | n/a | 0.18 | 2162 | yes, but no audio |
| d | MKV, pcm_alaw copy | yes | pcm_alaw 8 kHz | 12 | 120.00 / 120.89 | 0.125 s | 0.16 | 2073 | yes (120.89 s, 0 errors) |
| e | MPEG-TS, AAC 64k 16 kHz | yes | aac 16 kHz | 12 | 120.00 / 120.00 | 0.061 s | 0.585 | 2151 | yes (120.38 s, 0 errors) |

Observations
- G.711 A-law cannot go into MP4 at all with this ffmpeg, so variant (a) is dead. TS keeps no usable audio with `-c copy`, which is worse because ffmpeg exits 0.
- Only MKV (d) keeps the camera's native audio untouched. On CPU, the two copy-only variants (c, d) are the cheapest and AAC transcoding (b, e) costs about 3x more. Which of c and d is cheaper is NOT established (see "CPU reconciliation").
- The remaining observations below come from the same JSON (`fullSegDurRange`, `sumVideoSec`, `sumAudioSec`, `maxAVdriftSec`) except where marked.
- Segment lengths probed 8.9 to 11.4 s against the 10 s target, because the cut falls on keyframes and the audio ends at its own boundary. Audio length exceeds video by up to about 0.9 s in total over 120 s, which is within the per-segment 0.06 to 0.125 s drift above. Gaps and joins were not checked at sample level.
- (Manual observation of ffmpeg stderr, not in the JSON) The ffmpeg warning "Timestamps are unset in a packet for stream 0" appears with the segment muxer on every variant that was written. It is harmless here but worth watching with real RTP timestamps.
- Concatenating all segments with the concat demuxer and `-c copy` worked for b, c, d and e, with zero decode errors from `ffmpeg -f null`.
- Variant (d) mkv per-stream durations come from the DURATION tag, not the container header.

CPU reconciliation (s of recorder CPU per media minute, `/usr/bin/time -l` user+sys, one run each)

| Run | a (failed, ignore) | b AAC | c TS copy | d MKV copy | e TS AAC |
|---|---|---|---|---|---|
| 120 s (`13-11-14-230Z`) | 0.04 | 0.905 | 0.18 | 0.16 | 0.585 |
| 30 s (`13-24-59-004Z`) | 0.16 | 1.40 | 0.46 | 0.48 | 1.46 |

Absolute values moved 2.5 to 3x between the two runs (the 30 s run has a larger share of start-up cost, and the machine was not otherwise controlled), and the order of c and d flipped (0.16 < 0.18, then 0.48 > 0.46). What both runs support: copy (c, d) is about 3x cheaper than AAC (b, e), i.e. roughly 0.3 to 0.8% of one core per camera for copy and 1 to 2.4% for AAC. "MKV is the cheapest" is not supported: c and d are indistinguishable. Repeat several times on the target machine before relying on any single figure.

Recommendation
- Primary: variant (b), fMP4 with video copy and audio transcoded to AAC 64k (16 kHz). It is the only option that is natively playable in a browser `<video>` tag, it is crash-safe because it is fragmented, and its CPU cost is small. The playback and crash-safety claims are general knowledge about fMP4 and are NOT verified by this spike (browser playback is still a manual open item below; no crash/kill test was run). The audio loss from G.711 to AAC is nil, because the source is 8 kHz narrowband anyway.
- Fallback if raw audio fidelity is needed later: MKV (d). It keeps pcm_alaw but browsers do not play MKV, so it would need a remux or transcode to serve.
- Rejected: (a) fails, (c) loses audio silently, (e) works but TS is not browser-playable without HLS, so it has no advantage over (b).

Open items / manual check (not done by this spike)
1. Browser playback with sound: re-run `node run.mjs` (the 120 s segments were overwritten), then `python3 -m http.server -d out/<run timestamp> 8000` and open http://localhost:8000/player.html in Safari, Chrome and Firefox. Each variant has two players: first segment (left) and concatenated (right). Check picture, audible tone, seeking, and that Safari plays the fMP4 segment.
2. Re-run against go2rtc `rtsp://127.0.0.1:8554/<cam>_main` and the real camera for several minutes, since the synthetic timing differs from real Tapo RTP. Check A/V drift over a 60 s segment.
3. Confirm 60 s segments and the CPU figures with the real 2880x1620 stream, and check the stream's audio is still pcm_alaw when it passes through go2rtc.
