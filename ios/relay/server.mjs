// The way from a sandbox to an iPhone: the host's Web Push in, Apple's notification out.
//
// Apple takes notifications for an app only from its developer's key, and that key must not sit in
// every user's sandbox. So the host posts its usual Web Push (host/src/push.rs) to
//   POST /apns/<development|production>/<device token>
// and this server puts the body, encrypted for the phone, into a notification as `wp`. It cannot
// read it, keeps nothing and logs no address; the app's extension decrypts it (ios/NotificationService).
//
//   APNS_KEY      the .p8 file's text (Apple Developer → Keys, with Apple Push Notifications)
//   APNS_KEY_ID   its 10 characters
//   APNS_TEAM_ID  the team's 10 characters
//   APNS_TOPIC    the app's bundle id (default build.lizard.bot)
//   ORIGIN        this server's address, https://…: a push must be signed for it
import { createServer } from "node:http";
import { connect } from "node:http2";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { pathToFileURL } from "node:url";

const b64 = (x) => Buffer.from(x).toString("base64url");
const MAX = 2800; // base64 and the rest must fit Apple's 4096 bytes

/// RFC 8292: "vapid t=<JWT>, k=<key>", signed by the sender for this server and not expired.
export function signedFor(origin, header, now = Date.now()) {
  const [, token, key] = /^vapid t=([\w.-]+), ?k=([\w-]+)$/.exec(header || "") || [];
  const parts = token?.split(".") || [];
  const point = Buffer.from(key || "", "base64url");
  if (parts.length !== 3 || point.length !== 65 || point[0] !== 4) return false;
  try {
    const jwk = { kty: "EC", crv: "P-256", x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) };
    const claims = JSON.parse(Buffer.from(parts[1], "base64url"));
    return claims.aud === origin && claims.exp > now / 1000 && claims.exp < now / 1000 + 25 * 3600 &&
      verify("sha256", Buffer.from(parts[0] + "." + parts[1]), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url"));
  } catch { return false; }
}

export function relay(env, hosts = { production: "https://api.push.apple.com", development: "https://api.sandbox.push.apple.com" }) {
  const ready = env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.ORIGIN;
  const secret = ready && createPrivateKey(env.APNS_KEY.replace(/\\n/g, "\n"));
  // Apple wants a token between 20 and 60 minutes old at most, not a new one each time.
  let token = "", made = 0;
  function bearer() {
    if (Date.now() - made > 40 * 60000) {
      const text = b64(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID })) + "." + b64(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) }));
      token = text + "." + b64(sign("sha256", Buffer.from(text), { key: secret, dsaEncoding: "ieee-p1363" }));
      made = Date.now();
    }
    return token;
  }
  const lines = {};
  function line(name) {
    if (!lines[name] || lines[name].closed || lines[name].destroyed) {
      const made = lines[name] = connect(hosts[name]);
      const drop = () => { if (lines[name] === made) delete lines[name]; };
      made.on("error", drop); made.on("close", drop); made.on("goaway", drop);
      made.setTimeout(10 * 60000, () => made.close());
    }
    return lines[name];
  }
  const send = (name, device, body, topic) => new Promise((resolve, reject) => {
    const req = line(name).request({ ":method": "POST", ":path": "/3/device/" + device, authorization: "bearer " + bearer(),
      "apns-topic": env.APNS_TOPIC || "build.lizard.bot", "apns-push-type": "alert", "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + 86400), ...(topic ? { "apns-collapse-id": topic } : {}) });
    let status = 0, text = "";
    req.setTimeout(15000, () => req.close());
    req.on("response", (h) => { status = h[":status"]; });
    req.on("data", (d) => { text += d; });
    req.on("error", reject);
    req.on("close", () => (status ? resolve({ status, reason: /"reason":"(\w+)"/.exec(text)?.[1] || "" }) : reject(new Error("no answer"))));
    req.end(JSON.stringify({ aps: { alert: { title: "Lizard Crew", body: "A chat needs you." }, sound: "default", "mutable-content": 1 }, wp: body.toString("base64") }));
  });
  // One phone: 60 pushes a minute.
  let counts = new Map(), minute = 0;
  function tooMany(device) {
    const now = Math.floor(Date.now() / 60000);
    if (now !== minute) { minute = now; counts = new Map(); }
    counts.set(device, (counts.get(device) || 0) + 1);
    return counts.get(device) > 60;
  }

  return createServer(async (req, res) => {
    const end = (code) => { res.writeHead(code).end(); };
    try {
      if (req.url === "/health") return end(ready ? 200 : 503);
      const [, name, device] = /^\/apns\/(development|production)\/([0-9a-f]{64,200})$/.exec(req.url) || [];
      if (!device) return end(404);
      if (req.method !== "POST") return end(405);
      if (!ready) return end(503);
      if (!signedFor(env.ORIGIN, req.headers.authorization)) return end(403);
      if (tooMany(device)) return end(429);
      const parts = [];
      let size = 0;
      for await (const part of req) { if ((size += part.length) > MAX) return end(413); parts.push(part); }
      if (size < 104) return end(400);
      const topic = /^[\w-]{1,32}$/.test(req.headers.topic || "") ? req.headers.topic : "";
      const { status, reason } = await send(name, device, Buffer.concat(parts), topic);
      if (status === 200) return end(201);
      // 410 tells the host to forget this phone. A wrong key of ours must not.
      if (status === 410 || ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(reason)) return end(410);
      console.error("apns", status, reason);
      end(status === 429 ? 429 : 502);
    } catch (e) {
      console.error("relay", e.message);
      if (!res.headersSent) end(502);
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  relay(process.env).listen(Number(process.env.PORT) || 8080, () => console.log("relay is up"));
}
