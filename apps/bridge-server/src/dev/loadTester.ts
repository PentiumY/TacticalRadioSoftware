import { writeFileSync, readFileSync } from "node:fs";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";

type Sample = { ms: number; bytes: number; wireBytes: number | null; players: number; ok: boolean };
type Result = { kind: string; config: Record<string, unknown>; snapshots: number; discoveries: number; errors: number; bytesReceived: number; wireBytesReceived: number | null; bandwidthBytesPerSec: number; snapshotLatencyMs: Record<string, number>; discoveryLatencyMs: Record<string, number>; snapshotBytes: Record<string, number>; playersSeen: number; rssPeakBytes: number; heapPeakBytes: number; eventLoopDelayMs: Record<string, number> };

function options(): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i++) {
    const key = process.argv[i];
    if (!key.startsWith("--")) throw new Error(`Unexpected argument: ${key}`);
    result.set(key.slice(2), process.argv[++i] ?? "");
  }
  return result;
}
function numberArg(args: Map<string, string>, key: string, fallback: number, min: number, max: number): number {
  const value = Number(args.get(key) ?? fallback);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`--${key} must be ${min}..${max}`);
  return value;
}
function stats(values: number[]): Record<string, number> {
  if (!values.length) return { min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  return { min: sorted[0], p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1)!, mean: values.reduce((a,b) => a+b, 0) / values.length };
}
const args = options();
const url = new URL(args.get("url") ?? "http://127.0.0.1:3000");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname) && !args.has("allow-remote")) {
  throw new Error("Remote benchmark targets require --allow-remote true. Use a development bridge.");
}
const clients = numberArg(args, "clients", 50, 1, 150);
const seconds = numberArg(args, "seconds", 30, 1, 3600);
const pollMs = numberArg(args, "poll-ms", 200, 50, 10000);
const discoveryMs = numberArg(args, "discovery-ms", 2000, 100, 60000);
const username = args.get("username") ?? "BenchmarkUser";
const protocol = args.get("protocol") ?? "v3";
if (!["v1", "v2", "v3"].includes(protocol)) throw new Error("--protocol must be v1, v2 or v3");
let placeId = args.get("place-id") ?? "";
let jobId = args.get("job-id") ?? "";
if ((placeId && !jobId) || (!placeId && jobId)) throw new Error("Pass both --place-id and --job-id, or neither for session discovery");
const snapshotSamples: Sample[] = [];
const discoverySamples: Sample[] = [];
let bytesReceived = 0, wireBytesReceived = 0, wireBytesKnown = true, rssPeakBytes = 0, heapPeakBytes = 0;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const started = performance.now();
const deadline = started + seconds * 1000;
const memoryTimer = setInterval(() => { const m = process.memoryUsage(); rssPeakBytes = Math.max(rssPeakBytes, m.rss); heapPeakBytes = Math.max(heapPeakBytes, m.heapUsed); }, 100);

async function request(path: string, samples: Sample[]): Promise<unknown> {
  const begin = performance.now();
  try {
    const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) });
    const body = await response.text();
    const bytes = Buffer.byteLength(body);
    const contentLength = response.headers.get("content-length");
    const wireBytes = contentLength === null ? null : Number(contentLength);
    bytesReceived += bytes;
    if (wireBytes === null || !Number.isFinite(wireBytes)) wireBytesKnown = false;
    else wireBytesReceived += wireBytes;
    const parsed: unknown = JSON.parse(body); // Include parsing, as a Mumble client does.
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const players = parsed && typeof parsed === "object" && "players" in parsed && Array.isArray(parsed.players) ? parsed.players.length :
      parsed && typeof parsed === "object" && "staticPlayers" in parsed && Array.isArray(parsed.staticPlayers) ? parsed.staticPlayers.length : 0;
    samples.push({ ms: performance.now() - begin, bytes, wireBytes, players, ok: true });
    return parsed;
  } catch {
    samples.push({ ms: performance.now() - begin, bytes: 0, wireBytes: null, players: 0, ok: false });
    return null;
  }
}
async function client(index: number): Promise<void> {
  let nextDiscovery = 0;
  let sequence = 0;
  const known = new Map<number, Record<string, unknown>>();
  // Stable stagger avoids an artificial all-at-once burst and is repeatable.
  await new Promise(resolve => setTimeout(resolve, index * pollMs / clients));
  while (performance.now() < deadline) {
    const cycle = performance.now();
    if (cycle >= nextDiscovery) {
      nextDiscovery = cycle + discoveryMs;
      const found = await request(`/v1/sessions?username=${encodeURIComponent(username)}`, discoverySamples) as { sessions?: Array<{ placeId: number; jobId: string }> } | null;
      if (!args.has("place-id")) {
        const sessions = found?.sessions;
        placeId = sessions?.length === 1 ? String(sessions[0].placeId) : "";
        jobId = sessions?.length === 1 ? sessions[0].jobId : "";
      }
    }
    if (placeId && jobId) {
      const suffix = protocol === "v3" ? `&since=${sequence}` : "";
      const result = await request(`/${protocol}/plugin/snapshot?placeId=${encodeURIComponent(placeId)}&jobId=${encodeURIComponent(jobId)}&localRobloxUsername=${encodeURIComponent(username)}${suffix}`, snapshotSamples) as {
        full?: boolean; sequence?: number; baseSequence?: number; staticPlayers?: Array<Record<string, unknown>>;
        dynamicPlayers?: Array<Record<string, unknown>>; removed?: number[]; hearing?: unknown[];
      } | null;
      if (protocol === "v3" && result) {
        if (!result.full && result.baseSequence !== sequence) { sequence = 0; known.clear(); }
        else {
          if (result.full) known.clear();
          for (const player of result.staticPlayers ?? []) known.set(Number(player.robloxUserId), player);
          for (const player of result.dynamicPlayers ?? []) {
            const id = Number(player.robloxUserId);
            known.set(id, { ...known.get(id), ...player });
          }
          for (const id of result.removed ?? []) known.delete(id);
          if (result.hearing) {
            const local = [...known.values()].find(p => p.username === username);
            if (local) local.hearing = result.hearing;
          }
          sequence = result.sequence ?? 0;
        }
      }
    }
    const wait = Math.max(0, cycle + pollMs - performance.now());
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
  }
}
await Promise.all(Array.from({ length: clients }, (_, index) => client(index)));
clearInterval(memoryTimer);
loopDelay.disable();
const elapsed = (performance.now() - started) / 1000;
const result: Result = {
  kind: "trs-mumble-client-synthetic-v1",
  config: { url: url.origin, clients, seconds, pollMs, discoveryMs, username, placeId, jobId, protocol },
  snapshots: snapshotSamples.filter(s => s.ok).length,
  discoveries: discoverySamples.filter(s => s.ok).length,
  errors: [...snapshotSamples, ...discoverySamples].filter(s => !s.ok).length,
  bytesReceived, wireBytesReceived: wireBytesKnown ? wireBytesReceived : null, bandwidthBytesPerSec: bytesReceived / elapsed,
  snapshotLatencyMs: stats(snapshotSamples.map(s => s.ms)),
  discoveryLatencyMs: stats(discoverySamples.map(s => s.ms)),
  snapshotBytes: stats(snapshotSamples.filter(s => s.ok).map(s => s.bytes)),
  playersSeen: Math.max(0, ...snapshotSamples.map(s => s.players)),
  rssPeakBytes, heapPeakBytes,
  eventLoopDelayMs: { mean: loopDelay.mean / 1e6 || 0, max: loopDelay.max / 1e6 || 0, p95: loopDelay.percentile(95) / 1e6 || 0 }
};
if (args.has("compare")) {
  const before = JSON.parse(readFileSync(args.get("compare")!, "utf8")) as Result;
  console.log(JSON.stringify({ comparison: { before: args.get("compare"), snapshotP95DeltaMs: result.snapshotLatencyMs.p95 - before.snapshotLatencyMs.p95, bandwidthDeltaBytesPerSec: result.bandwidthBytesPerSec - before.bandwidthBytesPerSec, errorDelta: result.errors - before.errors } }));
}
if (args.has("output")) writeFileSync(args.get("output")!, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
