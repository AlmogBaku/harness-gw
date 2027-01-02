# Changelog

## [1.5.4](https://github.com/AlmogBaku/harness-gw/compare/v1.5.3...v1.5.4) (2027-01-02)


### Bug Fixes

* **hermes:** show what the agent does after a steer below it ([8808db4](https://github.com/AlmogBaku/harness-gw/commit/8808db4d46e4a0cf9427dd829966ab6671e05573))
* **hermes:** show what the agent does after a steer below it ([cde1295](https://github.com/AlmogBaku/harness-gw/commit/cde12950e85a80dddaade1203287923a31a5ef71))

## [1.5.3](https://github.com/AlmogBaku/harness-gw/compare/v1.5.2...v1.5.3) (2027-01-02)


### Bug Fixes

* **hermes:** show a queue batch without the notifications Hermes joined to it ([2e1ba91](https://github.com/AlmogBaku/harness-gw/commit/2e1ba91dbdc9c7e186317805e17430ecc7d2b969))
* **hermes:** show a queue batch without the notifications Hermes joined to it ([633c09d](https://github.com/AlmogBaku/harness-gw/commit/633c09dfc4acec1a9b2cb84ef2751ae76072c402))

## [1.5.2](https://github.com/AlmogBaku/harness-gw/compare/v1.5.1...v1.5.2) (2027-01-01)


### Bug Fixes

* **hermes:** ask about an MCP server change as an approval ([dbaa9e3](https://github.com/AlmogBaku/harness-gw/commit/dbaa9e3ee8beb975b98c24522d58b7c15ca20fc9))
* **hermes:** ask about an MCP server change as an approval ([b293fc5](https://github.com/AlmogBaku/harness-gw/commit/b293fc54d68f1724a06da9ec02e25b80ea97dece))

## [1.5.1](https://github.com/AlmogBaku/harness-gw/compare/v1.5.0...v1.5.1) (2027-01-01)


### Bug Fixes

* **hermes:** stream thoughts live so message ids match a reload ([474a91c](https://github.com/AlmogBaku/harness-gw/commit/474a91ce875a6913b482fc575cbc0c97bdc3cc03))
* **hermes:** stream thoughts live so message ids match a reload ([14f5173](https://github.com/AlmogBaku/harness-gw/commit/14f5173c917c20bba250061b89a22e929d00564d))
* **openclaw:** name replies the same live and in history ([097318d](https://github.com/AlmogBaku/harness-gw/commit/097318d923437f9c153cb377669284889584f203))
* **openclaw:** name replies the same live and in history ([feaa61d](https://github.com/AlmogBaku/harness-gw/commit/feaa61d94d59ace0092361794b9497180c821bee))

## [1.5.0](https://github.com/AlmogBaku/harness-gw/compare/v1.4.1...v1.5.0) (2026-12-30)


### Features

* **push:** alert Apple devices about a Mac question ([71ace6e](https://github.com/AlmogBaku/harness-gw/commit/71ace6eee302b560fdcf288bd69ac010e62bb45d))
* **push:** alert Apple devices about a Mac question ([7108ec6](https://github.com/AlmogBaku/harness-gw/commit/7108ec65561f05fd5ae1ec3623328266e386c18f))

## [1.4.1](https://github.com/AlmogBaku/harness-gw/compare/v1.4.0...v1.4.1) (2026-12-30)


### Bug Fixes

* **mcp-apps:** try a server's views without the credentials its runtime holds ([aa342bf](https://github.com/AlmogBaku/harness-gw/commit/aa342bf6e080054b4ca66a12bf46f837f717942c))
* **mcp-apps:** try a server's views without the credentials its runtime holds ([a70de35](https://github.com/AlmogBaku/harness-gw/commit/a70de35ba862d47c552338160ff61093c67a2c2c))

## [1.4.0](https://github.com/AlmogBaku/harness-gw/compare/v1.3.2...v1.4.0) (2026-12-29)


### Features

* **acp:** name a waiting prompt by its sender's client id ([08c2dc7](https://github.com/AlmogBaku/harness-gw/commit/08c2dc70d436a4fee52082e6f52e9d9ce900ddef))
* **acp:** relay the prompts a runtime holds during a turn ([6128de1](https://github.com/AlmogBaku/harness-gw/commit/6128de16bfc8f62a164ae2d654d2e895ae14fe0f))
* **claude-code:** send a prompt during a turn to the agent at once ([c8f7e22](https://github.com/AlmogBaku/harness-gw/commit/c8f7e22d751267597b1c69c81474bd54a5310287))
* **core:** hand a prompt sent during a turn to the runtime ([099238f](https://github.com/AlmogBaku/harness-gw/commit/099238f247a233ba25ebeeccf674d1a76af5fe76))
* **hermes:** leave a prompt sent during a turn to Hermes' queue ([cbe7a7c](https://github.com/AlmogBaku/harness-gw/commit/cbe7a7ca5166fd64a0dfe85b77c8cd92327cd6f6))
* leave prompts sent during a turn to the runtime's own queue ([6eb25f0](https://github.com/AlmogBaku/harness-gw/commit/6eb25f011f6c72744275f028dd7df53ea18aceb6))
* **openclaw:** use OpenClaw's own queue for prompts sent mid-turn ([7fc5ed3](https://github.com/AlmogBaku/harness-gw/commit/7fc5ed3d4181d8c80101061f5875ca54896e4db1))
* **opencode:** leave a prompt sent during a turn to OpenCode ([a4a9873](https://github.com/AlmogBaku/harness-gw/commit/a4a9873fc387bb683bd3c60b38cf94b86de8ab56))


### Bug Fixes

* **gateway:** close the gaps a live Hermes showed in waiting prompts ([75928b5](https://github.com/AlmogBaku/harness-gw/commit/75928b59ac6d2ad71b9bf18ad2c0e4c1132f4350))
* **gateway:** keep waiting prompts whole through Stop, cancel and races ([8d18e2a](https://github.com/AlmogBaku/harness-gw/commit/8d18e2abf7c2d3d2a5c3e68f5955efa31320a853))
* **hermes:** send a prompt under one id, so none is queued twice ([70f8aca](https://github.com/AlmogBaku/harness-gw/commit/70f8acaf44d9277f9288c8e43a3da1e51d688dcb))

## [1.3.2](https://github.com/AlmogBaku/harness-gw/compare/v1.3.1...v1.3.2) (2026-12-28)


### Bug Fixes

* **acp:** show a steer sent into a turn the provider started itself ([6248690](https://github.com/AlmogBaku/harness-gw/commit/624869052aea4d695d38d98342bbd59e44846386))
* **acp:** show a steer sent into a turn the provider started itself ([0b9736d](https://github.com/AlmogBaku/harness-gw/commit/0b9736ddffac3b6836ca24ad3eeb993dd56060ac))

## [1.3.1](https://github.com/AlmogBaku/harness-gw/compare/v1.3.0...v1.3.1) (2026-12-28)


### Bug Fixes

* **hermes:** never sweep a Session a client is on ([1ab2030](https://github.com/AlmogBaku/harness-gw/commit/1ab2030a6238afe660492fd0505d8f2876c6bb37))
* **hermes:** never sweep a Session a client is on ([9196a1d](https://github.com/AlmogBaku/harness-gw/commit/9196a1d41725199e51733dff2832e10da9e566d1))

## [1.3.0](https://github.com/AlmogBaku/harness-gw/compare/v1.2.2...v1.3.0) (2026-12-26)


### Features

* **acp:** offer a runtime's own Session settings as config options ([739bfb8](https://github.com/AlmogBaku/harness-gw/commit/739bfb897f5ef7b45e42cad24b12959682054200))
* **protocol:** carry a runtime's own permission choices and what a call would change ([f5ca5cc](https://github.com/AlmogBaku/harness-gw/commit/f5ca5cc06edc7b22dd31675611a298ffe64ca87b))
* **protocol:** show what a Claude Code approval is about, with its own choices (ALM-120) ([cc30677](https://github.com/AlmogBaku/harness-gw/commit/cc306772e7bc0f74bae373bc7f1520332ba56f47))
* **runtime:** archive an ACP Agent's Sessions ([a43b15d](https://github.com/AlmogBaku/harness-gw/commit/a43b15dc781acbd5f473155fcf739ecd5db007b2))
* **runtime:** archive an ACP Agent's Sessions ([e64e21a](https://github.com/AlmogBaku/harness-gw/commit/e64e21a6f38f32ab17d92f1c6c4bfdc2acf0f349))
* **runtime:** attach images, PDFs and files to an ACP Agent's prompt ([bb32488](https://github.com/AlmogBaku/harness-gw/commit/bb324888d05d956cf926ed076ecc33f3f6e56e5b))
* **runtime:** attach images, PDFs and files to an ACP Agent's prompt ([f6bc7ef](https://github.com/AlmogBaku/harness-gw/commit/f6bc7ef9eaa232d79947257c9d91c8321ee95fca))
* **runtime:** let an ACP Agent create Agents through a gateway tool (ALM-120) ([c25377a](https://github.com/AlmogBaku/harness-gw/commit/c25377a10c0b52140ff559ebe38cd88ffbb91378))
* **runtime:** let an ACP Agent create Agents through a gateway tool (ALM-120) ([8758177](https://github.com/AlmogBaku/harness-gw/commit/8758177aaa7d371f57ef936f3736f0089fe0e9b5))
* **runtime:** let an ACP Agent schedule and open its own Sessions (ALM-120) ([09de371](https://github.com/AlmogBaku/harness-gw/commit/09de3719aaf60a61b6846811edff8a4af42be1f0))
* **runtime:** let an ACP Agent schedule and open its own Sessions (ALM-120) ([7da4326](https://github.com/AlmogBaku/harness-gw/commit/7da4326ff0633073226b694204fbc3da9e226a09))
* **runtime:** list the background work of an ACP Session, and stop it on close ([beeb051](https://github.com/AlmogBaku/harness-gw/commit/beeb0519e918482dc6c38cc094db34737dd39aad))
* **runtime:** list the background work of an ACP Session, and stop it on close ([efaf608](https://github.com/AlmogBaku/harness-gw/commit/efaf608d92a04f4a3f97dee39344f6261a9f3747))
* **runtime:** open an ACP Agent's MCP App pages (ALM-120) ([13c594a](https://github.com/AlmogBaku/harness-gw/commit/13c594afed02761491c595974c0b0601e810ee79))
* **runtime:** open an ACP Agent's MCP App pages (ALM-120) ([a063889](https://github.com/AlmogBaku/harness-gw/commit/a0638891f787de1cf0590618f6efb6ba0bff1f5c))
* **runtime:** pin Claude Code Sessions and show which are unread ([cb587f0](https://github.com/AlmogBaku/harness-gw/commit/cb587f02ec7bbbdb78cace73029c0c31c8534461))
* **runtime:** pin Claude Code Sessions and show which are unread ([3e3fd6b](https://github.com/AlmogBaku/harness-gw/commit/3e3fd6b64e3b38d498f29b913bce3e230bcbe8c6))
* **runtime:** serve ACP agents on Kubernetes through agent-sandbox (ALM-120) ([cb3eaf5](https://github.com/AlmogBaku/harness-gw/commit/cb3eaf5ec84840810d8df6ced8d7cf6bb3b6c845))
* **runtime:** serve ACP agents on Kubernetes through agent-sandbox (ALM-120) ([d855ff6](https://github.com/AlmogBaku/harness-gw/commit/d855ff6d7378bd71e1ae991e5f311b09e3ef7f16))
* **runtime:** show the turns an ACP Agent starts by itself (ALM-120) ([cb2a829](https://github.com/AlmogBaku/harness-gw/commit/cb2a8297fd63273ee164282b23b8e44cd40b2e35))
* **runtime:** show the turns an ACP Agent starts by itself (ALM-120) ([c1f34d8](https://github.com/AlmogBaku/harness-gw/commit/c1f34d836c4258759b3b86b41e73ffa4c1cb36ad))
* **runtime:** steer a running ACP turn ([f9ec17a](https://github.com/AlmogBaku/harness-gw/commit/f9ec17a9bdfebfc32fff3819384e36810f2f6c71))
* **runtime:** steer a running ACP turn (ALM-120) ([6135df2](https://github.com/AlmogBaku/harness-gw/commit/6135df25006154a0592577b792a49756c8703623))
* **runtime:** use the shared MCP Apps contract, and ask before a page's call ([e8a2181](https://github.com/AlmogBaku/harness-gw/commit/e8a2181ab5440e9ce84646797c7952335117a40c))
* **runtime:** use the shared MCP Apps contract, and ask before a page's call ([ec9daff](https://github.com/AlmogBaku/harness-gw/commit/ec9daffef8ade5981f82cf854beb968430f63c76))


### Bug Fixes

* **runtime:** keep a page's question past its turn, and find a slow server's pages ([9eb4428](https://github.com/AlmogBaku/harness-gw/commit/9eb44286f3c2ca4f9ad367b481cca5b62a7190e3))
* **runtime:** keep a subagent's conversation after its ACP Session closes ([bdfdbab](https://github.com/AlmogBaku/harness-gw/commit/bdfdbaba850118d7259aba60e2c543e032eda490))
* **runtime:** keep the served wire out of the acp adapter ([c953455](https://github.com/AlmogBaku/harness-gw/commit/c953455a36652b2dbf260f432bbd802afad4563d))
* **runtime:** show what a Claude Code approval is about, with every choice it offers ([45f5d2f](https://github.com/AlmogBaku/harness-gw/commit/45f5d2fe63fd39e978121f3325dc35652bec7581))

## [1.2.2](https://github.com/AlmogBaku/harness-gw/compare/v1.2.1...v1.2.2) (2026-12-21)


### Bug Fixes

* **hermes:** name a mid-turn model switch the catalog does not list ([eb9a11a](https://github.com/AlmogBaku/harness-gw/commit/eb9a11af9db9fca3120be1371a6fc3f8b814de84))
* **hermes:** name a mid-turn model switch the catalog does not list ([f3a02ce](https://github.com/AlmogBaku/harness-gw/commit/f3a02ce477f24ba8ea452e1304dff5e7374b7ac1))

## [1.2.1](https://github.com/AlmogBaku/harness-gw/compare/v1.2.0...v1.2.1) (2026-12-08)


### Bug Fixes

* **hermes:** hide Hermes' interrupt notice on a live stopped turn ([3a0d6cd](https://github.com/AlmogBaku/harness-gw/commit/3a0d6cdf09777eb2bf3c65b00cc654475c8aa6a1))
* **hermes:** hide Hermes' interrupt notice on a live stopped turn ([8820007](https://github.com/AlmogBaku/harness-gw/commit/8820007aac0845a7c60cf9208e53759d72023cb3))
* **hermes:** name a provider content-policy refusal in the turn failure ([ce97a1b](https://github.com/AlmogBaku/harness-gw/commit/ce97a1b4e17f669fbf7c5af846ed94d179823ce9))
* **hermes:** name a provider content-policy refusal in the turn failure ([2b8e57d](https://github.com/AlmogBaku/harness-gw/commit/2b8e57d46fde34d2654753ae9bec942835666461))
* **hermes:** run /reload skills and /reload mcp through the Session ([377cddb](https://github.com/AlmogBaku/harness-gw/commit/377cddb7e0ae054c27ff398a2fa7b59194ff6259))
* **hermes:** run /reload skills and /reload mcp through the Session ([18b858c](https://github.com/AlmogBaku/harness-gw/commit/18b858c346e4611036f44ee4b0fb129299629cdb))

## [1.2.0](https://github.com/AlmogBaku/harness-gw/compare/v1.1.0...v1.2.0) (2026-12-07)


### Features

* **hermes:** leave one-shot runs out of the Session list unless configured ([6923748](https://github.com/AlmogBaku/harness-gw/commit/692374860cc3f583e8500273c003b4407240d048))
* **hermes:** leave one-shot runs out of the Session list unless configured ([8b863b6](https://github.com/AlmogBaku/harness-gw/commit/8b863b65885c05d245e880f4ccf2d7fc63b9ea7d))

## [1.1.0](https://github.com/AlmogBaku/harness-gw/compare/v1.0.0...v1.1.0) (2026-12-05)


### Features

* **tailscale:** find, name and recover the node; order, edit and archive Agents (ALM-115) ([6dd7c8a](https://github.com/AlmogBaku/harness-gw/commit/6dd7c8a55cc1ffa29486fde3b9df1e40d5324798))
* **tailscale:** serve each listener on the tailnet, one principal per operator (ALM-115) ([9f5eab5](https://github.com/AlmogBaku/harness-gw/commit/9f5eab5855d34abcc7759c06754f2f3ad89d0e82))
* **tailscale:** serve each listener on the tailnet, one principal per operator (ALM-115) ([776ce05](https://github.com/AlmogBaku/harness-gw/commit/776ce05bfa39ccbcd3ebb9ded3caa15bab0a31ce))
