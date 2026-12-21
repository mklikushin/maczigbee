# maczigbee 0.1.0-alpha.2

Use the built-in Thread radio on an Apple silicon Mac to pair a Zigbee sensor and read it in Zigbee2MQTT. The local MQTT broker starts with the coordinator.

[Get started from source](../README.md) · [Install a release archive](INSTALL.md) · [Use MQTT](DEVELOPERS.md)

New in this version: if Zigbee2MQTT can’t start, maczigbee switches the radio off again and says why it failed.

This alpha supports first-device pairing and saved networks. The tested setup is an M4 Pro MacBook Pro with a SONOFF SNZB-02M. Sharing the radio can interrupt Bluetooth. See the [hardware notes](COMPATIBILITY.md).

For other hardware, [report your setup](../CONTRIBUTING.md) and whether you received a reading after restarting the coordinator.
