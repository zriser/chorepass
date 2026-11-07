import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.js";
import { UnifiClient } from "./unifi.js";

const BASE = "https://udm.test";
const ZONES = [
  { _id: "z-int", name: "Internal", zone_key: "internal" },
  { _id: "z-ext", name: "External", zone_key: "external" },
  { _id: "z-gw", name: "Gateway", zone_key: "gateway" },
];
const GROUP = { _id: "g1", name: "chorepass:caleb_ips", group_type: "address-group", group_members: ["10.0.0.5"] };

function policy(over: Record<string, unknown> = {}) {
  return {
    _id: "p1",
    name: "chorepass:caleb_block",
    enabled: false,
    action: "BLOCK",
    index: 10001,
    source: { zone_id: "z-int", matching_target: "IP", matching_target_type: "OBJECT", ip_group_id: "g1", ips: [], match_opposite_ips: false },
    destination: { zone_id: "z-ext", matching_target: "ANY", matching_target_type: "SPECIFIC" },
    ...over,
  };
}

type Call = { method: string; path: string; headers: Record<string, string>; body: any };

// Minimal in-memory controller: routes by method + path, records every call.
function makeClient(state: { policies: any[]; groups: any[]; created?: any }) {
  const calls: Call[] = [];
  const json = (status: number, body?: unknown) => ({
    ok: status < 400,
    status,
    headers: { get: () => null, getSetCookie: () => ["TOKEN=abc; Path=/"] },
    json: async () => body,
    text: async () => JSON.stringify(body ?? ""),
  });
  const fetchImpl = async (url: string, init: any) => {
    const path = url.slice(BASE.length);
    const method = init.method ?? "GET";
    calls.push({ method, path, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    if (path === "/api/auth/login") return json(200, {});
    if (path.endsWith("/firewall/zone")) return json(200, ZONES);
    if (path.endsWith("/rest/firewallgroup") && method === "GET") return json(200, { data: state.groups });
    if (path.endsWith("/firewall-policies") && method === "GET") return json(200, state.policies);
    if (path.endsWith("/firewall-policies") && method === "POST") {
      state.created = { ...JSON.parse(init.body), _id: "new-id" };
      return json(200, state.created);
    }
    if (/\/firewall-policies\/[^/]+$/.test(path) && method === "PUT") return json(200, JSON.parse(init.body));
    return json(404, { err: `unrouted ${method} ${path}` });
  };
  return { client: new UnifiClient(fetchImpl), calls };
}

const mutating = (calls: Call[]) => calls.filter((c) => c.method !== "GET" && c.path !== "/api/auth/login");

beforeEach(() => {
  config.unifi.host = BASE;
  config.unifi.site = "default";
  config.unifi.apiKey = "";
  config.unifi.user = "u";
  config.unifi.password = "p";
});

test("creates the policy disabled when missing", async () => {
  const { client, calls } = makeClient({ policies: [], groups: [GROUP] });
  const r = await client.syncKidZonePolicy("caleb", "g1");
  assert.deepEqual(r, { policyId: "new-id" });
  const post = calls.find((c) => c.method === "POST" && c.path.includes("firewall-policies"))!;
  assert.match(post.path, /\/v2\/api\/site\/default\/firewall-policies$/);
  assert.equal(post.body.name, "chorepass:caleb_block");
  assert.equal(post.body.enabled, false);
  assert.equal(post.body.action, "BLOCK");
  assert.equal(post.body.ip_version, "IPV4");
  assert.deepEqual(
    { z: post.body.source.zone_id, t: post.body.source.matching_target, tt: post.body.source.matching_target_type, g: post.body.source.ip_group_id },
    { z: "z-int", t: "IP", tt: "OBJECT", g: "g1" },
  );
  assert.deepEqual({ z: post.body.destination.zone_id, t: post.body.destination.matching_target }, { z: "z-ext", t: "ANY" });
});

test("updates the policy when the source group differs, preserving other fields", async () => {
  const stale = policy({ source: { ...policy().source, ip_group_id: "old-group" } });
  const { client, calls } = makeClient({ policies: [stale], groups: [GROUP] });
  await client.syncKidZonePolicy("caleb", "g1");
  const puts = calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 1);
  assert.match(puts[0].path, /firewall-policies\/p1$/);
  assert.equal(puts[0].body.source.ip_group_id, "g1");
  assert.equal(puts[0].body.index, 10001);
  assert.equal(puts[0].body.destination.matching_target_type, "SPECIFIC");
});

test("is a no-op when the policy is already correct", async () => {
  const { client, calls } = makeClient({ policies: [policy()], groups: [GROUP] });
  const r = await client.syncKidZonePolicy("caleb", "g1");
  assert.equal(r.policyId, "p1");
  assert.equal(mutating(calls).length, 0);
});

test("duplicate policy names error out naming the ids and change nothing", async () => {
  const { client, calls } = makeClient({ policies: [policy(), policy({ _id: "p2" })], groups: [GROUP] });
  await assert.rejects(client.syncKidZonePolicy("caleb", "g1"), /p1, p2/);
  const e = await client.enableZonePolicyBlockForSlug("caleb", ["10.0.0.5"]);
  assert.equal(e.ok, false);
  assert.match(e.error!, /p1, p2/);
  const d = await client.disableZonePolicyBlockForSlug("caleb");
  assert.equal(d.ok, false);
  assert.equal(mutating(calls).length, 0);
});

test("enable and disable round-trip the full object", async () => {
  const state = { policies: [policy()], groups: [GROUP] };
  const { client, calls } = makeClient(state);
  assert.deepEqual(await client.enableZonePolicyBlockForSlug("caleb", ["10.0.0.5"]), { ok: true });
  const put = calls.find((c) => c.method === "PUT")!;
  assert.deepEqual(put.body, policy({ enabled: true }));

  const on = makeClient({ policies: [policy({ enabled: true })], groups: [GROUP] });
  assert.deepEqual(await on.client.disableZonePolicyBlockForSlug("caleb"), { ok: true });
  assert.deepEqual(on.calls.find((c) => c.method === "PUT")!.body, policy({ enabled: false }));
});

test("enable creates a missing policy and then enables it", async () => {
  const state: any = { policies: [], groups: [GROUP] };
  const { client, calls } = makeClient(state);
  // After POST the controller would list the new policy; emulate that.
  const orig = state.policies;
  const r1 = await client.syncKidZonePolicy("caleb", "g1");
  orig.push({ ...state.created });
  assert.equal(r1.policyId, "new-id");
  assert.deepEqual(await client.setZonePolicyEnabledForSlug("caleb", true), { ok: true });
  assert.equal(calls.filter((c) => c.method === "PUT").at(-1)!.body.enabled, true);
});

test("enable with no IPs fails without touching the controller", async () => {
  const { client, calls } = makeClient({ policies: [], groups: [] });
  assert.equal((await client.enableZonePolicyBlockForSlug("caleb", [])).ok, false);
  assert.equal(calls.length, 0);
});

test("API key: X-API-KEY on every request, login skipped, no cookie", async () => {
  config.unifi.apiKey = "test-key";
  config.unifi.user = "";
  config.unifi.password = "";
  const { client, calls } = makeClient({ policies: [policy()], groups: [GROUP] });
  assert.deepEqual(await client.enableZonePolicyBlockForSlug("caleb", ["10.0.0.5"]), { ok: true });
  assert.ok(calls.length > 0);
  assert.ok(!calls.some((c) => c.path === "/api/auth/login"));
  for (const c of calls) {
    assert.equal(c.headers["x-api-key"], "test-key");
    assert.equal(c.headers.cookie, undefined);
  }
});

test("without an API key, falls back to login + TOKEN cookie", async () => {
  const { client, calls } = makeClient({ policies: [policy()], groups: [GROUP] });
  await client.setZonePolicyEnabledForSlug("caleb", true);
  assert.equal(calls[0].path, "/api/auth/login");
  assert.equal(calls[1].headers.cookie, "TOKEN=abc");
  assert.equal(calls[1].headers["x-api-key"], undefined);
});
