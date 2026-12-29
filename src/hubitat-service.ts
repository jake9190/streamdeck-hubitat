import WebSocket from "ws";
import streamDeck from "@elgato/streamdeck";
import type { DeviceResponse, DeviceSummary, GlobalSettings, HubitatDeviceEvent } from "./types";

type DeviceEventCallback = (event: HubitatDeviceEvent) => void;

const MIN_RECONNECT_DELAY = 2000;
const MAX_RECONNECT_DELAY = 30000;
const PING_INTERVAL = 60000;
const PONG_TIMEOUT = 30000;
const LOGIN_COOLDOWN = 5 * 60 * 1000;
const CONNECTION_TIMEOUT = 10000;
const STABLE_CONNECTION_DELAY = 1000;

function retryDelay(header: string | null): number {
	const value = header?.trim();
	if (!value) return LOGIN_COOLDOWN;
	const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return Number.isFinite(delay) && delay >= 0 ? delay : LOGIN_COOLDOWN;
}

/**
 * Manages the WebSocket connection to Hubitat's event socket and provides
 * REST API methods for polling device state and sending commands.
 *
 * Fixes from the legacy plugin:
 * - Heartbeat watchdog detects zombie connections after sleep/wake (bug #1)
 * - Closes existing WS before opening new one (bug #2)
 * - Derives ws:// vs wss:// from the API URL protocol (bug #7)
 * - Full error handling with try/catch (bug #4) and onerror (bug #8)
 * - Exponential backoff on reconnect (2s → 30s max)
 */
class HubitatService {
	private ws: WebSocket | null = null;
	private connection: {
		hostname: string;
		username: string;
		password: string;
		cookie?: string;
		controller: AbortController;
	} | null = null;
	private readonly retryAfter = new Map<string, number>();
	private reconnectDelay = MIN_RECONNECT_DELAY;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshAfterConnect = false;
	private listeners: DeviceEventCallback[] = [];
	private reconnectListeners: (() => Promise<void>)[] = [];

	/** Register a callback for device events from the Hubitat WebSocket. */
	onDeviceEvent(callback: DeviceEventCallback): void {
		this.listeners.push(callback);
	}

	/** Register a callback that fires when the WebSocket reconnects after a drop. */
	onReconnect(callback: () => Promise<void>): void {
		this.reconnectListeners.push(callback);
	}

	/** Connect (or reconnect) to the Hubitat event socket. */
	connect(settings: GlobalSettings): void {
		const hostname = settings.hostname;
		if (!hostname || !settings.access_token) {
			this.disconnect();
			return;
		}
		const username = settings.hubUsername ?? "";
		const password = settings.hubPassword ?? "";
		if (this.connection?.hostname === hostname && this.connection.username === username && this.connection.password === password) {
			return;
		}

		this.disconnect();
		this.connection = { hostname, username, password, controller: new AbortController() };
		this.reconnectDelay = MIN_RECONNECT_DELAY;
		void this.openEventSocket();
	}

	needsFallbackPoll(): boolean {
		return !!this.connection && this.ws?.readyState !== WebSocket.OPEN;
	}

	/** Replace a pre-sleep socket without bypassing an active login or retry cooldown. */
	onWake(): void {
		if (this.ws?.readyState === WebSocket.OPEN) {
			streamDeck.logger.info("HubitatService: reconnecting after wake");
			this.ws.terminate();
		}
	}

	private async openEventSocket(): Promise<void> {
		const connection = this.connection;
		if (!connection) return;
		const { hostname, username, password, controller } = connection;
		try {
			const url = new URL(hostname);
			const wsUrl = new URL("/eventsocket", url.origin);
			wsUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			// Keep the hub's cooldown even if settings change while we're waiting.
			const remaining = (this.retryAfter.get(url.origin) ?? 0) - Date.now();
			if (remaining > 0) {
				this.scheduleReconnect(url.origin);
				return;
			}
			this.retryAfter.delete(url.origin);
			const reusedSession = !!connection.cookie;
			if (username && password && !connection.cookie) {
				const response = await fetch(new URL("/login", url.origin), {
					method: "POST",
					body: new URLSearchParams({ username, password }),
					redirect: "manual",
					signal: AbortSignal.any([controller.signal, AbortSignal.timeout(CONNECTION_TIMEOUT)]),
				});
				const cookie = response.headers.getSetCookie()
					.map((header) => header.split(";", 1)[0])
					.find((pair) => pair.startsWith("HUBSESSION=") && pair.length > "HUBSESSION=".length);
				await response.body?.cancel();
				if (controller.signal.aborted) return;
				if (response.status === 429 || response.status >= 500) {
					streamDeck.logger.warn(`HubitatService: hub login temporarily unavailable (HTTP ${response.status})`);
					if (response.status === 429) {
						this.retryAfter.set(url.origin, Date.now() + retryDelay(response.headers.get("retry-after")));
					}
					this.scheduleReconnect(url.origin);
					return;
				}
				if (response.status < 300 || response.status >= 400 || !cookie) {
					streamDeck.logger.warn("HubitatService: hub login failed; check the hub username and password in Global Settings");
					return;
				}
				connection.cookie = cookie;
			}

			const cookie = connection.cookie;
			streamDeck.logger.info(`HubitatService: connecting to ${wsUrl}`);
			const ws = new WebSocket(wsUrl, {
				handshakeTimeout: CONNECTION_TIMEOUT,
				headers: cookie ? { Cookie: cookie } : undefined,
			});
			this.ws = ws;
			let stableTimer: ReturnType<typeof setTimeout> | undefined;
			let authRejected = false;

			ws.on("unexpected-response", (_, response) => {
				const status = response.statusCode ?? 0;
				const location = response.headers.location ?? "";
				authRejected = status === 401 || status === 403 ||
					(status >= 300 && status < 400 && /\/login(?:[/?#]|$)/i.test(location));
				if (this.ws === ws) {
					streamDeck.logger.warn(`HubitatService: event socket handshake failed (HTTP ${status})`);
					if (status === 429) {
						this.retryAfter.set(url.origin, Date.now() + retryDelay(response.headers["retry-after"] ?? null));
					}
				}
				// Handling unexpected-response makes us responsible for ending the handshake.
				response.destroy();
				ws.terminate();
			});

			ws.on("open", () => {
				if (this.ws !== ws) return;
				this.resetHeartbeat(ws);
				// Hubitat can accept the upgrade and immediately close an unauthorized socket.
				stableTimer = setTimeout(() => {
					if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
					streamDeck.logger.info("HubitatService: WebSocket connected");
					this.reconnectDelay = MIN_RECONNECT_DELAY;
					if (this.refreshAfterConnect) {
						this.refreshAfterConnect = false;
						for (const listener of this.reconnectListeners) {
							void listener().catch((err: unknown) => {
								streamDeck.logger.warn(`HubitatService: reconnect refresh failed: ${err}`);
							});
						}
					}
				}, STABLE_CONNECTION_DELAY);
			});

			ws.on("pong", () => {
				if (this.ws === ws) this.resetHeartbeat(ws);
			});

			ws.on("message", (raw: WebSocket.RawData) => {
				if (this.ws !== ws) return;
				this.resetHeartbeat(ws);
				try {
					const event = JSON.parse(raw.toString()) as HubitatDeviceEvent;
					for (const listener of this.listeners) {
						void Promise.resolve(listener(event)).catch(err => {
							streamDeck.logger.warn(`HubitatService: device update failed: ${err}`);
						});
					}
				} catch {
					streamDeck.logger.warn("HubitatService: failed to parse WS message");
				}
			});

			ws.on("close", (code: number, reason: Buffer) => {
				clearTimeout(stableTimer);
				if (this.ws !== ws) return;
				this.ws = null;
				this.clearHeartbeat();
				streamDeck.logger.info(`HubitatService: WebSocket closed (${code}${reason.length ? ` ${reason}` : ""})`);
				if (code === 1008 || authRejected) {
					if (!cookie) {
						streamDeck.logger.warn("HubitatService: event socket requires a hub login; enter the hub username and password in Global Settings");
						return;
					}
					connection.cookie = undefined;
					// Refresh an expired session promptly, but avoid a loop if even a new login fails.
					if (!reusedSession) this.retryAfter.set(url.origin, Date.now() + LOGIN_COOLDOWN);
				}
				this.scheduleReconnect(url.origin);
			});

			ws.on("error", (err: Error) => {
				if (this.ws !== ws) return;
				streamDeck.logger.error(`HubitatService: WebSocket error: ${err.message}`);
				// The 'close' event will follow, which triggers reconnect.
			});
		} catch (err) {
			if (controller.signal.aborted) return;
			streamDeck.logger.error(`HubitatService: failed to open event socket: ${err}`);
			this.scheduleReconnect();
		}
	}

	/** Cleanly disconnect from the Hubitat event socket. */
	disconnect(): void {
		this.connection?.controller.abort();
		this.connection = null;
		this.refreshAfterConnect = false;
		this.clearHeartbeat();
		this.clearReconnectTimer();

		const ws = this.ws;
		this.ws = null;
		if (ws?.readyState === WebSocket.OPEN) {
			ws.close();
		} else if (ws?.readyState === WebSocket.CONNECTING) {
			ws.terminate();
		}
	}

	/** Poll a device's current state via the Maker API. */
	async pollDevice(hostname: string, accessToken: string, deviceId: string): Promise<{ switchState: "on" | "off" | "unknown"; level: number; hasLevel: boolean; windowShade?: string }> {
		const url = `${hostname}/devices/${encodeURIComponent(deviceId)}?access_token=${encodeURIComponent(accessToken)}`;
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(CONNECTION_TIMEOUT), redirect: "error" });
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			const data = (await response.json()) as DeviceResponse;

			let switchState: "on" | "off" | "unknown" = "unknown";
			let level = 0;
			let hasLevel = false;
			let windowShade: string | undefined;

			for (const attr of data.attributes) {
				if (attr.name === "switch" && attr.currentValue != null) {
					switchState = attr.currentValue === "on" ? "on" : attr.currentValue === "off" ? "off" : "unknown";
				}
				if (attr.name === "level" && attr.currentValue != null) {
					level = parseInt(String(attr.currentValue), 10);
					hasLevel = true;
				}
				if (attr.name === "windowShade" && attr.currentValue != null) {
					windowShade = String(attr.currentValue);
				}
			}

			return { switchState, level, hasLevel, windowShade };
		} catch (err) {
			streamDeck.logger.error(`HubitatService: pollDevice failed for device ${deviceId}: ${err}`);
			return { switchState: "unknown", level: 0, hasLevel: false };
		}
	}

	/** Send a command to a device via the Maker API. */
	async sendCommand(hostname: string, accessToken: string, deviceId: string, command: string, value?: string | number): Promise<boolean> {
		const commandPath = value != null && String(value).length > 0
			? `${command}/${encodeURIComponent(String(value))}`
			: command;
		const url = `${hostname}/devices/${encodeURIComponent(deviceId)}/${commandPath}?access_token=${encodeURIComponent(accessToken)}`;
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(CONNECTION_TIMEOUT), redirect: "error" });
			await response.body?.cancel();
			if (!response.ok) {
				streamDeck.logger.warn(`HubitatService: sendCommand got HTTP ${response.status} for ${command}`);
			}
			return response.ok;
		} catch (err) {
			streamDeck.logger.error(`HubitatService: sendCommand failed: ${err}`);
			return false;
		}
	}

	/** Fetch the list of all devices from the Maker API. */
	async getDevices(hostname: string, accessToken: string): Promise<{ id: string; name: string }[]> {
		const url = `${hostname}/devices/all?access_token=${encodeURIComponent(accessToken)}`;
		streamDeck.logger.info(`[getDevices] Fetching: ${hostname}/devices/all`);
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(CONNECTION_TIMEOUT), redirect: "error" });
			streamDeck.logger.info(`[getDevices] Response status: ${response.status}`);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			const data = (await response.json()) as DeviceSummary[];
			streamDeck.logger.info(`[getDevices] Parsed ${Array.isArray(data) ? data.length : 'non-array'} items. First: ${JSON.stringify(data[0] ?? null)}`);
			return data.map((d) => ({ id: String(d.id), name: d.label || d.name }));
		} catch (err) {
			streamDeck.logger.error(`HubitatService: getDevices failed: ${err}`);
			return [];
		}
	}

	/** Fetch the list of attributes for a specific device. */
	async getDeviceAttributes(hostname: string, accessToken: string, deviceId: string): Promise<{ name: string; currentValue: string | number | null }[]> {
		const url = `${hostname}/devices/${encodeURIComponent(deviceId)}?access_token=${encodeURIComponent(accessToken)}`;
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(CONNECTION_TIMEOUT), redirect: "error" });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const data = (await response.json()) as DeviceResponse;
			return data.attributes.map((a) => ({ name: a.name, currentValue: a.currentValue }));
		} catch (err) {
			streamDeck.logger.error(`HubitatService: getDeviceAttributes failed for device ${deviceId}: ${err}`);
			return [];
		}
	}

	/** Probe quiet sockets before treating them as disconnected. */
	private resetHeartbeat(ws: WebSocket): void {
		this.clearHeartbeat();
		this.heartbeatTimer = setTimeout(() => {
			if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
			ws.ping();
			this.heartbeatTimer = setTimeout(() => {
				if (this.ws !== ws) return;
				streamDeck.logger.warn("HubitatService: heartbeat timeout — forcing reconnect");
				ws.terminate();
			}, PONG_TIMEOUT);
		}, PING_INTERVAL);
	}

	private clearHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearTimeout(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	/** Schedule a reconnect with exponential backoff. */
	private scheduleReconnect(origin?: string): void {
		this.refreshAfterConnect = true;
		this.clearReconnectTimer();
		const minDelay = origin ? (this.retryAfter.get(origin) ?? 0) - Date.now() : 0;
		// Longer waits are rechecked in openEventSocket to avoid Node timer overflow.
		const delay = Math.min(2_147_483_647, Math.max(this.reconnectDelay, minDelay));
		this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY);

		streamDeck.logger.info(`HubitatService: reconnecting in ${delay}ms`);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this.openEventSocket();
		}, delay);
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}
}

export const hubitatService = new HubitatService();
