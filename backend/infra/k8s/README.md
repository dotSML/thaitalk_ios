# Khuu Homelab Kubernetes Deployment (`k8s-01`, `https://khuu.sml.ee`)

Production Kubernetes manifests for deploying **ThaiTalk Khuu** (Node 24 unified live bridge + self-hosted SQLite WAL Walkie-Talkie hub + companion Web PWA) onto the single-node `kubeadm` cluster (`10.73.20.20`) serviced by Traefik (`ingressClassName: nginx`), `cert-manager` (`letsencrypt-prod`), and `local-path` storage.

## Manifest Inventory

| File | Namespace | Purpose |
| :--- | :--- | :--- |
| `00-namespace.yaml` | — | Creates `khuu` namespace |
| `01-ddns.yaml` | `default` | `cloudflare-ddns-khuu-sml` keeping `khuu.sml.ee` (`PROXIED="false"`) pointed to the homelab public IP |
| `02-storage.yaml` | `khuu` | `1Gi` `ReadWriteOnce` `local-path` PVC (`khuu-data`) for `/app/data/khuu.db` (Walkie SQLite WAL) and `.vapid-keys.json` |
| `03-backend.yaml` | `khuu` | `ConfigMap/khuu-config`, `Deployment/khuu` (`strategy: Recreate`, `docker.io/stenml/khuu`), and `Service/khuu:3000`. Sets `DISABLE_CLIENT_DEV_CONFIG="1"`, `ALLOW_WALKIE_TOKEN_FOR_AI="0"`, and intentionally leaves `SONIOX_WS_URL` / `KHUU_TRANSCRIBE_FALLBACK_MODEL` unset so EU/Global regional hedging and in-code Hydrogen fallback stay active. |
| `04-ingress.yaml` | `khuu` | Traefik (`kubernetesIngressNGINX`, `ingressClassName: nginx`) + `cert-manager` TLS (`khuu-sml-tls`) with 3600s WebSocket timeouts & 20 MiB upload cap |
| `secret.example.yaml` | `khuu` | Template for `Secret/khuu-secrets` (`KHUU_API_TOKEN`, `SONIOX_API_KEY`, `GEMINI_API_KEY`, optional `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY` & VAPID keys). `KHUU_API_TOKEN` is required in production: if blank, the server fails closed (`/api/ready` 503 with `reason`, protected API routes 503, protected WS upgrades rejected) while `/api/health` stays 200. |

## Deployment Policy (D6)

- Deploys are **manual `kubectl apply` / `kubectl set image`**; there is no auto-rollout workflow.
- Prefer pinning an immutable image tag (`docker.io/stenml/khuu:sha-<short>` or semver) per rollout instead of tracking `:latest`; the Deployment manifest comment calls this out.
- Single-replica `strategy: Recreate` means each rollout has brief downtime — deploy in low-use windows.
- SQLite schema upgrades use additive `PRAGMA user_version` migrations only; do not rewrite the PVC database offline without a backup.
- `ALLOW_WALKIE_TOKEN_FOR_AI` is a temporary staged-rollout bridge: leave `"0"` by default; set to `"1"` only while older clients still send Walkie member tokens to AI/live routes (a throttled warning is logged), then restore `"0"`.
- Container smoke check (local or CI): `bash backend/scripts/ci/smoke_container.sh` builds the image and verifies `/api/health`, JSON 404 for unknown `/api/*`, Firebase config presence, fail-closed `/api/ready` without a token, and `/api/ready` 200 + `devConfigEnabled=false` with a token.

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
    --from-literal=VAPID_SUBJECT="mailto:notifications@sml.ee" \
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
    --from-literal=VAPID_SUBJECT="mailto:notifications@sml.ee" \
    --dry-run=client -o yaml | kubectl apply -f -
'
```
