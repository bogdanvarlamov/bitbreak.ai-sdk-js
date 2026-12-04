# @bitbreak/sdk

## 0.1.1

### Patch Changes

- 41939f3: Update dependencies: Helia 7, gossipsub 17, multiformats 14, OrbitDB 4.0.3. This drops the deprecated `@chainsafe/libp2p-noise` and `@chainsafe/libp2p-yamux` (now `@libp2p/noise` and `@libp2p/yamux`, through Helia). `@helia/block-brokers` is no longer a dependency. Private nodes still make no requests to public HTTP routers or gateways.

## 0.1.0

### Minor Changes

- b936e20: First release: createNode, handlers, plans with `needs`, acceptance functions, trust allowlist.
