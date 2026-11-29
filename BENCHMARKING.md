# TRS synthetic load benchmark

This harness is disabled by default. Roblox commands run only in Studio. Synthetic state can be posted only to an explicitly configured localhost bridge. NPCs are simple anchored models with Humanoids, heads and root parts; they are not Roblox `Player` clients and cannot reproduce real client replication or measured live `Data Ping` by themselves.

## Roblox server

The Studio place contains `ServerScriptService.TRS.BenchmarkHarness`, `ServerScriptService.TRS.BenchmarkConsole`, and small hooks in `ServerScriptService.RadioBridge`. The hooks send synthetic actors through the existing `getPlayerPayload`, `buildHearingPayload`, `getHearingOverride`, `buildRadiosPayload`, JSON encoding and state batch path. The benchmark bypasses inventory authorization only for synthetic actor tables. Real players retain the original authorization and transmit lock behavior. There are no benchmark NPCs or command bindings outside Studio.

Start a Studio server playtest. In the **Server** command bar run once:

```lua
require(game.ServerScriptService.TRS.BenchmarkConsole)
```

Then run:

```lua
_G.TRSBenchmark.configure({count=50, scenario="concentrated", seed=17, duration=30,
    transmitters=10, obstruction=true, http=false, radio=true, label="before"})
_G.TRSBenchmark.start()
local before = _G.TRSBenchmark.report()
_G.TRSBenchmark.stop()
```

`start(options)` can configure and start in one call. The run stops automatically after `duration`. `stop()` and `report()` print JSON and return a report table. Valid counts are 10–150. Scenarios are `distributed`, `concentrated`, `indoor` (a partition wall), `moving`, and `simultaneous` (concentrated actors with configurable transmitters). The same seed and options reproduce NPC placement and movement. Save reports externally for comparisons; `_G.TRSBenchmark.compare(before, after)` returns p95 and payload-size deltas. Each playtest starts with the benchmark off.

Switches are independent:

- `obstruction=false` omits obstruction work and clears cached hearing overrides.
- `http=false` still generates and encodes the full payload, but does not transmit synthetic state.
- `radio=false` leaves speech hearing work but omits synthetic radio states and transmit flags.

For a local bridge, set `http=true, bridgeUrl="http://127.0.0.1:3100"`. The harness refuses HTTP to non-localhost targets. It reports hearing calculations, raycasts, payload count and bytes, payload generation and JSON encoding times, HTTP latency/errors, Luau heap, server frame and state-batch intervals, and the one real Studio player's isolated network ping where available. Roblox's `GetNetworkPing()` excludes deserialization and processing; it is not the Studio `Data Ping` display.

The `BenchmarkCommand` BindableFunction is also available to Studio tools that run in a separate Luau environment from the game server script. For example, `game.ServerScriptService.TRS.BenchmarkCommand:Invoke("start", options)` invokes the same handler.

## Development bridge and simulated Mumble clients

Start a **separate local bridge** with metrics enabled. Example in PowerShell from `apps/bridge-server`:

```powershell
$env:PORT='3100'
$env:TRS_BENCHMARK_ENABLED='1'
$env:TRS_BENCHMARK_QUIET='1'
node dist/index.js
```

Build first with `npm run build:server` from the repository root. `TRS_BENCHMARK_QUIET=1` is optional and disables request logging only for that process; the normal bridge keeps its current logging behavior. The opt-in `/v1/dev/metrics` and `/v1/dev/metrics/reset` endpoints accept local callers only. Metrics include per-route request count, request/response bytes, throughput over the reset interval, response generation latency, and Node memory. Reset before each run:

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:3100/v1/dev/metrics/reset' -Method Post -ContentType 'application/json' -Body '{}'
```

While the Roblox benchmark is posting to that bridge, run from the repository root:

```powershell
npm --workspace apps/bridge-server run bench:clients -- --url http://127.0.0.1:3100 --clients 50 --seconds 30 --place-id 82118725615331 --job-id studio-local --username TRS_Bench_001 --output before.json
```

The runner makes one session-discovery request per simulated client every two seconds, polls snapshots every 200 ms, and parses every response as JSON. It records completed polls, failures, latency percentiles, bytes, bandwidth, peak process memory, player count and event-loop delay. It uses Node's parser, so it models the network and JSON workload but does not execute the native Mumble plugin or process audio. The runner defaults to localhost and requires explicit `--allow-remote true` for any other target; use only a development bridge. Without `--place-id` and `--job-id`, it selects the one session returned by discovery for `--username`. `--compare before.json` prints deltas against a saved result.

The runner defaults to the v3 delta protocol. `--protocol v2` selects personalized full snapshots and `--protocol v1` selects the legacy full snapshot. It records JSON application bytes and HTTP `Content-Length` bytes when the server provides that header. These are body bytes, not full wire bytes including headers or TCP/TLS framing. All simulated clients currently use the same username; this exercises load but does not validate independent identity mapping for many real Mumble accounts.

For controlled comparisons use the same place, seed, scenario, NPC count, transmitter count, client count, poll interval, run duration and bridge logging mode. Start the poller as soon as the Roblox run starts, and confirm `playersSeen` matches the NPC count; an empty snapshot invalidates the run. The bridge prunes player states after five seconds without updates.

## Measurements from this implementation

These were **synthetic localhost measurements on 2026-11-28**, not measurements from the 50-player event or real Roblox client replication:

| Workload | Roblox payload | Payload generation p95 | Raycasts per payload | Simulated Mumble snapshot p95 | Simulated Mumble receive bandwidth |
| --- | ---: | ---: | ---: | ---: | ---: |
| 50 NPCs, obstruction on, 50 pollers, quiet bridge | 354 KB | 17.4 ms | 2,450 | 39.3 ms | 79.2 MB/s |
| 50 NPCs, obstruction off, 50 pollers, quiet bridge | 347 KB | 3.0 ms | 0 | 30.6 ms | 77.7 MB/s |
| 70 NPCs, obstruction on, 70 pollers, quiet bridge | 663 KB | 38.3 ms | 4,830 | 420 ms | 117.6 MB/s |

At 70 NPCs, the Studio server's isolated ping sample remained under 0.5 ms at p95, while synthetic HTTP latency reached about 350 ms at p95 and only 607 snapshot polls completed during the three-second client run (a perfect 70-client, 200 ms schedule would request about 1,050). This shows a large server/HTTP and fanout cost without demonstrating the cause of a real Roblox client's `Data Ping`. A live server with genuine clients and Roblox network counters is still needed to establish that final link.

## Optimization architecture

1. **Hearing:** `TRS.HearingCache` holds directed listener/speaker results. It checks the speaker's configured speech range before queuing obstruction, invalidates on character or position changes, refreshes dynamic obstacles after 2.5 seconds, and limits work to 32 raycasts and 1 ms per server frame by default. Unobstructed pairs have no override. Missing overrides clear old obstruction in the v2/v3 plugin view. `raycastsPerFrame`, `hearingCpuBudgetMs`, `hearingRefreshSeconds`, and `hearingMovementStuds` are benchmark configuration options. The bridge accepts compact `hearingPacked` tuples while continuing to accept the old `hearing` array. Deploy the updated bridge before saving the new Roblox script to a live server; an old bridge cannot interpret `hearingPacked`.
2. **Personalized snapshots:** `/v2/plugin/snapshot` includes the local player and players relevant to proximity or active radio routing. It marks the view complete, so the native plugin mutes absent players. `/v1/plugin/snapshot` remains available. The local identity is still selected by username, as before.
3. **Plugin deltas:** `/v3/plugin/snapshot?since=N` sends separate static and dynamic player fields, changed hearing, removals, a sequence and a base sequence. The C++ plugin and synthetic runner request full recovery when the base is missing or mismatched. After two seconds without a successful snapshot, the native plugin retains only local identity so complete-view audio mutes remote users while it reconnects; it resets its sequence when the selected session changes. The Roblox-to-bridge upload remains a full 5 Hz snapshot; upload deltas were not completed. State uploads are substantially smaller through sparse hearing and omission of inactive radio slots.
4. **HTTP scheduling:** Roblox state uploads have one in-flight request and one replaceable pending snapshot. Transmission heartbeats run separately and use `/v1/tx/heartbeats`; PTT start and stop retain their existing endpoints. The global HTTP cap is eight in-flight requests. The old single-heartbeat endpoint remains available.
5. **Serialization:** Roblox sends compact hearing tuples and excludes radio slots that are neither listening nor transmitting. The bridge normalizes these into the existing player representation. No HTTP compression or WebSocket migration was introduced; their benefit has not been measured.

The Studio `BenchmarkLocalOnly` script attribute was used during local measurement to suppress the real Studio player's production bridge upload. It must be false for normal Studio testing. The benchmark itself remains Studio-only and disabled by default.

## Preserved baseline and comparisons

The supplied pre-optimization 70-player baseline is copied verbatim to `benchmarks/baseline-70-pre-optimization.json`: payload generation p95 38.36 ms (6.84 ms without obstruction), server heartbeat p95 29.85 ms (16.13 ms without obstruction), 4,830 raycasts per state update, 663 KB Roblox payload, 650 KB Mumble snapshot, 112.7 MB/s aggregate simulated receive bandwidth, 520.55 ms local snapshot latency p95, and 10,469/21,000 completed polls over 60 seconds. Host upload was approximately 104 Mbps. Those figures were supplied by the user; the short local runs below were separately measured and are **not matched 60-second before/after trials**.

| Local synthetic run | Roblox generation p95 | JSON p95 | Upload body mean | Plugin body mean | Snapshot latency p95 | Completed / ideal polls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Stage 1, 50 concentrated, 5 s | 6.79 ms | 2.52 ms | 124.7 KB p50 | legacy | — | — |
| Stage 1, 70 concentrated, 5 s | 9.08 ms | 3.07 ms | 245.9 KB p50 | legacy | — | — |
| Stage 2, 50 concentrated, v2, 4 s | — | — | — | 45.5 KB | 70.23 ms | 959/1,000 |
| Stage 2, 70 concentrated, v2, 4 s | — | — | — | 65.8 KB | 79.95 ms | 1,331/1,400 |
| Stage 3, 50 concentrated, v3, 4 s | — | — | — | 2.36 KB | 10.54 ms | 985/1,000 |
| Stage 3, 70 concentrated, v3, 4 s | — | — | — | 3.39 KB | 5.78 ms | 1,353/1,400 |
| Stage 4, 50 concentrated, 4 s | 4.64 ms | 1.43 ms | 124.7 KB p50 | 2.36 KB | 2.73 ms | 993/1,000 |
| Stage 4, 70 concentrated, 4 s | 6.29 ms | 2.75 ms | 245.9 KB p50 | 3.29 KB | 9.63 ms | 1,366/1,400 |
| Final, 50 concentrated, 7–8 s | 2.90 ms | 0.53 ms | 45.2 KB | 0.92 KB | 3.26 ms | 1,724/1,750 |
| Final, 70 concentrated, 7–8 s | **5.63 ms** | **1.21 ms** | **79.9 KB** | **1.75 KB** | **5.33 ms** | **2,402/2,450** |

The final 70-player upload body is approximately 3.2 Mbps at 5 Hz, below the 15 Mbps metadata target. Its plugin response mean is below 5 KB, local latency is below 50 ms, and polling reached 98.0%. Payload generation and encoding **miss** their respective 5 ms and 1 ms p95 targets. The bridge and simulated client run on localhost, so these numbers do not include host uplink saturation. Full v3 recovery responses remain about 60 KB at p99 even though the average is small. Raycast counts above are totals over each run, not per-update counts. No unbounded positional upload queue was observed by design (one in flight, one pending), but other HTTP callers can wait for a slot.

Additional final-stage short runs with 5-second client polling: 100 concentrated NPCs: 12.29 ms generation p95, 3.13 ms encoding p95, 16.25 ms snapshot latency p95, 2,407/2,500 polls; 70 moving NPCs: 3.11 ms, 0.88 ms, 5.47 ms, 1,705/1,750; 70 indoor NPCs: 6.81 ms, 1.81 ms, 6.64 ms, 1,717/1,750; 70 simultaneous-transmission NPCs: 7.28 ms, 1.67 ms, 5.77 ms, 1,704/1,750. These scenario runs used the compact hearing format before the final inactive-radio omission, so they are diagnostic rather than final matched comparisons. The synthetic transmitters model state flags, not 35 independent live PTT requests.

## Remaining limitations and real-client validation

The synthetic harness does not create real Roblox clients, replicate their characters, equip a real AN/PRC-152 tool, exercise live inventory authorization for each player, or run audio through 70 native Mumble instances. Native code compiled, but full radio functionality still needs an integrated multiplayer test. Authorization and inventory cost was inspected in `buildRadiosPayload`; inactive slots now avoid authorization lookups, but the cost of active real-player lookups has not been measured. HTTP compression and persistent-connection gains remain unmeasured. The bridge/plugin protocol is versioned and backward-compatible at the read endpoint, but the new compact Roblox upload requires the updated bridge.

For actual Roblox `Data Ping` validation, deploy the bridge and plugin together, then publish the saved place to a private test environment. Recruit real clients in increasing groups (10, 50, 70, 100), all with Mumble sessions, and repeat the same map positions and transmit schedule. Record Roblox server frame time, Script Performance, HTTP request latency/queue depth, server and client network send/receive rates, the client `Data Ping` display, Mumble snapshot/polling metrics, and host uplink utilization. Repeat with obstruction disabled, HTTP upload disabled, and radio-state processing disabled using **development-only** switches. Verify PTT lock grant/release, competing frequencies, short-range tool authorization, wired links, stereo ear settings, custom speech ranges, obstruction clearing, disconnect/reconnect, and plugin full-state recovery. Compare synchronized time windows against the event baseline; synthetic improvements alone do not establish a reduction in live `Data Ping`.
