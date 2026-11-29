import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { PlayerStateStore } from "./playerStateStore.js";
import { TxLockStore } from "./txLockStore.js";

const app = Fastify({ logger: process.env.TRS_BENCHMARK_QUIET === "1" ? false : true });
const playerStates = new PlayerStateStore();
const txLocks = new TxLockStore();
await app.register(websocket);

// Opt-in process metrics for a development bridge. Never expose this endpoint by default.
if (process.env.TRS_BENCHMARK_ENABLED === "1") {
  const byRoute = new Map<string, { count: number; requestBytes: number; responseBytes: number; latencyMs: number[] }>();
  let metricsStartedAt = Date.now();
  app.addHook("onRequest", async (request) => {
    (request as typeof request & { benchmarkStart?: bigint }).benchmarkStart = process.hrtime.bigint();
  });
  app.addHook("onSend", async (request, _reply, payload) => {
    const key = request.routeOptions.url ?? request.url.split("?")[0];
    if (key.startsWith("/v1/dev/metrics")) return payload;
    const item = byRoute.get(key) ?? { count: 0, requestBytes: 0, responseBytes: 0, latencyMs: [] };
    item.count++;
    item.requestBytes += Number(request.headers["content-length"] ?? 0) || 0;
    item.responseBytes += typeof payload === "string" ? Buffer.byteLength(payload) : Buffer.isBuffer(payload) ? payload.length : 0;
    const start = (request as typeof request & { benchmarkStart?: bigint }).benchmarkStart;
    if (start) {
      item.latencyMs.push(Number(process.hrtime.bigint() - start) / 1e6);
      if (item.latencyMs.length > 10000) item.latencyMs.shift();
    }
    byRoute.set(key, item);
    return payload;
  });
  app.get("/v1/dev/metrics", async (request, reply) => {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip))
      return reply.code(403).send({ error: "local_only" });
    const elapsedSeconds = Math.max(.001, (Date.now() - metricsStartedAt) / 1000);
    return { nowMs: Date.now(), elapsedSeconds, memory: process.memoryUsage(), routes: Object.fromEntries(
      [...byRoute].map(([path, item]) => [path, {
        requests: item.count, requestBytes: item.requestBytes, responseBytes: item.responseBytes,
        inboundBytesPerSec: item.requestBytes / elapsedSeconds,
        outboundBytesPerSec: item.responseBytes / elapsedSeconds,
        latencyMs: item.latencyMs.length ? {
          mean: item.latencyMs.reduce((a, b) => a + b, 0) / item.latencyMs.length,
          max: Math.max(...item.latencyMs)
        } : { mean: 0, max: 0 }
      }])
    ) };
  });
  app.post("/v1/dev/metrics/reset", async (request, reply) => {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip))
      return reply.code(403).send({ error: "local_only" });
    byRoute.clear();
    metricsStartedAt = Date.now();
    return { ok: true };
  });
}

type RadioEar = "left" | "right" | "both";
type Vec3 = { x: number; y: number; z: number };
type PlayerRadioState = {
  id: number | string;
  radioId?: string;
  channel: string;
  listening: boolean;
  transmitting: boolean;
  ear: RadioEar;
  stereoEnabled?: boolean;
  volume: number;
  minDistance: number;
  maxDistance: number;
};
type SpeechHearingOverride = {
  remoteRobloxUserId: number;
  obstruction: number;
  volumeMultiplier: number;
  maxDistanceMultiplier: number;
  muffled: boolean;
};
type StoredPlayerWithRadios = {
  placeId?: number;
  jobId?: string;
  updatedAtMs?: number;
  robloxUserId: number;
  username?: string;
  displayName?: string;
  position: Vec3;
  lookVector: Vec3;
  speechMode?: string;
  speechVolume: number;
  speechMinDistance: number;
  speechMaxDistance: number;
  hearing: SpeechHearingOverride[];
  hearingPacked?: Array<[number, number, number, number, number]>;
  frequency: string;
  isPtt: boolean;
  team?: string;
  squad?: string;
  radioId?: string;
  radios?: PlayerRadioState[];
};

function numberOrZero(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
function finiteNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, finiteNumber(value, fallback)));
}
function normalizeEar(value: unknown): RadioEar {
  const ear = String(value ?? "both").toLowerCase();
  return ear === "left" || ear === "right" || ear === "both" ? ear : "both";
}
function normalizeVec3(value: unknown, fallback: Vec3): Vec3 {
  if (!value || typeof value !== "object") return fallback;
  const raw = value as Partial<Vec3>;
  return {
    x: finiteNumber(raw.x, fallback.x),
    y: finiteNumber(raw.y, fallback.y),
    z: finiteNumber(raw.z, fallback.z)
  };
}
function normalizeRadio(raw: Partial<PlayerRadioState> | undefined): PlayerRadioState {
  const minDistance = clampNumber(raw?.minDistance, 0, 0, 100000);
  const maxDistance = clampNumber(raw?.maxDistance, 3000, minDistance + 1, 100000);
  return {
    id: raw?.id ?? raw?.radioId ?? "primary",
    radioId: raw?.radioId,
    channel: String(raw?.channel ?? ""),
    listening: raw?.listening === true,
    transmitting: raw?.transmitting === true,
    ear: normalizeEar(raw?.ear),
    stereoEnabled: raw?.stereoEnabled === true,
    volume: clampNumber(raw?.volume, 1.0, 0, 2),
    minDistance,
    maxDistance
  };
}
function normalizeHearingOverride(raw: Partial<SpeechHearingOverride>): SpeechHearingOverride | null {
  const remoteRobloxUserId = Math.trunc(finiteNumber(raw.remoteRobloxUserId, 0));
  if (remoteRobloxUserId <= 0) return null;
  return {
    remoteRobloxUserId,
    obstruction: clampNumber(raw.obstruction, 0, 0, 1),
    volumeMultiplier: clampNumber(raw.volumeMultiplier, 1, 0, 1),
    maxDistanceMultiplier: clampNumber(raw.maxDistanceMultiplier, 1, 0, 1),
    muffled: raw.muffled === true
  };
}
function defaultRadiosForPlayer(player: StoredPlayerWithRadios): PlayerRadioState[] {
  return [{
    id: player.radioId ?? "primary",
    radioId: player.radioId,
    channel: player.frequency,
    listening: true,
    transmitting: player.isPtt,
    ear: "both",
    stereoEnabled: false,
    volume: 1.0,
    minDistance: 0,
    maxDistance: 3000
  }];
}
function normalizePlayer(
  player: Partial<StoredPlayerWithRadios>, placeId: number, jobId: string, updatedAtMs: number
): StoredPlayerWithRadios {
  const speechMinDistance = clampNumber(player.speechMinDistance, 8, 0, 10000);
  const speechMaxDistance = clampNumber(player.speechMaxDistance, 90, speechMinDistance + 1, 10000);
  const radios = Array.isArray(player.radios)
    ? player.radios.map((radio) => normalizeRadio(radio)).filter((radio) => radio.channel !== "")
    : undefined;
  const hearingSource = Array.isArray(player.hearingPacked)
    ? player.hearingPacked.map((item) => ({ remoteRobloxUserId: item[0], obstruction: item[1],
      volumeMultiplier: item[2], maxDistanceMultiplier: item[3], muffled: item[4] === 1 }))
    : player.hearing;
  const hearing = Array.isArray(hearingSource)
    ? hearingSource.map((entry) => normalizeHearingOverride(entry))
      .filter((entry): entry is SpeechHearingOverride => entry !== null)
    : [];
  return {
    placeId, jobId, updatedAtMs,
    robloxUserId: Math.trunc(finiteNumber(player.robloxUserId, 0)),
    username: player.username,
    displayName: player.displayName,
    position: normalizeVec3(player.position, { x: 0, y: 0, z: 0 }),
    lookVector: normalizeVec3(player.lookVector, { x: 0, y: 0, z: -1 }),
    speechMode: String(player.speechMode ?? "normal"),
    speechVolume: clampNumber(player.speechVolume, 1.0, 0, 2),
    speechMinDistance,
    speechMaxDistance,
    hearing,
    frequency: String(player.frequency ?? ""),
    isPtt: player.isPtt === true,
    team: player.team,
    squad: player.squad,
    radioId: player.radioId,
    radios
  };
}

app.get("/health", async () => ({ ok: true, nowMs: Date.now() }));

app.post<{
  Body: { placeId: number; jobId: string; players: Array<Partial<StoredPlayerWithRadios>> };
}>("/v1/roblox/state", async (request) => {
  const nowMs = Date.now();
  const placeId = finiteNumber(request.body.placeId, 0);
  const jobId = String(request.body.jobId ?? "");
  for (const player of request.body.players ?? []) {
    const normalized = normalizePlayer(player, placeId, jobId, nowMs);
    if (normalized.robloxUserId > 0) playerStates.upsert(normalized as any);
  }
  return { ok: true, accepted: request.body.players?.length ?? 0, nowMs };
});

// NEW: lightweight discovery over live, in-memory player states.
// The caller's username is a convenience selector, not authentication.
app.get<{
  Querystring: { username?: string };
}>("/v1/sessions", async (request, reply) => {
  const username = (request.query.username ?? "").trim();
  if (!username || username.length > 50) {
    return reply.code(400).send({ error: "username_required", sessions: [] });
  }
  return { sessions: playerStates.listSessionsForUsername(username) };
});

app.post<{
  Body: { placeId: number; jobId: string; frequency: string; robloxUserId: number };
}>("/v1/tx/start", async (request) =>
  txLocks.requestTx({ ...request.body, ttlMs: 3000 })
);
app.post<{
  Body: { placeId: number; jobId: string; frequency: string; robloxUserId: number; token: string };
}>("/v1/tx/heartbeat", async (request) => ({
  ok: txLocks.heartbeat({ ...request.body, ttlMs: 3000 })
}));
app.post<{
  Body: { heartbeats: Array<{ placeId: number; jobId: string; frequency: string; robloxUserId: number; token: string }> };
}>("/v1/tx/heartbeats", async (request) => ({
  results: (request.body.heartbeats ?? []).slice(0, 150).map((item) => ({
    robloxUserId: item.robloxUserId, token: item.token,
    ok: txLocks.heartbeat({ ...item, ttlMs: 3000 })
  }))
}));
app.post<{
  Body: { placeId: number; jobId: string; frequency: string; robloxUserId: number; token: string };
}>("/v1/tx/stop", async (request) => ({ ok: txLocks.release(request.body) }));

app.get<{
  Querystring: {
    placeId: string; jobId: string;
    localRobloxUserId?: string; localRobloxUsername?: string;
  };
}>("/v1/plugin/snapshot", async (request) => {
  const placeId = Number(request.query.placeId);
  const jobId = request.query.jobId;
  return {
    nowMs: Date.now(),
    localRobloxUserId: numberOrZero(request.query.localRobloxUserId),
    localRobloxUsername: request.query.localRobloxUsername ?? "",
    players: playerStates.listForServer(placeId, jobId),
    txLocks: txLocks.listForServer(placeId, jobId)
  };
});

// V2 is a complete but personalized view. Omitted remote users must be muted by V2 clients.
const personalizedCache = new Map<string, { revision: number; body: string }>();
function channelKey(value: string): string { return value.replace(/\s+/g, "").toUpperCase(); }
function relevantToListener(local: StoredPlayerWithRadios, remote: StoredPlayerWithRadios): boolean {
  const dx = local.position.x - remote.position.x;
  const dy = local.position.y - remote.position.y;
  const dz = local.position.z - remote.position.z;
  const distanceSq = dx * dx + dy * dy + dz * dz;
  if (distanceSq <= remote.speechMaxDistance * remote.speechMaxDistance) return true;
  const listening = (local.radios ?? defaultRadiosForPlayer(local)).filter(r => r.listening);
  return (remote.radios ?? defaultRadiosForPlayer(remote)).some(r =>
    r.transmitting && distanceSq <= r.maxDistance * r.maxDistance &&
    listening.some(l => channelKey(l.channel) === channelKey(r.channel))
  );
}
app.get<{
  Querystring: { placeId: string; jobId: string; localRobloxUsername?: string; localRobloxUserId?: string };
}>("/v2/plugin/snapshot", async (request, reply) => {
  const placeId = Number(request.query.placeId);
  const jobId = request.query.jobId;
  const username = (request.query.localRobloxUsername ?? "").toLowerCase();
  const userId = numberOrZero(request.query.localRobloxUserId);
  if (!Number.isFinite(placeId) || !jobId || (!username && !userId))
    return reply.code(400).send({ error: "local_identity_required" });
  const cacheKey = JSON.stringify([placeId, jobId, userId || username]);
  const revision = playerStates.getRevision();
  const cached = personalizedCache.get(cacheKey);
  if (cached?.revision === revision) return reply.type("application/json").send(cached.body);
  const players = playerStates.listForServer(placeId, jobId) as StoredPlayerWithRadios[];
  const local = players.find(p => userId ? p.robloxUserId === userId : p.username?.toLowerCase() === username);
  const included = local ? players.filter(p => p === local || relevantToListener(local, p)) : [];
  const ids = new Set(included.map(p => p.robloxUserId));
  const body = JSON.stringify({ protocolVersion: 2, complete: true, localRobloxUserId: local?.robloxUserId ?? 0,
    players: included.map(p => {
      const { updatedAtMs: _updatedAtMs, ...rest } = p;
      return { ...rest, hearing: p === local ? p.hearing.filter(h => ids.has(h.remoteRobloxUserId)) : [] };
    }), txLocks: txLocks.listForServer(placeId, jobId) });
  personalizedCache.set(cacheKey, { revision, body });
  if (personalizedCache.size > 256) personalizedCache.delete(personalizedCache.keys().next().value!);
  return reply.type("application/json").send(body);
});

type DeltaEntry = { staticValue: Record<string, unknown>; dynamicValue: Record<string, unknown>; staticJson: string; dynamicJson: string };
type DeltaView = { seq: number; revision: number; entries: Map<number, DeltaEntry>; hearingJson: string; fullBody: string; deltaBody: string; previousSeq: number };
const deltaViews = new Map<string, DeltaView>();
function makeDeltaEntry(player: StoredPlayerWithRadios): DeltaEntry {
  const { position, lookVector, hearing: _hearing, isPtt, radioId, updatedAtMs: _updatedAtMs,
    radios, ...staticFields } = player;
  const radioStates = radios ?? defaultRadiosForPlayer(player);
  const staticValue: Record<string, unknown> = { ...staticFields,
    radios: radioStates.map(({ transmitting: _tx, ...radio }) => radio) };
  const dynamicValue: Record<string, unknown> = { robloxUserId: player.robloxUserId, position, lookVector,
    isPtt, radioId: radioId ?? "", txSlotIds: radioStates.filter(r => r.transmitting).map(r => r.id) };
  return { staticValue, dynamicValue, staticJson: JSON.stringify(staticValue), dynamicJson: JSON.stringify(dynamicValue) };
}
app.get<{
  Querystring: { placeId: string; jobId: string; localRobloxUsername?: string; localRobloxUserId?: string; since?: string };
}>("/v3/plugin/snapshot", async (request, reply) => {
  const placeId = Number(request.query.placeId);
  const jobId = request.query.jobId;
  const username = (request.query.localRobloxUsername ?? "").toLowerCase();
  const userId = numberOrZero(request.query.localRobloxUserId);
  if (!Number.isFinite(placeId) || !jobId || (!username && !userId))
    return reply.code(400).send({ error: "local_identity_required" });
  const cacheKey = JSON.stringify([placeId, jobId, userId || username]);
  const since = Number(request.query.since ?? -1);
  const revision = playerStates.getRevision();
  let view = deltaViews.get(cacheKey);
  if (!view || view.revision !== revision) {
    const players = playerStates.listForServer(placeId, jobId) as StoredPlayerWithRadios[];
    const local = players.find(p => userId ? p.robloxUserId === userId : p.username?.toLowerCase() === username);
    const included = local ? players.filter(p => p === local || relevantToListener(local, p)) : [];
    const ids = new Set(included.map(p => p.robloxUserId));
    const entries = new Map(included.map(p => [p.robloxUserId, makeDeltaEntry(p)]));
    const hearing = local ? local.hearing.filter(h => ids.has(h.remoteRobloxUserId)) : [];
    const hearingJson = JSON.stringify(hearing);
    const seq = (view?.seq ?? 0) + 1;
    const fullBody = JSON.stringify({ protocolVersion: 3, complete: true, full: true, sequence: seq,
      localRobloxUserId: local?.robloxUserId ?? 0, staticPlayers: [...entries.values()].map(e => e.staticValue),
      dynamicPlayers: [...entries.values()].map(e => e.dynamicValue), hearing, removed: [], txLocks: txLocks.listForServer(placeId, jobId) });
    const staticPlayers: Record<string, unknown>[] = [];
    const dynamicPlayers: Record<string, unknown>[] = [];
    const removed: number[] = [];
    for (const [id, entry] of entries) {
      const old = view?.entries.get(id);
      const staticChanged = !old || old.staticJson !== entry.staticJson;
      if (staticChanged) staticPlayers.push(entry.staticValue);
      if (staticChanged || !old || old.dynamicJson !== entry.dynamicJson) dynamicPlayers.push(entry.dynamicValue);
    }
    if (view) for (const id of view.entries.keys()) if (!entries.has(id)) removed.push(id);
    const deltaBody = JSON.stringify({ protocolVersion: 3, complete: true, full: false, sequence: seq,
      baseSequence: view?.seq ?? 0, localRobloxUserId: local?.robloxUserId ?? 0,
      staticPlayers, dynamicPlayers, removed,
      ...(view?.hearingJson !== hearingJson ? { hearing } : {}), txLocks: txLocks.listForServer(placeId, jobId) });
    view = { seq, revision, entries, hearingJson, fullBody, deltaBody, previousSeq: view?.seq ?? 0 };
    deltaViews.set(cacheKey, view);
    if (deltaViews.size > 256) deltaViews.delete(deltaViews.keys().next().value!);
  }
  if (since === view.seq) return reply.type("application/json").send(JSON.stringify({
    protocolVersion: 3, complete: true, full: false, sequence: view.seq, baseSequence: view.seq,
    staticPlayers: [], dynamicPlayers: [], removed: [] }));
  return reply.type("application/json").send(since === view.previousSeq ? view.deltaBody : view.fullBody);
});

app.get<{
  Querystring: { placeId: string; jobId: string };
}>("/v1/plugin/stereo", async (request) => {
  const placeId = Number(request.query.placeId);
  const jobId = request.query.jobId;
  const players = playerStates.listForServer(placeId, jobId) as StoredPlayerWithRadios[];
  return {
    nowMs: Date.now(), placeId, jobId,
    players: players.map((player) => {
      const radios = player.radios ?? defaultRadiosForPlayer(player);
      return {
        robloxUserId: player.robloxUserId,
        username: player.username,
        displayName: player.displayName,
        team: player.team,
        squad: player.squad,
        speechMode: player.speechMode,
        speechVolume: player.speechVolume,
        speechMinDistance: player.speechMinDistance,
        speechMaxDistance: player.speechMaxDistance,
        hearing: player.hearing,
        radios: radios.map((radio) => ({
          id: radio.id,
          radioId: radio.radioId,
          channel: radio.channel,
          listening: radio.listening,
          transmitting: radio.transmitting,
          ear: radio.ear,
          stereoEnabled: radio.ear === "left" || radio.ear === "right",
          volume: radio.volume,
          minDistance: radio.minDistance,
          maxDistance: radio.maxDistance
        }))
      };
    })
  };
});

setInterval(() => {
  playerStates.pruneOlderThan(5000);
  txLocks.pruneExpired();
}, 1000).unref();

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
