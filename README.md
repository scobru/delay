# Delay

[![CI](https://github.com/scobru/delay/actions/workflows/ci.yml/badge.svg)](https://github.com/scobru/delay/actions/workflows/ci.yml)
[![npm](https://img.shields.io/badge/npm-v1.9.4-blue)](https://www.npmjs.com/package/delay)
[![License](https://img.shields.io/badge/license-MIT-yellow)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.3.3-blue)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-127%20passing-brightgreen)]()
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/scobru/delay)

----

**Delay** is an **IPFS** relay with an admin dashboard and the transfer rendezvous used by [Freehole](https://github.com/scobru/freehole).

## Features

- **IPFS Integration** — Upload, pin, manage, and preview IPFS content via REST API
- **Admin Dashboard** — Modern React-based UI for monitoring and management
- **Freehole Transfers** — Encrypted rendezvous between sender and receiver

---

## Quick Start

### SDK Usage

To connect your application to a Delay hub, use the official SDK:

```bash
npm install @delay/sdk
```

See the [SDK Documentation](./sdk/README.md) for full usage examples, authentication, and IPFS operations.

### Docker Deployment

```bash
git clone <repository-url>
cd delay
./docker-start.sh

curl http://localhost:8420/health
```

### CapRover Deployment

When deploying via CapRover, you **must** configure the Container HTTP Port in the app settings to correctly route NGINX traffic.

1. Go to your CapRover Dashboard -> **Apps** -> **delay** -> **HTTP Settings**.
2. Set **Container HTTP Port** to `8420`.
3. Click **Save & Update**.

*(Failure to do this will result in `502 Bad Gateway` or `504 Gateway Timeout` errors).*

### Manual

```bash
cd delay/relay
npm install
npm run start:dev
```

Admin dashboards: `http://localhost:8420/`

---

## Configuration

Create a `.env` file with essential variables:

| Variable         | Description                | Default                 |
| ---------------- | -------------------------- | ----------------------- |
| `ADMIN_PASSWORD` | Admin token for all routes | _(required)_            |
| `IPFS_API_URL`   | IPFS API endpoint          | `http://127.0.0.1:5001` |
| `RELAY_PORT`     | HTTP port                  | `8420`                  |
| `PUBLIC_UPLOADS` | Uploads without a token    | `false`                 |

The admin password is never built into the image: set `ADMIN_PASSWORD` in the environment (for CapRover, under **App Configs**), or admin access stays off.

A relay for [Freehole](https://github.com/scobru/freehole) needs `PUBLIC_UPLOADS=true`, because a token in a public site is not a secret. Uploads without a token only allow `POST /api/v1/ipfs/upload` and have these limits:

- 20 uploads per hour per IP, up to `IPFS_MAX_FILE_SIZE_MB` each.
- Refused once the IPFS repository reaches `RELAY_MAX_STORAGE_GB` (10 if not set). Unpinned files count until garbage collection runs (dashboard, or `POST /api/v1/ipfs/repo/gc`).
- Unpinned when the recipient has the file, or after `WORMHOLE_MAX_AGE_SECS`.

See **[Environment Variables](./docs/ENVIRONMENT_VARIABLES.md)** for complete reference.

---

| Path         | Description                       |
| ------------ | --------------------------------- |
| `/dashboard` | New React Dashboard (Recommended) |
| `/admin`     | Legacy entry (redirects)          |
| `/endpoints` | API reference explorer            |

---

## Development

| **[API Reference](./docs/API.md)** | Complete REST API documentation |
| **[Environment Variables](./docs/ENVIRONMENT_VARIABLES.md)** | All configuration options |
| **[Node Operator Guide](./docs/NODE_OPERATOR_GUIDE.md)** | Run your own relay |

---

## API Overview

### Core Endpoints

| Endpoint                   | Description               |
| -------------------------- | ------------------------- |
| `GET /health`              | Health check              |
| `GET /api/v1/system/stats` | System statistics         |

### IPFS

| Endpoint                             | Description                                              |
| ------------------------------------ | -------------------------------------------------------- |
| `POST /api/v1/ipfs/upload`           | Upload single file (no token if `PUBLIC_UPLOADS=true`)   |
| `POST /api/v1/ipfs/upload-directory` | Upload multiple files as directory (maintains structure) |
| `GET /api/v1/ipfs/cat/:cid`          | Stream content                                           |
| `POST /api/v1/ipfs/pin/add`          | Pin content                                              |
| `GET /api/v1/ipfs/pin/ls`            | List pins                                                |

### Freehole Transfers

Rendezvous for [Freehole](https://github.com/scobru/freehole): one encrypted message and one reply per transfer. The id is a hash of the sync code, so the relay never sees codes or file names. Transfers expire after `WORMHOLE_MAX_AGE_SECS` (default 24h) and their IPFS files are unpinned, unless `WORMHOLE_CLEANUP_ENABLED=false`.

| Endpoint                          | Description                                                              |
| --------------------------------- | ------------------------------------------------------------------------ |
| `POST /api/v1/wormhole/:id`       | Create a transfer (`{ data, cid? }`; `cid` requires admin token/API key, unless it is a new public upload) |
| `GET /api/v1/wormhole/:id`        | Read the message                                                         |
| `POST /api/v1/wormhole/:id/reply` | Reply once (`{ data }`); unpins the transfer's file                      |
| `GET /api/v1/wormhole/:id/reply`  | Wait up to 25s for the reply                                             |

### User Uploads & Metadata

| Endpoint                                              | Description                    |
| ----------------------------------------------------- | ------------------------------ |
| `GET /api/v1/user-uploads/system-hashes-map`          | Get complete file metadata map |
| `POST /api/v1/user-uploads/save-system-hash`          | Save file metadata (admin)     |
| `DELETE /api/v1/user-uploads/remove-system-hash/:cid` | Remove file metadata           |

Full API documentation at `/endpoints` or see **[API Reference](./docs/API.md)**.

---

## Project Structure

This monorepo consists of two primary components:

- **[`relay/`](./relay)**: The core server application (IPFS relay, dashboard and Freehole rendezvous).
- **[`sdk/`](./sdk)**: The TypeScript/JavaScript Client SDK (`@delay/sdk`) for building apps that connect to the relay.

```
delay/
├── relay/                 # Server Application
│   ├── src/               # Express bootstrap, REST endpoints, Admin UI
│   └── docs/              # API and Node operator documentation
├── sdk/                   # TypeScript/JavaScript SDK
│   ├── src/               # SDK source code
│   └── README.md          # SDK usage documentation
└── docker/                # Docker deployment utilities
```

---

## Troubleshooting

| IPFS UDP buffer warning     | Increase host `net.core.rmem_max` to 7500000 |
| IPFS API unauthorized       | Check `IPFS_API_TOKEN`                        |
| Admin UI "token required"   | Enter token at `/admin` first                 |

---

## Contributing

1. Fork the repository
2. Create a feature branch
3. Add tests when relevant
4. Submit a pull request

---

## License

MIT License © Shogun contributors. See [LICENSE](LICENSE).
