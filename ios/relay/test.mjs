// node --test ios/relay/test.mjs: the relay against a stand-in for Apple's server.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http2";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { relay, signedFor } from "./server.mjs";

const ORIGIN = "https://relay.test";
const b64 = (x) => Buffer.from(x).toString("base64url");
const apnsKeys = generateKeyPairSync("ec", { namedCurve: "P-256" }), host = generateKeyPairSync("ec", { namedCurve: "P-256" });
const { x, y } = host.publicKey.export({ format: "jwk" });
const k = b64(Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]));
function vapid(aud = ORIGIN, exp = Date.now() / 1000 + 3600) {
  const text = b64('{"typ":"JWT","alg":"ES256"}') + "." + b64(JSON.stringify({ aud, exp: Math.floor(exp) }));
  return `vapid t=${text}.${b64(sign("sha256", Buffer.from(text), { key: host.privateKey, dsaEncoding: "ieee-p1363" }))}, k=${k}`;
}

const got = [];
let next = [200, ""];
const apple = createServer();
apple.on("stream", (s, h) => {
  let text = "";
  s.on("data", (d) => { text += d; });
  s.on("end", () => { got.push({ h, body: JSON.parse(text) }); s.respond({ ":status": next[0] }); s.end(next[1]); });
});
await new Promise((r) => apple.listen(0, "127.0.0.1", r));
const at = "http://127.0.0.1:" + apple.address().port;
const env = { APNS_KEY: apnsKeys.privateKey.export({ type: "pkcs8", format: "pem" }).replace(/\n/g, "\\n"), APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456", ORIGIN };
const server = relay(env, { production: at, development: at });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = "http://127.0.0.1:" + server.address().port;
after(() => { server.close(); server.closeAllConnections(); apple.close(); setTimeout(() => process.exit(process.exitCode || 0), 50).unref(); });
const device = "ab".repeat(32), body = Buffer.alloc(200, 7);
const post = (o = {}) => fetch(url + (o.path || `/apns/production/${o.device || device}`), { method: "POST", body: o.body || body, headers: { Authorization: o.auth ?? vapid(), Topic: "Y2hhdA" } }).then((r) => r.status);

test("a push reaches Apple, unread", async () => {
  assert.equal(await post(), 201);
  const { h, body: sent } = got.at(-1);
  assert.equal(h[":path"], "/3/device/" + device);
  assert.equal(h["apns-topic"], "build.lizard.bot");
  assert.equal(h["apns-collapse-id"], "Y2hhdA");
  assert.equal(sent.aps["mutable-content"], 1);
  assert.deepEqual(Buffer.from(sent.wp, "base64"), body);
  const [a, b, c] = h.authorization.slice(7).split(".");
  assert.ok(verify("sha256", Buffer.from(a + "." + b), { key: apnsKeys.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(c, "base64url")));
});
test("only signed pushes for this server", async () => {
  const before = got.length;
  assert.equal(await post({ auth: "" }), 403);
  assert.equal(await post({ auth: vapid("https://other.test") }), 403);
  assert.equal(await post({ auth: vapid(ORIGIN, 1000) }), 403);
  assert.equal(await post({ auth: vapid().replace(/t=[^,]+/, (t) => t.slice(0, -6) + "AAAAAA") }), 403);
  assert.equal(await post({ path: "/apns/production/xyz" }), 404);
  assert.equal(await post({ body: Buffer.alloc(5000) }), 413);
  assert.equal(got.length, before);
  assert.ok(signedFor(ORIGIN, vapid()));
});
test("a phone that is gone, and our own trouble", async () => {
  next = [410, '{"reason":"Unregistered"}']; assert.equal(await post(), 410);
  next = [400, '{"reason":"BadDeviceToken"}']; assert.equal(await post(), 410);
  next = [403, '{"reason":"InvalidProviderToken"}']; assert.equal(await post(), 502);
  next = [200, ""];
});
test("60 a minute for a phone", async () => {
  const codes = [];
  for (let i = 0; i < 125; i++) codes.push(await post({ device: "cd".repeat(32) }));
  assert.ok(codes.includes(429));
  assert.ok(codes.filter((c) => c === 201).length >= 60);
});
