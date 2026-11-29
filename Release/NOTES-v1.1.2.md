## Tactical Radio v1.1.2 test release

This prerelease packages the updated native Mumble plugin with TRS-Mumble for controlled multiplayer testing. It adds personalized and delta plugin snapshots, full-state recovery, and stale-audio handling. The installer does not deploy the Roblox place or bridge server.

For the optimization test, the server operator must deploy the matching bridge build and publish the saved Roblox Studio place. Until then, the plugin falls back to the previous snapshot endpoint and this installer alone cannot validate Roblox Data Ping improvements.

Start with a small group before a 70-player event. Check proximity audio, speech modes and obstruction, AN/PRC-152 inventory authorization, PTT grant and release, frequency conflicts, stereo, wired connections, disconnect/reconnect, and server/client network statistics. Record real client Data Ping; synthetic benchmark results are not a substitute.

At 70 synthetic NPCs, the last short local run met the average response, metadata bandwidth, latency, and poll-throughput goals. Roblox payload generation p95 was 5.63 ms and JSON encoding p95 was 1.21 ms, above their 5 ms and 1 ms goals. Roblox-to-bridge state uploads still send full snapshots. See BENCHMARKING.md for measurements and limitations.
