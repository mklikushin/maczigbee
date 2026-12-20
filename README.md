# maczigbee

Pair Zigbee devices directly with your Mac using its built-in Thread radio. View readings in Zigbee2MQTT or subscribe to them over MQTT. No USB dongle or hub required.

## Quick start

You’ll need an Apple silicon Mac with a Thread radio, Apple Command Line Tools (`xcode-select --install`) and arm64 Node.js 24 or 22.22.2+ on the 22.x line.

From the project directory, install dependencies and check your Mac.

```sh
npm ci --ignore-scripts
./bin/maczigbee.js doctor
```

## Pair your first device

```sh
./bin/maczigbee.js pair
```

1. Wait for **Joining open**, then put your device in pairing mode within two minutes. On a [SONOFF SNZB-02M](https://support.sonoff.tech/snzb-02-m-usermanual/), hold the button for five seconds and release when the LED flashes slowly.
2. When you see **Device identified**, open [Zigbee2MQTT](http://127.0.0.1:8878/), select your device and open **Exposes** to see its readings.

The network closes to new devices automatically after the first join. The session ends after four minutes.

## Resume your network

```sh
./bin/maczigbee.js start
```

Paired devices reconnect automatically. The default session lasts 15 minutes. Use `--duration 3600` for an hour, or press **Ctrl+C** to stop early.

maczigbee saves your network and keys in `~/Library/Application Support/maczigbee/`. Keep this folder private.

## Compatibility

Tested with an M4 Pro MacBook Pro and a SONOFF SNZB-02M. Using the shared radio can interrupt Bluetooth. [Hardware notes and troubleshooting](docs/COMPATIBILITY.md)

[Developer guide](docs/DEVELOPERS.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Third-party licenses](THIRD_PARTY.md)
