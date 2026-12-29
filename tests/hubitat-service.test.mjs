import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { hubitatService as service } from "../src/hubitat-service.ts";

const sleep = setTimeout;
async function until(condition) {
	for (let i = 0; i < 300; i++) {
		if (condition()) return;
		await new Promise(resolve => sleep(resolve, 5));
	}
	assert.fail(`Timed out waiting for ${condition}`);
}

async function hub(t, { autoPong = true, limit, reject } = {}) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
	const state = { logins: 0, cookies: [], sockets: [] };
	const server = createServer((req, res) => {
		assert.equal(req.url, "/login");
		req.resume();
		state.logins++;
		if (limit && state.logins === 1) {
			res.writeHead(429, limit).end();
		} else {
			res.writeHead(302, { "Set-Cookie": `HUBSESSION=${state.logins}; Path=/; HttpOnly` }).end();
		}
	});
	const ws = new WebSocketServer({ noServer: true, autoPong });
	server.on("upgrade", (req, socket, head) => {
		state.cookies.push(req.headers.cookie);
		if (reject && state.cookies.length === 2) {
			socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			return;
		}
		ws.handleUpgrade(req, socket, head, client => state.sockets.push(client));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		const closed = service.ws && once(service.ws, "close");
		service.disconnect();
		for (const socket of ws.clients) socket.terminate();
		ws.close();
		server.close();
		server.closeAllConnections();
		await closed;
	});
	state.settings = { hostname: `http://127.0.0.1:${server.address().port}`, access_token: "test", hubUsername: "user", hubPassword: "test" };
	service.connect(state.settings);
	state.tick = ms => t.mock.timers.tick(ms);
	state.connected = () => until(() => service.ws?.readyState === 1);
	state.waiting = () => until(() => !!service.reconnectTimer);
	return state;
}

test("quiet sockets stay connected and network drops reuse the session", async t => {
	const h = await hub(t);
	await h.connected();
	const pong = once(service.ws, "pong");
	h.tick(60000);
	await pong;
	h.tick(31000);
	assert.equal(service.ws.readyState, 1);
	h.sockets[0].terminate();
	await h.waiting();
	h.tick(2000);
	await h.connected();
	assert.deepEqual(h.cookies, ["HUBSESSION=1", "HUBSESSION=1"]);
	assert.equal(h.logins, 1);
});

test("missing pong triggers a reconnect with the same cookie", async t => {
	const h = await hub(t, { autoPong: false });
	await h.connected();
	h.tick(60000);
	h.tick(30000);
	await h.waiting();
	h.tick(2000);
	await h.connected();
	assert.equal(h.logins, 1);
	assert.equal(h.sockets.length, 2);
});

for (const reject of [true, false]) {
	test(`refresh a cached session rejected with ${reject ? "401" : "1008"}`, async t => {
		const h = await hub(t, { reject });
		await h.connected();
		h.sockets[0].terminate();
		await h.waiting();
		h.tick(2000);
		if (!reject) {
			await h.connected();
			h.sockets[1].close(1008);
		}
		await h.waiting();
		h.tick(4000);
		await h.connected();
		assert.deepEqual(h.cookies, ["HUBSESSION=1", "HUBSESSION=1", "HUBSESSION=2"]);
	});
}

for (const [header, delay] of [["120", 120000], ["Thu, 01 Jan 2026 00:03:00 GMT", 180000], [null, 300000]]) {
	test(`429 cooldown with Retry-After ${header}`, async t => {
		const h = await hub(t, { limit: header ? { "Retry-After": header } : {} });
		await h.waiting();
		h.tick(10000);
		service.connect({ ...h.settings, hubPassword: "changed" });
		h.tick(delay - 10001);
		assert.ok(service.reconnectTimer);
		assert.equal(h.logins, 1);
		h.tick(1);
		await h.connected();
		assert.equal(h.logins, 2);
	});
}

test("a rejected fresh session does not trigger a rapid login loop", async t => {
	const h = await hub(t);
	await h.connected();
	h.sockets[0].close(1008);
	await h.waiting();
	h.tick(299999);
	assert.ok(service.reconnectTimer);
	assert.equal(h.logins, 1);
	h.tick(1);
	await h.connected();
	assert.deepEqual(h.cookies, ["HUBSESSION=1", "HUBSESSION=2"]);
});

test("wake replaces the sleeping socket, reuses login and refreshes once", async t => {
	const h = await hub(t);
	await h.connected();
	h.tick(1000);
	let refreshed = 0;
	const listener = async () => { refreshed++; };
	service.onReconnect(listener);
	t.after(() => service.reconnectListeners.splice(service.reconnectListeners.indexOf(listener), 1));
	service.onWake();
	await h.waiting();
	service.onWake();
	h.tick(2000);
	await h.connected();
	h.tick(1000);
	assert.equal(refreshed, 1);
	assert.deepEqual(h.cookies, ["HUBSESSION=1", "HUBSESSION=1"]);
});

test("wake respects login cooldown and refreshes after delayed startup", async t => {
	const h = await hub(t, { limit: { "Retry-After": "120" } });
	await h.waiting();
	service.onWake();
	h.tick(119999);
	assert.equal(h.logins, 1);
	assert.equal(service.needsFallbackPoll(), true);
	h.tick(1);
	await h.connected();
	h.tick(1000);
	assert.equal(service.needsFallbackPoll(), false);
});

test("failed commands have a deadline and are never replayed", async t => {
	const request = t.mock.method(globalThis, "fetch", async (_, options) => {
		assert.ok(options.signal instanceof AbortSignal);
		return new Response(null, { status: 503 });
	});
	assert.equal(await service.sendCommand("http://localhost", "test", "1", "on"), false);
	assert.equal(request.mock.callCount(), 1);
});
