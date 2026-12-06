# Terucon Facade Studio — Production Deploy Guide (Single Ubuntu VM)

Deploy the Node.js API server (plus the static studio page) on **one Ubuntu 22.04/24.04 LTS VM** with the perception models running remotely on **Modal**.

> **Recommended region & sizing:** Use a **Mumbai** region (`ap-south-1`, `asia-south1`, etc.) to minimize photo upload latency from India and keep latency low alongside BFL/Vertex AI.  
> **VM size:** 4 vCPU / 8 GB RAM recommended (`TERUCON_VISION_THREADS=2` uses ~0.9–1.4 GB RAM during concurrent vision work; 2 vCPU / 4 GB works for light traffic). Reserve 20+ GB disk for logs and session media (`DATA_DIR`).

---

## Single-instance rule (important)

Run **exactly one Node.js API process** (`instances: 1`, `exec_mode: 'fork'`, `TERUCON_INSTANCES=1`):

- `RenderBroker` tracks BFL's **24 active task account limit** and Gemini concurrency in memory for that process. Running two processes doubles concurrent BFL submissions and causes `429` busy storms.
- Per-session locks, the SSE delivery wakeup bus, and the Modal warm-up throttle (`warmPerception`) all live in process memory.
- Scaling up concurrency later means increasing queues/broker env settings or moving lane counters to Redis — **never** setting PM2 `instances > 1` or running multiple Docker containers against one deployment.

---

## 1. Install system packages on the VM

```bash
sudo apt-get update
sudo apt-get install -y curl git build-essential nginx certbot python3-certbot-nginx

# Node.js 22 LTS (server/package.json requires >= 22.5)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # confirm >= v22.5

# Process manager
sudo npm install -g pm2
```

Clone the repo (for example into `/opt/terucon-facade`) and install production server dependencies:

```bash
cd /opt/terucon-facade/server
npm ci --omit=dev
```

---

## 2. Database (MongoDB)

Pick **one** option:

- **Option A — MongoDB Atlas (recommended):** Create a cluster in the Mumbai region (`ap-south-1` / `asia-south1`), add the VM's public IP to Atlas Network Access, create a database user, and copy the `mongodb+srv://...` URI.
- **Option B — Local MongoDB on the VM:** Install `mongodb-org` per MongoDB's Ubuntu apt repository, start `mongod` (`sudo systemctl enable --now mongod`), and use `mongodb://127.0.0.1:27017`.

Keep `MONGO_DB=terucon_facade`.

---

## 3. Deploy the GPU photo reader on Modal

Run this once from any machine with Python + the Modal CLI authenticated to your workspace (`pip install modal "numpy<2.3"` from `backend/requirements-local.txt`, then `modal setup`):

```bash
cd /opt/terucon-facade/backend
cp .env.example .env
# Edit .env: set HF_TOKEN (Hugging Face read token with access to gated SAM 3 weights)
# and any GPU/Modal options documented in backend/.env.example.
./deploy.sh
```

`backend/deploy.sh` creates the Modal secret `terucon-gpu` from an allowlist (`HF_TOKEN` and perception model switches only — no server secrets leave the machine) and deploys `backend/terucon_backend.py`. Record the printed `Perception.web` HTTPS URL.

Create a Modal workspace proxy token (the VM uses this to call `Perception.web`):

```bash
modal workspace proxy-tokens create
```

Keep the returned `wk-...` and `ws-...` values for `server/.env`.

---

## 4. Configure `server/.env`

Copy `server/.env.example` to `server/.env` and follow the instructions inside it (`server/.env.example` documents every variable and default — do not duplicate it elsewhere):

```bash
cd /opt/terucon-facade/server
cp .env.example .env
chmod 600 .env
```

Key setup reminders:
- Generate separate `SIGNING_KEY` and `ADMIN_TOKEN` values (`openssl rand -hex 32` each).
- Place your Vertex AI service-account JSON key outside the repo (e.g. `/etc/terucon/vertex-sa.json`, `chmod 600`) and point `GOOGLE_SERVICE_ACCOUNT_FILE` to it.
- Set `PERCEPTION_URL`, `MODAL_PROXY_TOKEN_ID`, and `MODAL_PROXY_TOKEN_SECRET` from Step 3.
- Behind nginx, ensure `TRUST_PROXY=1` and `PUBLIC_BASE_URL=https://your-domain.com` are set.
- Restrict `CORS_ORIGINS` if serving the studio page from another domain (when hosted by this server at the same URL, `index.html` uses same-origin automatically).

---

## 5. Start the API under PM2 (single process)

```bash
cd /opt/terucon-facade
pm2 start deploy/ecosystem.config.cjs --env production
pm2 save
pm2 startup   # run the printed systemd command so it starts on boot
```

Verify locally on the VM before exposing HTTPS:

```bash
curl -sf http://127.0.0.1:8000/health
# Expected: {"ok":true,"store":"mongo"}
```

*(Alternative container run using `deploy/Dockerfile`: build from the repo root with `docker build -f deploy/Dockerfile -t terucon-facade .`, then run a single container passing `--env-file server/.env` and `-e NODE_ENV=production` with `-v /var/lib/terucon_data:/app/server/terucon_data -p 127.0.0.1:8000:8000`.)*

---

## 6. Configure nginx + HTTPS (Certbot)

Copy `deploy/nginx.conf.example` and replace `studio.example.com` with your domain:

```bash
sudo cp /opt/terucon-facade/deploy/nginx.conf.example /etc/nginx/sites-available/terucon
sudo sed -i 's/studio.example.com/studio.yourdomain.com/g' /etc/nginx/sites-available/terucon
sudo ln -sf /etc/nginx/sites-available/terucon /etc/nginx/sites-enabled/terucon
sudo rm -f /etc/nginx/sites-enabled/default
```

Obtain the TLS certificate first if `/etc/letsencrypt/live/...` does not exist yet (or temporarily comment the `443` server block, run `certbot --nginx`, then apply the full `deploy/nginx.conf.example` block so SSE buffering off, long read timeouts, and `client_max_body_size 20m` stay intact):

```bash
sudo certbot --nginx -d studio.yourdomain.com
sudo nginx -t && sudo systemctl reload nginx
```

Verify Certbot's auto-renewal timer (`sudo systemctl status certbot.timer`).

---

## 7. Verify health checks and logs

```bash
# Public health check
curl -sf https://studio.yourdomain.com/health

# Admin deep check (checks BFL/Gemini config, render broker queues, and wakes Modal GPU)
curl -sf -H "Authorization: Bearer <ADMIN_TOKEN>" "https://studio.yourdomain.com/health?deep=1"
```

Open `https://studio.yourdomain.com/` in a browser and open `https://studio.yourdomain.com/admin` with your `ADMIN_TOKEN`.

### Logs

- **API & render broker logs:** `pm2 logs terucon-facade --lines 200` (or `~/.pm2/logs/terucon-facade-*.log`)
- **nginx access & error logs:** `sudo tail -f /var/log/nginx/access.log /var/log/nginx/error.log`
- **Modal GPU logs:** `modal app logs terucon-facade`

---

## 8. How to update

1. Pull the new code and record the previous commit hash in case you need to roll back:
   ```bash
   cd /opt/terucon-facade
   git rev-parse HEAD
   git pull origin main
   ```
2. Install dependencies cleanly and reload the single Node process (waiting briefly for any active jobs to drain via `SIGTERM` `kill_timeout: 20000`):
   ```bash
   cd /opt/terucon-facade/server
   npm ci --omit=dev
   pm2 restart terucon-facade
   ```
   *(If `backend/terucon_backend.py` changed, also run `cd /opt/terucon-facade/backend && ./deploy.sh`.)*
3. Check `curl -sf https://studio.yourdomain.com/health` and watch `pm2 logs terucon-facade`.

---

## 9. How to roll back

1. Check out the previous known-good commit on the VM:
   ```bash
   cd /opt/terucon-facade
   git checkout <previous-commit>
   cd server && npm ci --omit=dev
   pm2 restart terucon-facade
   ```
2. If you also deployed a Modal update, redeploy from that commit (`cd /opt/terucon-facade/backend && ./deploy.sh`) or check previous deployments with `modal app history terucon-facade`.
3. Confirm `curl -sf https://studio.yourdomain.com/health` returns `{"ok":true,"store":"mongo"}`.
