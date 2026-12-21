# Khuu Homelab Kubernetes Deployment (`k8s-01`, `https://khuu.sml.ee`)

Production Kubernetes manifests for deploying **ThaiTalk Khuu** (Node 24 unified live bridge + self-hosted SQLite WAL Walkie-Talkie hub) onto the single-node `kubeadm` cluster (`10.73.20.20`) serviced by Traefik (`ingressClassName: nginx`), `cert-manager` (`letsencrypt-prod`), and `local-path` storage.

## Manifest Inventory

| File | Namespace | Purpose |
| :--- | :--- | :--- |
| `00-namespace.yaml` | — | Creates `khuu` namespace |
| `01-ddns.yaml` | `default` | `cloudflare-ddns-khuu-sml` keeping `khuu.sml.ee` (`PROXIED="false"`) pointed to the homelab public IP |
| `02-storage.yaml` | `khuu` | `1Gi` `ReadWriteOnce` `local-path` PVC (`khuu-data`) for `/app/data/khuu.db` (Walkie SQLite WAL) |
| `03-backend.yaml` | `khuu` | `ConfigMap/khuu-config`, `Deployment/khuu` (`strategy: Recreate`, `docker.io/stenml/khuu`), and `Service/khuu:3000`. Sets `DISABLE_CLIENT_DEV_CONFIG="1"`, `ALLOW_WALKIE_TOKEN_FOR_AI="0"`, documents optional `WALKIE_*` session-policy overrides, and intentionally leaves `SONIOX_WS_URL` / `KHUU_TRANSCRIBE_FALLBACK_MODEL` unset so EU/Global regional hedging and in-code Helium fallback stay active. Pod template carries `prometheus.io/scrape`, `prometheus.io/port`, and `prometheus.io/path` annotations for `GET /metrics`. |
| `04-ingress.yaml` | `khuu` | Traefik (`kubernetesIngressNGINX`, `ingressClassName: nginx`) + `cert-manager` TLS (`khuu-sml-tls`) with 3600s WebSocket timeouts & 20 MiB upload cap |
| `secret.example.yaml` | `khuu` | Template for `Secret/khuu-secrets` (`KHUU_API_TOKEN`, `SONIOX_API_KEY`, `GEMINI_API_KEY`, optional `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, optional `METRICS_TOKEN`/`KHUU_METRICS_TOKEN`, optional APNs webhook `ENABLE_APNS`/`APNS_WEBHOOK_URL`/`APNS_BEARER_TOKEN`/`APNS_WEBHOOK_TIMEOUT_MS`). `KHUU_API_TOKEN` is required in production: if blank, the server fails closed (`/api/ready` 503 with `reason`, protected API routes 503, protected WS upgrades rejected) while `/api/health` stays 200. |

## Deployment Policy (D6)

- Deploys are **manual `kubectl apply` / `kubectl set image`**; there is no auto-rollout workflow.
- Prefer pinning an immutable image tag (`docker.io/stenml/khuu:sha-<short>` or semver) per rollout instead of tracking `:latest`; the Deployment manifest comment calls this out.
- Single-replica `strategy: Recreate` means each rollout has brief downtime — deploy in low-use windows.
- SQLite schema upgrades use additive `PRAGMA user_version` migrations only; do not rewrite the PVC database offline without a backup.
- `ALLOW_WALKIE_TOKEN_FOR_AI` is a temporary staged-rollout bridge: leave `"0"` by default; set to `"1"` only while older clients still send Walkie member tokens to AI/live routes (a throttled warning is logged), then restore `"0"`.
- Container smoke check (local or CI): `bash backend/scripts/ci/smoke_container.sh` builds the image and verifies `/api/health`, JSON 404 for unknown `/api/*`, fail-closed `/api/ready` without a token, and `/api/ready` 200 + `devConfigEnabled=false` with a token.

## Walkie Session Policy & APNs Notifications

Walkie rooms have built-in session governance defaults that can be overridden via `ConfigMap/khuu-config` or `Secret/khuu-secrets` (out-of-range numbers are clamped; invalid values fall back to defaults):

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `WALKIE_ROOM_IDLE_TTL_MS` | `86400000` (24h) | `60000`..`2592000000` (1m..30d) | Evict rooms idle past this duration |
| `WALKIE_ROOM_MAX_LIFETIME_MS` | `604800000` (7d) | `60000`..`7776000000` (1m..90d) | Hard upper bound on room age |
| `WALKIE_MAX_MESSAGES_PER_ROOM` | `200` | `1`..`2000` | Retained messages per room (oldest pruned first) |
| `WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS` | `150000` (150s) | `60000`..`86400000` (1m..24h) | Mark silent members offline |

APNs-style Walkie webhook notifications are **disabled by default** (`ENABLE_APNS` unset/false → realtime-only, zero outbound notification requests). Set `ENABLE_APNS="true"` plus `APNS_WEBHOOK_URL` (public `https://` URL; no credentials or private/loopback/local hostnames) and `APNS_BEARER_TOKEN` (no whitespace/control characters) in `Secret/khuu-secrets` to opt in. `APNS_WEBHOOK_TIMEOUT_MS` defaults to `5000` (clamped `10`..`30000`). Leave disabled for sideload/free-account deployments without APNs credentials.

## Prometheus Metrics

`Deployment/khuu` exposes `GET /metrics` on port `3000` in Prometheus text exposition format (`text/plain; version=0.0.4; charset=utf-8`). The pod template includes the standard scrape annotations:

```yaml
annotations:
  prometheus.io/scrape: "true"
  prometheus.io/port: "3000"
  prometheus.io/path: "/metrics"
```

Access policy:

- Set `METRICS_TOKEN` (or the fallback `KHUU_METRICS_TOKEN`; `METRICS_TOKEN` wins when both are set) in `Secret/khuu-secrets` to require `Authorization: Bearer <token>` with constant-time comparison. With a token configured, Prometheus must send that bearer token (via its scrape `authorization` config or a sidecar proxy).
- If neither metrics token is set, development/test scrapes are allowed and production scrapes are allowed only from loopback/private client IPs (`127.0.0.0/8`, RFC1918, IPv6 ULA/link-local, IPv4-mapped equivalents). Public production requests are rejected with `403`, so configure a token if Prometheus scrapes through a public/ingress path.
- `/metrics` is a root path; unknown `/api/*` routes continue to return JSON `404`.
- Metrics exported: `khuu_live_ttft_ms` and `khuu_turn_translation_duration_ms` histograms (labels `provider`, `language_pair`), `khuu_guardrail_intervention_total` counter (labels `provider`, `reason`, `action`), `khuu_soniox_reconnect_total` counter, `khuu_ws_active_sessions` gauge, and `khuu_walkie_active_rooms` gauge.

Example scrape check from a private host (or with the token when configured):

```bash
curl -fsS http://<pod-ip>:3000/metrics
curl -fsS -H "Authorization: Bearer <METRICS_TOKEN>" http://<pod-ip>:3000/metrics
```

## Apply Order (`stenmladm@10.73.20.20`)

```bash
scp infra/k8s/*.yaml stenmladm@10.73.20.20:~/khuu-k8s/
ssh stenmladm@10.73.20.20 '
  kubectl apply -f ~/khuu-k8s/00-namespace.yaml
  # Create Secret/khuu-secrets from ~/khuu-k8s/secret.example.yaml before starting the pod
  kubectl apply -f ~/khuu-k8s/01-ddns.yaml \
                -f ~/khuu-k8s/02-storage.yaml \
                -f ~/khuu-k8s/03-backend.yaml \
                -f ~/khuu-k8s/04-ingress.yaml
'
```

## Creating / Rotating Secrets

```bash
ssh stenmladm@10.73.20.20 '
  kubectl -n khuu create secret generic khuu-secrets \
    --from-literal=KHUU_API_TOKEN="$(openssl rand -hex 24)" \
    --from-literal=SONIOX_API_KEY="<YOUR_SONIOX_KEY>" \
    --from-literal=GEMINI_API_KEY="<YOUR_GEMINI_KEY>" \
    --from-literal=ANTHROPIC_API_KEY="" \
    --from-literal=OPENROUTER_API_KEY="" \
    --dry-run=client -o yaml | kubectl apply -f -
  kubectl -n khuu rollout restart deploy/khuu
'
```

To add or rotate just the OpenRouter key on an existing deployment without touching other secrets:

```bash
ssh stenmladm@10.73.20.20 '
  kubectl -n khuu patch secret khuu-secrets --type merge \
    -p "{\"stringData\":{\"OPENROUTER_API_KEY\":\"<YOUR_OPENROUTER_API_KEY>\"}}"
  kubectl -n khuu rollout restart deploy/khuu
'
```

To pin a new immutable build on the cluster:

```bash
ssh stenmladm@10.73.20.20 '
  kubectl -n khuu set image deploy/khuu khuu=docker.io/stenml/khuu:sha-<short-sha>
  kubectl -n khuu rollout status deploy/khuu
'
```

## Verification

```bash
ssh stenmladm@10.73.20.20 'kubectl -n khuu get pods,svc,ingress,certificate'
curl -fsS https://khuu.sml.ee/api/health
curl -fsS https://khuu.sml.ee/api/ready
curl -fsS -H "Authorization: Bearer <KHUU_API_TOKEN>" https://khuu.sml.ee/api/live-capabilities
# Expected: /api/ready is 200; if KHUU_API_TOKEN is missing in production it returns 503 with a reason
# and protected routes reject. Unknown /api/* routes return JSON 404. devConfigEnabled must be false.
```

## Deploying a Verified Image (Immutable Tag)

CI publishes immutable `docker.io/stenml/khuu:sha-<short-sha>` and semver tags
for every verified build (tag builds never move `:latest`). Pin the deployment to
an immutable tag instead of `:latest` so rollouts are reproducible:

```bash
ssh stenmladm@10.73.20.20 '
  kubectl -n khuu set image deployment/khuu \
    khuu=docker.io/stenml/khuu:sha-<short-sha>
  kubectl -n khuu rollout status deployment/khuu
  kubectl -n khuu get pods -l app=khuu -o wide
'
```

`strategy: Recreate` with a single replica means every rollout is a brief
downtime; deploy during low-use windows. To roll back, set the previous
immutable `sha-<short-sha>` tag.

Set the required secret before deploying an image with fail-closed auth:

```bash
ssh stenmladm@10.73.20.20 '
  kubectl -n khuu create secret generic khuu-secrets \
    --from-literal=KHUU_API_TOKEN="$(openssl rand -hex 24)" \
    --from-literal=SONIOX_API_KEY="<YOUR_SONIOX_KEY>" \
    --from-literal=GEMINI_API_KEY="<YOUR_GEMINI_KEY>" \
    --from-literal=ANTHROPIC_API_KEY="" \
    --from-literal=OPENROUTER_API_KEY="" \
    --dry-run=client -o yaml | kubectl apply -f -
'
```
