# Vendored go2rtc player

Source: https://github.com/AlexxIT/go2rtc, tag `v1.10.0`, directory `www/` (MIT, see `LICENSE`).

| File | Upstream sha256 | Changes |
| --- | --- | --- |
| `video-rtc.js` | `3fc4141c0a1540f02b13c9d3a23619ca3886a6d3f021ac8d7454f118796e88fa` | `pcConfig.iceServers` is `[]` (upstream lists public STUN servers at Cloudflare and Google) |
| `video-stream.js` | `0f8aa649462ea491d91ddb56338322e52acb2317a5dfe41309d3a8e94d4ffdbe` | none (upstream example subclass, kept for reference; the app does not import it) |

`video-rtc.d.ts` is ours: types for the parts of `VideoRTC` that `src/components/live/dd-live.ts`
uses. The app's `<dd-live>` element subclasses `VideoRTC` and sets `iceServers = []` again, so a
future re-vendor cannot bring public STUN back silently.

Biome skips this directory (`biome.json`). To update: download the same files from the new tag,
re-apply the change above, update the hashes and check the `.d.ts` against the new code.
