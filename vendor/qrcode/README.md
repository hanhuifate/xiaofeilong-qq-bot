# vendor/qrcode

Copied verbatim from `npm`'s own bundled dependency
`qrcode-terminal@0.12.0/vendor/QRCode` (Kazuhiko Arase's QRCode implementation).

- Upstream: https://github.com/kazuhikoarase/qrcode-generator
- License: see LICENSE (Apache-2.0 as shipped by qrcode-terminal; the source
  files themselves carry the MIT header)
- Why vendored: this project has no package.json/node_modules, and a QR encoder
  written from scratch cannot be proven correct without a decoder to test against.
  This implementation ships inside npm, so it is exercised on every npm install
  that prints a QR code.
- Local changes: none. Loaded through `createRequire` from `bilibili-auth.mjs`.
