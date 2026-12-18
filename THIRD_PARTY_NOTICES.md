# Third-party notices

This connector bundles no third-party npm/JSR packages into `dist/main.js`.

The bundle includes a byte-exact vendored copy of Gety's own Deno connector SDK
and host runner (`vendor/gety-deno/`, source: Gety `0.7.0`, commit `03448d5`),
which is the connector runtime the app itself provides; its licensing follows
Gety.
