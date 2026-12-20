# Third-party code and research

maczigbee’s original code and documentation use the [MIT license](LICENSE). The source and npm archives contain no dependency code. npm installs the dependencies separately under their own licenses.

## Redistributing a build

maczigbee imports Zigbee on Host directly and runs Zigbee2MQTT. Both use the GPL. If you distribute a combined program that includes GPL-covered code, follow [GPLv3’s distribution terms](https://opensource.org/license/gpl-3-0), including the requirements for notices and corresponding source. The MIT grant covers only the original maczigbee files. See the [Free Software Foundation’s guidance on modules](https://www.gnu.org/licenses/gpl-faq.html#GPLModuleLicense).

## The Mac radio

[JJTech0130’s pythreadradio](https://github.com/JJTech0130/pythreadradio/tree/b150bc1ff0e186c14ba3ad5b6378fa235c061d55) demonstrated that a compatible Apple silicon Mac exposes the radio. [ApteryxDev](https://github.com/ApteryxDev/mac-thread-radio-experiments) demonstrated a working Thread router. Both projects informed the research.

The early private prototype used three Python modules from pythreadradio. We saw no explicit redistribution license at the linked revision. Those files stay outside this repository, its history, and all generated packages. This project never downloads or imports them. Its authors reviewed the prototype, so this is not a formal clean-room process.

The native implementation in `native/` uses IOKit discovery, an event loop and an inherited local connection. The original ABI declarations are based on the layout and function signatures in [Apple’s published XNU channel header](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/skywalk/channel/os_channel.h). Apple headers, Python source, SDKs and system libraries are not bundled. Framing and Spinel parsing come from the licensed Zigbee on Host package.

Future contributors should keep these boundaries intact. Obtain a written grant covering the precise revision or an explicit compatible upstream license before considering any upstream Python source for distribution. Attribution by itself does not grant permission. See [GitHub’s licensing guide](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository).

## Direct dependencies

| Library | Use | License as published |
| --- | --- | --- |
| [Zigbee2MQTT](https://github.com/Koenkk/zigbee2mqtt) | Coordinator application, web app and device integrations | GPL-3.0 |
| [Zigbee on Host](https://github.com/Nerivec/zigbee-on-host) | Host Zigbee stack and HDLC/Spinel codecs | GPL-3.0-or-later |
| [Aedes](https://github.com/moscajs/aedes) | Local MQTT broker | MIT |
| [js-yaml](https://github.com/nodeca/js-yaml) | Validate a saved network configuration | MIT |

Exact versions, source tarball URLs and npm integrity hashes are in `npm-shrinkwrap.json`. One transitive dependency, `glossy@0.1.7`, uses the legacy licenses field. Its distributed LICENSE and README identify MIT. If distributing a bundled build, review the licenses and source obligations of that build separately.

maczigbee is independent of Apple, SONOFF and the upstream projects. No endorsement is implied.
