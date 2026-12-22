# Third-Party Notices

Elysia-AI builds upon and integrates the following notable open-source software packages. Each component remains subject to its respective license terms.

| Component                                                                       | License | Usage in Elysia-AI                                                                                                                                     |
| ------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cordis` & `cosmokit` (Cordis / Shigma)                                         | MIT     | L0 reversible plugin lifecycle and fiber dependency engine (bundled behind `@elysia-ai/kernel`, with minimal patch `patches/cordis@4.0.0-rc.12.patch`) |
| `@standard-schema/spec`                                                         | MIT     | Standard Schema TypeScript specification bundled into `@elysia-ai/kernel` alongside `cordis`                                                           |
| `kysely`                                                                        | MIT     | Type-safe SQL query builder for SQLite & PostgreSQL (`@elysia-ai/database`)                                                                            |
| `better-sqlite3` & `@types/better-sqlite3`                                      | MIT     | Embedded WAL SQLite driver and TypeScript definitions (`@elysia-ai/database`)                                                                          |
| `pg` & `@types/pg` (node-postgres)                                              | MIT     | Production PostgreSQL 16+ driver and TypeScript definitions (`@elysia-ai/database`)                                                                    |
| `hono` & `@hono/node-server`                                                    | MIT     | Control-plane HTTP host (`@elysia-ai/webui`)                                                                                                           |
| `ws` & `@types/ws`                                                              | MIT     | WebSocket gateway, adapter client transport, and TypeScript definitions                                                                                |
| `zod`                                                                           | MIT     | Schema validation, command arguments, and JSON Schema projection                                                                                       |
| `jsonc-parser` (Microsoft)                                                      | MIT     | Lossless comment-preserving JSONC parsing and editing (`@elysia-ai/kernel`)                                                                            |
| `pino`                                                                          | MIT     | High-throughput structured NDJSON logging (`@elysia-ai/kernel`)                                                                                        |
| `react`, `react-dom`, `vite`, `@tanstack/react-query`, `zustand`, `tailwindcss` | MIT     | WebUI control-plane SPA (`@elysia-ai/webui-client`)                                                                                                    |
| `@types/node`, `@types/react`, `@types/react-dom` (DefinitelyTyped)             | MIT     | Compile-time TypeScript type definitions for Node.js and React                                                                                         |

## Sibling Repository Native Notices

- `Elysia-Vtuber/native/third_party/THIRD_PARTY_NOTICES.md` documents the vendored C/C++ audio libraries (`miniaudio.h`, Public Domain / MIT-0; `stb_vorbis.c`, Public Domain / MIT) used exclusively by the optional `Elysia-Vtuber/native/audio-executor`.
- Proprietary Live2D Cubism Core SDK (`live2dcubismcore.min.js`) is **never** bundled or distributed in any Elysia-AI repository; at runtime `@elysia-ai/plugin-live2d` fetches and caches it locally into `sdkDir` (`data/live2d_sdk/` by default, or user-supplied offline under Live2D Inc.'s license terms) and falls back to `webgl-preview` when unavailable.
