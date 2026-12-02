# deploy/vps — single-VPS deployment (sdlc.mindsupernova.dev)

Docker Compose deployment of the whole stack on one shared host. Not the cloud path (see ../README.md for EKS/Argo CD).

Server layout: `~/apps/msn-aisdlc/` with `src/` (git archive of the deployed commit + `src/REVISION`), these files, and
`.env` (from `.env.example`, chmod 600). All services run on the private compose network; only the console is published
on `127.0.0.1:${CONSOLE_PORT}`, behind nginx (`sdlc.mindsupernova.dev.conf`, TLS by certbot).

Deploy / update:

    git archive --format=tar <commit> | gzip > src.tgz && scp src.tgz <host>:~/apps/msn-aisdlc/
    ssh <host> 'cd ~/apps/msn-aisdlc && rm -rf src && mkdir src && tar xzf src.tgz -C src && echo <commit> > src/REVISION'
    ssh <host> '~/apps/msn-aisdlc/build.sh'        # all service images + sandbox images
    # push msn/agent-sandbox and msn/browser-qa to the local registry (127.0.0.1:5005), put the @sha256 refs in .env
    ssh <host> 'cd ~/apps/msn-aisdlc && docker compose up -d'   # runs DB migrations first (service `migrate`)

Sandboxes: the harness starts sandbox containers through docker.sock on the internal network `msn-aisdlc-sandbox`;
their only way out is the tinyproxy egress container (`allowlist`: harness hook, model relay, package registries).
The harness runs as uid 10001 (= sandbox uid) because workspaces are bind-mounted from `${WORKSPACE_DIR}`.

## Continuous deployment (GitHub Actions)

`.github/workflows/deploy-vps.yml` deploys every push to `main`: it pipes `git archive <sha> | gzip` over SSH to the host,
where the dedicated deploy key is pinned to a forced command (`~/.ssh/authorized_keys`):

    restrict,command="/home/ubuntu/apps/msn-aisdlc/deploy.sh" ssh-ed25519 AAAA… github-actions-deploy@msn-aisdlc

`deploy.sh` unpacks the source (previous tree kept as `src.prev`), copies the files of this directory next to `.env`,
runs `build.sh`, re-pins the sandbox images, `docker compose up -d` and fails unless every service is healthy. Logs:
`~/apps/msn-aisdlc/deploys/`. The key can run only `deploy <sha>` and `status` — no shell.

Repository secrets: `VPS_SSH_KEY` (private deploy key), `VPS_SSH_KNOWN_HOSTS` (pinned host key), `VPS_HOST`.

## Live previews (`preview-runner`)

Code & Reviews → a project → **Preview** builds the change set's commit and opens the running app in the console. The
`preview-runner` service takes the commit from the harness integration repository of the work item (agent change sets;
read-only mount of `${WORKSPACE_DIR}`) or from a public GitHub repository (pull request change sets), detects the stack
(Next, Nuxt, Astro, Vite/SvelteKit, Create React App, `start`/`dev` scripts, static `index.html`; a repository can pin
its own commands in `.msn/preview.json`: `{ "dir", "install", "build", "start", "port" }` or `{ "static": "dist" }`),
and runs install → build → start in a sandbox container: agent image, uid 10001, read-only root fs, all capabilities
dropped, CPU / RAM / PID limits, internal `msn-aisdlc-preview` network (separate from the agent sandboxes) with the egress proxy as the only way out
(package registries in `allowlist`; anything else the build fetches, e.g. Google Fonts, is blocked).

Each preview is served on its own origin `https://<id>.${PREVIEW_DOMAIN}` (never on the console's origin). The
platform gives a viewer a signed link (8 h); the runner turns it into a host-only cookie. Previews stop after 30 min
without use or 4 h in total, at most 3 run at once (the least recently used is stopped). Restarting the runner stops
all previews.

One-time setup on the server:

1. `.env`: `PREVIEW_DIR`, `PREVIEW_PORT`, `PREVIEW_DOMAIN`, `PREVIEW_API_TOKEN` (`openssl rand -hex 24`),
   `PREVIEW_ACCESS_SECRET` (`openssl rand -hex 32`) — `deploy.sh` refuses to deploy while one is missing.
2. `sudo mkdir -p "$PREVIEW_DIR" && sudo chown 10001:10001 "$PREVIEW_DIR"` (the runner and the preview containers
   write there as uid 10001; Docker would otherwise create it owned by root).
3. DNS: `A  *.preview.mindsupernova.dev → <server IP>`.
4. Wildcard TLS certificate (DNS-01 challenge), e.g.
   `sudo certbot certonly --manual --preferred-challenges dns -d '*.preview.mindsupernova.dev' --cert-name preview.mindsupernova.dev`
   (manual DNS challenges do not renew on their own: use a DNS plugin such as `python3-certbot-dns-cloudflare` for
   unattended renewal).
5. `sudo cp ~/apps/msn-aisdlc/preview.mindsupernova.dev.conf /etc/nginx/sites-enabled/ && sudo nginx -t && sudo systemctl reload nginx`.

Without steps 3–5 the build still runs, but the browser cannot open the preview address.
