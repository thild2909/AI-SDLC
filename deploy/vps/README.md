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
