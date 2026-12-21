# Build with maczigbee

## Choose an entry point

For a first reading use [pair](../README.md#pair-your-first-device). It includes the console and a temporary local broker. For an application, use `start` with an existing local broker after pairing. For CI, use the source archive and run `npm ci --ignore-scripts` and `npm test`. The test suite does not open the radio.

### Scriptable preflight

```sh
./bin/maczigbee.js doctor --json
```

The command writes one JSON object to stdout. On failure it includes an `error` field and exits with a nonzero status.

```json
{"version":"0.1.0-alpha.2","platform":"darwin","arch":"arm64","node":"22.23.4","compiler":true,"interfacePresent":true,"threadServiceIdle":true,"radioOpened":false,"bluetoothRisk":true}
```

Use `--port 8890` to change the console port. To keep multiple networks separate, pass the same private `--data-dir PATH` to `pair` and `start` for each network.

### Consume real updates

Use a disposable, trusted loopback MQTT broker on this Mac. The current integration expects port 1883 in the example, MQTT v3.1.1, no credentials, and base topic `zigbee2mqtt`. Keep it inaccessible to other machines. Use an isolated broker, since two coordinators on the same base topic can overlap.

With the Mosquitto client installed, subscribe locally in one terminal. Device topics can contain identifiers. Keep output private.

```sh
mosquitto_sub -h 127.0.0.1 -p 1883 -R -v -t 'zigbee2mqtt/+' -t 'zigbee2mqtt/bridge/event'
```

From the source directory, start the coordinator in a second terminal. This example uses one paired battery sensor and no routers.

```sh
./bin/maczigbee.js start --direct-only --duration 600 --mqtt-port 1883 --headless
```

For an app that already has an MQTT.js client named `client`, the following listener handles partial messages and repeated values. Set `advanced.cache_state` to `false` in a dedicated Zigbee2MQTT configuration while stopped before relying on field-level freshness. Confirm this through `zigbee2mqtt/bridge/info`. [Zigbee2MQTT documents the cache requirement for Home Assistant](https://www.zigbee2mqtt.io/guide/configuration/all-settings.html#cache-state). Do not apply this change to a shared Home Assistant setup.

```js
const fields = ['temperature', 'humidity', 'pressure'];
const seen = new Map();
const topic = 'zigbee2mqtt/bedroom'; // Use your device's friendly name.
client.on('connect', () => client.subscribe(topic));
client.on('message', (name, data, packet) => {
  if (name !== topic || packet.retain) return;
  let update;
  try { update = JSON.parse(data.toString()); } catch { return; }
  const at = Date.parse(update?.last_seen);
  if (!Number.isFinite(at)) return;
  for (const field of fields) {
    if (!Number.isFinite(update[field]) || at <= (seen.get(field) ?? 0)) continue;
    seen.set(field, at);
    console.log({field, value: update[field], at});
  }
});
```

A bridge being online, an interview succeeding, and a measurement arriving are three separate facts. Use [bridge events](https://www.zigbee2mqtt.io/guide/usage/mqtt_topics_and_messages.html#zigbee2mqtt-bridge-event) for the first connection. Use the last measurement timestamp for freshness. A five-minute reporting maximum on the test sensor was configured separately. Other sensors may have different defaults.

## Why these choices

| Reference implementation | What someone trying the alpha needs | Decision |
| --- | --- | --- |
| [ApteryxDev’s Mac radio experiments](https://github.com/ApteryxDev/mac-thread-radio-experiments) | Understand the risk before using a shared radio | Keep discovery separate from live access. Refuse a busy service and verify shutdown. |
| [Zigbee on Host](https://github.com/Nerivec/zigbee-on-host) | Keep a working network after quitting | Preserve the full network directory, including `zoh.save`. Lock it during a session. |
| [Zigbee2MQTT](https://github.com/Koenkk/zigbee2mqtt) | Get a first reading without learning broker setup | Bundle a temporary broker, link to Exposes and keep a path to an external broker. |
| [zigpy](https://github.com/zigpy/zigpy) | Find out which combinations actually work | List the tested host, radio, OS and device separately. Keep upstream device support distinct from hardware validation. |

## Reporting a result

Include a reviewed `doctor --json` result, the Mac model, macOS version, sensor model, whether the network was new or resumed, time to first measurement, Bluetooth behavior and shutdown result. Omit addresses, logs, saved state and keys. See [contributing](../CONTRIBUTING.md).
