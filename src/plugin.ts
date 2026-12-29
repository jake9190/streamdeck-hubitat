import streamDeck, { type DidReceiveGlobalSettingsEvent, type SendToPluginEvent, type WillAppearEvent, type DidReceiveSettingsEvent, type PropertyInspectorDidAppearEvent } from "@elgato/streamdeck";
import type { JsonObject, JsonValue } from "@elgato/utils";
import { ToggleSwitch } from "./actions/toggle-switch";
import { SetSwitch } from "./actions/set-switch";
import { MultiDimmer } from "./actions/multi-dimmer";
import { WindowShade } from "./actions/window-shade";
import { SensorDisplay } from "./actions/sensor-display";
import { WeatherCurrent } from "./actions/weather-current";
import { hubitatService } from "./hubitat-service";
import { handleDeviceEvent, setGlobalSettings, setActionRef, setActionDevice, getGlobalSettings as getCachedGlobalSettings } from "./plugin-state";
import type { GlobalSettings, HubitatDeviceEvent } from "./types";

// Register all actions
streamDeck.actions.registerAction(new ToggleSwitch());
streamDeck.actions.registerAction(new SetSwitch());
streamDeck.actions.registerAction(new MultiDimmer());
streamDeck.actions.registerAction(new WindowShade());
streamDeck.actions.registerAction(new SensorDisplay());
streamDeck.actions.registerAction(new WeatherCurrent());

// When global settings are received/updated, connect the Hubitat WebSocket
streamDeck.settings.onDidReceiveGlobalSettings<GlobalSettings>((ev: DidReceiveGlobalSettingsEvent<GlobalSettings>) => {
	const settings = ev.settings;
	setGlobalSettings(settings);
	hubitatService.connect(settings);

	if (settings.hostname && settings.access_token) {
		// Push updated device list to PI if it's open
		hubitatService.getDevices(settings.hostname, settings.access_token).then(async (devices) => {
			try {
				await streamDeck.ui.sendToPropertyInspector({ command: "deviceList", devices });
				streamDeck.logger.info(`[globalSettings] Pushed ${devices.length} devices to PI`);
			} catch {
				// PI not open, ignore
			}
		});

		refreshVisibleActions();
	}
});

// Route Hubitat WebSocket events to action instances
hubitatService.onDeviceEvent(async (event: HubitatDeviceEvent) => {
	streamDeck.logger.debug(`[HubitatWS] Event: name=${event.name} deviceId=${event.deviceId} value=${event.value}`);
	await handleDeviceEvent(String(event.deviceId), event.name, event.value);
});

// getSettings emits didReceiveSettings. Each action already polls its own
// device in that handler, including weather, shades and sensor displays.
function refreshVisibleActions(): void {
	for (const action of streamDeck.actions) {
		void action.getSettings().catch(err => {
			streamDeck.logger.warn(`Failed to refresh action ${action.id}: ${err}`);
		});
	}
}

streamDeck.system.onSystemDidWakeUp(() => hubitatService.onWake());
// Maker API can still work while the event socket is waiting for hub login.
setInterval(() => {
	if (hubitatService.needsFallbackPoll()) refreshVisibleActions();
}, 60_000).unref();

hubitatService.onReconnect(async () => {
	streamDeck.logger.info("[reconnect] Refreshing visible actions");
	refreshVisibleActions();
});

// Handle messages from the Property Inspector (e.g., device list requests)
streamDeck.ui.onSendToPlugin(async (ev: SendToPluginEvent<JsonValue, JsonObject>) => {
	const message = ev.payload as { command?: string };
	streamDeck.logger.info(`[PI→Plugin] Received message: ${JSON.stringify(message)}`);

	if (message.command === "getAttributes") {
		const deviceId = (ev.payload as { deviceId?: string }).deviceId;
		const settings = getCachedGlobalSettings();
		if (settings.hostname && settings.access_token && deviceId) {
			const attributes = await hubitatService.getDeviceAttributes(settings.hostname, settings.access_token, deviceId);
			streamDeck.logger.info(`[PI→Plugin] Got ${attributes.length} attributes for device ${deviceId}`);
			await streamDeck.ui.sendToPropertyInspector({ command: "attributeList", attributes });
		}
	} else if (message.command === "getDevices") {
		const settings = getCachedGlobalSettings();
		streamDeck.logger.info(`[PI→Plugin] Global settings: hostname=${settings.hostname ? "set" : "EMPTY"}, access_token=${settings.access_token ? "set" : "EMPTY"}`);
		if (settings.hostname && settings.access_token) {
			const devices = await hubitatService.getDevices(settings.hostname, settings.access_token);
			streamDeck.logger.info(`[PI→Plugin] Got ${devices.length} devices, sending to PI`);
			await streamDeck.ui.sendToPropertyInspector({ command: "deviceList", devices });
			streamDeck.logger.info(`[PI→Plugin] sendToPropertyInspector completed`);
		} else {
			streamDeck.logger.warn(`[PI→Plugin] Missing global settings, sending error to PI`);
			await streamDeck.ui.sendToPropertyInspector({ command: "error", message: "Configure API URL and Access Token first" });
		}
	}
});

// When the PI opens, proactively send the device list (avoids race with sendToPlugin)
streamDeck.ui.onDidAppear(async (ev: PropertyInspectorDidAppearEvent) => {
	streamDeck.logger.info(`[PI appeared] action=${ev.action.id} manifestId=${ev.action.manifestId}`);
	let settings = getCachedGlobalSettings();
	if (!settings.hostname || !settings.access_token) {
		// Cache not yet populated at startup — fetch directly
		streamDeck.logger.info(`[PI appeared] Cache empty, fetching global settings from SDK`);
		settings = await streamDeck.settings.getGlobalSettings<GlobalSettings>();
		setGlobalSettings(settings);
	}
	if (settings.hostname && settings.access_token) {
		const devices = await hubitatService.getDevices(settings.hostname, settings.access_token);
		streamDeck.logger.info(`[PI appeared] Sending ${devices.length} devices to PI`);
		await streamDeck.ui.sendToPropertyInspector({ command: "deviceList", devices });
	} else {
		streamDeck.logger.warn(`[PI appeared] Missing global settings`);
		await streamDeck.ui.sendToPropertyInspector({ command: "error", message: "Configure API URL and Access Token first" });
	}
});

// Track action instances for WS event routing
streamDeck.actions.onWillAppear(async (ev: WillAppearEvent) => {
	streamDeck.logger.info(`[willAppear] action=${ev.action.id} manifestId=${ev.action.manifestId}`);
	const settings = ev.payload.settings as Record<string, unknown>;
	if (settings && typeof settings.device === "string" && settings.device) {
		setActionRef(ev.action.id, ev.action);
		setActionDevice(ev.action.id, settings.device);
	}
});

streamDeck.settings.onDidReceiveSettings(async (ev: DidReceiveSettingsEvent) => {
	const settings = ev.payload.settings as Record<string, unknown>;
	streamDeck.logger.info(`[didReceiveSettings] action=${ev.action.id} settings=${JSON.stringify(settings)}`);
	if (settings && typeof settings.device === "string" && settings.device) {
		setActionRef(ev.action.id, ev.action);
		setActionDevice(ev.action.id, settings.device);
	}
});

// Connect to Stream Deck — must be last!
streamDeck.connect().then(async () => {
	//streamDeck.logger.setLevel("debug");
	streamDeck.logger.info("=== Hubitat plugin connected and ready ===");

	// Fetch global settings on startup and connect to Hubitat
	const settings = await streamDeck.settings.getGlobalSettings<GlobalSettings>();
	setGlobalSettings(settings);
	if (settings.hostname && settings.access_token) {
		streamDeck.logger.info(`[startup] Connecting to Hubitat: ${settings.hostname}`);
		hubitatService.connect(settings);
	} else {
		streamDeck.logger.info("[startup] No global settings configured yet");
	}
});
