"""
Terucon Facade Studio backend: one file. The API runs on your own server; Modal is only a GPU photo-reading API.

What it does
------------
Implements the API contract in "Facade Studio frontend integration guide":
sessions, brief sync, photo/mask/reference uploads, the four-image
inspiration reel, four final designs (Modern, Contemporary, Minimalist,
Premium), measured estimate, HD download, quotation, server-sent events,
plus admin endpoints for the catalogue.

Pipeline (see "Facade Studio backend architecture and models"):
  read the photo (OneFormer + SAM 3 + MoGe + Depth Anything 3 + Marigold +
  Gemini scene facts) -> measure (wall planes, metric areas, scale
  cross-checks; main building, floor bands) -> design brain (rules, style
  presets, exact solver over catalogue products) -> FLUX 3 Image edit of
  the original photo at full resolution (match_input) -> scope lock (photo
  pixels outside the chosen floors / zones, soft edge) -> checks (alignment,
  no new lettering) -> retry -> Nano Banana 2.1 fallback -> the compositor's
  labelled true-scale draft as the last resort (and for the estimate).

Where things run (trust boundary)
---------------------------------
Your server runs the whole API, the jobs, the store, the media and every
provider call (Gemini / Vertex AI, BFL, Mongo, CRM). All credentials stay
there, including the Vertex AI service-account key.
Modal runs one thing: the GPU photo reader (class Perception), exposed as a
web endpoint that only accepts Modal proxy-token requests. It receives the
work-size photo plus the Gemini scene facts the server already computed, and
returns masks, geometry and a summary. Its only secret is "terucon-gpu"
(HF_TOKEN for the gated SAM 3 weights, plus model switches). It never sees
the service account, MONGO_URI, BFL_API_KEY, SIGNING_KEY or ADMIN_TOKEN.

1. Modal (GPU only):  ./deploy.sh   (creates "terucon-gpu" from an allowlist
   of keys in .env and deploys the Perception endpoint; prints its URL)
2. Modal proxy token: modal workspace proxy-tokens create
3. Server .env: PERCEPTION_URL=<endpoint URL>, MODAL_PROXY_TOKEN_ID=wk-...,
   MODAL_PROXY_TOKEN_SECRET=ws-..., plus SIGNING_KEY, ADMIN_TOKEN, MONGO_URI,
   BFL_API_KEY, GOOGLE_SERVICE_ACCOUNT_FILE (or GOOGLE_APPLICATION_CREDENTIALS),
   CORS_ORIGINS, PUBLIC_BASE_URL.
4. Server: python terucon_backend.py serve --host 0.0.0.0 --port 8000
   (reads .env next to this file; put it behind HTTPS) and point the
   frontend's <meta name="terucon-api-base"> at the server's URL.
5. Open <server>/health?deep=1 once: it asks the GPU endpoint which models
   loaded (the first call downloads weights, a few minutes).

Run locally (no GPU, no Mongo, no keys needed)
----------------------------------------------
  pip install numpy opencv-python-headless pillow scipy requests starlette \
      python-multipart uvicorn
  python terucon_backend.py serve --port 8000     # in-memory store, drafts
  python terucon_backend.py selftest              # offline pipeline check
  python terucon_backend.py apitest               # every endpoint + event stream
Without keys every image is the true-scale layout draft, labelled preview.
Without PERCEPTION_URL photos are read on this machine: heuristics, or the
real models with LOCAL_MODELS=1 (needs torch and the model packages).

Honest limits
-------------
- Model loaders follow each project's published API. They are wrapped so a
  model that fails to load is skipped and logged, and the pipeline falls
  back (for example OneFormer-only masks if SAM 3 fails). Check the
  /health endpoint after the first deploy: it lists what loaded.
- Thresholds in Checks are starting values to tune on real photos.
- Rates and the default catalogue are placeholders seeded from the
  frontend; Terucon admins replace them through /admin/catalogue.
"""
from __future__ import annotations

import base64
import colorsys
import copy
import hashlib
import hmac
import io
import itertools
import json
import logging
import math
import os
import random
import re
import sys
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Optional

import numpy as np

try:  # Modal is only needed for deployment.
    import modal  # type: ignore
except Exception:  # pragma: no cover
    modal = None

log = logging.getLogger("terucon")
if not log.handlers:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")


# ============================================================================
# Config (read at call time from the environment; `serve` loads .env first)
# ============================================================================

DEFAULTS = {
    "MONGO_URI": "",
    "MONGO_DB": "terucon_facade",
    "SIGNING_KEY": "",
    "ADMIN_TOKEN": "",
    "CORS_ORIGINS": "*",
    "BFL_API_KEY": "",
    "BFL_BASE": "https://api.bfl.ai",
    "BFL_FINAL_PATH": "/v1/flux-3-image",
    # The inspiration reel renders on the full model (it redesigns, not just recolours); klein is the fallback.
    "BFL_REEL_PATH": "/v1/flux-3-image",
    "BFL_REEL_FALLBACK_PATH": "/v1/flux-3-image-klein",
    # Finals render at this tier (about 4 MP for "2k") in the photo's own aspect; "2k" finals are their own HD file.
    "FINAL_RESOLUTION": "2k",
    "REEL_RESOLUTION": "1k",
    "HD_RESOLUTION": "2k",
    "BFL_SAFETY_TOLERANCE": "2",
    "GEMINI_API_KEY": "",
    "GEMINI_BASE": "https://generativelanguage.googleapis.com/v1beta",
    # Comma-separated candidates, tried in order; the first one the key or project can use is kept.
    "GEMINI_TEXT_MODEL": "gemini-3.8-flash,gemini-3.5-flash,gemini-3-flash-preview,gemini-2.5-flash",
    "GEMINI_IMAGE_MODEL": "gemini-nano-banana-2.1,gemini-3-pro-image,gemini-3-pro-image-preview,gemini-2.5-flash-image",
    # Vertex AI (used when a service-account key is present: VERTEX_AI_SA_JSON, GOOGLE_SERVICE_ACCOUNT_JSON or
    # GOOGLE_APPLICATION_CREDENTIALS). Project defaults to the key's project_id.
    "VERTEX_PROJECT": "",
    "VERTEX_LOCATION": "global",
    "VERTEX_BASE": "",
    # GPU photo reader on Modal (an HTTP API guarded by a Modal proxy token). Blank = read photos on this machine.
    "PERCEPTION_URL": "",
    "MODAL_PROXY_TOKEN_ID": "",
    "MODAL_PROXY_TOKEN_SECRET": "",
    "PERCEPTION_TIMEOUT": "600",
    "ONEFORMER_MODEL": "shi-labs/oneformer_ade20k_swin_large",
    "SAM_MODEL": "facebook/sam3",
    "MOGE_MODEL": "Ruicheng/moge-2-vitl-normal",
    "DA3_MODEL": "depth-anything/DA3METRIC-LARGE",
    "MARIGOLD_MODEL": "prs-eth/marigold-iid-lighting-v1-1",
    "ENABLE_SAM": "1",
    "ENABLE_DA3": "1",
    "ENABLE_MARIGOLD": "1",
    "GPU_TYPE": "L40S",
    "MODAL_APP_NAME": "terucon-facade",
    "MODAL_SCALEDOWN_WINDOW": "300",
    "MODAL_MIN_CONTAINERS": "0",
    "MODAL_MEMORY_SNAPSHOT": "1",
    "MODAL_GPU_SNAPSHOT": "0",
    "CRM_WEBHOOK_URL": "",
    "MAX_RETRIES": "2",
    "SESSION_TTL_DAYS": "30",
}


def env(name: str, default: Optional[str] = None) -> str:
    v = os.environ.get(name)
    if v is None or v == "":
        return DEFAULTS.get(name, "") if default is None else default
    return v


def env_on(name: str) -> bool:
    return env(name).strip().lower() in ("1", "true", "yes", "on")


VARIANTS = ["modern", "contemporary", "minimalist", "premium"]
VARIANT_LABEL = {"modern": "Modern", "contemporary": "Contemporary", "minimalist": "Minimalist", "premium": "Premium"}
EVENT_NAMES = [
    "photo_read", "photo_rejected", "reference_read", "reel_planned", "reel_ready", "reel_failed",
    "final_status", "final_ready", "estimate_ready", "hd_ready", "server_error",
]


# ============================================================================
# Small utilities
# ============================================================================

def now() -> float:
    return time.time()


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def stable_hash(obj: Any) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, default=str).encode()).hexdigest()[:16]


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def hex_to_rgb(h: str) -> tuple:
    h = (h or "#888888").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    try:
        return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError:
        return (136, 136, 136)


def rgb_to_lab(rgb) -> np.ndarray:
    """sRGB (0-255) -> CIELAB (D65). Works on (...,3) arrays."""
    a = np.asarray(rgb, dtype=np.float64) / 255.0
    a = np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4)
    m = np.array([[0.4124564, 0.3575761, 0.1804375],
                  [0.2126729, 0.7151522, 0.0721750],
                  [0.0193339, 0.1191920, 0.9503041]])
    xyz = a @ m.T / np.array([0.95047, 1.0, 1.08883])
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    L = 116 * f[..., 1] - 16
    A = 500 * (f[..., 0] - f[..., 1])
    B = 200 * (f[..., 1] - f[..., 2])
    return np.stack([L, A, B], axis=-1)


def delta_e2000(lab1, lab2) -> float:
    """CIEDE2000 colour difference between two Lab triples."""
    L1, a1, b1 = [float(x) for x in lab1]
    L2, a2, b2 = [float(x) for x in lab2]
    C1, C2 = math.hypot(a1, b1), math.hypot(a2, b2)
    Cb = (C1 + C2) / 2
    G = 0.5 * (1 - math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)))
    a1p, a2p = (1 + G) * a1, (1 + G) * a2
    C1p, C2p = math.hypot(a1p, b1), math.hypot(a2p, b2)
    h1p = math.degrees(math.atan2(b1, a1p)) % 360
    h2p = math.degrees(math.atan2(b2, a2p)) % 360
    dLp, dCp = L2 - L1, C2p - C1p
    dhp = 0.0
    if C1p * C2p != 0:
        dhp = h2p - h1p
        if dhp > 180:
            dhp -= 360
        elif dhp < -180:
            dhp += 360
    dHp = 2 * math.sqrt(C1p * C2p) * math.sin(math.radians(dhp / 2))
    Lbp, Cbp = (L1 + L2) / 2, (C1p + C2p) / 2
    if C1p * C2p == 0:
        hbp = h1p + h2p
    elif abs(h1p - h2p) <= 180:
        hbp = (h1p + h2p) / 2
    else:
        hbp = (h1p + h2p + 360) / 2 if h1p + h2p < 360 else (h1p + h2p - 360) / 2
    T = (1 - 0.17 * math.cos(math.radians(hbp - 30)) + 0.24 * math.cos(math.radians(2 * hbp))
         + 0.32 * math.cos(math.radians(3 * hbp + 6)) - 0.20 * math.cos(math.radians(4 * hbp - 63)))
    dtheta = 30 * math.exp(-((hbp - 275) / 25) ** 2)
    Rc = 2 * math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7))
    Sl = 1 + 0.015 * (Lbp - 50) ** 2 / math.sqrt(20 + (Lbp - 50) ** 2)
    Sc, Sh = 1 + 0.045 * Cbp, 1 + 0.015 * Cbp * T
    Rt = -math.sin(math.radians(2 * dtheta)) * Rc
    return math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh))


# Image helpers (Pillow + OpenCV, both present in every container)

def load_rgb(data: bytes, max_side: int = 2400) -> np.ndarray:
    from PIL import Image, ImageOps
    im = Image.open(io.BytesIO(data))
    im = ImageOps.exif_transpose(im).convert("RGB")
    w, h = im.size
    s = min(1.0, max_side / max(w, h))
    if s < 1.0:
        im = im.resize((max(1, round(w * s)), max(1, round(h * s))), Image.LANCZOS)
    return np.asarray(im, dtype=np.uint8).copy()


def to_jpeg(img: np.ndarray, quality: int = 90) -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(buf, "JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def to_png(img: np.ndarray) -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.fromarray(img.astype(np.uint8)).save(buf, "PNG", optimize=True)
    return buf.getvalue()


def resize_to(img: np.ndarray, w: int, h: int, nearest: bool = False) -> np.ndarray:
    import cv2
    if img.shape[1] == w and img.shape[0] == h:
        return img
    interp = cv2.INTER_NEAREST if nearest else (cv2.INTER_AREA if img.shape[1] > w else cv2.INTER_LINEAR)
    return cv2.resize(img, (w, h), interpolation=interp)


def mask_bbox_1000(mask: np.ndarray) -> Optional[list]:
    """[top, left, bottom, right] on FLUX 3's 0-1000 grid."""
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return None
    h, w = mask.shape
    return [int(ys.min() * 1000 / h), int(xs.min() * 1000 / w), int((ys.max() + 1) * 1000 / h), int((xs.max() + 1) * 1000 / w)]


# ============================================================================
# Auth: stateless session tokens and signed media URLs
# ============================================================================

_DEV_KEY = None


def signing_key() -> bytes:
    global _DEV_KEY
    k = env("SIGNING_KEY")
    if k:
        return k.encode()
    if _DEV_KEY is None:
        log.warning("SIGNING_KEY is not set; using an insecure development key")
        _DEV_KEY = b"terucon-dev-insecure-key"
    return _DEV_KEY


def _sig(msg: str, n: int = 32) -> str:
    return base64.urlsafe_b64encode(hmac.new(signing_key(), msg.encode(), hashlib.sha256).digest()).decode()[:n]


def session_token(sid: str) -> str:
    return _sig("session:" + sid)


def check_token(sid: str, token: str) -> bool:
    return bool(token) and hmac.compare_digest(session_token(sid), token)


def sign_media(key: str, ttl: int = 48 * 3600) -> tuple:
    exp = int(now()) + ttl
    return exp, _sig(f"media:{key}:{exp}", 24)


def check_media(key: str, exp: str, sig: str) -> bool:
    try:
        if int(exp) < now():
            return False
    except (TypeError, ValueError):
        return False
    return bool(sig) and hmac.compare_digest(_sig(f"media:{key}:{exp}", 24), sig)


def media_url(base: str, key: str) -> str:
    exp, sig = sign_media(key)
    return f"{base.rstrip('/')}/media/{key}?exp={exp}&sig={sig}"


def materialize(obj: Any, base: str) -> Any:
    """Turn every 'xxx_mediakey' field into a signed 'xxx' URL for the browser."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k.endswith("_mediakey"):
                out[k[: -len("_mediakey")]] = media_url(base, v) if v else ""
            else:
                out[k] = materialize(v, base)
        return out
    if isinstance(obj, list):
        return [materialize(x, base) for x in obj]
    return obj


# ============================================================================
# Media storage (a directory; on Modal it is a Volume mounted at DATA_DIR)
# ============================================================================

class Media:
    def __init__(self, root: str, on_write: Optional[Callable] = None, on_miss: Optional[Callable] = None):
        self.root = root
        self.on_write = on_write
        self.on_miss = on_miss
        os.makedirs(os.path.join(root, "media"), exist_ok=True)

    def _path(self, key: str) -> str:
        if ".." in key or key.startswith("/"):
            raise ValueError("bad media key")
        return os.path.join(self.root, "media", key)

    def put(self, key: str, data: bytes) -> str:
        p = self._path(key)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, p)
        if self.on_write:
            try:
                self.on_write()
            except Exception as e:  # pragma: no cover
                log.warning("media commit failed: %s", e)
        return key

    def get(self, key: str) -> Optional[bytes]:
        p = self._path(key)
        if not os.path.exists(p) and self.on_miss:
            try:
                self.on_miss()
            except Exception as e:  # pragma: no cover
                log.warning("media reload failed: %s", e)
        if not os.path.exists(p):
            return None
        with open(p, "rb") as f:
            return f.read()

    def put_npz(self, key: str, **arrays) -> str:
        buf = io.BytesIO()
        np.savez_compressed(buf, **arrays)
        return self.put(key, buf.getvalue())

    def get_npz(self, key: str) -> Optional[dict]:
        data = self.get(key)
        if data is None:
            return None
        with np.load(io.BytesIO(data), allow_pickle=False) as z:
            return {k: z[k] for k in z.files}


def content_type_for(key: str) -> str:
    k = key.lower()
    if k.endswith(".png"):
        return "image/png"
    if k.endswith(".jpg") or k.endswith(".jpeg"):
        return "image/jpeg"
    if k.endswith(".webp"):
        return "image/webp"
    if k.endswith(".json"):
        return "application/json"
    return "application/octet-stream"


# ============================================================================
# Store: sessions, events, briefs, quotes, catalogue
# ============================================================================

def _set_path(doc: dict, path: str, value: Any) -> None:
    parts = path.split(".")
    cur = doc
    for p in parts[:-1]:
        if not isinstance(cur.get(p), dict):
            cur[p] = {}
        cur = cur[p]
    cur[parts[-1]] = value


def _get_path(doc: dict, path: str, default=None):
    cur = doc
    for p in path.split("."):
        if not isinstance(cur, dict) or p not in cur:
            return default
        cur = cur[p]
    return cur


class Store:
    """Interface. MemoryStore for local runs, MongoStore in production."""

    def create_session(self, door: str) -> dict: ...
    def get_session(self, sid: str) -> Optional[dict]: ...
    def set(self, sid: str, updates: dict) -> None: ...
    def claim(self, sid: str, path: str) -> bool: ...
    def add_event(self, sid: str, name: str, data: dict) -> int: ...
    def events_after(self, sid: str, after: int, limit: int = 200) -> list: ...
    def save_brief(self, sid: str, brief: dict) -> Optional[int]: ...
    def latest_brief(self, sid: str) -> Optional[dict]: ...
    def add_quote(self, sid: str, body: dict) -> str: ...
    def list_quotes(self, limit: int = 100) -> list: ...
    def get_catalogue(self) -> Optional[dict]: ...
    def put_catalogue(self, cat: dict) -> None: ...


class MemoryStore(Store):
    def __init__(self):
        self.lock = threading.RLock()
        self.sessions: dict = {}
        self.events: dict = {}
        self.briefs: dict = {}
        self.quotes: list = []
        self.catalogue: Optional[dict] = None

    def create_session(self, door):
        sid = uuid.uuid4().hex
        doc = {"_id": sid, "door": door, "created": now(), "seq": 0, "brief_version": 0, "client_rev": 0}
        with self.lock:
            self.sessions[sid] = doc
            self.events[sid] = []
            self.briefs[sid] = []
        return copy.deepcopy(doc)

    def get_session(self, sid):
        with self.lock:
            d = self.sessions.get(sid)
            return copy.deepcopy(d) if d else None

    def set(self, sid, updates):
        with self.lock:
            d = self.sessions.get(sid)
            if d is None:
                return
            for k, v in updates.items():
                _set_path(d, k, copy.deepcopy(v))

    def claim(self, sid, path):
        with self.lock:
            d = self.sessions.get(sid)
            if d is None or _get_path(d, path):
                return False
            _set_path(d, path, True)
            return True

    def add_event(self, sid, name, data):
        with self.lock:
            d = self.sessions.get(sid)
            if d is None:
                return 0
            d["seq"] += 1
            self.events[sid].append({"seq": d["seq"], "name": name, "data": copy.deepcopy(data), "ts": now()})
            return d["seq"]

    def events_after(self, sid, after, limit=200):
        with self.lock:
            return [copy.deepcopy(e) for e in self.events.get(sid, []) if e["seq"] > after][:limit]

    def save_brief(self, sid, brief):
        with self.lock:
            d = self.sessions.get(sid)
            if d is None:
                return None
            rev = int(brief.get("client_rev") or 0)
            if rev and rev < d.get("client_rev", 0):
                return None
            d["client_rev"] = max(rev, d.get("client_rev", 0))
            d["brief_version"] += 1
            v = d["brief_version"]
            self.briefs[sid].append({"version": v, "brief": copy.deepcopy(brief), "ts": now()})
            return v

    def latest_brief(self, sid):
        with self.lock:
            b = self.briefs.get(sid) or []
            return copy.deepcopy(b[-1]) if b else None

    def add_quote(self, sid, body):
        q = {"_id": new_id("q"), "sid": sid, "body": copy.deepcopy(body), "ts": now()}
        with self.lock:
            self.quotes.append(q)
        return q["_id"]

    def list_quotes(self, limit=100):
        with self.lock:
            return copy.deepcopy(self.quotes[-limit:][::-1])

    def get_catalogue(self):
        with self.lock:
            return copy.deepcopy(self.catalogue)

    def put_catalogue(self, cat):
        with self.lock:
            self.catalogue = copy.deepcopy(cat)


class MongoStore(Store):
    def __init__(self, uri: str, db: str):
        import pymongo
        self.pm = pymongo
        self.client = pymongo.MongoClient(uri, serverSelectionTimeoutMS=8000, connect=False)
        self.db = self.client[db]
        self.sessions = self.db["sessions"]
        self.events = self.db["events"]
        self.briefs = self.db["briefs"]
        self.quotes = self.db["quotes"]
        self.meta = self.db["meta"]
        self._indexed = False

    def _ensure_indexes(self):
        if self._indexed:
            return
        try:
            self.events.create_index([("sid", 1), ("seq", 1)], unique=True)
            self.briefs.create_index([("sid", 1), ("version", -1)])
            ttl = int(float(env("SESSION_TTL_DAYS")) * 86400)
            self.events.create_index("ts_date", expireAfterSeconds=ttl)
            self.sessions.create_index("created_date", expireAfterSeconds=ttl)
        except Exception as e:  # pragma: no cover
            log.warning("index creation: %s", e)
        self._indexed = True

    def create_session(self, door):
        self._ensure_indexes()
        import datetime as dt
        sid = uuid.uuid4().hex
        doc = {"_id": sid, "door": door, "created": now(), "created_date": dt.datetime.utcnow(),
               "seq": 0, "brief_version": 0, "client_rev": 0}
        self.sessions.insert_one(doc)
        doc.pop("created_date", None)
        return doc

    def get_session(self, sid):
        d = self.sessions.find_one({"_id": sid})
        if d:
            d.pop("created_date", None)
        return d

    def set(self, sid, updates):
        if updates:
            self.sessions.update_one({"_id": sid}, {"$set": updates})

    def claim(self, sid, path):
        r = self.sessions.update_one({"_id": sid, path: {"$ne": True}}, {"$set": {path: True}})
        return r.modified_count == 1

    def add_event(self, sid, name, data):
        import datetime as dt
        d = self.sessions.find_one_and_update({"_id": sid}, {"$inc": {"seq": 1}},
                                              return_document=self.pm.ReturnDocument.AFTER, projection={"seq": 1})
        if not d:
            return 0
        self.events.insert_one({"sid": sid, "seq": d["seq"], "name": name, "data": data,
                                "ts": now(), "ts_date": dt.datetime.utcnow()})
        return d["seq"]

    def events_after(self, sid, after, limit=200):
        cur = self.events.find({"sid": sid, "seq": {"$gt": after}}, {"_id": 0, "ts_date": 0}).sort("seq", 1).limit(limit)
        return list(cur)

    def save_brief(self, sid, brief):
        rev = int(brief.get("client_rev") or 0)
        q = {"_id": sid}
        if rev:
            q["client_rev"] = {"$lte": rev}
        d = self.sessions.find_one_and_update(q, {"$inc": {"brief_version": 1}, "$max": {"client_rev": rev}},
                                              return_document=self.pm.ReturnDocument.AFTER, projection={"brief_version": 1})
        if not d:
            return None
        v = d["brief_version"]
        self.briefs.insert_one({"sid": sid, "version": v, "brief": brief, "ts": now()})
        return v

    def latest_brief(self, sid):
        d = self.briefs.find_one({"sid": sid}, {"_id": 0}, sort=[("version", -1)])
        return d

    def add_quote(self, sid, body):
        qid = new_id("q")
        self.quotes.insert_one({"_id": qid, "sid": sid, "body": body, "ts": now()})
        return qid

    def list_quotes(self, limit=100):
        return list(self.quotes.find({}).sort("ts", -1).limit(limit))

    def get_catalogue(self):
        d = self.meta.find_one({"_id": "catalogue"})
        return d.get("value") if d else None

    def put_catalogue(self, cat):
        self.meta.update_one({"_id": "catalogue"}, {"$set": {"value": cat, "ts": now()}}, upsert=True)


# ============================================================================
# Catalogue (seeded from the frontend's lists; Terucon admins replace it)
# ============================================================================

# Rate bands in INR per sq ft, per tier [Value-Smart, Balanced, Signature, Bespoke],
# copied from the frontend's RATES table. Placeholders until Terucon sends real rates.
DEFAULT_RATES = {
    "acp": [[200, 260], [260, 360], [380, 520], [550, 750]],
    "glass": [[350, 480], [480, 700], [700, 1000], [1000, 1500]],
    "aluminium": [[300, 450], [450, 650], [650, 950], [950, 1400]],
    "metal": [[450, 650], [650, 950], [950, 1500], [1500, 2500]],
    "stone": [[250, 350], [350, 500], [500, 750], [750, 1200]],
    "pustone": [[220, 300], [300, 420], [420, 550], [550, 750]],
    "hpl": [[380, 480], [480, 600], [600, 750], [750, 950]],
    "grc": [[350, 480], [480, 700], [700, 1100], [1100, 1800]],
    "terracotta": [[350, 500], [580, 780], [780, 1000], [1000, 1400]],
    "wood": [[280, 380], [380, 520], [520, 720], [720, 1000]],
}

SYSTEM_INFO = {
    # key: (label, default module width m, module height m, default joint mm, texture kind, family)
    "acp": ("ACP panels", 1.22, 2.44, 10, "solid", "panel"),
    "glass": ("Glass", 1.2, 3.0, 0, "glass", "glass"),
    "aluminium": ("Aluminium fins and louvers", 0.6, 3.0, 0, "fins", "metal"),
    "metal": ("Perforated metal", 1.0, 2.0, 6, "perforated", "metal"),
    "stone": ("Natural stone", 0.6, 1.2, 6, "stone", "stone"),
    "pustone": ("PU stone panels", 1.2, 0.6, 4, "stone", "stone"),
    "hpl": ("HPL panels", 1.3, 3.05, 8, "solid", "panel"),
    "grc": ("GRC panels", 1.2, 1.2, 10, "grc", "masonry"),
    "terracotta": ("Terracotta baguettes", 0.15, 1.2, 0, "baguette", "masonry"),
    "wood": ("Wood-look battens", 0.15, 3.0, 0, "battens", "wood"),
}


def _p(pid, name, system, hexv, finish="solid", tier=1, kind=None):
    return {"id": pid, "name": name, "system": system, "hex": hexv, "finish": finish, "tier": tier,
            "type": f"{SYSTEM_INFO[system][0]} · {finish}", "img_key": "", "kind": kind or SYSTEM_INFO[system][4]}


def default_catalogue() -> dict:
    products = [
        _p("TIPL-SB826", "Naxian White", "acp", "#D7D1C7", "solid", 1),
        _p("TIPL-SB825", "Williams Grey", "acp", "#BAB5AD", "solid", 1),
        _p("TIPL-SB2006", "Gun Metal", "acp", "#3E3C3D", "metallic", 1),
        _p("TIPL-SB922", "Chester Oak", "acp", "#D8BD95", "wood", 1, "wood"),
        _p("TIPL-SB912", "Natural Walnut", "acp", "#937353", "wood", 2, "wood"),
        _p("TIPL-SB910", "American Walnut", "acp", "#833918", "wood", 2, "wood"),
        _p("TIPL-SB3001", "Fiery Copper", "acp", "#D29674", "metallic", 2),
        _p("TIPL-CMT6002", "Cortern Brown", "acp", "#8A3E1C", "textured", 2),
        _p("ACP-PUREWHITE", "Pure White", "acp", "#F1EFEA", "solid", 0),
        _p("ACP-GRAPHITE", "Graphite", "acp", "#2B2C2E", "solid", 1),
        _p("ACP-CHAMPAGNE", "Champagne", "acp", "#C9B48D", "metallic", 2),
        _p("GL-CLEAR", "Clear glass", "glass", "#cfdde1", "clear", 1),
        _p("GL-GREY", "Grey tinted glass", "glass", "#525a5f", "tinted", 1),
        _p("GL-BLUE", "Blue tinted glass", "glass", "#456f92", "tinted", 1),
        _p("GL-BRONZE", "Bronze tinted glass", "glass", "#6e5642", "tinted", 2),
        _p("GL-GREEN", "Green tinted glass", "glass", "#4f7c69", "tinted", 1),
        _p("AL-BRONZE", "Bronze anodised fins", "aluminium", "#5b4636", "anodised", 2),
        _p("AL-GRAPHITE", "Graphite powder-coat fins", "aluminium", "#3d3f42", "powder", 1),
        _p("AL-TEAK", "Teak wood-finish fins", "aluminium", "#a9744a", "wood", 2, "fins"),
        _p("MT-CORTEN", "Corten perforated screen", "metal", "#9a8162", "perforated", 2),
        _p("MT-CHARCOAL", "Charcoal perforated screen", "metal", "#3a3a3a", "perforated", 2),
        _p("ST-SANDSTONE", "Dholpur sandstone", "stone", "#c8b68f", "honed", 1),
        _p("ST-GRANITE", "Grey granite", "stone", "#8b8a87", "flamed", 2),
        _p("ST-MARBLE", "White marble", "stone", "#e8e4dc", "honed", 3),
        _p("PU-STACKED", "Stacked stone panel", "pustone", "#8a8278", "stacked", 1),
        _p("HPL-TEAK", "Teak HPL", "hpl", "#6e5a48", "wood", 2, "wood"),
        _p("HPL-SLATE", "Slate HPL", "hpl", "#55595c", "solid", 2),
        _p("GRC-IVORY", "Ivory GRC jaali", "grc", "#e3ddd1", "jaali", 2),
        _p("TC-RED", "Natural red terracotta", "terracotta", "#b5653d", "matte", 2),
        _p("TC-SAND", "Sand terracotta", "terracotta", "#c9a27a", "matte", 2),
        _p("WD-TEAK", "Teak battens", "wood", "#a9744a", "wood", 1),
        _p("WD-OAK", "Oak battens", "wood", "#c9a77b", "wood", 1),
        _p("WD-WALNUT", "Walnut battens", "wood", "#6e4a33", "wood", 2),
    ]
    systems = []
    for key, info in SYSTEM_INFO.items():
        systems.append({
            "key": key, "label": info[0], "module_m": [info[1], info[2]], "joint_mm": info[3],
            "rates_inr_sqft": DEFAULT_RATES[key],
            "products": [p for p in products if p["system"] == key],
        })
    palettes = [
        {"k": "warm-minimal", "l": "Warm minimal", "s": "Off-white with teak", "c": ["#E2DBCD", "#A9744A"], "codes": ["TIPL-SB826", "WD-TEAK"], "systems": ["acp", "wood", "hpl"]},
        {"k": "charcoal", "l": "Charcoal & champagne", "s": "Deep grey, soft gold", "c": ["#3E3C3D", "#C9B48D"], "codes": ["TIPL-SB2006", "ACP-CHAMPAGNE"], "systems": ["acp", "aluminium"]},
        {"k": "sandstone", "l": "Sandstone calm", "s": "Beige stone, bronze", "c": ["#C8B68F", "#7A5A3A"], "codes": ["ST-SANDSTONE", "AL-BRONZE"], "systems": ["stone", "aluminium", "acp"]},
        {"k": "urban", "l": "Urban grey", "s": "Dove grey, graphite", "c": ["#9A9B9A", "#2B2C2E"], "codes": ["TIPL-SB825", "ACP-GRAPHITE"], "systems": ["acp", "hpl", "metal"]},
        {"k": "earth", "l": "Terracotta earth", "s": "Baked red, ivory", "c": ["#B5653D", "#EBE2D0"], "codes": ["TC-RED", "GRC-IVORY"], "systems": ["terracotta", "grc", "acp"]},
        {"k": "mono", "l": "Monochrome", "s": "Pure white, jet black", "c": ["#F1EFEA", "#151515"], "codes": ["ACP-PUREWHITE", "ACP-GRAPHITE"], "systems": ["acp", "hpl"]},
        {"k": "sage", "l": "Sage & oak", "s": "Soft green, light oak", "c": ["#8A9A84", "#D8BD95"], "codes": [None, "TIPL-SB922"], "systems": ["acp", "wood"]},
    ]
    shades = {s["key"]: [{"code": p["id"], "name": p["name"], "hex": p["hex"]} for p in s["products"]] for s in systems}
    return {"version": "seed-2026-11-28", "systems": systems, "shades": shades, "palettes": palettes,
            "gallery": default_gallery()}


def default_gallery() -> list:
    """The four inspiration cards the frontend ships (its INSPO list). The id is the frontend's gallery key and
    `read` is what reference_read reports for it, so a gallery pick never needs a model call."""
    def g(gid, label, palette, style, systems, finish, pattern, has_glass):
        return {"id": gid, "label": label, "read": {
            "palette": palette, "style": style, "systems": [{"key": k, "sub": s} for k, s in systems],
            "finish": finish, "pattern": pattern, "has_glass": has_glass, "source": "gallery"}}
    return [
        g("glass-fins", "Glass with bronze fins", ["#525A5F", "#5B4636", "#D9D0C3"], "modern",
          [("glass", "curtain"), ("aluminium", "fins")], "metallic", "vertical", True),
        g("wood-stone", "Wood battens & sandstone", ["#F1EFEA", "#A9744A", "#C8B68F"], "contemporary",
          [("wood", None), ("stone", "sandstone")], "natural", "vertical", False),
        g("terracotta", "Terracotta baguettes", ["#B5653D", "#E3DDD1", "#6E5642"], "contemporary",
          [("terracotta", "baguettes"), ("glass", "curtain")], "matte", "horizontal", True),
        g("showroom", "Champagne ACP showroom", ["#C9B48D", "#5B4636", "#2B2C2E"], "premium",
          [("acp", None), ("glass", "structural"), ("aluminium", "fins")], "metallic", "none", True),
    ]


def catalogue_products(cat: dict) -> list:
    out = []
    for s in cat.get("systems", []):
        for p in s.get("products", []):
            q = dict(p)
            q.setdefault("system", s["key"])
            out.append(q)
    return out


def catalogue_system(cat: dict, key: str) -> dict:
    for s in cat.get("systems", []):
        if s.get("key") == key:
            return s
    info = SYSTEM_INFO.get(key, SYSTEM_INFO["acp"])
    return {"key": key, "label": info[0], "module_m": [info[1], info[2]], "joint_mm": info[3],
            "rates_inr_sqft": DEFAULT_RATES.get(key, DEFAULT_RATES["acp"]), "products": []}


def public_catalogue(cat: dict, base: str) -> dict:
    """Shape the frontend reads: products carry id, name, type, hex, img (signed URL or '')."""
    out = {"version": cat.get("version"), "systems": [], "shades": cat.get("shades", {}), "palettes": cat.get("palettes", [])}
    for s in cat.get("systems", []):
        prods = []
        for p in s.get("products", []):
            prods.append({"id": p["id"], "name": p["name"], "type": p.get("type", ""), "hex": p.get("hex", "#888"),
                          "img": media_url(base, p["img_key"]) if p.get("img_key") else "", "tier": p.get("tier", 1)})
        out["systems"].append({"key": s["key"], "label": s.get("label"), "products": prods})
    return out


# ============================================================================
# Perception: labels, instances, geometry, light
# ============================================================================

WORK_SIDE = 1600  # every array and render is produced at this long edge

OTHER, SKY, WALL, WINDOW, DOOR, RAILING, COLUMN, TREE, CAR, PERSON, SIGN, GROUND = range(12)
LABEL_NAMES = ["other", "sky", "wall", "window", "door", "railing", "column", "tree", "car", "person", "sign", "ground"]
BUILDING_LABELS = (WALL, WINDOW, DOOR, RAILING, COLUMN, SIGN)


def map_ade_label(name: str) -> int:
    n = name.lower()
    table = [
        (("windowpane", "window", "shutter"), WINDOW),
        (("door", "gate", "garage"), DOOR),
        (("railing", "bannister", "balustrade", "rail"), RAILING),
        (("column", "pillar"), COLUMN),
        (("signboard", "sign", "poster", "billboard"), SIGN),
        (("sky",), SKY),
        (("wall", "building", "house", "skyscraper", "tower", "edifice", "awning", "balcony"), WALL),
        (("tree", "palm", "plant", "grass", "flower", "bush"), TREE),
        (("car", "truck", "van", "bus", "bicycle", "minibike", "motorbike", "vehicle"), CAR),
        (("person", "individual"), PERSON),
        (("road", "sidewalk", "pavement", "floor", "earth", "ground", "path", "field", "dirt"), GROUND),
    ]
    for keys, lab in table:
        if any(k in n for k in keys):
            return lab
    return OTHER


class PerceptionEngine:
    """Loads the open models once per GPU container. Every model is optional."""

    def __init__(self, load: bool = True):
        self.status: dict = {}
        self.device = "cpu"
        self._of = self._sam = self._moge = self._da3 = self._mari = None
        self._of_lut = None
        if load:
            self.load_all()

    # ---------------------------------------------------------------- loading
    def load_all(self):
        try:
            import torch
            self.device = "cuda" if torch.cuda.is_available() else "cpu"
        except Exception as e:
            self.status["torch"] = f"missing: {e}"
            return
        self._try("oneformer", self._load_oneformer)
        if env_on("ENABLE_SAM"):
            self._try("sam", self._load_sam)
        self._try("moge", self._load_moge)
        if env_on("ENABLE_DA3"):
            self._try("da3", self._load_da3)
        if env_on("ENABLE_MARIGOLD"):
            self._try("marigold", self._load_marigold)

    def to_cuda(self):
        """Move CPU-loaded models onto CUDA after restoring a CPU memory snapshot."""
        if self.device == "cuda":
            return
        try:
            import torch
            if not torch.cuda.is_available():
                return
        except Exception:
            return
        for attr in ("_of", "_sam"):
            pair = getattr(self, attr, None)
            if pair is not None:
                try:
                    proc, model = pair
                    setattr(self, attr, (proc, model.to("cuda")))
                except Exception as e:
                    log.warning("moving %s to cuda failed: %s", attr, e)
        for attr in ("_moge", "_da3"):
            model = getattr(self, attr, None)
            if model is not None:
                try:
                    setattr(self, attr, model.to("cuda"))
                except Exception as e:
                    log.warning("moving %s to cuda failed: %s", attr, e)
        if self._mari is not None:
            try:
                import torch
                try:
                    self._mari = self._mari.to("cuda", torch.float16)
                except Exception:
                    self._mari = self._mari.to("cuda")
            except Exception as e:
                log.warning("moving marigold to cuda failed: %s", e)
        self.device = "cuda"

    def _try(self, name, fn):
        t = now()
        try:
            fn()
            self.status[name] = f"ok ({now() - t:.1f}s)"
        except Exception as e:
            self.status[name] = f"failed: {type(e).__name__}: {e}"
            log.warning("model %s failed to load: %s", name, e)

    def _hf_token(self):
        return env("HF_TOKEN") or None

    def _load_oneformer(self):
        from transformers import OneFormerForUniversalSegmentation, OneFormerProcessor
        mid = env("ONEFORMER_MODEL")
        proc = OneFormerProcessor.from_pretrained(mid)
        model = OneFormerForUniversalSegmentation.from_pretrained(mid).to(self.device).eval()
        id2label = model.config.id2label
        lut = np.zeros(max(int(k) for k in id2label) + 1, dtype=np.uint8)
        for k, name in id2label.items():
            lut[int(k)] = map_ade_label(name)
        self._of, self._of_lut = (proc, model), lut

    def _load_sam(self):
        from transformers import Sam3Model, Sam3Processor
        mid = env("SAM_MODEL")
        proc = Sam3Processor.from_pretrained(mid, token=self._hf_token())
        model = Sam3Model.from_pretrained(mid, token=self._hf_token()).to(self.device).eval()
        self._sam = (proc, model)

    def _load_moge(self):
        mid = env("MOGE_MODEL")
        MoGeModel = None
        mods = ["moge.model.v3", "moge.model.v2", "moge.model.v1"] if "moge-3" in mid.lower() else ["moge.model.v2", "moge.model.v1"]
        last = None
        for m in mods:
            try:
                MoGeModel = __import__(m, fromlist=["MoGeModel"]).MoGeModel
                break
            except Exception as e:
                last = e
        if MoGeModel is None:
            raise RuntimeError(f"moge import failed: {last}")
        self._moge = MoGeModel.from_pretrained(mid).to(self.device).eval()

    def _load_da3(self):
        from depth_anything_3.api import DepthAnything3
        self._da3 = DepthAnything3.from_pretrained(env("DA3_MODEL")).to(self.device)

    def _load_marigold(self):
        import torch
        from diffusers import MarigoldIntrinsicsPipeline
        mid = env("MARIGOLD_MODEL")
        dtype = torch.float16 if self.device == "cuda" else torch.float32
        try:
            pipe = MarigoldIntrinsicsPipeline.from_pretrained(mid, variant="fp16", torch_dtype=dtype)
        except Exception:
            pipe = MarigoldIntrinsicsPipeline.from_pretrained(mid, torch_dtype=dtype)
        self._mari = pipe.to(self.device)

    # -------------------------------------------------------------- inference
    def semantic(self, img: np.ndarray) -> Optional[np.ndarray]:
        if not self._of:
            return None
        try:
            import torch
            from PIL import Image
            proc, model = self._of
            inputs = proc(images=Image.fromarray(img), task_inputs=["semantic"], return_tensors="pt")
            inputs = {k: (v.to(self.device) if hasattr(v, "to") else v) for k, v in inputs.items()}
            with torch.no_grad():
                out = model(**inputs)
            seg = proc.post_process_semantic_segmentation(out, target_sizes=[(img.shape[0], img.shape[1])])[0]
            seg = seg.cpu().numpy().astype(np.int64)
            return self._of_lut[np.clip(seg, 0, len(self._of_lut) - 1)]
        except Exception as e:
            log.warning("oneformer inference failed: %s", e)
            return None

    def instances(self, img: np.ndarray, prompts: list) -> dict:
        if not self._sam:
            return {}
        out = {}
        try:
            import torch
            from PIL import Image
            proc, model = self._sam
            pil = Image.fromarray(img)
            for p in prompts:
                inputs = proc(images=pil, text=p, return_tensors="pt").to(self.device)
                with torch.no_grad():
                    o = model(**inputs)
                res = proc.post_process_instance_segmentation(
                    o, threshold=0.45, mask_threshold=0.5, target_sizes=inputs.get("original_sizes").tolist())[0]
                masks = res["masks"].cpu().numpy().astype(bool)
                scores = res["scores"].cpu().numpy()
                out[p] = [m for m, s in zip(masks, scores) if float(s) >= 0.45]
        except Exception as e:
            log.warning("sam inference failed: %s", e)
        return out

    def geometry(self, img: np.ndarray) -> Optional[dict]:
        if not self._moge:
            return None
        try:
            import torch
            t = torch.tensor(img / 255.0, dtype=torch.float32, device=self.device).permute(2, 0, 1)
            with torch.no_grad():
                o = self._moge.infer(t)
            pts = o["points"].float().cpu().numpy()
            valid = o["mask"].cpu().numpy() > 0.5 if "mask" in o else np.isfinite(pts).all(-1)
            K = o["intrinsics"].float().cpu().numpy() if "intrinsics" in o else None
            depth = o["depth"].float().cpu().numpy() if "depth" in o else pts[..., 2]
            nrm = o["normal"].float().cpu().numpy() if "normal" in o else None
            return {"points": pts, "valid": valid & np.isfinite(pts).all(-1), "K": K, "depth": depth, "normal": nrm}
        except Exception as e:
            log.warning("moge inference failed: %s", e)
            return None

    def metric_depth(self, img: np.ndarray, focal_px: Optional[float]) -> Optional[np.ndarray]:
        """Depth Anything 3 Metric. Its README converts canonical output with
        metric = focal * output / 300; treated as a second opinion only."""
        if not self._da3 or not focal_px:
            return None
        try:
            from PIL import Image
            pred = self._da3.inference([Image.fromarray(img)])
            d = np.asarray(pred.depth)[0].astype(np.float32)
            scale_x = d.shape[1] / img.shape[1]
            d = d * (focal_px * scale_x) / 300.0
            return resize_to(d, img.shape[1], img.shape[0])
        except Exception as e:
            log.warning("da3 inference failed: %s", e)
            return None

    def light(self, img: np.ndarray) -> Optional[dict]:
        if not self._mari:
            return None
        try:
            from PIL import Image
            out = self._mari(Image.fromarray(img))
            vis = self._mari.image_processor.visualize_intrinsics(out.prediction, self._mari.target_properties)
            v = vis[0]
            alb = np.asarray(v["albedo"].convert("RGB"))
            sh = np.asarray(v["shading"].convert("L")).astype(np.float32) / 255.0
            return {"albedo": resize_to(alb, img.shape[1], img.shape[0]), "shading": resize_to(sh, img.shape[1], img.shape[0])}
        except Exception as e:
            log.warning("marigold inference failed: %s", e)
            return None


# ---------------------------------------------------------------- heuristics

def heuristic_semantic(img: np.ndarray) -> np.ndarray:
    """Classical fallback used when OneFormer is unavailable (and in local tests)."""
    import cv2
    h, w = img.shape[:2]
    hsv = cv2.cvtColor(img, cv2.COLOR_RGB2HSV)
    lab = np.zeros((h, w), np.uint8)
    lab[:] = WALL
    # sky: blue or very bright grey, low texture, connected to the top edge, not crossing strong edges
    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    tex = cv2.GaussianBlur(np.abs(cv2.Laplacian(gray.astype(np.float32), cv2.CV_32F)), (0, 0), 3)
    edges = cv2.dilate(cv2.Canny(cv2.GaussianBlur(gray, (5, 5), 0), 20, 60), np.ones((3, 3), np.uint8)) > 0
    hh, ss, vv = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    skyish = ((hh >= 90) & (hh <= 130) & (ss > 25) & (vv > 110)) | ((ss < 22) & (vv > 205))
    cand = (skyish & (tex < 8) & ~edges).astype(np.uint8)
    n, cc = cv2.connectedComponents(cand)
    top_ids = set(np.unique(cc[0, :])) - {0}
    for i in top_ids:
        lab[cc == i] = SKY
    # ground: bottom strip, grown upward while rows stay close to the road colour across the full width
    g0 = int(h * 0.94)
    ref = np.median(img[g0:].reshape(-1, 3), axis=0).astype(np.float32)
    top = g0
    for y in range(g0 - 1, int(h * 0.75), -1):
        row = img[y].astype(np.float32)
        if np.mean(np.abs(row - ref).sum(-1) < 36) > 0.9:
            top = y
        else:
            break
    lab[top:, :] = GROUND
    # windows: dark compact blobs inside the wall
    v = hsv[..., 2].astype(np.float32)
    local = cv2.GaussianBlur(v, (0, 0), max(4, w / 60))
    dark = ((local - v) > 22) & (lab == WALL)
    dark = cv2.morphologyEx(dark.astype(np.uint8), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    n, cc, stats, _ = cv2.connectedComponentsWithStats(dark)
    for i in range(1, n):
        x, y, bw, bh, area = stats[i]
        if area < (h * w) * 0.0004 or area > (h * w) * 0.08:
            continue
        if area / float(bw * bh) < 0.55:
            continue
        col = lab[:, min(w - 1, x + bw // 2)]
        wall_rows = np.flatnonzero(col == WALL)
        wall_bottom = wall_rows.max() if wall_rows.size else h
        label = DOOR if (y + bh >= wall_bottom - 0.035 * h and bh > bw * 1.6) else WINDOW
        lab[y:y + bh, x:x + bw][cc[y:y + bh, x:x + bw] == i] = label
        lab[y:y + bh, x:x + bw][(lab[y:y + bh, x:x + bw] == WALL)] = label  # fill the rectangle
    return lab


def wall_light(gray: np.ndarray, wall: np.ndarray) -> np.ndarray:
    """Low-frequency light on the wall only (normalised convolution), so dark windows do not leave halos."""
    import cv2
    sig = max(3.0, gray.shape[1] / 40)
    m = wall.astype(np.float32)
    num = cv2.GaussianBlur(gray * m, (0, 0), sig)
    den = cv2.GaussianBlur(m, (0, 0), sig)
    fill = float(np.median(gray[wall])) if wall.any() else float(np.median(gray))
    return np.where(den > 0.05, num / np.maximum(den, 1e-6), fill).astype(np.float32)


def components(mask: np.ndarray, min_area: int = 30) -> list:
    import cv2
    n, cc, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8))
    return [cc == i for i in range(1, n) if stats[i][4] >= min_area]


def building_region(labels: np.ndarray) -> np.ndarray:
    import cv2
    m = np.isin(labels, BUILDING_LABELS).astype(np.uint8)
    k = max(3, int(min(labels.shape) * 0.01) | 1)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
    n, cc, stats, _ = cv2.connectedComponentsWithStats(m)
    if n <= 1:
        return m.astype(bool)
    total = m.sum()
    keep = np.zeros_like(m, bool)
    for i in range(1, n):
        if stats[i][4] >= 0.03 * total:
            keep |= cc == i
    # fill holes (windows enclosed by wall)
    inv = (~keep).astype(np.uint8)
    n2, cc2 = cv2.connectedComponents(inv)
    border = set(np.unique(np.concatenate([cc2[0], cc2[-1], cc2[:, 0], cc2[:, -1]])))
    for i in range(1, n2):
        if i not in border:
            keep |= cc2 == i
    return keep


# ============================================================================
# Measurement: wall planes, plane coordinates, metric areas, scale checks
# ============================================================================

def fit_plane_ransac(P: np.ndarray, iters: int = 250, thresh: float = 0.06, rng=None) -> Optional[tuple]:
    if P.shape[0] < 50:
        return None
    rng = rng or np.random.default_rng(0)
    best, best_in = None, 0
    scale = float(np.median(np.linalg.norm(P, axis=1))) or 1.0
    th = thresh * max(1.0, scale / 10.0)
    for _ in range(iters):
        s = P[rng.choice(P.shape[0], 3, replace=False)]
        n = np.cross(s[1] - s[0], s[2] - s[0])
        nn = np.linalg.norm(n)
        if nn < 1e-9:
            continue
        n /= nn
        d = np.abs((P - s[0]) @ n)
        inl = int((d < th).sum())
        if inl > best_in:
            best_in, best = inl, (n, s[0])
    if best is None:
        return None
    n, p0 = best
    inl = np.abs((P - p0) @ n) < th
    Q = P[inl]
    c = Q.mean(0)
    _, _, vt = np.linalg.svd(Q - c, full_matrices=False)
    n = vt[-1]
    if n @ c > 0:  # point the normal toward the camera at the origin
        n = -n
    return n, c, float(inl.mean())


def plane_axes(n: np.ndarray, up: Optional[np.ndarray] = None) -> tuple:
    up = np.array([0.0, -1.0, 0.0]) if up is None else up  # camera y points down in OpenCV/MoGe convention
    ev = up - (up @ n) * n
    if np.linalg.norm(ev) < 1e-6:
        ev = np.array([0.0, 0.0, 1.0]) - n[2] * n
    ev /= np.linalg.norm(ev)
    eu = np.cross(ev, n)
    eu /= np.linalg.norm(eu)
    if eu[0] < 0:
        eu = -eu
    return eu, ev


def wall_up(normals: list) -> Optional[np.ndarray]:
    """World vertical in camera coordinates, from the fitted wall planes (walls are vertical). Two walls meet along
    it. With one wall, the camera's x axis is taken as level (phone photos are held without roll), so vertical is
    the direction in the wall perpendicular to it. None when the planes do not look like walls."""
    def oriented(v):
        nv = float(np.linalg.norm(v))
        if nv < 0.3:
            return None
        v = v / nv
        v = -v if v[1] > 0 else v  # camera y points down
        return v if -v[1] > 0.8 else None  # within ~37 degrees of the camera's up
    if len(normals) >= 2:
        v = oriented(np.cross(normals[0], normals[1]))
        if v is not None:
            return v
    return oriented(np.cross(normals[0], np.array([1.0, 0.0, 0.0]))) if normals else None


def plane_uv(points: np.ndarray, valid: np.ndarray, wall: np.ndarray) -> Optional[dict]:
    """Fit up to two wall planes; return per-pixel (u, v) in metres on the plane each pixel belongs to."""
    h, w = valid.shape
    sel = valid & wall
    idx = np.flatnonzero(sel)
    if idx.size < 200:
        return None
    rng = np.random.default_rng(1)
    pts = points.reshape(-1, 3)
    sample = rng.choice(idx, min(6000, idx.size), replace=False)
    fit1 = fit_plane_ransac(pts[sample], rng=rng)
    if fit1 is None:
        return None
    planes = [fit1]
    n1, c1, _ = fit1
    dist1 = np.abs((pts[idx] - c1) @ n1)
    out_idx = idx[dist1 > 1.0]
    if out_idx.size > 0.2 * idx.size:
        fit2 = fit_plane_ransac(pts[rng.choice(out_idx, min(4000, out_idx.size), replace=False)], rng=rng)
        if fit2 is not None and abs(fit2[0] @ n1) < 0.9:
            planes.append(fit2)
    plane_id = np.full(h * w, -1, np.int8)
    U = np.full(h * w, np.nan, np.float32)
    V = np.full(h * w, np.nan, np.float32)
    vidx = np.flatnonzero(valid)
    best_d = np.full(vidx.size, np.inf)
    for k, (n, c, _) in enumerate(planes):
        d = np.abs((pts[vidx] - c) @ n)
        better = d < best_d
        best_d[better] = d[better]
        plane_id[vidx[better]] = k
    # Height axis and origin shared by both walls. With the camera's own "up", a camera pitched up to take in a tall
    # building tilts the height axis on an oblique wall, and each wall measured height from its own centre: floor
    # bands jumped a storey at the corner and sloped across the side wall. Two walls meet along the true vertical.
    up = wall_up([p[0] for p in planes])
    origin = planes[0][1]
    for k, (n, c, _) in enumerate(planes):
        eu, ev = plane_axes(n, up)
        ii = vidx[plane_id[vidx] == k]
        U[ii] = (pts[ii] - c) @ eu
        V[ii] = (pts[ii] - origin) @ ev
    return {"u": U.reshape(h, w), "v": V.reshape(h, w), "plane_id": plane_id.reshape(h, w),
            "planes": [{"normal": p[0].tolist(), "center": p[1].tolist(), "inliers": p[2]} for p in planes]}


def pixel_area_map(u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Square metres covered by each pixel, from the Jacobian of the plane coordinates."""
    import cv2
    ok = np.isfinite(u) & np.isfinite(v)
    if ok.sum() < 100:
        return np.zeros_like(u, np.float32)
    uf = np.where(ok, u, 0).astype(np.float32)
    vf = np.where(ok, v, 0).astype(np.float32)
    wgt = cv2.GaussianBlur(ok.astype(np.float32), (0, 0), 1.5) + 1e-6
    us = cv2.GaussianBlur(uf, (0, 0), 1.5) / wgt
    vs = cv2.GaussianBlur(vf, (0, 0), 1.5) / wgt
    uy, ux = np.gradient(us)
    vy, vx = np.gradient(vs)
    a = np.abs(ux * vy - uy * vx)
    a[~ok] = 0
    cap = np.percentile(a[ok], 99) * 3 if ok.any() else 0
    return np.minimum(a, cap).astype(np.float32)


def fallback_uv(building: np.ndarray, metres_per_px: float) -> dict:
    h, w = building.shape
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    rows = np.flatnonzero(building.any(1))
    bottom = rows.max() if rows.size else h - 1
    return {"u": xs * metres_per_px, "v": (bottom - ys) * metres_per_px,
            "plane_id": np.zeros((h, w), np.int8), "planes": []}


def weighted_median(values: list, weights: list) -> float:
    order = np.argsort(values)
    v = np.asarray(values)[order]
    wt = np.asarray(weights, dtype=float)[order]
    c = np.cumsum(wt)
    return float(v[np.searchsorted(c, c[-1] / 2.0)])


def floor_bands(v_bottom: float, v_top: float, floors: int, parapet: float = 0.9) -> list:
    floors = max(1, int(floors))
    usable = max(1.0, (v_top - v_bottom) - parapet)
    fh = usable / (floors - 1 + 1.15)
    bands, cur = [], v_bottom
    for i in range(floors):
        hgt = fh * (1.15 if i == 0 else 1.0)
        bands.append([cur, cur + hgt])
        cur += hgt
    return bands


def count_floors_from_windows(window_masks: list, V: np.ndarray, gap: float = 1.6) -> Optional[int]:
    cents = []
    for m in window_masks:
        vv = V[m & np.isfinite(V)]
        if vv.size > 10:
            cents.append(float(np.median(vv)))
    if len(cents) < 2:
        return None
    cents.sort()
    groups = 1 + sum(1 for a, b in zip(cents, cents[1:]) if b - a > gap)
    return groups


def measure(labels: np.ndarray, building: np.ndarray, geo: Optional[dict], door_masks: list, window_masks: list,
            facts_floors: Optional[int], da3_depth: Optional[np.ndarray], user_width: Optional[float] = None,
            user_floors: Optional[int] = None) -> dict:
    h, w = labels.shape
    wall = (labels == WALL) & building
    uvd = plane_uv(geo["points"], geo["valid"], wall) if geo else None
    sources = []
    if uvd is None:
        rows = np.flatnonzero(building.any(1))
        bh_px = (rows.max() - rows.min()) if rows.size else h
        fl = user_floors or facts_floors or 3
        mpp = (fl * 3.1 + 0.9) / max(bh_px, 1)
        uvd = fallback_uv(building, mpp)
        sources.append(("storey_prior", 1.0, 0.5))
    else:
        sources.append(("moge", 1.0, 1.0))
    U, V = uvd["u"], uvd["v"]
    bmask = building & np.isfinite(U) & np.isfinite(V)
    if bmask.sum() < 50:
        bmask = building
    u_lo, u_hi = (np.nanpercentile(U[bmask], [2, 98]) if bmask.any() else (0, 1))
    v_lo, v_hi = (np.nanpercentile(V[bmask], [2, 99]) if bmask.any() else (0, 1))
    width_raw, height_raw = float(u_hi - u_lo), float(v_hi - v_lo)

    if geo is not None and da3_depth is not None:
        m = wall & geo["valid"] & (da3_depth > 0)
        if m.sum() > 500:
            r = float(np.median(da3_depth[m] / np.maximum(geo["depth"][m], 1e-3)))
            if 0.5 < r < 2.0:
                sources.append(("depth_anything_3", r, 0.6))
    door_h = []
    for dm in door_masks:
        vv = V[dm & np.isfinite(V)]
        if vv.size > 20:
            hh = float(np.percentile(vv, 95) - np.percentile(vv, 5))
            if 1.0 < hh < 4.5:
                door_h.append(hh)
    if door_h:
        sources.append(("door_height", 2.1 / float(np.median(door_h)), 1.0))
    floors_detected = facts_floors or count_floors_from_windows(window_masks, V)
    if floors_detected and floors_detected >= 2 and height_raw > 0:
        storey = (height_raw - 0.9) / (floors_detected - 1 + 1.15)
        if 1.5 < storey < 6.0:
            sources.append(("storey_height", 3.0 / storey, 0.8))
    if user_width and width_raw > 0:
        sources.append(("user_width", float(user_width) / width_raw, 5.0))

    s = weighted_median([x[1] for x in sources], [x[2] for x in sources])
    core = [x[1] for x in sources if x[0] != "user_width"]
    spread = (max(core) - min(core)) / s if len(core) > 1 and s > 0 else (0.0 if user_width else 0.3)
    confident = bool(user_width) or (len(core) > 1 and spread <= 0.15)
    U = U * s
    V = V * s
    area = pixel_area_map(U, V)
    width_m, height_m = width_raw * s, height_raw * s
    floors = int(user_floors or floors_detected or max(1, round((height_m - 0.9) / 3.1)))
    v_bottom, v_top = float(v_lo * s), float(v_hi * s)
    return {
        "u": U.astype(np.float32), "v": V.astype(np.float32), "area": area,
        "scale": s, "spread": float(spread), "confident": confident,
        "sources": [{"name": n, "scale": round(v, 3), "weight": wgt} for n, v, wgt in sources],
        "width_m": round(width_m, 2), "height_m": round(height_m, 2),
        "floors": floors, "floors_confidence": 0.8 if facts_floors else (0.6 if floors_detected else 0.3),
        "v_bottom": v_bottom, "v_top": v_top, "bands": floor_bands(v_bottom, v_top, floors),
        "planes": uvd.get("planes", []),
    }


# ============================================================================
# Facade zones
# ============================================================================

ZONE_ORDER = ["entrance", "columns", "balcony", "parapet", "ground", "upper"]
ZONE_COLOURS = {"upper": (245, 179, 87), "ground": (110, 71, 59), "parapet": (41, 28, 14),
                "balcony": (63, 111, 106), "columns": (122, 90, 58), "entrance": (201, 164, 92)}


def build_zones(labels: np.ndarray, building: np.ndarray, U: np.ndarray, V: np.ndarray, bands: list) -> dict:
    import cv2
    h, w = labels.shape
    wall = (labels == WALL) & building
    finite = np.isfinite(V)
    cols = np.flatnonzero(building.any(0))
    bw = (cols.max() - cols.min() + 1) if cols.size else w
    v_top = bands[-1][1] + 0.9 if bands else (np.nanmax(V[building]) if building.any() else 0)
    zones = {z: np.zeros((h, w), bool) for z in ZONE_ORDER}
    taken = np.zeros((h, w), bool)
    doors = labels == DOOR
    if doors.any():
        k = max(5, int(bw * 0.06))
        near = cv2.dilate(doors.astype(np.uint8), np.ones((k, k), np.uint8)).astype(bool)
        zones["entrance"] = wall & near
    zones["columns"] = (labels == COLUMN) & building
    rail = labels == RAILING
    if rail.any():
        k = max(3, int(bw * 0.02))
        zones["balcony"] = wall & cv2.dilate(rail.astype(np.uint8), np.ones((k, k), np.uint8)).astype(bool)
    if finite.any() and bands:
        zones["parapet"] = wall & finite & (V > v_top - 0.9)
        zones["ground"] = wall & finite & (V <= bands[0][1])
    else:
        rows = np.flatnonzero(building.any(1))
        if rows.size:
            r0, r1 = rows.min(), rows.max()
            yy = np.arange(h)[:, None]
            zones["parapet"] = wall & (yy < r0 + 0.06 * (r1 - r0))
            zones["ground"] = wall & (yy > r1 - 0.22 * (r1 - r0))
    zones["upper"] = wall.copy()
    for z in ZONE_ORDER:
        zones[z] = zones[z] & ~taken
        taken |= zones[z]
    return zones


def floor_masks(building: np.ndarray, V: np.ndarray, bands: list) -> list:
    out = []
    finite = np.isfinite(V)
    for i, (a, b) in enumerate(bands):
        lo = -1e9 if i == 0 else a
        hi = 1e9 if i == len(bands) - 1 else b
        out.append(building & finite & (V >= lo) & (V < hi))
    return out


def main_building_mask(building: np.ndarray) -> np.ndarray:
    """The building the photo is about. The building mask often runs into a neighbour or a boundary wall through a
    low wall or a fence (one connected piece), so a largest-component rule cannot split them. Instead read the
    building height column by column: seed on a tall column near the middle of the frame (people centre their own
    building; a taller neighbour at the side must not win), then take the contiguous run of columns around it that
    stay between half and 1.6 times the seed's height (a much taller block joined to it is a different building)."""
    h, w = building.shape
    cols = building.sum(0).astype(np.float32)
    if cols.max() <= 0:
        return building.copy()
    k = max(3, int(w * 0.02) | 1)
    sm = np.convolve(cols, np.ones(k, np.float32) / k, mode="same")
    centre = 1.0 - 0.9 * np.abs(np.arange(w) - (w - 1) / 2.0) / (w / 2.0)
    score = np.where(sm >= 0.3 * sm.max(), sm * centre, -1)
    c = int(np.argmax(score))
    lo_t, hi_t = 0.5 * float(sm[c]), 1.6 * float(sm[c])
    lo, hi = c, c
    while lo > 0 and lo_t <= sm[lo - 1] <= hi_t:
        lo -= 1
    while hi < w - 1 and lo_t <= sm[hi + 1] <= hi_t:
        hi += 1
    main = np.zeros_like(building, dtype=bool)
    main[:, lo:hi + 1] = building[:, lo:hi + 1]
    return main if main.sum() >= 0.25 * building.sum() else building.copy()


def level_heights(V: np.ndarray, main: np.ndarray, jump: float = 0.5, k: int = 3) -> np.ndarray:
    """Re-join the height field across wall planes. Each fitted plane measures height from its own centre, so V
    jumps by metres where pixels switch from one wall plane to the other (one photo: 2 m at the corner, so every floor
    band was a storey off on the side face). Cut the field at those jumps, then shift each piece so it agrees with its
    neighbours along the cut, starting from the largest piece. Height is continuous across a real facade (balconies
    and recesses change depth, not height), so a jump is always an artifact."""
    import cv2
    fin = main & np.isfinite(V)
    if fin.sum() < 200:
        return V
    Vf = np.where(fin, V, 0).astype(np.float32)
    cut = np.zeros_like(fin)
    bx = fin[:, 1:] & fin[:, :-1] & (np.abs(Vf[:, 1:] - Vf[:, :-1]) > jump)
    by = fin[1:, :] & fin[:-1, :] & (np.abs(Vf[1:, :] - Vf[:-1, :]) > jump)
    cut[:, 1:] |= bx
    cut[:, :-1] |= bx
    cut[1:, :] |= by
    cut[:-1, :] |= by
    if not cut.any():
        return V
    n, cc = cv2.connectedComponents((fin & ~cut).astype(np.uint8), connectivity=4)
    if n <= 2:
        return V
    sizes = np.bincount(cc.ravel(), minlength=n)
    sizes[0] = 0
    big = sizes >= max(50, 0.004 * fin.sum())
    # typical height change per pixel going down a row, inside one piece (negative: V falls going down)
    same = (cc[1:, :] == cc[:-1, :]) & (cc[1:, :] > 0)
    gy = float(np.median((Vf[1:, :] - Vf[:-1, :])[same])) if same.any() else 0.0
    keys, diffs = [], []
    for s in range(1, k + 1):
        for a, b, d in ((cc[:, :-s], cc[:, s:], Vf[:, :-s] - Vf[:, s:]),          # left a, right b
                        (cc[:-s, :], cc[s:, :], Vf[:-s, :] + s * gy - Vf[s:, :])):  # a above b
            ok = (a > 0) & (b > 0) & (a != b)
            if ok.any():
                aa, bb, dd = a[ok], b[ok], d[ok]
                keys.append(np.concatenate([aa * n + bb, bb * n + aa]))
                diffs.append(np.concatenate([dd, -dd]))  # diff = V_a - V_b: add it to b to agree with a
    if not keys:
        return V
    keys, diffs = np.concatenate(keys), np.concatenate(diffs)
    order = np.argsort(keys, kind="stable")
    keys, diffs = keys[order], diffs[order]
    uk, start, cnt = np.unique(keys, return_index=True, return_counts=True)
    edges = {}
    for key, s0, c in zip(uk, start, cnt):
        a, b = divmod(int(key), n)
        if big[a] and big[b] and c >= 8:
            edges.setdefault(a, []).append((b, float(np.median(diffs[s0:s0 + c])), int(c)))
    root = int(np.argmax(sizes))
    off = {root: 0.0}
    frontier = [root]
    while frontier:  # widest shared border first, so each piece is joined through its most reliable neighbour
        cand = [(c, a, b, d) for a in frontier for (b, d, c) in edges.get(a, []) if b not in off]
        if not cand:
            break
        c, a, b, d = max(cand)
        off[b] = off[a] + d
        frontier.append(b)
    shift = np.zeros(n, np.float32)
    for r, o in off.items():
        shift[r] = o
    known = np.isin(cc, list(off.keys()))
    if not known.any():
        return V
    # pieces that could not be joined (small ones) take the shift of the nearest joined piece
    _, lab = cv2.distanceTransformWithLabels((~known).astype(np.uint8), cv2.DIST_L2, 3,
                                             labelType=cv2.DIST_LABEL_PIXEL)
    ys, xs = np.nonzero(known)
    lut = np.zeros(int(lab.max()) + 1, np.float32)
    lut[lab[ys, xs]] = shift[cc[ys, xs]]
    out = V.astype(np.float32).copy()
    out[fin] += lut[lab[fin]]
    return out


def building_width(U: np.ndarray, main: np.ndarray) -> Optional[float]:
    """Width of the main building in metres (2nd to 98th percentile of its plane coordinate), or None."""
    fin = main & np.isfinite(U)
    if fin.sum() < 200:
        return None
    lo, hi = np.percentile(U[fin], [2, 98])
    return round(float(hi - lo), 2) if hi - lo > 1.0 else None


def building_levels(main: np.ndarray, V: np.ndarray) -> Optional[tuple]:
    """(v_bottom, v_top) of the main building in metres: the ground line is the median over columns of the height at
    each column's lowest building pixel (a boundary wall or a parked car in front of a few columns does not move
    it); the roof is the highest level that still spans most of the building's width (so a stair room or water tank
    on the roof is not counted as a storey)."""
    fin = main & np.isfinite(V)
    if fin.sum() < 200:
        return None
    h, w = fin.shape
    xs = np.flatnonzero(fin.any(0))
    rows = np.arange(h)[:, None]
    low = np.where(fin, rows, -1).max(0)[xs]
    vb = float(np.median(V[low, xs]))
    vmax = float(np.nanpercentile(V[fin], 99.5))
    if vmax - vb < 1.5:
        return None
    step = 0.25
    edges = np.arange(vb, vmax + step, step)
    span = np.zeros(len(edges), np.float32)
    yy, xx = np.nonzero(fin)
    bi = np.floor((V[yy, xx] - vb) / step).astype(np.int64)
    sel = (bi >= 0) & (bi < len(edges))
    if sel.any():
        pairs = np.unique(bi[sel].astype(np.int64) * w + xx[sel])
        np.add.at(span, (pairs // w).astype(np.int64), 1)
    ref = float(np.median(span[:max(1, (2 * len(span)) // 3)]))
    ok = np.flatnonzero(span >= 0.6 * ref) if ref > 0 else np.array([], int)
    vt = float(edges[ok.max()] + step) if ok.size else vmax
    return vb, max(vt, vb + 1.5)


def outline_png(zones: dict, labels: np.ndarray) -> bytes:
    import cv2
    h, w = labels.shape
    rgba = np.zeros((h, w, 4), np.uint8)
    for z, m in zones.items():
        if m.any():
            rgba[m, :3] = ZONE_COLOURS[z]
            rgba[m, 3] = 70
    for lab, col in ((WINDOW, (245, 179, 87)), (DOOR, (255, 255, 255))):
        m = (labels == lab).astype(np.uint8)
        if m.any():
            edge = cv2.morphologyEx(m, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8)).astype(bool)
            rgba[edge, :3] = col
            rgba[edge, 3] = 230
    return to_png(rgba)


def read_photo(engine: PerceptionEngine, img: np.ndarray, facts: Optional[dict] = None) -> tuple:
    """Stage 1. Returns (arrays for the npz, summary dict). `facts` are the Gemini scene facts, computed by the
    caller on the trusted server: this function makes no provider calls, so it can run on Modal without keys."""
    import cv2
    h, w = img.shape[:2]
    used = {}
    labels = engine.semantic(img)
    used["labels"] = "oneformer" if labels is not None else "heuristic"
    if labels is None:
        labels = heuristic_semantic(img)
    inst = engine.instances(img, ["window", "door", "balcony railing", "column", "window grille"])
    if inst:
        used["instances"] = "sam3"
        bld = np.isin(labels, BUILDING_LABELS)
        for prompt, lab in (("column", COLUMN), ("balcony railing", RAILING), ("window", WINDOW),
                            ("window grille", WINDOW), ("door", DOOR)):
            for m in inst.get(prompt, []):
                if m.shape != labels.shape:
                    m = resize_to(m.astype(np.uint8), w, h, nearest=True).astype(bool)
                if (m & bld).sum() > 0.5 * m.sum():
                    labels[m] = lab
    building = building_region(labels)
    labels[(labels == OTHER) & building] = WALL
    window_masks = components((labels == WINDOW) & building, min_area=int(h * w * 0.0002))
    door_masks = components((labels == DOOR) & building, min_area=int(h * w * 0.0005))

    geo = engine.geometry(img)
    used["geometry"] = "moge" if geo else "fallback"
    focal = None
    if geo is not None:
        if geo["points"].shape[:2] != (h, w):
            geo["points"] = resize_to(geo["points"], w, h)
            geo["valid"] = resize_to(geo["valid"].astype(np.uint8), w, h, nearest=True).astype(bool)
            geo["depth"] = resize_to(geo["depth"], w, h)
        if geo.get("K") is not None:
            focal = float(geo["K"][0, 0]) * (w if geo["K"][0, 0] < 10 else 1)
    da3 = engine.metric_depth(img, focal) if geo is not None else None
    used["depth_check"] = "da3" if da3 is not None else "none"

    lt = engine.light(img)
    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    if lt is not None:
        shading = lt["shading"]
        used["light"] = "marigold"
    else:
        shading = wall_light(gray, (labels == WALL) & building)
        used["light"] = "blur"
    wall = (labels == WALL) & building
    med = float(np.median(shading[wall])) if wall.any() else float(np.median(shading)) or 1.0
    shading = np.clip(shading / max(med, 1e-3), 0.25, 1.8).astype(np.float32)

    facts = facts if isinstance(facts, dict) else {}
    used["facts"] = "gemini" if facts else "none"
    mres = measure(labels, building, geo, door_masks, window_masks, facts.get("floors"), da3)
    zones = build_zones(labels, building, mres["u"], mres["v"], mres["bands"])

    issues = list(facts.get("issues") or [])
    if building.mean() < 0.12:
        issues.append({"code": "small_building", "text": "The building fills little of the photo. Step closer or crop for sharper detail."})
    if (labels == TREE)[building].mean() > 0.2 if building.any() else False:
        issues.append({"code": "obstructed", "text": "Trees hide part of the front. We design only what is visible."})
    arrays = {
        "labels": labels.astype(np.uint8), "building": building, "u": mres["u"].astype(np.float16),
        "v": mres["v"].astype(np.float16), "area": mres["area"].astype(np.float32), "shading": shading.astype(np.float16),
    }
    summary = {
        "size": [w, h], "used": used, "facts": facts, "windows": len(window_masks), "doors": len(door_masks),
        "floors": mres["floors"], "floors_confidence": mres["floors_confidence"],
        "width_m": mres["width_m"], "height_m": mres["height_m"], "scale": mres["scale"],
        "scale_spread": mres["spread"], "scale_confident": mres["confident"], "scale_sources": mres["sources"],
        "v_bottom": mres["v_bottom"], "v_top": mres["v_top"], "bands": mres["bands"], "planes": mres["planes"],
        "zone_area_m2": {z: round(float(mres["area"][m].sum()), 1) for z, m in zones.items()},
        "glazing_area_m2": round(float(mres["area"][(labels == WINDOW) & building].sum()), 1),
        "issues": issues,
        "is_exterior": facts.get("is_building_exterior", True),
    }
    return arrays, summary, zones


# ============================================================================
# Provider clients: Gemini (vision checks, scene facts, Nano Banana) and BFL
# ============================================================================

class RenderError(Exception):
    def __init__(self, code: str, text: str = ""):
        super().__init__(f"{code}: {text}")
        self.code, self.text = code, text


def _requests():
    import requests
    return requests


def _img_bytes(x) -> bytes:
    return x if isinstance(x, (bytes, bytearray)) else to_jpeg(x, 88)


# Gemini can be reached two ways: Google AI Studio with GEMINI_API_KEY, or Vertex AI with a service-account key
# (VERTEX_AI_SA_JSON / GOOGLE_SERVICE_ACCOUNT_JSON as text or base64, or GOOGLE_SERVICE_ACCOUNT_FILE /
# GOOGLE_APPLICATION_CREDENTIALS as a file path). This only ever runs on your server; the key is never sent to Modal.
SA_ENV_KEYS = ("VERTEX_AI_SA_JSON", "GOOGLE_SERVICE_ACCOUNT_JSON")
_SA_PARSED: dict = {}
_SA_CREDS: dict = {}
_SA_LOCK = threading.Lock()


def parse_service_account(raw: str) -> Optional[dict]:
    """A service-account key as pasted: raw JSON, quoted, JSON inside a JSON string, or base64. None if invalid."""
    text = (raw or "").strip()
    if not text:
        return None
    h = hashlib.sha256(text.encode("utf-8", "ignore")).hexdigest()
    if h in _SA_PARSED:
        return _SA_PARSED[h]
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"') and not text.startswith('"{'):
        text = text[1:-1].strip()
    info = None
    try:
        info = json.loads(text)
        if isinstance(info, str):
            info = json.loads(info)
    except Exception:
        try:
            info = json.loads(base64.b64decode(text, validate=True).decode("utf-8"))
        except Exception:
            info = None
    if not isinstance(info, dict) or info.get("type") != "service_account" or \
            not all(info.get(k) for k in ("project_id", "private_key", "client_email")):
        log.warning("a Vertex AI service-account key is set but is not a valid service-account JSON; Gemini stays off")
        info = None
    elif "\\n" in info["private_key"]:
        info["private_key"] = info["private_key"].replace("\\n", "\n")  # key pasted with escaped newlines
    _SA_PARSED[h] = info
    return info


def service_account_info() -> Optional[dict]:
    for k in SA_ENV_KEYS:
        if os.environ.get(k):
            return parse_service_account(os.environ[k])
    path = var = ""
    for var in ("GOOGLE_SERVICE_ACCOUNT_FILE", "GOOGLE_APPLICATION_CREDENTIALS"):
        raw = (os.environ.get(var) or "").strip()
        if raw.lstrip("'\"").startswith("{"):
            return parse_service_account(raw)  # the key's JSON pasted into the variable instead of a path
        path = os.path.expanduser(raw.strip("'\""))
        if path:
            break
    if path and os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as fh:
                return parse_service_account(fh.read())
        except Exception as e:
            log.warning("could not read the service-account key file named by %s (%s)", var, type(e).__name__)
            return None
    if path:
        # Never log the value: a mis-set variable can hold a secret.
        log.warning("%s does not name an existing key file; Gemini through Vertex AI stays off", var)
    return None


def vertex_token(info: dict, force: bool = False) -> str:
    """OAuth access token for the service account (cached, refreshed shortly before it expires)."""
    from google.auth.transport.requests import Request
    from google.oauth2 import service_account
    with _SA_LOCK:
        creds = _SA_CREDS.get(info["client_email"])
        if creds is None:
            creds = service_account.Credentials.from_service_account_info(
                info, scopes=["https://www.googleapis.com/auth/cloud-platform"])
            _SA_CREDS[info["client_email"]] = creds
        if force or not creds.valid:
            creds.refresh(Request())
        return creds.token


class Gemini:
    """Gemini over Google AI Studio (GEMINI_API_KEY) or Vertex AI (service account). Vertex is used when a
    service-account key is present. GEMINI_TEXT_MODEL / GEMINI_IMAGE_MODEL are comma-separated candidates: the
    first one this key or project can use is remembered."""
    _resolved: dict = {}

    def __init__(self):
        self.key = env("GEMINI_API_KEY")
        self.base = env("GEMINI_BASE").rstrip("/")
        self.sa = service_account_info()
        self.vertex = self.sa is not None
        self.project = self.location = None
        if self.vertex:
            self.project = env("VERTEX_PROJECT") or self.sa["project_id"]
            self.location = env("VERTEX_LOCATION") or "global"
            host = "aiplatform.googleapis.com" if self.location == "global" else f"{self.location}-aiplatform.googleapis.com"
            self.vbase = ((env("VERTEX_BASE") or f"https://{host}").rstrip("/")
                          + f"/v1/projects/{self.project}/locations/{self.location}/publishers/google/models")

    @property
    def enabled(self) -> bool:
        return self.vertex or bool(self.key)

    @property
    def mode(self):
        if self.vertex:
            return f"vertex ({self.project}, {self.location}, {self.sa.get('client_email')})"
        return "api_key" if self.key else False

    def _models(self, var: str) -> list:
        names = [m.strip() for m in env(var).split(",") if m.strip()]
        first = Gemini._resolved.get((self.vertex, var))
        return [first] + [m for m in names if m != first] if first in names else names

    def _headers(self, refresh: bool = False) -> dict:
        if self.vertex:
            return {"authorization": "Bearer " + vertex_token(self.sa, refresh), "content-type": "application/json"}
        return {"x-goog-api-key": self.key, "content-type": "application/json"}

    def _url(self, model: str) -> str:
        return f"{self.vbase}/{model}:generateContent" if self.vertex else f"{self.base}/models/{model}:generateContent"

    def _post(self, var: str, parts: list, cfg: dict, timeout: int = 90) -> Optional[dict]:
        body = {"contents": [{"role": "user", "parts": parts}], "generationConfig": cfg}
        tried = []
        for model in self._models(var):
            res = self._post_one(model, body, timeout)
            if res == "missing":
                tried.append(model)
                continue
            if res is not None:
                Gemini._resolved[(self.vertex, var)] = model
            return res
        log.warning("gemini: none of %s is available to this %s (%s)", tried, "project" if self.vertex else "key", var)
        return None

    def _post_one(self, model: str, body: dict, timeout: int):
        rq = _requests()
        last, refreshed = None, False
        for attempt in range(3):
            try:
                headers = self._headers()
            except Exception as e:
                log.warning("gemini: could not get a Vertex AI token for %s: %s", (self.sa or {}).get("client_email"), e)
                return None
            try:
                r = rq.post(self._url(model), headers=headers, json=body, timeout=timeout)
                if r.status_code == 401 and self.vertex and not refreshed:
                    refreshed = True
                    vertex_token(self.sa, True)
                    continue
                if r.status_code == 404 or (r.status_code == 400 and re.search(
                        r"not found|not supported|is not available|unknown model", r.text, re.I)):
                    log.info("gemini model %s not available here (HTTP %s); trying the next one", model, r.status_code)
                    return "missing"
                if r.status_code in (429, 500, 502, 503, 504):
                    last = f"HTTP {r.status_code}"
                    time.sleep(1.5 * (attempt + 1))
                    continue
                if r.status_code >= 400:
                    log.warning("gemini %s: HTTP %s %s", model, r.status_code, r.text[:300])
                    return None
                return r.json()
            except Exception as e:
                last = e
                time.sleep(1.0 * (attempt + 1))
        log.warning("gemini %s failed: %s", model, last)
        return None

    @staticmethod
    def _part(x) -> dict:
        data = _img_bytes(x)
        mime = "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
        return {"inlineData": {"mimeType": mime, "data": b64(data)}}

    def ask_json(self, prompt: str, images: list, schema: dict, timeout: int = 60) -> Optional[dict]:
        if not self.enabled:
            return None
        parts = [self._part(i) for i in images] + [{"text": prompt}]
        res = self._post("GEMINI_TEXT_MODEL", parts,
                         {"responseMimeType": "application/json", "responseSchema": schema, "temperature": 0}, timeout)
        try:
            text = "".join(p.get("text", "") for p in res["candidates"][0]["content"]["parts"])
            return json.loads(text)
        except Exception:
            return None

    def edit_image(self, prompt: str, images: list, timeout: int = 150) -> Optional[bytes]:
        """Nano Banana 2.1 fallback renderer."""
        if not self.enabled:
            return None
        parts = [self._part(i) for i in images] + [{"text": prompt}]
        res = self._post("GEMINI_IMAGE_MODEL", parts, {"responseModalities": ["TEXT", "IMAGE"]}, timeout)
        try:
            for p in res["candidates"][0]["content"]["parts"]:
                d = p.get("inlineData") or p.get("inline_data")
                if d and d.get("data"):
                    return base64.b64decode(d["data"])
        except Exception:
            return None
        return None

    # ---------------------------------------------------------- structured asks
    ISSUE_CODES = ["blurry", "too_dark", "tilted", "partial", "obstructed", "interior", "not_building",
                   "multiple_buildings", "night", "screenshot"]

    def scene_facts(self, img) -> dict:
        schema = {"type": "OBJECT", "properties": {
            "is_building_exterior": {"type": "BOOLEAN"},
            "floors": {"type": "INTEGER"},
            "floors_confidence": {"type": "NUMBER"},
            "materials": {"type": "ARRAY", "items": {"type": "STRING"}},
            "issues": {"type": "ARRAY", "items": {"type": "OBJECT", "properties": {
                "code": {"type": "STRING", "enum": self.ISSUE_CODES}, "text": {"type": "STRING"}},
                "required": ["code", "text"]}}},
            "required": ["is_building_exterior", "floors", "floors_confidence", "issues"]}
        prompt = ("You check photos for a facade design tool. Report only what is visible. "
                  "is_building_exterior: true only if the main subject is the outside front of a building. "
                  "floors: number of storeys visible above ground on the main building, counting the ground floor. "
                  "floors_confidence: 0 to 1. materials: short names of the current facade materials. "
                  "issues: problems that would hurt a redesign, each with a one-sentence text for the user. "
                  "Use an empty list when there are none.")
        out = self.ask_json(prompt, [img], schema) or {}
        if out.get("floors") is not None:
            try:
                out["floors"] = int(clamp(int(out["floors"]), 1, 60))
            except Exception:
                out.pop("floors", None)
        return out

    def read_reference(self, img) -> Optional[dict]:
        systems = list(SYSTEM_INFO.keys())
        schema = {"type": "OBJECT", "properties": {
            "palette": {"type": "ARRAY", "items": {"type": "STRING"}},
            "style": {"type": "STRING", "enum": VARIANTS},
            "systems": {"type": "ARRAY", "items": {"type": "OBJECT", "properties": {
                "key": {"type": "STRING", "enum": systems}, "sub": {"type": "STRING"}}, "required": ["key"]}},
            "finish": {"type": "STRING", "enum": ["matte", "gloss", "metallic", "textured", "natural"]},
            "pattern": {"type": "STRING", "enum": ["horizontal", "vertical", "grid", "none"]},
            "has_glass": {"type": "BOOLEAN"}},
            "required": ["palette", "style", "systems", "finish", "pattern", "has_glass"]}
        prompt = ("This is a reference photo of a building facade a customer likes. Describe only the facade. "
                  "palette: 2 to 4 dominant facade colours as #RRGGBB. style: closest of modern, contemporary, "
                  "minimalist, premium. systems: cladding systems visible, from the allowed keys only "
                  "(acp = aluminium composite panels, hpl = high pressure laminate, pustone = PU stone panels, "
                  "grc = glass reinforced concrete). sub: for glass one of curtain, semi-structural, structural, spider; "
                  "otherwise a short note. pattern: dominant line direction.")
        return self.ask_json(prompt, [img], schema)

    def material_check(self, final_img, rows: list, options: list) -> Optional[dict]:
        schema = {"type": "OBJECT", "properties": {"items": {"type": "ARRAY", "items": {"type": "OBJECT", "properties": {
            "id": {"type": "STRING"}, "material": {"type": "STRING", "enum": options}}, "required": ["id", "material"]}}},
            "required": ["items"]}
        prompt = ("For each region below, say which material the facade shows inside its box. Boxes are "
                  "[top, left, bottom, right] on a 0-1000 grid of the image. Choose only from the allowed list.\n"
                  + json.dumps(rows))
        out = self.ask_json(prompt, [final_img], schema)
        if not out:
            return None
        return {i.get("id"): i.get("material") for i in out.get("items", [])}

    def new_lettering(self, photo, final_img) -> Optional[bool]:
        schema = {"type": "OBJECT", "properties": {"new_text": {"type": "BOOLEAN"}}, "required": ["new_text"]}
        out = self.ask_json("Image 1 is the original photo and image 2 is an edited version. Does image 2 contain "
                            "readable letters, words, numbers, logos or signage that are not present in image 1?",
                            [photo, final_img], schema)
        return None if not out else bool(out.get("new_text"))


class BFL:
    def __init__(self):
        self.key = env("BFL_API_KEY")
        self.base = env("BFL_BASE").rstrip("/")
        self.refused: dict = {}  # path -> optional body fields that endpoint rejects

    @property
    def enabled(self) -> bool:
        return bool(self.key)

    @staticmethod
    def _known_refused(path: str) -> set:
        """Optional fields each FLUX 3 endpoint's schema does not take (additionalProperties is false), so the first
        request does not cost a 422 round trip: flux-3-image has no output_format; klein has no grounding."""
        if "klein" in path:
            return {"grounding"}
        if "flux-3-image" in path:
            return {"output_format"}
        return set()

    def generate(self, path: str, prompt: str, refs: list, resolution: str, aspect: str = "auto",
                 timeout: int = 300, tag: str = "") -> bytes:
        """resolution "match_input" keeps the first reference's exact size (an edit that keeps the photo's geometry).
        flux-3-image takes it as a value; klein does the same when resolution is left out.

        Every call logs where its time went: how long BFL took to accept it (and how many "busy" answers it got
        first), how long it then waited in BFL's queue before work started, the render itself and the download.
        Several renders are sent at once (one thread each); if their images still arrive one by one, these lines
        show whether BFL queued them (an account concurrency limit) or the renders themselves were slow."""
        rq = _requests()
        t0 = now()
        body = {"prompt": prompt, "aspect_ratio": aspect if refs else (aspect if aspect != "auto" else "4:3"),
                "resolution": resolution, "safety_tolerance": int(env("BFL_SAFETY_TOLERANCE")),
                "output_format": "jpeg", "grounding": False}
        if resolution == "match_input" and (not refs or "klein" in path):
            body.pop("resolution")
            if not refs:
                body["resolution"] = "1k"
        for k in set(self.refused.get(path, ())) | self._known_refused(path):
            body.pop(k, None)
        if refs:
            body["images"] = [b64(_img_bytes(r)) for r in refs[:10]]
        headers = {"x-key": self.key, "accept": "application/json", "content-type": "application/json"}
        job, busy, waited = None, 0, 0.0
        busy_budget = float(env("BFL_BUSY_WAIT_S") or 90)
        for attempt in range(12):
            r = rq.post(self.base + path, headers=headers, json=body, timeout=90)
            if r.status_code == 429 or r.status_code >= 500:
                busy += 1
                try:
                    hint = float(r.headers.get("retry-after") or 0)
                except (TypeError, ValueError):
                    hint = 0.0
                delay = max(hint, min(10.0, 1.5 * (2 ** min(busy - 1, 3)))) * random.uniform(0.85, 1.25)
                if waited + delay > busy_budget:
                    break
                log.info("BFL %s busy (HTTP %s), retry %d in %.1fs%s", path, r.status_code, busy, delay,
                         f" [{tag}]" if tag else "")
                time.sleep(delay)
                waited += delay
                continue
            if r.status_code == 422:
                # BFL models differ in which optional fields they take (klein refuses "grounding", flux-3-image
                # refuses "output_format"). Drop the optional fields the API names as forbidden and resend.
                extra = set()
                try:
                    for d in r.json().get("detail") or []:
                        loc = d.get("loc") or []
                        if d.get("type") == "extra_forbidden" and len(loc) == 2 and loc[0] == "body":
                            extra.add(loc[1])
                except Exception:
                    pass
                extra &= set(body) - {"prompt", "images"}
                if extra:
                    log.info("BFL %s does not take %s; resending without", path, ", ".join(sorted(extra)))
                    for k in extra:
                        body.pop(k, None)
                    self.refused[path] = set(self.refused.get(path, ())) | extra
                    continue
            if r.status_code >= 400:
                raise RenderError("bfl_rejected", f"HTTP {r.status_code}: {r.text[:200]}")
            job = r.json()
            break
        if not job:
            log.warning("BFL %s: not accepted after %d busy answers and %.0fs%s", path, busy, now() - t0,
                        f" [{tag}]" if tag else "")
            raise RenderError("bfl_busy", "BFL did not accept the request")
        t_acc = now()
        poll = job.get("polling_url") or f"{self.base}/v1/get_result?id={job.get('id')}"
        deadline, delay = now() + timeout, 0.5
        t_work = None  # first poll that shows progress (the job left BFL's queue)
        while now() < deadline:
            time.sleep(delay)
            delay = min(delay * 1.25, 1.5)
            try:
                g = rq.get(poll, headers={"x-key": self.key, "accept": "application/json"}, timeout=30).json()
            except Exception:
                continue
            st = str(g.get("status", ""))
            if t_work is None and (g.get("progress") not in (None, 0, 0.0) or st not in ("Pending", "Queued", "")):
                t_work = now()
            if st == "Ready":
                url = (g.get("result") or {}).get("sample")
                if not url:
                    raise RenderError("bfl_empty", "no sample in result")
                t_ready = now()
                img = rq.get(url, timeout=90)
                img.raise_for_status()
                queued = f", queued at BFL {t_work - t_acc:.1f}s" if t_work is not None and t_work > t_acc + 0.6 else ""
                log.info("BFL %s%s: accepted in %.1fs (%d busy), ready %.1fs later%s, download %.1fs; %.1fs in all",
                         path, f" [{tag}]" if tag else "", t_acc - t0, busy, t_ready - t_acc, queued,
                         now() - t_ready, now() - t0)
                return img.content
            if st in ("Error", "Failed", "Content Moderated", "Request Moderated", "Task not found"):
                raise RenderError("bfl_" + st.lower().replace(" ", "_"), json.dumps(g.get("details") or "")[:200])
        raise RenderError("bfl_timeout", "render took too long")


# ============================================================================
# Design brain: niche rules, style presets, exact solver over the catalogue
# ============================================================================

STYLE_PRESETS = {
    "modern": {
        "direction": "horizontal", "joint_mm": 6, "glass_pattern": "ribbon", "contrast": "high", "tier_shift": 0,
        "max_materials": 3, "glass_system": "semi-structural", "glass_tint": "grey",
        "prefers": {"acp": 1.0, "hpl": 0.6, "aluminium": 0.7, "metal": 0.5, "stone": 0.3, "pustone": 0.2,
                    "wood": 0.4, "grc": 0.1, "terracotta": 0.1},
        "caption": "a crisp modern facade with long horizontal lines, flush panels and strong light-dark contrast"},
    "contemporary": {
        "direction": "vertical", "joint_mm": 10, "glass_pattern": "bays", "contrast": "medium", "tier_shift": 0,
        "max_materials": 3, "glass_system": "curtain", "glass_tint": "bronze",
        "prefers": {"wood": 1.0, "aluminium": 0.9, "terracotta": 0.8, "stone": 0.6, "acp": 0.6, "hpl": 0.7,
                    "pustone": 0.5, "grc": 0.5, "metal": 0.6},
        "caption": "a contemporary facade with a vertical rhythm of fins or battens and warm natural textures"},
    "minimalist": {
        "direction": "horizontal", "joint_mm": 4, "glass_pattern": "panel", "contrast": "low", "tier_shift": 0,
        "max_materials": 2, "glass_system": "structural", "glass_tint": "clear",
        "prefers": {"acp": 1.0, "hpl": 0.8, "stone": 0.5, "grc": 0.4, "pustone": 0.2, "wood": 0.3,
                    "aluminium": 0.2, "metal": 0.1, "terracotta": 0.1},
        "caption": "a minimalist facade in one calm material with very few joints and a single clean glazed panel"},
    "premium": {
        "direction": "vertical", "joint_mm": 20, "glass_pattern": "portal", "contrast": "medium", "tier_shift": 1,
        "max_materials": 3, "glass_system": "structural", "glass_tint": "bronze",
        "prefers": {"stone": 1.0, "metal": 0.8, "aluminium": 0.8, "acp": 0.5, "hpl": 0.6, "wood": 0.6,
                    "terracotta": 0.5, "grc": 0.6, "pustone": 0.3},
        "caption": "a premium facade with natural stone, deep shadow joints, metal detailing and a double-height glazed entrance"},
}

NICHES = {
    "retail": {"match": ("shop", "retail", "showroom", "store", "mall", "outlet", "boutique"),
               "systems": {"glass": 1.0, "acp": 1.0, "aluminium": 0.8, "metal": 0.7, "hpl": 0.6, "stone": 0.5},
               "glass_share": "max", "highlight_entrance": True, "floors": 3, "noun": "retail showroom"},
    "office": {"match": ("office", "corporate", "commercial", "it park", "workspace", "bank"),
               "systems": {"glass": 1.0, "acp": 1.0, "aluminium": 0.9, "hpl": 0.6, "metal": 0.6, "stone": 0.5},
               "glass_share": "max", "highlight_entrance": True, "floors": 5, "noun": "office building"},
    "hospitality": {"match": ("hotel", "resort", "restaurant", "cafe", "hospitality", "banquet", "club"),
                    "systems": {"stone": 1.0, "wood": 0.9, "metal": 0.8, "aluminium": 0.7, "terracotta": 0.7, "acp": 0.5},
                    "glass_share": "balanced", "highlight_entrance": True, "floors": 4, "noun": "boutique hotel"},
    "institutional": {"match": ("school", "college", "hospital", "clinic", "institution", "university", "temple", "community"),
                      "systems": {"acp": 1.0, "hpl": 0.9, "grc": 0.7, "terracotta": 0.6, "stone": 0.5, "aluminium": 0.6},
                      "glass_share": "balanced", "highlight_entrance": True, "floors": 4, "noun": "institutional building"},
    "industrial": {"match": ("factory", "warehouse", "industrial", "plant", "workshop", "godown"),
                   "systems": {"acp": 1.0, "metal": 0.9, "aluminium": 0.7, "hpl": 0.5, "glass": 0.5},
                   "glass_share": "min", "highlight_entrance": False, "floors": 2, "noun": "industrial building"},
    "residential": {"match": ("home", "house", "villa", "bungalow", "residen", "apartment", "flat", "duplex", "row", "independent"),
                    "systems": {"wood": 1.0, "stone": 0.9, "acp": 0.8, "pustone": 0.7, "hpl": 0.7, "terracotta": 0.6,
                                "aluminium": 0.6, "glass": 0.5, "grc": 0.4, "metal": 0.3},
                    "glass_share": "balanced", "highlight_entrance": False, "floors": 3, "noun": "family home"},
}

DISLIKE_KEYS = {
    "mirror": ("mirror", "reflect"), "gloomy": ("gloom", "too dark", "dark", "dull"),
    "loud": ("loud", "flashy", "bright colour", "garish"), "busy": ("busy", "clutter", "too many"),
    "commercial": ("commercial", "office look", "corporate"), "joints": ("joint", "grid", "lines"),
    "heavy": ("heavy", "bulky", "massive"), "overdone": ("overdone", "ornate", "too much"),
}

LOOK_RULES = {
    "warm": lambda f: 0.5 if (f["b"] > 8 or f["family"] == "wood") else -0.1,
    "cool": lambda f: 0.4 if (f["b"] < 4 and f["C"] < 18) else -0.1,
    "natural": lambda f: 0.6 if f["family"] in ("wood", "stone", "masonry") else 0.0,
    "earthy": lambda f: 0.6 if f["family"] in ("masonry", "stone", "wood") and f["b"] > 6 else 0.0,
    "bold": lambda f: 0.4 if (f["C"] > 25 or f["L"] < 30) else 0.0,
    "light": lambda f: 0.5 if f["L"] > 72 else (-0.3 if f["L"] < 40 else 0.0),
    "airy": lambda f: 0.5 if f["L"] > 72 else 0.0,
    "dark": lambda f: 0.5 if f["L"] < 40 else 0.0,
    "moody": lambda f: 0.5 if f["L"] < 40 else 0.0,
    "industrial": lambda f: 0.6 if f["family"] == "metal" or (f["C"] < 8 and f["L"] < 55) else 0.0,
    "classic": lambda f: 0.6 if f["family"] in ("stone", "masonry") else 0.0,
    "traditional": lambda f: 0.6 if f["family"] in ("stone", "masonry") else 0.0,
    "sleek": lambda f: 0.5 if f["kind"] == "solid" and f["finish"] in ("solid", "metallic") else 0.0,
}

LOOK_SYSTEMS = {  # the frontend's look chips name material families
    "panel": ("acp", "hpl"), "acp": ("acp",), "hpl": ("hpl",), "stone": ("stone", "pustone"),
    "wood": ("wood", "hpl"), "timber": ("wood",), "metal": ("metal", "aluminium"), "fin": ("aluminium",),
    "louver": ("aluminium",), "louvre": ("aluminium",), "perforat": ("metal",), "screen": ("metal",),
    "terracotta": ("terracotta",),
    "brick": ("terracotta",), "grc": ("grc",), "jaali": ("grc",), "concrete": ("grc",),
}

GLASS_TINT_ID = {"clear": "GL-CLEAR", "grey": "GL-GREY", "blue": "GL-BLUE", "bronze": "GL-BRONZE", "green": "GL-GREEN"}
GLASS_SYSTEMS = ("curtain", "semi-structural", "structural", "spider")
SLOT_ZONES = ("upper", "ground", "parapet", "entrance", "columns", "balcony")


def _txt(*xs) -> str:
    return " ".join(str(x) for x in xs if x).lower()


def niche_for(brief: dict) -> tuple:
    p = brief.get("purpose") or {}
    t = _txt(p.get("type"), p.get("subtype"))
    for k, n in NICHES.items():
        if any(m in t for m in n["match"]):
            return k, n
    return "residential", NICHES["residential"]


def budget_tier(brief: dict) -> int:
    b = brief.get("budget") or {}
    t = b.get("tier")
    if isinstance(t, (int, float)) and not b.get("unsure"):
        return int(clamp(int(t), 0, 3))
    return 1


def dislikes(brief: dict) -> set:
    out = set()
    for a in brief.get("avoid") or []:
        s = str(a).lower()
        for k, keys in DISLIKE_KEYS.items():
            if k in s or any(x in s for x in keys):
                out.add(k)
    return out


def product_features(p: dict) -> dict:
    lab = rgb_to_lab(hex_to_rgb(p.get("hex")))
    sysk = p.get("system", "acp")
    info = SYSTEM_INFO.get(sysk, SYSTEM_INFO["acp"])
    return {"L": float(lab[0]), "a": float(lab[1]), "b": float(lab[2]), "C": float(math.hypot(lab[1], lab[2])),
            "lab": lab, "family": info[5], "kind": p.get("kind") or info[4], "finish": p.get("finish", "solid"),
            "tier": int(p.get("tier", 1)), "system": sysk}


def _hexes(xs) -> list:
    return [x for x in (xs or []) if isinstance(x, str) and re.match(r"^#?[0-9a-fA-F]{6}$", x)]


def design_context(brief: dict, cat: dict, session: Optional[dict] = None) -> dict:
    session = session or {}
    nk, niche = niche_for(brief)
    ref = (session.get("reference") or {}).get("read") if (brief.get("reference") or {}).get("id") or \
        (brief.get("reference") or {}).get("gallery_id") else None
    transfer = (brief.get("reference") or {}).get("transfer")
    if transfer is True or transfer is None:
        transfer = ["palette", "materials", "pattern"]
    elif isinstance(transfer, str):
        transfer = [transfer]
    if isinstance(transfer, list) and any(t in ("framing", "vibe") for t in transfer):
        transfer = list(transfer) + ["pattern"]  # frontend: "fins, louvers & framing" / "overall vibe" carry the line rhythm
    likes, nots = set(), set()
    for item in reel_items(session):
        pids = set((item.get("spec") or {}).get("slots", {}).values()) - {None}
        if item.get("reaction") == "like":
            likes |= pids
        elif item.get("reaction") == "not":
            nots |= pids
    return {"niche_key": nk, "niche": niche, "tier": budget_tier(brief), "dislikes": dislikes(brief),
            "reference": ref, "transfer": transfer or [], "likes": likes, "nots": nots,
            "adopted": session.get("adopted") or {}, "reel": reel_items(session), "seed": str(session.get("_id") or "")}


def reel_items(session: dict) -> list:
    reel = (session or {}).get("reel") or {}
    items = reel.get("items") or {}
    if isinstance(items, dict):
        order = reel.get("order") or list(items.keys())
        return [items[k] for k in order if k in items]
    return list(items)


def _unary(p: dict, f: dict, slot: str, style: dict, brief: dict, ctx: dict, cat_palettes: dict) -> float:
    sysk = f["system"]
    s = style["prefers"].get(sysk, 0.2) + 0.6 * ctx["niche"]["systems"].get(sysk, 0.3)
    chosen = [x.get("key") for x in (brief.get("systems") or []) if isinstance(x, dict)]
    if chosen:
        s += 1.4 if sysk in chosen else -0.8
    if ctx.get("reference") and "materials" in ctx["transfer"]:
        if sysk in [x.get("key") for x in ctx["reference"].get("systems") or []]:
            s += 0.8
    if style["tier_shift"]:
        s += 0.25 * f["tier"]
    col = brief.get("colours") or {}
    targets = {"base": [col.get("primary")], "ground": [col.get("secondary"), col.get("primary")],
               "accent": [col.get("tertiary"), col.get("secondary")]}[slot]
    for i, t in enumerate(x for x in targets if isinstance(x, dict)):
        if t.get("code") and t["code"] == p["id"]:
            s += 3.0 if i == 0 else 1.5
        elif t.get("hex"):
            s -= (delta_e2000(f["lab"], rgb_to_lab(hex_to_rgb(t["hex"]))) / (14.0 if i == 0 else 28.0))
    pal = cat_palettes.get(col.get("palette")) if col.get("palette") else None
    if pal:
        if p["id"] in (pal.get("codes") or []):
            s += 1.5
        hx = _hexes(pal.get("c"))
        if hx:
            s -= min(delta_e2000(f["lab"], rgb_to_lab(hex_to_rgb(h))) for h in hx) / 30.0
    if ctx.get("reference") and "palette" in ctx["transfer"]:
        hx = _hexes(ctx["reference"].get("palette"))
        if hx:
            s -= min(delta_e2000(f["lab"], rgb_to_lab(hex_to_rgb(h))) for h in hx) / 25.0
    fin = str(brief.get("finish") or "").lower()
    if fin and (fin in f["finish"] or (fin == "natural" and f["family"] in ("wood", "stone"))):
        s += 0.5
    spec_fin = str(((brief.get("specs") or {}).get(sysk) or {}).get("finish") or "").lower()
    if spec_fin and spec_fin in f["finish"]:
        s += 0.4
    for look in brief.get("looks") or []:
        lk = str(look).lower()
        rule = LOOK_RULES.get(lk)
        if rule:
            s += rule(f)
        for key, systems in LOOK_SYSTEMS.items():
            if key in lk and sysk in systems:
                s += 0.9
    d = ctx["dislikes"]
    if "gloomy" in d and f["L"] < 40 and slot != "accent":
        s -= 1.2
    if "loud" in d and f["C"] > 30:
        s -= 1.0
    if "heavy" in d and f["family"] in ("stone", "masonry") and slot == "base":
        s -= 0.8
    if "commercial" in d and f["family"] == "metal":
        s -= 0.5
    if p["id"] in ctx["likes"]:
        s += 0.8
    if p["id"] in ctx["nots"]:
        s -= 1.0
    if slot == "base" and f["kind"] in ("fins", "battens", "baguette", "perforated"):
        s += 0.2 if style is STYLE_PRESETS["contemporary"] else -0.4
    if slot == "ground" and style is not STYLE_PRESETS["minimalist"]:
        if f["family"] in ("stone", "masonry"):
            s += 0.4
        if f["kind"] == "perforated":
            s -= 0.4
    if slot == "accent" and f["family"] == "stone":
        s -= 0.4
    return s


def solve_variant(variant: str, brief: dict, cat: dict, ctx: dict, taken: Optional[list] = None,
                  top_k: int = 1, soft: bool = False, move: Optional[str] = None) -> list:
    """Exact search over (base, ground, accent) catalogue products. Returns up to top_k specs.
    soft=True (the inspiration reel) keeps the brief's systems, colours and looks as scoring preferences but drops
    the hard limits (pinned swatches, chosen systems only, zone assignment), so it can offer real alternatives.
    move: a DESIGN_MOVES key; it steers the products towards what can build it (fins want an aluminium or wood
    accent, a stone base wants stone at the ground floor) and is recorded in the spec for the prompt."""
    style = STYLE_PRESETS[variant]
    mv = DESIGN_MOVES.get(move or "")
    prods = [p for p in catalogue_products(cat) if p.get("system") != "glass"]
    pins = {} if soft else {k: v for k, v in (brief.get("swatches") or {}).items() if v}
    za = {} if soft else (brief.get("zone_assignment") or {})
    max_tier = budget_tier(brief) + 1 + style["tier_shift"]
    adopted = None
    rid = (ctx.get("adopted") or {}).get(variant)
    if rid:
        adopted = next((i.get("spec") for i in ctx["reel"] if i.get("reel_id") == rid), None)

    def allowed(p, slot, strict=True):
        if adopted and (adopted.get("slots") or {}).get(slot) == p["id"]:
            return True  # "Use this design" on a reel idea is an explicit pick: it beats pins and system limits
        if strict and p.get("tier", 1) > max_tier:
            return False
        if p["system"] in pins and pins[p["system"]] != p["id"]:
            return False
        zone_sys = {"base": za.get("upper"), "ground": za.get("ground"), "accent": za.get("entrance") or za.get("parapet")}[slot]
        if strict and zone_sys and isinstance(zone_sys, str) and p["system"] != zone_sys:
            return False
        if slot == "base" and strict and not soft:
            chosen = [x.get("key") for x in (brief.get("systems") or []) if isinstance(x, dict) and x.get("key") != "glass"]
            if chosen and p["system"] not in chosen:
                return False
        return True

    feat_slot, feat_sys, feat_kinds = (mv or {}).get("feature") or (None, (), None)

    def carries(p):
        return p["system"] in feat_sys and (not feat_kinds or (p.get("kind") or SYSTEM_INFO[p["system"]][4]) in feat_kinds)

    cand = {}
    for slot in ("base", "ground", "accent"):
        c = [p for p in prods if allowed(p, slot)]
        if not c:
            c = [p for p in prods if allowed(p, slot, strict=False)] or prods
        if slot == feat_slot:
            c = [p for p in c if carries(p)] or [p for p in prods if carries(p)] or c
        cand[slot] = c
    pal_map = {p.get("k"): p for p in cat.get("palettes", [])}
    feats = {p["id"]: product_features(p) for p in prods}
    U = {slot: np.array([_unary(p, feats[p["id"]], slot, style, brief, ctx, pal_map) for p in cand[slot]])
         for slot in cand}
    taken = taken or []
    for slot in ("base", "ground", "accent"):
        for i, p in enumerate(cand[slot]):
            for t in taken:
                ts = t.get("slots", {})
                if ts.get(slot) == p["id"]:
                    U[slot][i] -= 2.5 if slot == "base" else 0.8
                if slot == "base" and t.get("base_system") == p["system"]:
                    U[slot][i] -= 0.6
    if mv:
        for slot in ("base", "ground", "accent"):
            bias = (mv.get("bias") or {}).get(slot) or {}
            for i, p in enumerate(cand[slot]):
                U[slot][i] += bias.get(p["system"], 0.0)
                kind = feats[p["id"]]["kind"]
                # The move's feature is drawn in the accent, so the wall behind it is a calm, solid material...
                if slot == "base" and mv.get("accent") == "required" and kind in ("fins", "battens", "baguette",
                                                                                 "perforated") \
                        and not (mv.get("bias") or {}).get("base", {}).get(p["system"]):
                    U[slot][i] -= 1.0
                # ...and bands, frames, grids and colour blocks are solid panels, not fins or perforated screens.
                if slot == "accent" and mv.get("panel_accent") and kind in ("fins", "battens", "baguette", "perforated",
                                                                            "jaali"):
                    U[slot][i] -= 1.2
    if adopted:
        for slot in ("base", "ground", "accent"):
            for i, p in enumerate(cand[slot]):
                if adopted.get("slots", {}).get(slot) == p["id"]:
                    U[slot][i] += 6.0

    B, G, A = cand["base"], cand["ground"], cand["accent"]
    Lb = np.array([feats[p["id"]]["L"] for p in B])[:, None, None]
    Lg = np.array([feats[p["id"]]["L"] for p in G])[None, :, None]
    La = np.array([feats[p["id"]]["L"] for p in A] + [np.nan])[None, None, :]
    ib = np.array([id(p) for p in B])[:, None, None]
    ig = np.array([id(p) for p in G])[None, :, None]
    ia = np.array([id(p) for p in A] + [-1])[None, None, :]
    fb = np.array([feats[p["id"]]["family"] for p in B])[:, None, None]
    fa = np.array([feats[p["id"]]["family"] for p in A] + ["none"])[None, None, :]
    score = U["base"][:, None, None] + U["ground"][None, :, None] + np.append(U["accent"], 0.0)[None, None, :]
    none_acc = (ia == -1)
    gap = np.abs(Lb - np.where(none_acc, Lb, La))
    gap_g = np.abs(Lb - Lg)
    c = (mv or {}).get("contrast") or style["contrast"]
    if c == "high":
        score = score + np.where(none_acc, -0.8, np.clip((gap - 20) / 20, -1.0, 1.0))
        score = score + np.clip((gap_g - 10) / 30, -0.3, 0.5)
    elif c == "medium":
        score = score + np.where(none_acc, -0.3, np.where((gap >= 12) & (gap <= 40), 0.6, -0.4))
    else:
        score = score + np.where(none_acc, 0.6, np.where(gap <= 12, 0.2, -0.8))
    same_bg = ib == ig
    if variant == "minimalist":
        score = score + np.where(same_bg, 1.0, -0.3)
    else:
        score = score + np.where(same_bg, -0.2, 0.3) + np.where(Lg < Lb, 0.2, 0.0)
    score = score + np.where((fa == fb) & ~none_acc & (variant != "minimalist"), -0.4, 0.0)
    score = np.where((ia == ib) & ~none_acc, -1e9, score)
    score = score + np.where((ia == ig) & ~none_acc, -0.3, 0.0)
    distinct = 1 + (~same_bg).astype(int) + ((~none_acc) & (ia != ib) & (ia != ig)).astype(int)
    score = np.where(distinct > style["max_materials"], -1e9, score)
    d = ctx["dislikes"]
    if "busy" in d:
        score = score - 0.6 * np.clip(distinct - 2, 0, None)
    if "overdone" in d:
        score = score + np.where(none_acc, 0.4, -0.2)
    if mv and mv.get("accent") == "required":
        score = score + np.where(none_acc, -2.5, 0.0)
    elif mv and mv.get("accent") == "none":
        score = score + np.where(none_acc, 1.2, -0.6)
    if mv and mv.get("ground") == "distinct":
        score = score + np.where(same_bg, -1.5, 0.3)
    elif mv and mv.get("ground") == "same":
        score = score + np.where(same_bg, 1.0, -0.4)

    flat = np.argsort(score, axis=None)[::-1]
    out, seen = [], set()
    for idx in flat:
        if len(out) >= top_k:
            break
        bi, gi, ai = np.unravel_index(idx, score.shape)
        if score[bi, gi, ai] < -1e8:
            break
        key = (B[bi]["id"], G[gi]["id"])
        if top_k > 1 and key in seen:
            continue
        seen.add(key)
        accent = A[ai] if ai < len(A) else None
        out.append(build_spec(variant, B[bi], G[gi], accent, brief, cat, ctx, float(score[bi, gi, ai]),
                              move=move if mv else None))
    return out


def pick_glass(brief: dict, style: dict, cat: dict, ctx: dict) -> tuple:
    g = brief.get("glass") or {}
    tint = g.get("tint")
    appearance = g.get("appearance") or ("tinted" if style["glass_tint"] != "clear" else "clear")
    if "mirror" in ctx["dislikes"] and appearance == "reflective":
        appearance = "tinted"
    if appearance == "clear" and not tint:
        tint = "clear"
    tint = tint or style["glass_tint"]
    glass_products = catalogue_system(cat, "glass").get("products") or []
    pid = (brief.get("swatches") or {}).get("glass") or GLASS_TINT_ID.get(tint, "GL-GREY")
    prod = next((p for p in glass_products if p["id"] == pid), None)
    if prod is None and glass_products:
        prod = glass_products[0]
    if prod is None:
        prod = {"id": "GL-GREY", "name": "Grey tinted glass", "system": "glass", "hex": "#525a5f", "tier": 1, "kind": "glass"}
    subs = [x.get("sub") for x in (brief.get("systems") or []) if isinstance(x, dict) and x.get("key") == "glass"]
    subs.append(((brief.get("specs") or {}).get("glass") or {}).get("system"))
    system = next((glass_system_name(s) for s in subs if glass_system_name(s)), None) or style["glass_system"]
    share = g.get("share") or ctx["niche"]["glass_share"]
    looks = " ".join(str(x).lower() for x in brief.get("looks") or [])
    chose_glass = "glass" in looks or any(isinstance(x, dict) and x.get("key") == "glass" for x in brief.get("systems") or [])
    if chose_glass and share == "min" and not g.get("share"):
        share = "balanced"
    if "commercial" in ctx["dislikes"] and share == "max":
        share = "balanced"
    return prod, appearance, system, share


def glass_system_name(s) -> Optional[str]:
    s = str(s or "").lower()
    if not s:
        return None
    if "semi" in s:
        return "semi-structural"
    if "spider" in s or "point" in s:
        return "spider"
    if "curtain" in s or "unitis" in s or "unitiz" in s or "stick" in s:
        return "curtain"
    if "structural" in s or "frameless" in s:
        return "structural"
    return None


def grooves_from(brief: dict) -> dict:
    out = {}
    for sysk, sp in (brief.get("specs") or {}).items():
        if isinstance(sp, dict):
            g = sp.get("groove") or sp.get("joint") or sp.get("joint_mm")
            try:
                if g is not None and 0 < float(g) <= 40:
                    out[sysk] = float(g)
            except (TypeError, ValueError):
                pass
    return out


def build_spec(variant: str, base: dict, ground: dict, accent: Optional[dict], brief: dict, cat: dict,
               ctx: dict, score: float = 0.0, move: Optional[str] = None) -> dict:
    style = STYLE_PRESETS[variant]
    glass, appearance, gsys, share = pick_glass(brief, style, cat, ctx)
    mv = DESIGN_MOVES.get(move or "") or {}
    direction = brief.get("pattern") if brief.get("pattern") in ("horizontal", "vertical") else \
        (mv.get("direction") or style["direction"])
    if ctx.get("reference") and "pattern" in ctx["transfer"] and ctx["reference"].get("pattern") in ("horizontal", "vertical"):
        direction = ctx["reference"]["pattern"] if not brief.get("pattern") else direction
    joint = style["joint_mm"] if "joints" not in ctx["dislikes"] else max(3, style["joint_mm"] // 2)
    pattern = style["glass_pattern"] if share != "min" else "none"
    hl = brief.get("highlight") or {}
    entrance_accent = bool(hl.get("entrance")) or ctx["niche"]["highlight_entrance"] or variant == "premium"
    crown_accent = bool(hl.get("crown")) or variant in ("modern", "premium")
    acc = accent["id"] if accent else None
    zones = {
        "upper": "base", "ground": "ground",
        "parapet": "accent" if (acc and crown_accent) else "base",
        "entrance": "accent" if (acc and entrance_accent) else "ground",
        "columns": "accent" if acc else "ground",
        "balcony": "accent" if (acc and variant != "minimalist") else "base",
    }
    slots = {"base": base["id"], "ground": ground["id"], "accent": acc}
    byid = {p["id"]: p for p in catalogue_products(cat)}
    products, seen = [], set()
    for z in SLOT_ZONES:
        pid = slots[zones[z]] or base["id"]
        if (z, pid) not in seen:
            seen.add((z, pid))
            products.append({"zone": z, "code": pid, "name": byid.get(pid, {}).get("name", pid)})
    if pattern != "none" or (brief.get("existing_windows") == "replace"):
        products.append({"zone": "glass", "code": glass["id"], "name": glass["name"]})
    summary = spec_summary(base, ground, accent, glass, pattern, direction)
    return {
        "variant": variant, "label": VARIANT_LABEL[variant], "score": round(score, 3),
        "move": move if mv else None, "move_label": mv.get("label"),
        "slots": slots, "zones": zones, "base_system": base["system"],
        "glass": {"product": glass["id"], "appearance": appearance, "system": gsys, "share": share, "pattern": pattern},
        "layout": {"direction": direction, "joint_mm": joint, "grooves": grooves_from(brief)},
        "makeover": brief.get("makeover") or "replace", "existing_windows": brief.get("existing_windows") or "keep",
        "tier": ctx["tier"], "products": products,
        "summary": f"{mv['label']}: {summary}" if mv else summary,
    }


SUMMARY_NOUN = {"acp": "ACP", "hpl": "HPL", "stone": "stone", "pustone": "stone panels", "grc": "GRC",
                "terracotta": "terracotta", "wood": "battens", "aluminium": "fins", "metal": "screen", "glass": "glass"}


def _named(p: dict) -> str:
    """"Naxian White ACP", but "Teak HPL" and "Dholpur sandstone" stay as they are."""
    noun = SUMMARY_NOUN.get(p.get("system"), "")
    name = p.get("name", "")
    return name if not noun or any(w in name.lower() for w in noun.lower().split()) else f"{name} {noun}"


def spec_summary(base, ground, accent, glass, pattern, direction) -> str:
    parts = [f"{_named(base)} above"]
    if ground["id"] != base["id"]:
        parts.append(f"{ground['name']} at ground floor")
    if accent:
        parts.append(f"{accent['name']} accents")
    if pattern != "none":
        word = {"ribbon": "ribbon bands", "bays": "vertical bays", "panel": "one clean panel", "portal": "a glazed entrance"}[pattern]
        parts.append(f"{glass['name'].lower()} in {word}")
    return ", ".join(parts) + f"; {direction} lines."


# ----------------------------------------------------------------------------------------------------------------
# Design moves. Before Nov 30 every design was "the same building, new cladding colour": the solver varied products,
# the style caption was one sentence, and the renders kept the same massing, so eight images looked alike. Each design
# now gets one design move: a composition the render must show (fins, floor bands, framed windows, a two-tone bay...),
# written as explicit instructions. The four designs of a set always get four different moves.
#   needs:    systems that can build it (None = any panel system). Finals only use moves the user's systems can build.
#   styles:   how well it suits each variant (0 / missing = never used for that variant).
#   bias:     extra score per slot and system for the product solver.
#   accent:   "required" (the move is drawn in the accent material) or "none" (one material).
#   ground:   "distinct" (needs its own ground-floor material) or "same".
#   looks:    words in the frontend's look chips that ask for it.
#   avoid_if: dislike keys that rule it out.
#   feature:  (slot, systems, kinds): the material that carries the idea must be one of these (fins are drawn in a
#             fin or batten product, a timber bay in a wood-look one), whatever the colour answers pull towards.
# ----------------------------------------------------------------------------------------------------------------
DESIGN_MOVES = {
    "fins": {
        "label": "Vertical fins", "direction": "vertical", "needs": ("aluminium", "wood", "terracotta"),
        "styles": {"contemporary": 1.0, "premium": 0.6, "modern": 0.4},
        "bias": {"accent": {"aluminium": 2.2, "wood": 1.8, "terracotta": 1.0}, "base": {"acp": 0.4, "hpl": 0.4}},
        "accent": "required", "looks": ("fin", "louver", "louvre", "wood", "timber"),
        "feature": ("accent", ("aluminium", "wood", "terracotta"), ("fins", "battens", "baguette")),
        "text": "full-height vertical fins in {accent} between every column of windows, standing about 300 mm proud "
                "of the wall so they cast deep vertical shadows, over a calm wall of {base}. The fins are the design: "
                "from the street the building reads as one strong vertical rhythm."},
    "bands": {
        "label": "Floor bands", "direction": "horizontal", "needs": None,
        "styles": {"modern": 1.0, "minimalist": 0.4, "contemporary": 0.3},
        "bias": {"accent": {"acp": 0.6, "hpl": 0.5, "grc": 0.4}}, "accent": "required", "contrast": "high",
        "panel_accent": True, "looks": ("panel", "acp", "sleek", "bold"),
        "text": "a continuous projecting band in {accent} at every floor slab, about 450 mm tall and 150 mm proud, "
                "running the full width of the building and around its corners; between the bands the wall is {base}, "
                "set back, so each floor of windows reads as one long horizontal ribbon with a sharp shadow line."},
    "frames": {
        "label": "Framed windows", "direction": None, "needs": None,
        "styles": {"modern": 0.8, "premium": 0.8, "minimalist": 0.3},
        "bias": {"accent": {"acp": 0.9, "hpl": 0.5, "aluminium": 0.3}}, "accent": "required", "contrast": "high",
        "panel_accent": True, "looks": ("panel", "acp", "metal", "bold"),
        "text": "a deep projecting box frame in {accent} around the windows, about 250 mm deep, grouping each window "
                "with the one above it so every pair reads as one tall framed bay; the wall around the frames is "
                "{base}. The sculpted window boxes and their shadows are the design."},
    "grid": {
        "label": "Expressed grid", "direction": None, "needs": None,
        "styles": {"premium": 0.7, "modern": 0.7, "contemporary": 0.4},
        "bias": {"accent": {"grc": 0.8, "stone": 0.6, "acp": 0.5}}, "accent": "required", "avoid_if": ("busy", "joints"),
        "panel_accent": True,
        "looks": ("stone", "concrete", "grc", "classic"),
        "text": "a bold structural grid: wide vertical pilasters at the building's columns and a beam at every slab "
                "edge, all in {accent} and projecting about 200 mm; each cell of the grid is filled with {base}, set "
                "back, with the windows inside it. The grid must read clearly over the whole renovated facade."},
    "block": {
        "label": "Two-tone massing", "direction": None, "needs": None,
        "styles": {"modern": 0.8, "contemporary": 0.6},
        "bias": {"accent": {"acp": 0.8, "hpl": 0.6}}, "accent": "required", "contrast": "high", "accent_ok": False,
        "avoid_if": ("loud",), "panel_accent": True,
        "looks": ("bold", "dark", "moody", "panel"),
        "text": "two interlocking volumes: one full-height vertical bay of the building (a corner or the stair-core "
                "side) clad in {accent}, the main body in {base}, separated by a slim recessed shadow gap, with the "
                "colour change wrapping over the parapet. Bold, asymmetric colour blocking: the outline stays "
                "exactly as it is, the colour alone makes its proportions read differently."},
    "screen": {
        "label": "Perforated screen", "direction": None, "needs": ("metal", "grc"),
        "styles": {"contemporary": 0.8, "premium": 0.7},
        "bias": {"accent": {"metal": 2.2, "grc": 1.8}}, "accent": "required", "avoid_if": ("busy",),
        "feature": ("accent", ("metal", "grc"), None),
        "looks": ("perforat", "screen", "jaali", "metal"),
        "text": "a second skin of {accent} screen panels standing about 400 mm off the solid wall areas, the stair "
                "core and the parapet, leaving every window clear; behind and around it the wall is {base}. The "
                "screen covers large solid parts of the facade, so its pattern and soft shadows read at a glance."},
    "plinth": {
        "label": "Stone base & portal", "direction": None, "needs": ("stone", "pustone"),
        "styles": {"premium": 1.0, "contemporary": 0.4},
        "bias": {"ground": {"stone": 2.0, "pustone": 1.6}, "accent": {"aluminium": 0.6, "metal": 0.5}},
        "ground": "distinct", "accent_ok": False, "avoid_if": ("heavy",), "looks": ("stone", "classic", "natural"),
        "feature": ("ground", ("stone", "pustone"), None),
        "text": "a heavy base: the ground floor clad in {ground} with deep shadow joints and a tall portal framing "
                "the entrance; above it the upper floors are light and calm in {base} with slim joints, finished by a "
                "crisp crown band in {accent} at the parapet."},
    "baguettes": {
        "label": "Terracotta baguettes", "direction": "horizontal", "needs": ("terracotta",),
        "styles": {"contemporary": 1.0, "premium": 0.5},
        "bias": {"accent": {"terracotta": 2.4}, "base": {"terracotta": 0.8}}, "accent": "required",
        "feature": ("accent", ("terracotta",), None),
        "looks": ("terracotta", "brick", "earthy", "warm"),
        "text": "closely spaced horizontal {accent} baguettes over the solid wall between and beside the windows, "
                "warm and textured, with the window surrounds and the parapet edge in {base}. Rich warm texture "
                "over most of the facade."},
    "monolith": {
        "label": "Monolithic calm", "direction": None, "needs": None,
        "styles": {"minimalist": 1.0, "premium": 0.3},
        "bias": {"base": {"acp": 0.6, "hpl": 0.5, "stone": 0.4}}, "accent": "none", "ground": "same", "accent_ok": False,
        "looks": ("sleek", "light", "airy"),
        "text": "one calm material over the whole facade, {base}, as large-format panels with almost invisible "
                "joints; every window sits in a deep, sharp-edged reveal with a slim dark metal surround, so the "
                "building reads as one carved solid. No bands, no fins, no second colour."},
    "timber": {
        "label": "Warm timber bays", "direction": "vertical", "needs": ("wood", "hpl"),
        "styles": {"contemporary": 0.9, "minimalist": 0.5},
        "bias": {"accent": {"wood": 2.2, "hpl": 1.0}, "base": {"acp": 0.4}}, "accent": "required",
        "feature": ("accent", ("wood", "hpl", "aluminium", "acp"), ("wood", "battens")),
        "looks": ("wood", "timber", "warm", "natural"),
        "text": "{accent} timber-look battens lining the recessed parts of the facade, the balcony fronts, the "
                "soffits and the wall between windows on alternate bays; the rest of the wall is a light, smooth "
                "{base}. Warm wood glowing against a calm light wall."},
}
MOVE_SHOWN_PENALTY = 3.0  # a "more ideas" round shows moves the user has not seen yet


def move_fit(mid: str, brief: dict, ctx: dict, strict: bool) -> Optional[float]:
    """How well a design move suits the brief. None when it cannot be used: in strict mode (the finals) a move needs
    one of the user's chosen systems, and an accent-only makeover cannot re-clad the whole wall."""
    mv = DESIGN_MOVES[mid]
    chosen = {x.get("key") for x in brief.get("systems") or [] if isinstance(x, dict)} - {"glass", None}
    needs = set(mv.get("needs") or ())
    accent_only = (brief.get("makeover") or "") == "accent"
    if strict and needs and chosen and not (needs & chosen):
        return None
    if strict and accent_only and mv.get("accent_ok") is False:
        return None
    nsys = ctx["niche"]["systems"]
    s = 0.8 * max(nsys.get(k, 0.2) for k in needs) if needs else 0.5
    if chosen and needs & chosen:
        s += 1.5
    looks = " ".join(str(x).lower() for x in brief.get("looks") or [])
    if any(k in looks for k in mv.get("looks", ())):
        s += 1.2
    pat = brief.get("pattern") if brief.get("pattern") in ("horizontal", "vertical") else None
    ref = ctx.get("reference") or {}
    if ref and "pattern" in ctx.get("transfer", []) and not pat and ref.get("pattern") in ("horizontal", "vertical"):
        pat = ref["pattern"]
    if pat and mv.get("direction"):
        s += 0.6 if mv["direction"] == pat else -0.4
    if ref and "materials" in ctx.get("transfer", []) and needs & {x.get("key") for x in ref.get("systems") or []}:
        s += 0.8
    if any(d in ctx["dislikes"] for d in mv.get("avoid_if", ())):
        s -= 2.0
    if "overdone" in ctx["dislikes"] and mid == "monolith":
        s += 0.6
    if accent_only and mv.get("accent_ok") is False:
        s -= 3.0
    if mid in ctx.get("move_likes", ()):
        s += 1.2
    elif mid in ctx.get("move_nots", ()):
        s -= 1.5
    elif strict and mid in ctx.get("move_seen", ()):
        s -= 0.8  # the finals add new compositions to the ideas already on screen, unless one was liked
    return s


def choose_moves(brief: dict, ctx: dict, strict: bool, shown: Optional[list] = None, fixed: Optional[dict] = None,
                 seed: str = "") -> dict:
    """One distinct design move per variant: the best total fit, where a variant only takes moves that suit it.
    shown: moves already on screen (each repeat costs MOVE_SHOWN_PENALTY). fixed: variant -> move kept as is (a reel
    idea the user adopted). seed: a small stable jitter, so two sessions with the same answers do not always get the
    same four moves, while one session gets the same moves every time its brief is re-planned."""
    shown = list(shown or [])
    fixed = {v: m for v, m in (fixed or {}).items() if m in DESIGN_MOVES and v in VARIANTS}
    fits = {}
    for mid in DESIGN_MOVES:
        f = move_fit(mid, brief, ctx, strict)
        if f is None or mid in fixed.values():
            continue
        jitter = (int(stable_hash([seed, mid])[:6], 16) / float(0xFFFFFF) - 0.5) * 0.6
        fits[mid] = f + jitter - MOVE_SHOWN_PENALTY * shown.count(mid)
    free = [v for v in VARIANTS if v not in fixed]
    best, best_s = None, -1e9
    for strict_styles in (True, False):
        for perm in itertools.permutations(fits, min(len(free), len(fits))):
            s, ok = 0.0, True
            for v, m in zip(free, perm):
                w = DESIGN_MOVES[m]["styles"].get(v, 0.0)
                if strict_styles and w <= 0:
                    ok = False
                    break
                s += fits[m] + 1.5 * w
            if ok and s > best_s:
                best, best_s = perm, s
        if best is not None:
            break
    out = dict(fixed)
    out.update(dict(zip(free, best or ())))
    for v in VARIANTS:  # fewer usable moves than variants: repeat the best ones rather than leave a variant without
        out.setdefault(v, max(fits, key=fits.get) if fits else "bands")
    return out


def move_ctx(ctx: dict) -> dict:
    """The reactions on reel ideas, as design moves (a heart on a fins idea favours fins)."""
    likes, nots, seen = set(), set(), set()
    for item in ctx.get("reel") or []:
        mid = item.get("move") or (item.get("spec") or {}).get("move")
        if mid and item.get("reaction") == "like":
            likes.add(mid)
        elif mid and item.get("reaction") == "not":
            nots.add(mid)
        elif mid:
            seen.add(mid)
    return dict(ctx, move_likes=likes, move_nots=nots, move_seen=seen - likes - nots)


def _phrase(p: Optional[dict]) -> str:
    if not p:
        return "a slim dark bronze metal trim"
    label = SYSTEM_INFO.get(p.get("system"), ("cladding",))[0]
    if not label[:3].isupper():
        label = label[0].lower() + label[1:]
    return f"{p['name']} ({label}, {str(p.get('hex', '')).upper()})"


def move_text(spec: dict, cat: dict) -> Optional[str]:
    """The design move as a prompt line, with the spec's own products filled in."""
    mv = DESIGN_MOVES.get(spec.get("move") or "")
    if not mv:
        return None
    byid = {p["id"]: p for p in catalogue_products(cat)}
    slots = spec.get("slots") or {}
    base = byid.get(slots.get("base"))
    ground = byid.get(slots.get("ground")) or base
    accent = byid.get(slots.get("accent") or "")
    return f"Design idea, {mv['label'].lower()}: " + mv["text"].format(base=_phrase(base), ground=_phrase(ground),
                                                                        accent=_phrase(accent))


AVOID_WORDS = {"mirror": "too much mirror glass", "gloomy": "a dark, gloomy look", "loud": "loud or flashy colours",
               "busy": "busy patterns", "commercial": "an overly commercial look", "joints": "cluttered joints",
               "heavy": "heavy, blocky massing", "overdone": "too many materials"}
NOTES_MAX = 400


def clean_note(text: Any, n: int = NOTES_MAX) -> str:
    """The user's own words, safe to quote inside a prompt: one line, no control characters or double quotes."""
    s = re.sub(r"[\x00-\x1f\x7f]+", " ", str(text or ""))
    s = re.sub(r"\s+", " ", s.replace('"', "'")).strip()
    return s[:n].rstrip()


def client_lines(brief: dict) -> list:
    """What the user asked for in their own words (notes) and what they want to avoid. Before Nov 30 neither reached
    any render, so typing a wish changed nothing in the images."""
    out = []
    avoid = []
    for a in brief.get("avoid") or []:
        w = AVOID_WORDS.get(str(a).lower()) or clean_note(a, 60)
        if w and w not in avoid:
            avoid.append(w)
    if avoid:
        out.append("The client wants to avoid: " + "; ".join(avoid[:8]) + ".")
    notes = clean_note(brief.get("notes"))
    if notes:
        out.append(f'The client\'s own request, follow it wherever it fits the rules below: "{notes}"')
    return out


def plan_finals(brief: dict, cat: dict, ctx: dict) -> dict:
    """The four final designs: the user's systems and colours, each built on a different design move (an adopted
    reel idea keeps its own move for its variant)."""
    ctx = move_ctx(ctx)
    fixed = {}
    for v, rid in (ctx.get("adopted") or {}).items():
        item = next((i for i in ctx.get("reel") or [] if i.get("reel_id") == rid), None)
        if item and item.get("move"):
            fixed[v] = item["move"]
    moves = choose_moves(brief, ctx, strict=True, fixed=fixed, seed=ctx.get("seed", ""))
    specs, taken = {}, []
    for v in VARIANTS:
        s = solve_variant(v, brief, cat, ctx, taken, move=moves.get(v))[0]
        specs[v] = s
        taken.append(s)
    return specs


def visual_family(p: dict) -> str:
    """How a material reads in a picture, coarser than the catalogue system: wood-look ACP, teak HPL, teak fins and
    wood battens all read as "wood"; flat panels split by tone."""
    f = product_features(p)
    if f["family"] == "wood" or f["kind"] == "wood" or "wood" in str(p.get("finish", "")).lower():
        return "wood"
    if f["family"] in ("stone", "masonry", "metal"):
        return f["family"]
    return "panel-light" if f["L"] > 68 else ("panel-dark" if f["L"] < 40 else "panel-mid")


def reel_swatches(spec: dict, byid: dict) -> list:
    out, seen = [], set()
    for slot in ("base", "ground", "accent"):
        pid = spec["slots"].get(slot)
        if pid and pid not in seen and pid in byid:
            seen.add(pid)
            out.append({"name": byid[pid]["name"], "hex": byid[pid]["hex"]})
    g = byid.get(spec["glass"].get("product"))
    if g and spec["glass"].get("pattern") != "none":
        out.append({"name": g["name"], "hex": g["hex"]})
    return out


def plan_reel(brief: dict, cat: dict, ctx: dict, taken: Optional[list] = None, shown: Optional[list] = None,
              seed: str = "") -> list:
    """Four inspiration ideas, one per style, each on a different design move, from the answers given so far
    (systems, colours, looks and the reference as preferences, not limits). taken: specs already on screen (the
    finals, earlier ideas), whose products are avoided; shown: their moves, which a new round avoids too, so "more
    ideas" brings new compositions instead of recolours."""
    ctx = move_ctx(ctx)
    rctx = dict(ctx, likes=set(), nots=set(), adopted={})
    byid = {p["id"]: p for p in catalogue_products(cat)}
    taken = [s for s in (taken or []) if s]
    moves = choose_moves(brief, ctx, strict=False, shown=shown, seed=seed)
    chosen = []
    for v in VARIANTS:
        pool = solve_variant(v, brief, cat, rctx, taken, top_k=8, soft=True, move=moves.get(v))
        if not pool:
            continue
        fam_used = [visual_family(byid[c["slots"]["base"]]) for c in chosen]
        L_used = [product_features(byid[c["slots"]["base"]])["L"] for c in chosen]

        def pick_score(s):
            b = byid[s["slots"]["base"]]
            pen = 3.0 if visual_family(b) in fam_used else 0.0
            if L_used:
                pen += 1.0 if min(abs(product_features(b)["L"] - L) for L in L_used) < 10 else 0.0
            return s["score"] - pen
        best = max(pool, key=pick_score)
        chosen.append(best)
        taken.append(best)
    items = []
    for s in chosen:
        b = byid[s["slots"]["base"]]
        mv = DESIGN_MOVES.get(s.get("move") or "") or {}
        # Named after the material that carries the idea: the fins' or the screen's material, the stone base, or
        # the wall itself for one-material moves. The other materials show as swatches.
        lead = s["slots"].get("accent") if mv.get("accent") == "required" else \
            (s["slots"].get("ground") if mv.get("ground") == "distinct" else None)
        b = byid.get(lead or "") or b
        label = f"{s.get('move_label') or VARIANT_LABEL[s['variant']]} · {b['name']}"
        items.append({"reel_id": new_id("reel"), "label": label[:64], "summary": s["summary"], "style": s["variant"],
                      "style_label": VARIANT_LABEL[s["variant"]], "swatches": reel_swatches(s, byid),
                      "move": s.get("move"), "spec": s, "status": "queued", "reaction": None})
    return items


# ============================================================================
# Compositor: true-scale layout draft, glazing grids, material ID pass
# ============================================================================

def _hash2(i, j, seed: int = 0):
    x = np.sin(i * 12.9898 + j * 78.233 + seed * 37.719) * 43758.5453
    return x - np.floor(x)


def _lines(x, period: float, width: float, mpp: float):
    """Anti-aliased coverage (0..1) of lines of `width` metres every `period` metres."""
    d = np.abs(((x + period / 2) % period) - period / 2)
    edge = max(mpp * 0.5, 1e-4)
    cov = np.clip((width / 2 + edge - d) / (2 * edge), 0, 1)
    if width < mpp:
        cov = cov * (width / mpp)
    return cov


def _module(prod: dict, sysd: dict, layout: dict) -> tuple:
    mw, mh = [float(x) for x in (sysd.get("module_m") or [1.2, 2.4])]
    kind = prod.get("kind") or SYSTEM_INFO.get(prod.get("system"), SYSTEM_INFO["acp"])[4]
    if kind in ("solid", "wood", "stone", "grc"):
        lo, hi = min(mw, mh), max(mw, mh)
        mw, mh = (hi, lo) if layout.get("direction") == "horizontal" else (lo, hi)
    return mw, mh, kind


def material_field(prod: dict, sysd: dict, u: np.ndarray, v: np.ndarray, layout: dict, mpp: float,
                   seed: int = 0) -> np.ndarray:
    """Colour (N,3) float32 of a catalogue product laid at true scale on plane coordinates u, v (metres)."""
    base = np.array(hex_to_rgb(prod.get("hex")), np.float32)
    mw, mh, kind = _module(prod, sysd, layout)
    joint = max(float(layout.get("joint_mm") or sysd.get("joint_mm") or 8), 2.0) / 1000.0
    fin = prod.get("finish", "solid")
    vertical = layout.get("direction") == "vertical"
    n = u.size
    f = np.ones(n, np.float32)
    jcol = 0.42
    if kind in ("solid", "wood", "grc"):
        iu, iv = np.floor(u / mw), np.floor(v / mh)
        f *= 1 + (_hash2(iu, iv, seed) - 0.5) * 0.03
        if kind == "wood":
            along = v if vertical else u
            across = u if vertical else v
            f *= 1 + 0.06 * np.sin(across * 2 * np.pi * 9 + 2.5 * np.sin(along * 1.7 + iu)) \
                * (0.6 + 0.4 * _hash2(iu, iv, seed + 1))
        if fin == "metallic":
            f *= 1 + 0.05 * np.sin(v * 0.8 + u * 0.25)
        if fin == "textured":
            f *= 1 + (_hash2(np.floor(u / 0.004), np.floor(v / 0.004), seed) - 0.5) * 0.06
        if kind == "grc" and fin == "jaali":
            pu, pv = (u % 0.3) / 0.3 - 0.5, (v % 0.3) / 0.3 - 0.5
            hole = (np.abs(pu) + np.abs(pv)) < 0.22
            f = np.where(hole, 0.35, f)
        line = np.maximum(_lines(u, mw, joint, mpp), _lines(v, mh, joint, mpp))
        f = f * (1 - line) + jcol * line
    elif kind == "stone":
        iv = np.floor(v / mh)
        us = u + 0.5 * mw * (iv % 2)
        iu = np.floor(us / mw)
        f *= 1 + (_hash2(iu, iv, seed) - 0.5) * 0.14
        f *= 1 + (_hash2(np.floor(u / 0.01), np.floor(v / 0.01), seed + 3) - 0.5) * 0.08
        if fin == "stacked":
            f *= 1 + 0.12 * (_hash2(np.floor(u / 0.3), np.floor(v / 0.08), seed + 5) - 0.5)
        line = np.maximum(_lines(us, mw, joint, mpp), _lines(v, mh, joint, mpp))
        f = f * (1 - line) + 0.75 * line
    elif kind in ("fins", "battens", "baguette"):
        period = {"fins": 0.30, "battens": 0.15, "baguette": 0.12}[kind]
        face = {"fins": 0.35, "battens": 0.75, "baguette": 0.6}[kind]
        x = u if vertical else v
        t = (x % period) / period
        on = t < face
        if period / max(mpp, 1e-4) < 3:
            f *= face + (1 - face) * 0.45
        else:
            shade = 0.88 + 0.12 * np.sin(np.pi * np.clip(t / face, 0, 1))
            f = np.where(on, shade, 0.45)
        if kind == "battens" or prod.get("finish") == "wood":
            along = v if vertical else u
            f *= 1 + 0.05 * np.sin(along * 2 * np.pi * 3 + 3 * _hash2(np.floor(x / period), 0, seed))
    elif kind == "perforated":
        sp = 0.04
        if sp / max(mpp, 1e-4) < 3:
            f *= 1 - 0.28 * 0.6
        else:
            du, dv = (u % sp) - sp / 2, (v % sp) - sp / 2
            f = np.where(du * du + dv * dv < 0.012 ** 2, 0.35, 1.0)
        line = np.maximum(_lines(u, mw, 0.006, mpp), _lines(v, mh, 0.006, mpp))
        f = f * (1 - line) + jcol * line
    else:
        f *= 1.0
    return (base[None, :] * f[:, None]).astype(np.float32)


GLASS_GRID = {  # module w, module h, vertical member m, horizontal member m
    "curtain": (1.2, 3.0, 0.065, 0.065),
    "semi-structural": (1.2, 3.0, 0.05, 0.02),
    "structural": (1.5, 3.0, 0.02, 0.02),
    "spider": (1.5, 2.0, 0.015, 0.015),
}


def glass_field(gprod: dict, appearance: str, system: str, u, v, yn, mpp: float) -> tuple:
    base = np.array(hex_to_rgb(gprod.get("hex")), np.float32)
    interior = np.array([40, 46, 52], np.float32)
    sky = np.array([205, 218, 228], np.float32)
    refl = (1 - 0.6 * np.clip(yn, 0, 1))[:, None]
    if appearance == "reflective":
        col = 0.35 * base + 0.65 * sky * (0.55 + 0.45 * refl)
    elif appearance == "frosted":
        col = np.broadcast_to(0.6 * np.array([232, 236, 238], np.float32) + 0.4 * base, (u.size, 3)).copy()
    elif appearance == "clear":
        col = 0.45 * base + 0.55 * interior + 0.22 * sky * refl
    else:
        col = 0.7 * base + 0.3 * interior + 0.16 * sky * refl
    col = np.broadcast_to(col, (u.size, 3)).astype(np.float32).copy()
    mw, mh, vm, hm = GLASS_GRID.get(system, GLASS_GRID["semi-structural"])
    grid = np.maximum(_lines(u, mw, vm, mpp), _lines(v, mh, hm, mpp))
    frame = np.array([58, 61, 64], np.float32) if system != "structural" else np.array([25, 25, 27], np.float32)
    col = col * (1 - grid[:, None]) + frame * grid[:, None]
    if system == "spider" and mpp < 0.03:
        du = np.abs(((u + mw / 2) % mw) - mw / 2)
        dv = np.abs(((v + mh / 2) % mh) - mh / 2)
        fit = (du * du + dv * dv) < 0.045 ** 2
        col[fit] = np.array([170, 172, 175], np.float32)
        grid = np.maximum(grid, fit.astype(np.float32))
    return col, grid > 0.35


ID_COLOURS = {"base": (230, 25, 75), "ground": (60, 180, 75), "accent": (0, 130, 200), "glass": (255, 225, 25),
              "frame": (245, 130, 48), "cleanup": (145, 30, 180)}


ACCENT_MIN_SHARE = 0.18  # an accent upgrade must still read in the picture: at least this share of the facade wall


def accent_mask(labels: np.ndarray, building: np.ndarray, zones: dict, V: np.ndarray, bands: list) -> np.ndarray:
    """Where a "Subtle accent upgrade" goes: the detected parapet, entrance, columns and balconies. When the photo
    shows few of those (an unfinished frame, a plain block), the detected zones can be a sliver (0.3% of the photo
    in one case, so the "design" was the photo itself). Then the classic accent lines are added: a crown band at
    the top, corner strips at both ends and fascia bands along each floor slab."""
    h, w = labels.shape
    wall = (labels == WALL) & building
    acc = np.zeros((h, w), bool)
    for z in ("parapet", "entrance", "columns", "balcony"):
        acc |= zones.get(z, np.zeros((h, w), bool))
    total = int(wall.sum())
    if not total or int((acc & wall).sum()) >= ACCENT_MIN_SHARE * total:
        return acc
    # Extents of the main facade from where its wall pixels actually are, so a sliver of a neighbouring wall or a
    # thin stair tower does not set the corners or the crown.
    ys, xs = np.nonzero(wall)
    r0, r1 = np.percentile(ys, [6, 99.5])
    c0, c1 = np.percentile(xs, [2, 98])
    bh, bw = max(1.0, r1 - r0), max(1.0, c1 - c0)
    yy, xx = np.mgrid[0:h, 0:w]
    lines = (yy < r0 + 0.07 * bh) | (xx < c0 + 0.05 * bw) | (xx > c1 - 0.05 * bw)
    finite = np.isfinite(V)
    if len(bands) > 1 and (finite & wall).mean() > 0.5 * wall.mean():
        for a, _ in bands[1:]:  # each upper floor starts at a slab: a ~0.6 m fascia band along it
            lines |= finite & (np.abs(V - a) < 0.25)
    else:
        n = max(2, len(bands) or 4)
        for i in range(1, n):
            lines |= np.abs(yy - (r1 - i * bh / n)) < 0.018 * bh
    return acc | (wall & lines)


def edit_region(brief: dict, labels: np.ndarray, building: np.ndarray, zones: dict, V: np.ndarray, bands: list,
                user_mask: Optional[np.ndarray], mpp: float) -> dict:
    import cv2
    h, w = labels.shape
    scope = brief.get("scope") or {}
    mode = scope.get("mode") or "all"
    wall = (labels == WALL) & building
    region = np.zeros((h, w), bool)
    if mode == "floors" and scope.get("floors"):
        fm = floor_masks(building, V, bands)
        for fl in scope["floors"]:
            try:  # the frontend numbers floors from 0 (0 = ground, shown as "G"); fm[0] is the ground floor
                i = int(fl) if isinstance(fl, (int, float)) or str(fl).isdigit() else \
                    (0 if str(fl).lower() in ("ground", "g") else len(fm) - 1)
            except Exception:
                continue
            if 0 <= i < len(fm):
                region |= fm[i]
    elif mode == "zones" and scope.get("zones"):
        for z in scope["zones"]:
            if z in zones:
                region |= zones[z]
    else:
        region = building.copy()
    if user_mask is not None:
        um = resize_to(user_mask.astype(np.uint8), w, h, nearest=True).astype(bool)
        region = (region & um) if mode != "all" else um
        region &= building
    if (brief.get("makeover") or "replace") == "accent":
        region &= accent_mask(labels, building, zones, V, bands)
    ew = brief.get("existing_windows") or "keep"
    protect = np.isin(labels, (DOOR, RAILING, SIGN)) | (labels == WINDOW)
    if ew == "replace":
        protect &= labels != WINDOW
    edit = region & (wall | ((labels == WINDOW) & (ew == "replace")) | (labels == COLUMN)) & ~protect
    frames = np.zeros((h, w), bool)
    if ew == "frame":
        k = max(2, int(round(0.08 / max(mpp, 1e-3))))
        win = (labels == WINDOW).astype(np.uint8)
        ring = cv2.dilate(win, np.ones((2 * k + 1, 2 * k + 1), np.uint8)).astype(bool) & ~win.astype(bool)
        frames = ring & region & building
        edit |= frames
    cleanup = np.zeros((h, w), bool)
    rem = [str(x).lower() for x in (brief.get("remove") or [])]
    if any("vehicle" in r or "car" in r for r in rem):
        cleanup |= labels == CAR
    if any("people" in r or "person" in r for r in rem):
        cleanup |= labels == PERSON
    if any("wire" in r for r in rem):
        ys, xs = np.nonzero(building)
        if xs.size:
            x0, x1 = max(0, xs.min() - w // 20), min(w, xs.max() + w // 20)
            y0 = max(0, ys.min() - h // 12)
            band = np.zeros((h, w), bool)
            band[y0:ys.min() + 2, x0:x1] = True
            cleanup |= band & (labels == SKY)
    if cleanup.any():
        cleanup = cv2.dilate(cleanup.astype(np.uint8), np.ones((7, 7), np.uint8)).astype(bool) & ~edit & ~protect
    return {"edit": edit, "frames": frames, "cleanup": cleanup, "protect": protect & building}


def glass_regions(spec: dict, zones: dict, labels: np.ndarray, building: np.ndarray, U, V, bands: list,
                  edit: np.ndarray) -> np.ndarray:
    h, w = labels.shape
    g = spec["glass"]
    out = np.zeros((h, w), bool)
    if spec.get("existing_windows") == "replace":
        out |= (labels == WINDOW) & edit
    pat, share = g["pattern"], g["share"]
    finite = np.isfinite(U) & np.isfinite(V) & building
    if pat == "none" or not finite.any() or not bands:
        return out
    u_lo, u_hi = np.nanpercentile(U[finite], [3, 97])
    width = max(u_hi - u_lo, 1.0)
    upper = zones.get("upper", np.zeros_like(edit)) & edit
    ground = (zones.get("ground", np.zeros_like(edit)) | zones.get("entrance", np.zeros_like(edit))) & edit
    big = share == "max"
    if pat == "ribbon":
        for (a, b) in bands[1:]:
            lo, hi = (a + 0.6, b - 0.25) if big else (a + 0.9, a + 2.3)
            out |= upper & (V >= lo) & (V <= min(hi, b - 0.15)) & (U >= u_lo + 0.06 * width) & (U <= u_hi - 0.06 * width)
    elif pat == "bays":
        wins = labels == WINDOW
        cols = []
        if wins.any():
            uu = U[wins & finite]
            if uu.size:
                hist, edges = np.histogram(uu, bins=max(4, int(width / 0.6)))
                peaks = [0.5 * (edges[i] + edges[i + 1]) for i in range(len(hist))
                         if hist[i] > 0.3 * hist.max() and (i == 0 or hist[i] >= hist[i - 1]) and
                         (i == len(hist) - 1 or hist[i] >= hist[i + 1])]
                cols = peaks[:6]
        if not cols:
            cols = [u_lo + width / 3, u_lo + 2 * width / 3]
        half = 0.9 if big else 0.6
        for c in cols:
            out |= upper & (np.abs(U - c) <= half)
    elif pat == "panel":
        frac = 0.45 if big else 0.3
        c = (u_lo + u_hi) / 2
        out |= upper & (np.abs(U - c) <= frac * width / 2)
    elif pat == "portal":
        doors = labels == DOOR
        if doors.any() and np.isfinite(U[doors]).any():
            c = float(np.nanmedian(U[doors]))
        else:
            c = (u_lo + u_hi) / 2
        top = bands[0][1] + (bands[1][1] - bands[1][0] if len(bands) > 1 and big else 0)
        out |= (ground | upper) & (np.abs(U - c) <= (2.2 if big else 1.5)) & (V <= top)
    return out & ~(labels == DOOR)


def compose(img: np.ndarray, A: dict, zones: dict, region: dict, spec: dict, cat: dict, summary: dict) -> dict:
    """Paint the planned materials onto the photo at true scale. Returns the draft and its element table."""
    import cv2
    h, w = img.shape[:2]
    labels = A["labels"]
    building = A["building"].astype(bool)
    U = A["u"].astype(np.float32)
    V = A["v"].astype(np.float32)
    shading = A["shading"].astype(np.float32)
    area = A["area"]
    edit = region["edit"]
    finite = np.isfinite(U) & np.isfinite(V)
    mpp = float(np.sqrt(np.median(area[edit & (area > 0)]))) if (edit & (area > 0)).any() else 0.01
    byid = {p["id"]: p for p in catalogue_products(cat)}
    draft = img.astype(np.float32).copy()
    idmap = np.zeros((h, w, 3), np.uint8)
    elements = []
    gl = glass_regions(spec, zones, labels, building, U, V, summary.get("bands") or [], edit)
    mat_edit = edit & ~gl & ~region["frames"]
    # fill non-finite plane coordinates (rare) from image coordinates so textures stay continuous
    if (mat_edit & ~finite).any():
        ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
        U = np.where(finite, U, xs * mpp)
        V = np.where(finite, V, (h - ys) * mpp)
    slot_masks = {"base": np.zeros((h, w), bool), "ground": np.zeros((h, w), bool), "accent": np.zeros((h, w), bool)}
    for z in SLOT_ZONES:
        zm = zones.get(z)
        if zm is None:
            continue
        slot = spec["zones"][z]
        if not spec["slots"].get(slot):
            slot = "base"
        slot_masks[slot] |= zm & mat_edit
    # columns detected as their own label are part of the edit too
    slot_masks[spec["zones"]["columns"] if spec["slots"].get(spec["zones"]["columns"]) else "base"] |= \
        (labels == COLUMN) & mat_edit & ~np.logical_or.reduce([m for m in slot_masks.values()])
    zone_for_slot = {"base": "upper floors", "ground": "ground floor", "accent": "accents (parapet, entrance, columns)"}
    seed = int(stable_hash(spec["slots"])[:6], 16) % 997
    for slot, m in slot_masks.items():
        if not m.any():
            continue
        prod = byid[spec["slots"][slot]]
        sysd = catalogue_system(cat, prod["system"])
        col = material_field(prod, sysd, U[m], V[m], layout_for(spec, prod), mpp, seed)
        draft[m] = col * shading[m][:, None]
        idmap[m] = ID_COLOURS[slot]
        elements.append({"id": f"{slot}_cladding", "slot": slot, "product": prod, "system": prod["system"],
                         "mask": m, "kind": "material", "where": zone_for_slot[slot]})
    grid = np.zeros((h, w), bool)
    if gl.any():
        gp = byid.get(spec["glass"]["product"]) or {"id": "GL-GREY", "name": "Grey glass", "hex": "#525a5f", "system": "glass"}
        ys = np.nonzero(gl)[0].astype(np.float32) / h
        col, gr = glass_field(gp, spec["glass"]["appearance"], spec["glass"]["system"], U[gl], V[gl], ys, mpp)
        draft[gl] = col * np.clip(shading[gl], 0.7, 1.3)[:, None]
        idmap[gl] = ID_COLOURS["glass"]
        gm = np.zeros((h, w), bool)
        gm[gl] = gr
        grid = gm
        elements.append({"id": "glazing", "slot": "glass", "product": gp, "system": "glass", "mask": gl, "kind": "glass",
                         "where": {"ribbon": "ribbon window bands", "bays": "vertical glazed bays",
                                   "panel": "one glazed panel", "portal": "double-height glazed entrance",
                                   "none": "replaced windows"}[spec["glass"]["pattern"]]})
    if region["frames"].any():
        fp = byid.get(spec["slots"].get("accent") or "") or byid.get("ACP-GRAPHITE") or byid[spec["slots"]["base"]]
        fm = region["frames"]
        draft[fm] = np.array(hex_to_rgb(fp["hex"]), np.float32)[None, :] * shading[fm][:, None]
        idmap[fm] = ID_COLOURS["frame"]
        elements.append({"id": "window_frames", "slot": "frame", "product": fp, "system": fp["system"], "mask": fm,
                         "kind": "frame", "where": "80 mm frames around existing windows"})
    if region["cleanup"].any():
        cm = region["cleanup"].astype(np.uint8) * 255
        filled = cv2.inpaint(np.clip(draft, 0, 255).astype(np.uint8), cm, 9, cv2.INPAINT_TELEA)
        draft[region["cleanup"]] = filled[region["cleanup"]]
        idmap[region["cleanup"]] = ID_COLOURS["cleanup"]
        elements.append({"id": "cleanup", "slot": "cleanup", "product": None, "system": None, "mask": region["cleanup"],
                         "kind": "cleanup", "where": "remove clutter"})
    draft = np.clip(draft, 0, 255).astype(np.uint8)
    for e in elements:
        e["bbox"] = mask_bbox_1000(e["mask"])
        sel = e["mask"]
        if e["kind"] in ("material", "frame") and sel.sum() > 50:
            import cv2 as _cv
            er = _cv.erode(sel.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
            sel = er if er.sum() > 50 else sel
            e["target_lab"] = rgb_to_lab(draft[sel].reshape(-1, 3).mean(0))
        e["area_m2"] = float(area[e["mask"]].sum())
    alpha = edit | region["cleanup"]
    return {"draft": draft, "idmap": idmap, "elements": elements, "grid": grid, "glass": gl, "alpha": alpha, "mpp": mpp}


def layout_for(spec: dict, prod: dict) -> dict:
    lay = dict(spec.get("layout") or {})
    g = (lay.get("grooves") or {}).get(prod.get("system"))
    if g:
        lay["joint_mm"] = g
    return lay


def swatch_bytes(prod: dict, cat: dict, layout: dict, media: Optional["Media"] = None, side: int = 384) -> bytes:
    if prod.get("img_key") and media is not None:
        data = media.get(prod["img_key"])
        if data:
            return data
    ys, xs = np.mgrid[0:side, 0:side].astype(np.float32)
    mpp = 2.4 / side
    if prod.get("system") == "glass":
        col, _ = glass_field(prod, "tinted", "semi-structural", xs.ravel() * mpp, (side - ys.ravel()) * mpp,
                             ys.ravel() / side, mpp)
    else:
        col = material_field(prod, catalogue_system(cat, prod["system"]), xs.ravel() * mpp, (side - ys.ravel()) * mpp,
                             layout, mpp)
    return to_jpeg(np.clip(col.reshape(side, side, 3), 0, 255), 88)


# ============================================================================
# Prompt compiler (deterministic; the language model never names products)
# ============================================================================

def product_desc(p: dict, cat: dict, layout: dict) -> str:
    sysd = catalogue_system(cat, p["system"])
    mw, mh, kind = _module(p, sysd, layout)
    label = SYSTEM_INFO.get(p["system"], ("cladding",))[0]
    fin = p.get("finish", "solid")
    s = f"{p['name']} {label.lower()} ({p['hex'].upper()}, {fin} finish)"
    if kind in ("solid", "wood", "grc"):
        s += f", {int(mw * 1000)} x {int(mh * 1000)} mm panels with {layout.get('joint_mm')} mm dark recessed joints"
    elif kind == "stone":
        s += f", {int(mw * 1000)} x {int(mh * 1000)} mm slabs in running bond with thin joints"
    elif kind in ("fins", "battens", "baguette"):
        sp = {"fins": 300, "battens": 150, "baguette": 120}[kind]
        s += f", {layout.get('direction')} members at {sp} mm centres casting soft shadows"
    elif kind == "perforated":
        s += ", fine round perforations over a dark backing"
    return s


def element_rows(elements: list, spec: dict, cat: dict, swatch_index: dict, with_boxes: bool = True) -> list:
    rows = []
    for e in elements:
        if e["bbox"] is None and with_boxes:
            continue
        if e["kind"] in ("material", "frame"):
            desc = f"{e['where']}: {product_desc(e['product'], cat, layout_for(spec, e['product']))}"
        elif e["kind"] == "glass":
            g = spec["glass"]
            desc = (f"{e['where']}: {e['product']['name'].lower()}, {g['appearance']}, {g['system']} glazing with "
                    f"{'slim dark mullions' if g['system'] in ('curtain', 'semi-structural') else 'near-invisible silicone joints'}")
        else:
            desc = "remove the listed clutter and continue the background naturally"
        row = {"id": e["id"], "desc": desc}
        if with_boxes:
            si = swatch_index.get(e["id"])
            if si:
                row.update({"from": f"image {si}", "src_bbox": [0, 0, 1000, 1000], "tgt_bbox": e["bbox"]})
            else:
                row["bbox"] = e["bbox"]
        rows.append(row)
    return rows


def _ordinal(n: int) -> str:
    return f"{n}{'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def floor_phrase(idx: list) -> str:
    """[0, 1, 2, 5] -> "ground to 2nd floors and the 5th floor" (0 = ground floor, as the frontend numbers them)."""
    idx = sorted(set(int(i) for i in idx))
    name = (lambda i: "ground" if i == 0 else _ordinal(i))
    runs, start = [], None
    for i, v in enumerate(idx):
        if start is None:
            start = v
        if i == len(idx) - 1 or idx[i + 1] != v + 1:
            runs.append((start, v))
            start = None
    parts = [f"the {name(a)} floor" if a == b else f"the {name(a)} to {name(b)} floors" for a, b in runs]
    return parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]


ZONE_WORDS = {"entrance": "the entrance surround", "columns": "the columns", "balcony": "the balcony fronts",
              "parapet": "the parapet and roof edge", "ground": "the ground floor walls", "upper": "the upper floor walls"}
REMOVE_WORDS = {"wires": "overhead wires and cable poles", "vehicles": "parked vehicles", "people": "people"}


def final_rows(spec: dict, cat: dict, ground_in_scope: bool = True) -> list:
    """The materials the render applies, in words with their exact colours (reel_rows, without the ground-floor row
    when the ground floor is not being renovated)."""
    rows = reel_rows(spec, cat)
    if not ground_in_scope:
        rows = [r for r in rows if r["id"] != "ground_cladding"]
    return rows


def compile_final_prompt(spec: dict, cat: dict, scope: dict, attempt: int = 0, swatch_rows: Optional[list] = None,
                         remove: Optional[list] = None, brief: Optional[dict] = None) -> str:
    """One final design as an edit of the user's photo, written the way the inspiration reel's prompt is (its
    renders were the best-looking images): what changes, what stays, how it is finished, then the box rows.
    No layout draft or colour map is sent; FLUX copied their flat colours into the renders. The scope is also
    enforced after rendering (render_zone): pixels outside it are the photo's own.
    scope: {"mode", "floors" (selected indices), "total" (storeys), "zones", "box", "keep_boxes"}."""
    style = STYLE_PRESETS[spec["variant"]]
    mode = scope.get("mode") or "all"
    total = int(scope.get("total") or 0)
    sel = sorted(set(int(i) for i in scope.get("floors") or []))
    ground_in = mode != "floors" or 0 in sel
    lines = ["ref_image_0 is a photograph of a real building. Show the same photograph after a professionally "
             "designed facade renovation of the main building <renovate>, as an architect's finished project "
             "photograph taken from exactly the same spot."]
    if mode == "floors" and sel:
        rest = [i for i in range(total) if i not in sel] if total else []
        s = (f"Renovate only {floor_phrase(sel)} of the main building"
             + (f" (this building has {total} storeys including the ground floor; floors are counted up from the "
                f"ground floor)" if total else "") + ".")
        if rest:
            s += f" Leave {floor_phrase(rest)} exactly as in the photo, unchanged."
        lines.append(s)
    elif mode == "zones" and scope.get("zones"):
        words = [ZONE_WORDS[z] for z in scope["zones"] if z in ZONE_WORDS]
        lines.append("Renovate only " + (", ".join(words[:-1]) + " and " + words[-1] if len(words) > 1 else words[0])
                     + " of the main building. Everything else stays exactly as it is in the photo.")
    elif mode == "mask":
        lines.append("Renovate only the part of the main building inside <renovate>. Everything else stays exactly "
                     "as it is in the photo.")
    else:
        lines.append("Renovate the whole visible facade of the main building.")
    mk = spec.get("makeover") or "replace"
    if mk == "accent":
        lines.append("Keep the existing wall finish and colour, and add the new materials as accents only: a crown "
                     "band at the parapet, corner strips, slab-edge fascia bands, the entrance surround and the columns.")
    elif mk == "overclad":
        lines.append("Clad over the existing walls with the new cladding system: flush, crisp edges and returns.")
    else:
        lines.append("Replace the existing wall finish with the new cladding.")
    mt = move_text(spec, cat)
    if mt:
        lines.append(mt + " This idea must be obvious at first glance; it is what makes this design different.")
    lines.append(f"{'Mood' if mt else 'Design concept'}: {style['caption']}. Make the {'idea' if mt else 'concept'} "
                 "read clearly at a glance: real material texture, crisp panel joints and edges, neat window surrounds "
                 "and reveals, finished slab edges and soffits, a finished parapet"
                 + (" and a clean, well-detailed ground floor and entrance." if ground_in else "."))
    lines += ["Facade elements:", json.dumps(final_rows(spec, cat, ground_in), ensure_ascii=False)]
    lines += client_lines(brief or {})
    ew = spec.get("existing_windows") or "keep"
    if ew == "replace":
        lines.append("Replace the existing windows with the new glazing in the same openings, with slim dark frames.")
    elif ew == "frame":
        lines.append("Keep every window in place and add slim 80 mm metal frames around each opening.")
    else:
        lines.append("Keep every window and door opening where it is, at its size, finished with neat reveals.")
    lines.append("Show the renovated part completed and cared for: remove scaffolding, bamboo poles, construction "
                 "nets and sheeting, loose cables, debris and stains from it.")
    gone = [REMOVE_WORDS[r] for r in (remove or []) if r in REMOVE_WORDS]
    if gone:
        lines.append("Also remove " + ", ".join(gone) + " from the photo and continue the background naturally.")
    lines.append("Keep from the photo: the camera position, perspective, framing and light; the building's outline, "
                 "height and number of floors; the position and size of every window, door and balcony; the "
                 "neighbouring buildings, boundary walls, sky, trees and street"
                 + ("." if "people" in (remove or []) or "vehicles" in (remove or []) else ", vehicles and people."))
    lines.append("Rules: use only the listed materials and colours; no extra floors and no new openings except the "
                 "listed glass; no text, letters, numbers, logos or signage. A sharp, high-resolution "
                 "architectural photograph in natural daylight, with real material texture, crisp joints, natural "
                 "shadows and reflections consistent with the photo.")
    if attempt >= 1:
        lines.append("Be strict: the camera, perspective, building outline and every opening stay exactly where they "
                     "are in the photo.")
    rows = []
    if scope.get("box"):
        rows.append({"id": "renovate", "from": "ref_image_0", "src_bbox": scope["box"], "tgt_bbox": scope["box"],
                     "desc": "this part of the building, renovated as described"})
    for i, b in enumerate(scope.get("keep_boxes") or []):
        rows.append({"id": f"keep_{i + 1}", "from": "ref_image_0", "src_bbox": b, "tgt_bbox": b,
                     "desc": "neighbouring building, unchanged"})
    rows += swatch_rows or []
    if rows:
        lines.append("Elements, boxes as [top, left, bottom, right] on a 0-1000 grid of the photo: "
                     + json.dumps(rows, ensure_ascii=False))
    return "\n".join(lines)


def keep_rows_for(labels: np.ndarray, building: np.ndarray, spec: dict) -> list:
    rows = []
    for lab, name in ((WINDOW, "existing windows, frames and grilles"), (DOOR, "doors and gates"),
                      (RAILING, "balcony railings"), (SKY, "sky"), (TREE, "trees and plants")):
        if lab == WINDOW and spec.get("existing_windows") == "replace":
            continue
        m = (labels == lab) & (building if lab in (WINDOW, DOOR, RAILING) else True)
        if m.sum() > 0.002 * m.size:
            rows.append({"id": "keep_" + LABEL_NAMES[lab], "desc": f"Keep: {name} unchanged", "bbox": mask_bbox_1000(m)})
    return rows


def reel_rows(spec: dict, cat: dict) -> list:
    byid = {p["id"]: p for p in catalogue_products(cat)}
    rows = []
    for slot, where in (("base", "upper floors"), ("ground", "ground floor"), ("accent", "parapet, entrance and edges")):
        pid = spec["slots"].get(slot)
        if pid and (slot != "ground" or pid != spec["slots"]["base"]):
            rows.append({"id": f"{slot}_cladding", "desc": f"{where}: {product_desc(byid[pid], cat, layout_for(spec, byid[pid]))}"})
    g = spec["glass"]
    if g["pattern"] != "none":
        gp = byid.get(g["product"], {"name": "tinted glass"})
        rows.append({"id": "glazing", "desc": f"{g['pattern']} glazing in {gp['name'].lower()}, {g['system']} system"})
    return rows


def compile_reel_prompt(spec: dict, cat: dict, niche: dict, floors: int, brief: Optional[dict] = None) -> str:
    style = STYLE_PRESETS[spec["variant"]]
    rows = reel_rows(spec, cat)
    mt = move_text(spec, cat)
    return "\n".join([
        f"Photorealistic architectural photograph of a {floors}-storey {niche['noun']} in an Indian city, "
        f"street-level eye-height view, soft daylight, 24 mm lens, the whole front facade in frame.",
        *([mt] if mt else []),
        f"Mood: {style['caption']}.",
        "Facade elements:", json.dumps(rows, ensure_ascii=False),
        *client_lines(brief or {}),
        "No text, letters, logos, signage, people or watermarks. Real built materials only.",
    ])


def compile_reel_photo_prompt(spec: dict, cat: dict, brief: Optional[dict] = None) -> str:
    """An inspiration image on the user's own photo: no masks or layout draft, so the prompt carries the structure
    rules itself. It asks for a finished, confidently designed building, not a recolour of the snapshot: the
    building's bones stay, construction clutter and overlays go. The design move leads, so the four ideas differ in
    composition, not only in colour."""
    style = STYLE_PRESETS[spec["variant"]]
    mt = move_text(spec, cat)
    return "\n".join([
        "Image 1 is a photograph of a real building. Show the same building after a complete, professionally "
        "designed facade renovation, as an architect's finished project photograph.",
        "Keep from image 1: the camera position, perspective and framing; the building's outline, height and number "
        "of floors; the position and size of every window, door and balcony; the neighbouring buildings, sky, trees "
        "and street.",
        *([mt + " This idea must be obvious at first glance; it is what makes this design different."] if mt else []),
        f"{'Mood' if mt else 'Design concept'}: {style['caption']}. Make the {'idea' if mt else 'concept'} read clearly "
        "at a glance: real material texture, crisp panel joints and edges, neat window surrounds and reveals, a "
        "finished parapet and a clean, well-detailed ground floor and entrance.",
        "Facade elements:", json.dumps(reel_rows(spec, cat), ensure_ascii=False),
        *client_lines(brief or {}),
        "Show the building completed and cared for: remove scaffolding, bamboo poles, construction fencing and "
        "sheeting, loose cables, debris and stains.",
        "Rules: use only the listed materials and colours; do not add floors or new openings; no text, letters, "
        "numbers, logos or signage on the building. Photorealistic architectural photograph in soft daylight, sharp "
        "detail, natural shadows and reflections.",
    ])


# ============================================================================
# Locks: alignment, copy-back outside the edit mask, colour pull
# ============================================================================

def ecc_align(gen: np.ndarray, ref: np.ndarray, keep: np.ndarray) -> tuple:
    import cv2
    H, W = ref.shape[:2]
    s = min(1.0, 800.0 / max(H, W))
    sw, sh = max(8, int(W * s)), max(8, int(H * s))
    g1 = cv2.cvtColor(cv2.resize(ref, (sw, sh)), cv2.COLOR_RGB2GRAY).astype(np.float32) / 255
    g2 = cv2.cvtColor(cv2.resize(gen, (sw, sh)), cv2.COLOR_RGB2GRAY).astype(np.float32) / 255
    km = cv2.resize(keep.astype(np.uint8), (sw, sh), interpolation=cv2.INTER_NEAREST)
    # ECC smooths both images (gaussFiltSize 5), so edited pixels bleed into the rim of the keep mask and pull
    # the warp off by several pixels on large edits. Match only on keep pixels well away from any edit.
    ke = cv2.erode(km, np.ones((9, 9), np.uint8))
    if ke.sum() > 100:
        km = ke
    m = km.astype(bool) if km.sum() > 100 else np.ones_like(km, bool)

    def masked_ncc(img_rgb: np.ndarray) -> float:
        a = cv2.cvtColor(cv2.resize(img_rgb, (sw, sh)), cv2.COLOR_RGB2GRAY).astype(np.float32)
        b = g1 * 255
        x, y = a[m] - a[m].mean(), b[m] - b[m].mean()
        return float((x * y).sum() / (np.sqrt((x * x).sum() * (y * y).sum()) + 1e-6))

    warp = np.eye(2, 3, dtype=np.float32)
    try:
        _, warp = cv2.findTransformECC(g1, g2, warp, cv2.MOTION_AFFINE,
                                       (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 60, 1e-5),
                                       km if km.sum() > 100 else None, 5)
        lin = warp[:, :2]
        if np.abs(lin - np.eye(2)).max() > 0.06 or np.abs(warp[:, 2]).max() > 0.06 * max(sw, sh):
            warp = np.eye(2, 3, dtype=np.float32)
    except cv2.error:
        warp = np.eye(2, 3, dtype=np.float32)
    full = warp.copy()
    full[:, 2] /= s
    if np.allclose(warp, np.eye(2, 3, dtype=np.float32)):
        return gen.copy(), masked_ncc(gen)
    aligned = cv2.warpAffine(gen, full, (W, H), flags=cv2.INTER_CUBIC + cv2.WARP_INVERSE_MAP,
                             borderMode=cv2.BORDER_REFLECT)
    ncc = masked_ncc(aligned)
    if not np.allclose(warp, np.eye(2, 3, dtype=np.float32)):
        ncc_id = masked_ncc(gen)
        if ncc_id >= ncc:  # never accept a warp that matches the photo worse than no warp
            return gen.copy(), ncc_id
    return aligned, ncc


def copy_back(gen: np.ndarray, photo: np.ndarray, alpha_mask: np.ndarray, feather_px: float = 2.0) -> np.ndarray:
    """Every pixel outside the edit mask is the photo's own pixel; the seam is feathered inward only."""
    import cv2
    m = alpha_mask.astype(bool)
    a = cv2.GaussianBlur(m.astype(np.float32), (0, 0), feather_px)
    a = np.clip(a * 2.0, 0, 1)
    a[~m] = 0
    out = gen.astype(np.float32) * a[..., None] + photo.astype(np.float32) * (1 - a[..., None])
    return np.clip(out, 0, 255).astype(np.uint8)


def colour_pull(img: np.ndarray, elements: list, strength: float = 0.7) -> np.ndarray:
    import cv2
    f = img.astype(np.float32) / 255.0
    lab = cv2.cvtColor(f, cv2.COLOR_RGB2LAB)
    for e in elements:
        if "target_lab" not in e or e["mask"].sum() < 50:
            continue
        m = e["mask"]
        tgt = cv2.cvtColor(np.array([[e_rgb_from_lab(e["target_lab"])]], np.float32), cv2.COLOR_RGB2LAB)[0, 0]
        cur = lab[m].mean(0)
        d = (tgt - cur) * np.array([0.5 * strength, strength, strength], np.float32)
        lab[m] = lab[m] + d
    out = cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)
    return np.clip(out * 255, 0, 255).astype(np.uint8)


def e_rgb_from_lab(lab) -> list:
    """Inverse of rgb_to_lab for one triple, returned as RGB in 0..1."""
    L, a, b = [float(x) for x in lab]
    fy = (L + 16) / 116
    fx, fz = fy + a / 500, fy - b / 200

    def finv(t):
        return t ** 3 if t ** 3 > 0.008856 else (t - 16 / 116) / 7.787
    X, Y, Z = finv(fx) * 0.95047, finv(fy), finv(fz) * 1.08883
    M = np.array([[3.2404542, -1.5371385, -0.4985314], [-0.9692660, 1.8760108, 0.0415560], [0.0556434, -0.2040259, 1.0572252]])
    rgb = M @ np.array([X, Y, Z])
    rgb = np.where(rgb <= 0.0031308, 12.92 * rgb, 1.055 * np.power(np.clip(rgb, 0, None), 1 / 2.4) - 0.055)
    return list(np.clip(rgb, 0, 1).astype(np.float32))


# ============================================================================
# Checks
# ============================================================================

CHECK_OPTIONS = {
    "panel": "flat cladding panels (ACP or HPL)", "glass": "glass", "fins": "aluminium fins or louvers",
    "metal": "perforated metal screen", "stone": "stone cladding", "grc": "GRC (concrete) panels",
    "terracotta": "terracotta baguettes", "wood": "wood or wood-look battens", "plaster": "painted plaster or original wall",
}
SYSTEM_CHECK = {"acp": "panel", "hpl": "panel", "glass": "glass", "aluminium": "fins", "metal": "metal", "stone": "stone",
                "pustone": "stone", "grc": "grc", "terracotta": "terracotta", "wood": "wood"}
CHECK_ACCEPT = {"panel": {"panel", "wood"}, "wood": {"wood", "panel", "fins"}, "fins": {"fins", "wood", "panel"},
                "stone": {"stone", "grc"}, "grc": {"grc", "panel", "stone"}, "metal": {"metal", "panel", "fins"},
                "terracotta": {"terracotta", "wood", "stone"}, "glass": {"glass"}}

THRESHOLDS = {"ncc_min": 0.35, "delta_e_max": 10.0, "grid_overlap_min": 0.3}

# Only these force a re-render (a whole new image). Colour and glazing-grid findings are warnings in the metrics.
HARD_REASONS = ("geometry_drift", "lettering")


def is_hard_reason(reason: str) -> bool:
    return reason in HARD_REASONS


def small_copy(img: np.ndarray, side: int = 1024) -> np.ndarray:
    h, w = img.shape[:2]
    s = side / float(max(h, w))
    return img if s >= 1 else resize_to(img, max(1, int(round(w * s))), max(1, int(round(h * s))))


def run_checks(final: np.ndarray, photo: np.ndarray, comp: Optional[dict], ncc: float, gemini: Optional[Gemini],
               full: bool = True) -> tuple:
    """Returns (ok, reasons, metrics). ok is False only for a hard reason; soft reasons are listed and kept in
    metrics["warnings"]. Gemini is asked one question only (new lettering), on 1024 px copies: its material read
    only ever produced warnings, so it no longer holds up every design."""
    import cv2
    t0 = now()
    reasons, metrics = [], {"alignment": round(ncc, 3)}
    if ncc < THRESHOLDS["ncc_min"]:
        reasons.append("geometry_drift")
    if comp is not None:
        des = {}
        for e in comp["elements"]:
            if "target_lab" in e:
                m = e["mask"]
                de = delta_e2000(rgb_to_lab(final[m].reshape(-1, 3).mean(0)), e["target_lab"])
                des[e["id"]] = round(de, 2)
                if de > THRESHOLDS["delta_e_max"]:
                    reasons.append(f"colour_{e['id']}")
        metrics["delta_e"] = des
        if comp["grid"].sum() > 200:
            edges = cv2.Canny(cv2.cvtColor(final, cv2.COLOR_RGB2GRAY), 40, 120)
            near = cv2.dilate(edges, np.ones((5, 5), np.uint8)).astype(bool)
            ov = float((near & comp["grid"]).sum() / comp["grid"].sum())
            metrics["grid_overlap"] = round(ov, 3)
            if ov < THRESHOLDS["grid_overlap_min"]:
                reasons.append("glazing_grid")
    if full and gemini is not None and gemini.enabled and "geometry_drift" not in reasons:
        try:
            lt = gemini.new_lettering(small_copy(photo), small_copy(final))
        except Exception as e:
            log.warning("lettering check failed: %s", e)
            lt = None
        metrics["new_lettering"] = lt
        if lt:
            reasons.append("lettering")
    metrics["warnings"] = [r for r in reasons if not is_hard_reason(r)]
    metrics["check_s"] = round(now() - t0, 1)
    return (not any(is_hard_reason(r) for r in reasons)), reasons, metrics


# ============================================================================
# Estimate (measured area x catalogue rates x access factor, GST included)
# ============================================================================

SQFT_PER_M2 = 10.7639
GST = 0.18


def variant_cost(spec: dict, elements: list, cat: dict, height_m: float) -> dict:
    tier = int(spec.get("tier", 1))
    access = 1.15 if height_m > 30 else (1.08 if height_m > 15 else 1.0)
    by_sys = {}
    for e in elements:
        if e["kind"] == "cleanup" or not e.get("system"):
            continue
        s = by_sys.setdefault(e["system"], {"area": 0.0, "names": set()})
        s["area"] += e["area_m2"]
        s["names"].add(e["product"]["name"])
    lines, lo_t, hi_t = [], 0.0, 0.0
    for sysk, s in by_sys.items():
        rates = catalogue_system(cat, sysk).get("rates_inr_sqft") or DEFAULT_RATES.get(sysk, DEFAULT_RATES["acp"])
        lo_r, hi_r = rates[int(clamp(tier, 0, len(rates) - 1))]
        sqft = s["area"] * SQFT_PER_M2
        lo, hi = sqft * lo_r * access, sqft * hi_r * access
        lo_t, hi_t = lo_t + lo, hi_t + hi
        lines.append({"system": sysk, "label": SYSTEM_INFO.get(sysk, (sysk,))[0], "area_m2": s["area"],
                      "names": sorted(s["names"]), "low": lo, "high": hi})
    return {"lines": lines, "low": lo_t, "high": hi_t, "access": access}


def _r1000(x: float) -> int:
    return int(round(x / 1000.0) * 1000)


def combine_estimate(per_variant: dict, area_m2: float, summary: dict) -> dict:
    lows = [v["low"] for v in per_variant.values() if v["high"] > 0]
    highs = [v["high"] for v in per_variant.values() if v["high"] > 0]
    if not lows:
        lows, highs = [0.0], [0.0]
    conf = "high" if summary.get("scale_confident") and summary.get("scale_spread", 1) <= 0.1 else \
        ("medium" if summary.get("scale_confident") else "low")
    widen = 0.15 if conf == "low" else 0.0
    low, high = min(lows) * (1 - widen), max(highs) * (1 + widen)
    agg = {}
    for v in per_variant.values():
        for ln in v["lines"]:
            a = agg.setdefault(ln["system"], {"label": ln["label"], "low": ln["low"], "high": ln["high"],
                                              "area": ln["area_m2"], "names": set()})
            a["low"], a["high"] = min(a["low"], ln["low"]), max(a["high"], ln["high"])
            a["area"] = max(a["area"], ln["area_m2"])
            a["names"] |= set(ln["names"])
    lines = [{"label": a["label"], "sub": f"{a['area'] * SQFT_PER_M2:,.0f} sq ft · " + ", ".join(sorted(a["names"]))[:90],
              "low_inr": _r1000(a["low"] * (1 - widen)), "high_inr": _r1000(a["high"] * (1 + widen))}
             for a in sorted(agg.values(), key=lambda a: -a["high"])]
    lines.append({"label": "GST 18%", "sub": "included in the total", "low_inr": _r1000(low * GST),
                  "high_inr": _r1000(high * GST)})
    return {"low_inr": _r1000(low * (1 + GST)), "high_inr": _r1000(high * (1 + GST)),
            "area_m2": round(area_m2, 1), "area_sqft": round(area_m2 * SQFT_PER_M2), "confidence": conf,
            "lines": lines,
            "per_variant": {k: {"low_inr": _r1000(v["low"] * (1 + GST)), "high_inr": _r1000(v["high"] * (1 + GST))}
                            for k, v in per_variant.items()}}


# ============================================================================
# Synthetic facade (reel previews without a key, and the offline self-test)
# ============================================================================

def synthetic_facade(floors: int = 4, width_m: float = 14.0, w: int = 1600, h: int = 1200, seed: int = 0,
                     neighbour: bool = False) -> np.ndarray:
    rng = np.random.default_rng(seed)
    img = np.zeros((h, w, 3), np.float32)
    yy = np.linspace(0, 1, h)[:, None]
    img[:] = (np.array([150, 185, 225]) * (1 - yy[..., None] * 0.4) + np.array([220, 225, 230]) * yy[..., None] * 0.4)
    storey = 3.1
    height_m = floors * storey + 0.9
    mpp = max(width_m / (w * 0.7), height_m / (h * 0.78))
    bw, bh = int(width_m / mpp), int(height_m / mpp)
    x0 = (w - bw) // 2
    y1 = int(h * 0.92)
    y0 = y1 - bh
    img[y1:] = np.array([120, 118, 112]) + rng.normal(0, 4, (h - y1, w, 1))
    img[y0:y1, x0:x0 + bw] = np.array([214, 200, 176]) + rng.normal(0, 3, (bh, bw, 1))
    for f in range(floors):
        fy1 = y1 - int(f * storey / mpp)
        sill, head = fy1 - int(0.9 / mpp), fy1 - int(2.2 / mpp)
        n = max(2, int(width_m / 3.2))
        for i in range(n):
            cx = x0 + int((i + 0.5) * bw / n)
            ww = int(1.3 / mpp)
            if f == 0 and i == n // 2:
                img[fy1 - int(2.1 / mpp):fy1, cx - int(0.6 / mpp):cx + int(0.6 / mpp)] = np.array([92, 62, 40])
                continue
            img[head:sill, cx - ww // 2:cx + ww // 2] = np.array([58, 70, 80])
            img[head:sill, cx - 2:cx + 2] = np.array([200, 200, 200])
    img[y0:y0 + int(0.12 / mpp), x0:x0 + bw] = np.array([180, 168, 150])
    shade = 1 - 0.18 * np.linspace(0, 1, w)[None, :, None]
    img[y0:y1, x0:x0 + bw] *= shade[:, x0:x0 + bw]
    if neighbour:  # a lower concrete neighbour on the left, joined to the main building by a 1.8 m boundary wall
        nx1 = max(8, x0 - int(1.5 / mpp))
        ny0 = y1 - int(0.42 * bh)
        img[ny0:y1, 0:nx1] = np.array([168, 166, 160]) + rng.normal(0, 3, (y1 - ny0, nx1, 1))
        for i in range(2):
            wy = ny0 + int((0.25 + 0.4 * i) * (y1 - ny0))
            img[wy:wy + int(1.1 / mpp), nx1 // 3:nx1 // 3 + int(1.0 / mpp)] = np.array([60, 66, 72])
        img[y1 - int(1.8 / mpp):y1, nx1:x0] = np.array([190, 186, 178])
        img[y1 - int(1.8 / mpp):y1, x0 + bw:] = np.array([190, 186, 178])
    return np.clip(img, 0, 255).astype(np.uint8)


def synthetic_context(floors: int = 4, width_m: float = 14.0, w: int = 1600, h: int = 1200) -> tuple:
    """A synthetic elevation with ground-truth arrays (no models needed)."""
    img = synthetic_facade(floors, width_m, w, h)
    labels = heuristic_semantic(img)
    building = building_region(labels)
    labels[(labels == OTHER) & building] = WALL
    storey = 3.1
    height_m = floors * storey + 0.9
    mpp = max(width_m / (w * 0.7), height_m / (h * 0.78))
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    y1 = int(h * 0.92)
    U = (xs - (w - int(width_m / mpp)) // 2) * mpp
    V = (y1 - ys) * mpp
    gray = img.mean(-1).astype(np.float32) / 255.0
    import cv2
    wall = (labels == WALL) & building
    sh = wall_light(gray, wall)
    sh = np.clip(sh / max(float(np.median(sh[wall])) if wall.any() else 1.0, 1e-3), 0.25, 1.8)
    bands = floor_bands(0.0, height_m, floors)
    zones = build_zones(labels, building, U, V, bands)
    arrays = {"labels": labels, "building": building, "u": U, "v": V,
              "area": np.full((h, w), mpp * mpp, np.float32) * building, "shading": sh.astype(np.float32)}
    summary = {"size": [w, h], "floors": floors, "floors_confidence": 1.0, "width_m": width_m, "height_m": height_m,
               "bands": bands, "scale_confident": True, "scale_spread": 0.0, "v_bottom": 0.0, "v_top": height_m,
               "windows": int(len(components(labels == WINDOW, 30))), "doors": int(len(components(labels == DOOR, 30)))}
    return img, arrays, summary, zones


# ============================================================================
# Runtime: store, media, providers, job dispatch
# ============================================================================

def jsonable(o):
    if isinstance(o, dict):
        return {str(k): jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple, set)):
        return [jsonable(x) for x in o]
    if isinstance(o, np.bool_):
        return bool(o)
    if isinstance(o, np.integer):
        return int(o)
    if isinstance(o, (np.floating, float)):
        f = float(o)
        return f if math.isfinite(f) else None
    if isinstance(o, np.ndarray):
        return jsonable(o.tolist())
    return o


def clean_client_json(o, depth: int = 0, max_depth: int = 8, max_list: int = 200):
    """Client JSON is stored in Mongo: drop operator-like keys and cap depth, lists and strings."""
    if depth > max_depth:
        return None
    if isinstance(o, dict):
        return {str(k)[:64]: clean_client_json(v, depth + 1, max_depth, max_list) for k, v in o.items()
                if not str(k).startswith("$") and "." not in str(k)}
    if isinstance(o, list):
        return [clean_client_json(x, depth + 1, max_depth, max_list) for x in o[:max_list]]
    if isinstance(o, str):
        return o[:2000]
    return o


class Runtime:
    _inst = None
    _lock = threading.Lock()

    """The server side: store, media, provider clients and the job pool. Never instantiated on Modal."""

    def __init__(self):
        uri = env("MONGO_URI")
        self.store: Store = MongoStore(uri, env("MONGO_DB")) if uri else MemoryStore()
        self.store_kind = "mongo" if uri else "memory"
        # Relative paths are anchored to this file's folder, so a service manager's working directory doesn't matter.
        root = os.path.expanduser(env("DATA_DIR") or "terucon_data")
        if not os.path.isabs(root):
            root = os.path.join(os.path.dirname(os.path.abspath(__file__)), root)
        self.media = Media(root)
        self.gemini = Gemini()
        self.bfl = BFL()
        self.pool = ThreadPoolExecutor(max_workers=int(os.environ.get("TERUCON_WORKERS", "16")),
                                       thread_name_prefix="job")
        # Image renders have their own pool. Each one holds a thread for the whole provider call (30-100 s), so on
        # the shared pool a few busy sessions queued each other's renders (and photo reads) behind them.
        self.render_pool = ThreadPoolExecutor(max_workers=int(os.environ.get("TERUCON_RENDER_WORKERS", "64")),
                                              thread_name_prefix="render")
        self._cat, self._cat_t = None, 0.0
        self._engine = None
        self.last_models: dict = {}

    @classmethod
    def get(cls) -> "Runtime":
        with cls._lock:
            if cls._inst is None:
                cls._inst = Runtime()
            return cls._inst

    def catalogue(self, fresh: bool = False) -> dict:
        if fresh or self._cat is None or now() - self._cat_t > 30:
            cat = None
            try:
                cat = self.store.get_catalogue()
            except Exception as e:
                log.warning("catalogue read failed: %s", e)
            self._cat = cat or default_catalogue()
            self._cat_t = now()
        return self._cat

    def engine(self) -> PerceptionEngine:
        if self._engine is None:
            self._engine = PerceptionEngine(load=env_on("LOCAL_MODELS"))
        return self._engine

    def emit(self, sid: str, name: str, data: dict) -> None:
        try:
            self.store.add_event(sid, name, jsonable(data))
        except Exception as e:
            log.error("event %s failed: %s", name, e)

    RENDER_JOBS = ("reel", "final", "hd")

    def dispatch(self, job: str, *args) -> None:
        (self.render_pool if job in self.RENDER_JOBS else self.pool).submit(run_job_safely, job, list(args))


def run_job_safely(job: str, args: list) -> None:
    rt = Runtime.get()
    try:
        JOBS[job](*args)
    except Exception as e:
        log.error("job %s%s failed: %s\n%s", job, tuple(args), e, traceback.format_exc())
        sid = args[0] if args else None
        if sid:
            rt.emit(sid, "server_error", {"code": f"{job}_failed", "text": "Something went wrong on our side. Please try again.",
                                          "retryable": True})


# ============================================================================
# Photo analysis: Gemini scene facts on this server, perception on the Modal GPU API (or locally)
# ============================================================================

def analyze_bytes(engine: PerceptionEngine, image_bytes: bytes, facts: Optional[dict] = None) -> dict:
    """Pure perception: no provider calls and no credentials. This is all that runs on Modal."""
    img = load_rgb(image_bytes, WORK_SIDE)
    arrays, summary, zones = read_photo(engine, img, facts)
    summary["models"] = dict(engine.status)
    buf = io.BytesIO()
    np.savez_compressed(buf, **arrays)
    return {"npz": buf.getvalue(), "summary": jsonable(summary), "outline": outline_png(zones, arrays["labels"])}


def perception_headers() -> dict:
    """Modal proxy-token headers. The token can only call this workspace's web endpoints; it is not an API token."""
    h = {}
    if env("MODAL_PROXY_TOKEN_ID") and env("MODAL_PROXY_TOKEN_SECRET"):
        h = {"Modal-Key": env("MODAL_PROXY_TOKEN_ID"), "Modal-Secret": env("MODAL_PROXY_TOKEN_SECRET")}
    return h


def remote_analyze(image_bytes: bytes, facts: dict) -> dict:
    """POST the work-size photo and the scene facts to the Modal GPU endpoint. Only image data and facts leave
    this server; no key, token or session data is sent."""
    r = _requests().post(env("PERCEPTION_URL").rstrip("/") + "/analyze", headers=perception_headers(),
                         json={"image": b64(image_bytes), "facts": jsonable(facts or {})},
                         timeout=float(env("PERCEPTION_TIMEOUT") or 600))
    r.raise_for_status()
    d = r.json()
    return {"npz": base64.b64decode(d["npz"]), "summary": d["summary"], "outline": base64.b64decode(d["outline"])}


def remote_status() -> Any:
    r = _requests().get(env("PERCEPTION_URL").rstrip("/") + "/status", headers=perception_headers(), timeout=900)
    r.raise_for_status()
    return r.json()


_WARM = {"started": 0.0, "lock": threading.Lock()}
WARM_EVERY_S = 60.0


def warm_perception(sess: Optional[dict] = None) -> None:
    """Start the Modal GPU container before the photo arrives, so its cold start (container boot plus model load)
    overlaps with the user answering questions instead of adding to the photo read.

    The ping is GET /status: Modal holds it until @modal.enter has loaded the models, and the container then stays up
    for its scaledown window. It runs on its own daemon thread (a cold boot can take minutes and must not hold a job
    slot), at most once per WARM_EVERY_S across all sessions, and not at all once this session's photo is read.
    A failed or timed-out ping is ignored: its only job is to trigger the boot."""
    if not env("PERCEPTION_URL"):
        return
    if sess is not None and (sess.get("photo") or {}).get("status") == "ready":
        return
    with _WARM["lock"]:
        if now() - _WARM["started"] < WARM_EVERY_S:
            return
        _WARM["started"] = now()

    def ping():
        t = now()
        try:
            remote_status()
            log.info("GPU endpoint warm (%.1fs)", now() - t)
        except Exception as e:
            log.info("GPU warm-up ping ended without an answer after %.1fs: %s", now() - t, type(e).__name__)

    threading.Thread(target=ping, name="perception-warm", daemon=True).start()


def analyze(image_bytes: bytes) -> dict:
    rt = Runtime.get()
    facts = {}
    t0 = now()
    if rt.gemini.enabled:
        try:
            facts = rt.gemini.scene_facts(load_rgb(image_bytes, WORK_SIDE)) or {}
        except Exception as e:
            log.warning("scene facts failed: %s", e)
        log.info("photo read: scene facts %.1fs", now() - t0)
    # Gemini already says this is not a building front: reject now instead of spending ~40 s on the GPU first.
    bad = [i for i in facts.get("issues") or [] if isinstance(i, dict) and i.get("code") in ("not_building", "interior")]
    if facts.get("is_building_exterior") is False or bad:
        return {"rejected": (bad[0].get("text") if bad else None) or
                "We could not find a building front in this photo. Please take a photo of the whole front from the street."}
    t1 = now()
    if env("PERCEPTION_URL"):
        try:
            res = remote_analyze(image_bytes, facts)
            log.info("photo read: GPU endpoint %.1fs (total %.1fs)", now() - t1, now() - t0)
            return res
        except Exception as e:
            log.error("GPU perception endpoint failed after %.1fs, reading the photo on this server instead: %s",
                      now() - t1, e)
    t2 = now()
    res = analyze_bytes(rt.engine(), image_bytes, facts)
    log.info("photo read: on this server %.1fs (total %.1fs)", now() - t2, now() - t0)
    return res


def photo_keys(sid: str, pid: str) -> dict:
    base = f"s/{sid}/photo/{pid}"
    return {"orig": f"{base}/orig.jpg", "work": f"{base}/work.jpg", "npz": f"{base}/arrays.npz", "outline": f"{base}/outline.png"}


def load_photo_ctx(rt: Runtime, sess: dict, brief: dict) -> Optional[dict]:
    ph = sess.get("photo") or {}
    if ph.get("status") != "ready":
        return None
    k = photo_keys(sess["_id"], ph["photo_id"])
    data = rt.media.get(k["work"])
    A = rt.media.get_npz(k["npz"])
    if data is None or A is None:
        return None
    img = load_rgb(data, WORK_SIDE)
    A = {n: (a.astype(np.float32) if a.dtype == np.float16 else a) for n, a in A.items()}
    A["building"] = A["building"].astype(bool)
    h, w = A["labels"].shape
    if img.shape[:2] != (h, w):
        img = resize_to(img, w, h)
    summary = copy.deepcopy(ph.get("summary") or {})
    # The width is the main building's (as photo_read reports it since Nov 29; older reads measured the whole
    # mask, neighbours included), so a width the user enters rescales the same building the estimate sums.
    mw = building_width(A["u"], main_building_mask(A["building"]))
    if mw:
        summary["width_m"] = mw
    # user corrections: width rescales every metric array; confirmed floors re-cut the bands
    try:
        uw = float(brief.get("width_m") or 0)
    except (TypeError, ValueError):
        uw = 0
    if uw > 1 and summary.get("width_m"):
        k_ = uw / float(summary["width_m"])
        if abs(k_ - 1) > 0.02:
            A["u"], A["v"], A["area"] = A["u"] * k_, A["v"] * k_, A["area"] * k_ * k_
            for key in ("height_m", "v_bottom", "v_top"):
                if summary.get(key) is not None:
                    summary[key] = float(summary[key]) * k_
            summary["bands"] = [[a * k_, b * k_] for a, b in summary.get("bands") or []]
            summary["width_m"] = uw
        summary["scale_confident"] = True
        summary["scale_spread"] = 0.0
    fl = brief.get("floors") or {}
    try:
        fv = int(fl.get("value") or 0) if isinstance(fl, dict) else int(fl or 0)
    except (TypeError, ValueError):
        fv = 0
    if fv >= 1:
        summary["floors"] = fv
    fix_building_geometry(A, summary)
    zones = build_zones(A["labels"], A["building"], A["u"], A["v"], summary.get("bands") or [])
    mask = None
    mid = (brief.get("scope") or {}).get("mask_id")
    if mid:
        mdata = rt.media.get(f"s/{sess['_id']}/mask/{mid}.png")
        if mdata:
            mimg = load_rgb(mdata, 4096)
            mask = mimg.mean(-1) > 127
    return {"img": img, "A": A, "summary": summary, "zones": zones, "user_mask": mask,
            "orig_key": k["orig"], "sid": sess["_id"], "photo_id": ph["photo_id"]}


def fix_building_geometry(A: dict, summary: dict) -> None:
    """Narrow the arrays to the building the photo is about and re-cut its floors (in place).
    - A["building"] becomes the main building; the full mask (neighbours, boundary walls) stays in A["building_all"].
      Before, a neighbour joined to the main building by a wall was clad too.
    - A["v"] is re-joined across wall planes, and the ground line, roof line and floor bands are measured on the
      main building only. Before, the bands started at a boundary wall's base, counted the stair room on the roof
      as height and jumped a storey at the building's corner, so "selected floors" edited the wrong floors."""
    full = A["building"].astype(bool)
    A["building_all"] = full
    main = main_building_mask(full)
    A["building"] = main
    try:
        A["v"] = level_heights(A["v"], main)
        lv = building_levels(main, A["v"])
    except Exception as e:  # geometry is best effort: keep the photo read's own bands
        log.warning("floor geometry fix failed, keeping the read's bands: %s", e)
        lv = None
    floors = int(summary.get("floors") or 0) or None
    if lv is not None:
        vb, vt = lv
        summary["v_bottom"], summary["v_top"] = vb, vt
        summary["height_m"] = round(vt - vb, 2)
        if not floors:
            floors = max(1, round((vt - vb - 0.9) / 3.1))
    if floors and summary.get("v_top") is not None and summary.get("v_bottom") is not None:
        summary["floors"] = floors
        summary["bands"] = floor_bands(float(summary["v_bottom"]), float(summary["v_top"]), floors)


def region_for(ctx: dict, brief: dict) -> dict:
    A = ctx["A"]
    area = A["area"]
    b = A["building"]
    mpp = float(np.sqrt(np.median(area[b & (area > 0)]))) if (b & (area > 0)).any() else 0.01
    return edit_region(brief, A["labels"], b, ctx["zones"], A["v"], ctx["summary"].get("bands") or [],
                       ctx["user_mask"], mpp)


# ============================================================================
# Jobs
# ============================================================================

def reject_photo(sid: str, pid: str, text: str) -> None:
    """Mark the photo unusable and drop any inspiration image already rendered from it (the reel renders straight
    from the upload, so it can finish before the read rejects the photo), so neither the page nor a resumed session
    shows them."""
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    if not sess or (sess.get("photo") or {}).get("photo_id") != pid:
        return
    updates = {"photo.status": "rejected"}
    for item in reel_items(sess):
        if item.get("photo_id") == pid:
            rid = item["reel_id"]
            updates.update({f"reel.items.{rid}.status": "queued", f"reel.items.{rid}.url_mediakey": "",
                            f"reel.items.{rid}.preview": False, f"reel.items.{rid}.photo_id": None})
    rt.store.set(sid, updates)
    rt.emit(sid, "photo_rejected", {"code": "not_building", "text": text})


def job_photo(sid: str, pid: str) -> None:
    rt = Runtime.get()
    k = photo_keys(sid, pid)
    data = rt.media.get(k["orig"])
    if data is None:
        raise RuntimeError("photo missing")
    work = to_jpeg(load_rgb(data, WORK_SIDE), 92)
    rt.media.put(k["work"], work)
    res = analyze(work)
    if res.get("rejected"):
        reject_photo(sid, pid, res["rejected"])
        return
    summary = res["summary"]
    rt.last_models = summary.get("models") or {}
    sess = rt.store.get_session(sid)
    if not sess or (sess.get("photo") or {}).get("photo_id") != pid:
        return  # a newer photo replaced this one
    codes = {i.get("code") for i in summary.get("issues") or []}
    build_share = 0.0
    try:
        with np.load(io.BytesIO(res["npz"])) as z:
            build_share = float(z["building"].mean())
            mw = building_width(z["u"].astype(np.float32), main_building_mask(z["building"].astype(bool)))
        if mw:  # the building the photo is about, not the neighbours joined to it
            summary["width_m"] = mw
    except Exception:
        pass
    if summary.get("is_exterior") is False or "not_building" in codes or "interior" in codes or build_share < 0.04:
        text = next((i.get("text") for i in summary.get("issues") or [] if i.get("code") in ("not_building", "interior")),
                    None) or "We could not find a building front in this photo. Please take a photo of the whole front from the street."
        reject_photo(sid, pid, text)
        return
    issues = [i for i in summary.get("issues") or [] if i.get("code") not in ("not_building", "interior")]
    ph_w, ph_h = int(sess["photo"].get("w") or 0), int(sess["photo"].get("h") or 0)
    if ph_w and ph_h and min(ph_w, ph_h) < LOW_RES_SIDE:
        issues.append({"code": "low_resolution", "text": "This photo is small, so the designs will look softer. "
                                                         "A photo at least 800 pixels on its short side keeps "
                                                         "material detail sharp."})
    if not summary.get("scale_confident"):
        issues.append({"code": "width_unsure", "text": "We could not confirm the building width from the photo. "
                                                       "Enter it for a tighter estimate."})
    summary["issues"] = issues
    rt.media.put(k["npz"], res["npz"])
    rt.media.put(k["outline"], res["outline"])
    rt.store.set(sid, {"photo.status": "ready", "photo.summary": summary, "photo.outline_url_mediakey": k["outline"],
                       "photo.url_mediakey": k["work"], "photo.floors": summary.get("floors"),
                       "photo.floors_confidence": summary.get("floors_confidence"), "photo.width_m": summary.get("width_m"),
                       "photo.issues": issues})
    rt.emit(sid, "photo_read", {"photo_id": pid, "floors": summary.get("floors"),
                                "floors_confidence": summary.get("floors_confidence"), "width_m": summary.get("width_m"),
                                "issues": issues, "outline_url_mediakey": k["outline"]})
    sess = rt.store.get_session(sid)
    maybe_render_reel(sid, sess)
    if _get_path(sess, "flags.finals_started"):
        queue_finals(sid)


def heuristic_reference(img: np.ndarray) -> dict:
    import cv2
    small = cv2.resize(img, (160, int(160 * img.shape[0] / img.shape[1])))
    px = small.reshape(-1, 3).astype(np.float32)
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 1.0)
    _, lab_, cent = cv2.kmeans(px, 4, None, crit, 3, cv2.KMEANS_PP_CENTERS)
    counts = np.bincount(lab_.ravel(), minlength=4)
    order = np.argsort(-counts)
    palette = ["#%02X%02X%02X" % tuple(int(c) for c in cent[i]) for i in order[:3]]
    g = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY).astype(np.float32)
    gx, gy = np.abs(cv2.Sobel(g, cv2.CV_32F, 1, 0)).sum(), np.abs(cv2.Sobel(g, cv2.CV_32F, 0, 1)).sum()
    pattern = "vertical" if gx > 1.25 * gy else ("horizontal" if gy > 1.25 * gx else "grid")
    labs = rgb_to_lab(cent[order[:3]])
    spread = float(labs[:, 0].max() - labs[:, 0].min())
    style = "modern" if spread > 45 else ("minimalist" if spread < 18 else "contemporary")
    hsv = cv2.cvtColor(small, cv2.COLOR_RGB2HSV)
    glassy = float(((hsv[..., 0] > 90) & (hsv[..., 0] < 130) & (hsv[..., 1] > 40) & (hsv[..., 2] < 170)).mean())
    warm = float(np.mean(labs[:, 2]))
    systems = [{"key": "wood", "sub": None}] if warm > 18 and pattern == "vertical" else [{"key": "acp", "sub": None}]
    if glassy > 0.12:
        systems.append({"key": "glass", "sub": None})
    return {"palette": palette, "style": style, "systems": systems, "finish": "matte", "pattern": pattern,
            "has_glass": glassy > 0.12, "source": "heuristic"}


def job_reference(sid: str, rid: str) -> None:
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    ref = (sess or {}).get("reference") or {}
    if ref.get("reference_id") != rid:
        return
    read = None
    if ref.get("gallery_id"):
        gallery = list(rt.catalogue().get("gallery") or []) + default_gallery()  # admin catalogue may omit it
        g = next((x for x in gallery if x.get("id") == ref["gallery_id"]), None)
        if g and g.get("read"):
            read = dict(g["read"])
        elif g and g.get("img_key"):
            data = rt.media.get(g["img_key"])
            if data:
                img = load_rgb(data, 1024)
                read = (rt.gemini.read_reference(img) if rt.gemini.enabled else None) or heuristic_reference(img)
        if read is None:
            read = {"palette": [], "style": None, "systems": [], "finish": None, "pattern": None, "has_glass": None,
                    "source": "unknown_gallery_id"}
    else:
        data = rt.media.get(ref.get("key", ""))
        if data is None:
            raise RuntimeError("reference missing")
        img = load_rgb(data, 1024)
        read = (rt.gemini.read_reference(img) if rt.gemini.enabled else None) or heuristic_reference(img)
    read["palette"] = [("#" + h.lstrip("#")).upper() for h in _hexes(read.get("palette"))][:4]
    read["systems"] = [s for s in read.get("systems") or [] if isinstance(s, dict) and s.get("key") in SYSTEM_INFO]
    rt.store.set(sid, {"reference.status": "ready", "reference.read": jsonable(read)})
    rt.emit(sid, "reference_read", {"reference_id": rid, **{k: read.get(k) for k in
                                                            ("palette", "style", "systems", "finish", "pattern", "has_glass")}})
    sess = rt.store.get_session(sid)
    if _get_path(sess, "flags.finals_started"):
        queue_finals(sid)  # the reel is not re-planned: a "More ideas" round after this read uses it


# The inspiration reel ("first ideas"). Since Nov 30 its first four ideas are planned and rendered the moment the photo
# is uploaded, from the answers given so far (purpose and budget come first), so the user sees designs on their own
# building within seconds of the upload while they answer the rest. The reel is never re-planned behind the user's
# back: later answers shape the finals, and "More ideas" (POST /sessions/{id}/reel/more) adds four more at a time,
# planned from the whole brief and the reactions, on design moves not shown yet.
REEL_ROUND = 4         # ideas per round
MAX_REEL_ITEMS = 16    # four rounds per session at most (each idea is one paid render)
REEL_BUSY_S = 240      # "More ideas" waits while the last round is still rendering, but never longer than this


def reel_public(item: dict) -> dict:
    """What the page gets for one reel card (events and snapshot)."""
    return {k: item.get(k) for k in ("reel_id", "label", "summary", "style", "style_label", "swatches", "move", "round")}


def emit_reel_planned(rt: "Runtime", sid: str) -> list:
    """reel_planned always carries the whole list (every round), so the page keeps cards it already shows."""
    items = reel_items(rt.store.get_session(sid) or {})
    rt.emit(sid, "reel_planned", {"items": [reel_public(i) for i in items]})
    return items


def add_reel_round(sid: str) -> list:
    """Plan four more ideas after the ones already planned and render them. Returns the new items ([] when another
    request planned this round first)."""
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    if not sess:
        return []
    existing = reel_items(sess)
    rnd = len(existing) // REEL_ROUND + 1
    # Keyed on the ideas already planned, so two requests that saw the same reel plan one round between them, and a
    # reel trimmed back to its first round (a new photo) can grow again.
    key = "flags.reel_round." + stable_hash([i.get("reel_id") for i in existing])[:12]
    if len(existing) >= MAX_REEL_ITEMS or not rt.store.claim(sid, key):
        return []
    t = now()
    brief = sess.get("brief") or {}
    cat = rt.catalogue()
    ctx = design_context(brief, cat, sess)
    finals = [_get_path(sess, f"finals.{v}.spec") for v in VARIANTS]
    taken = [i.get("spec") for i in existing] + [f for f in finals if f]
    shown = [i.get("move") for i in existing] + [f.get("move") for f in finals if f]
    items = plan_reel(brief, cat, ctx, taken, shown, seed=f"{sid}:{rnd}")
    for i in items:
        i["round"], i["planned_at"] = rnd, now()
    updates = {f"reel.items.{i['reel_id']}": jsonable(i) for i in items}
    updates["reel.order"] = [i["reel_id"] for i in existing] + [i["reel_id"] for i in items]
    updates["reel.rounds"] = rnd
    rt.store.set(sid, updates)
    emit_reel_planned(rt, sid)
    log.info("reel %s: round %d planned in %.2fs: %s", sid[:8], rnd, now() - t, "; ".join(i["label"] for i in items))
    s = rt.store.get_session(sid)
    maybe_render_reel(sid, s, force_text=not (s.get("photo") or {}).get("photo_id"))
    return items


def ensure_reel(sid: str) -> None:
    """Plan the first round as soon as there is something to draw on: the uploaded photo, or (no photo) the start of
    the finals. Once planned it only renders what is missing (a new photo redraws the same ideas on it)."""
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    if not sess:
        return
    if reel_items(sess):
        maybe_render_reel(sid, sess, force_text=not (sess.get("photo") or {}).get("photo_id"))
        return
    ph = sess.get("photo") or {}
    if (ph.get("photo_id") and ph.get("status") != "rejected") or _get_path(sess, "flags.finals_started"):
        add_reel_round(sid)


def trim_reel_to_first_round(sid: str) -> None:
    """A replaced photo redraws the reel. Only the first round is kept, so a new photo does not re-buy every idea
    of every "More ideas" round."""
    rt = Runtime.get()
    sess = rt.store.get_session(sid) or {}
    items = reel_items(sess)
    if len(items) <= REEL_ROUND:
        return
    keep = [i["reel_id"] for i in items[:REEL_ROUND]]
    rt.store.set(sid, {"reel.order": keep, "reel.rounds": 1})
    emit_reel_planned(rt, sid)


def quick_reel_enabled(rt: Runtime) -> bool:
    """With an image model available, the reel renders straight from the uploaded photo and does not wait for the
    photo read. Without one it waits for the read and shows the compositor's labelled draft, as before."""
    return rt.bfl.enabled or rt.gemini.enabled


def maybe_render_reel(sid: str, sess: dict, force_text: bool = False) -> None:
    """Render every planned idea that has no image for the current photo yet, all at once (one job each, on the
    render pool). With an image model it renders straight from the uploaded photo (once per idea and photo); without
    one it waits for the photo read and shows the compositor's labelled draft. With no photo at all it renders
    text-only (force_text)."""
    rt = Runtime.get()
    items = reel_items(sess or {})
    if not sess or not items:
        return
    ph = sess.get("photo") or {}
    pid, status = ph.get("photo_id"), ph.get("status")
    if pid and status != "rejected" and quick_reel_enabled(rt):
        if status == "ready":  # the read is done: render any image whose quick render failed on the compositor
            for item in items:
                if item.get("status") == "waiting" and item.get("waiting_for") == pid and \
                        rt.store.claim(sid, f"flags.reel_fallback.{pid}.{item['reel_id']}"):
                    rt.dispatch("reel", sid, item["reel_id"], True, pid, False)
        todo = [i["reel_id"] for i in items if rt.store.claim(sid, f"flags.reel_for.{pid}.{i['reel_id']}")]
        for rid in todo:
            rt.dispatch("reel", sid, rid, True, pid)
        if todo:
            log.info("reel %s: %d image(s) sent to render in parallel", sid[:8], len(todo))
        return
    photo_ready = status == "ready"
    if not (photo_ready or force_text):
        return
    for item in items:
        if rt.store.claim(sid, f"flags.reel_draft.{pid if photo_ready else 'text'}.{item['reel_id']}"):
            if photo_ready:  # tagged with the photo, so the page can drop an image drawn on a replaced one
                rt.dispatch("reel", sid, item["reel_id"], True, pid, False)
            else:
                rt.dispatch("reel", sid, item["reel_id"], False)


_SYNTH_CACHE: dict = {}


def synthetic_ctx(floors: int) -> dict:
    floors = int(clamp(floors, 1, 12))
    if floors not in _SYNTH_CACHE:
        img, A, summary, zones = synthetic_context(floors, 4.0 + 3.2 * max(2, min(floors, 5)))
        _SYNTH_CACHE[floors] = {"img": img, "A": A, "summary": summary, "zones": zones, "user_mask": None}
    return _SYNTH_CACHE[floors]


MAX_SWATCHES = 2  # real swatch photos only (admin uploads); generated swatches made renders look flat and CG

# Pixel budget of the render canvas per resolution tier. FLUX 3 takes at most 4,194,304 px when references are sent,
# and "match_input" renders at the first reference's exact size, so the canvas IS the output size.
CANVAS_PIXELS = {"768sq": 589_000, "1k": 1_000_000, "1.5k": 2_000_000, "2k": 4_000_000, "4k": 4_150_000}


def canvas_size(w: int, h: int, resolution: str) -> tuple:
    """Output size for a photo of w x h at a resolution tier: the photo's own aspect, about the tier's pixel count,
    sides a multiple of 16. Small uploads are enlarged to it, large ones reduced."""
    budget = CANVAS_PIXELS.get(str(resolution), CANVAS_PIXELS["2k"])
    s = math.sqrt(budget / float(max(1, w * h)))
    W, H = max(256, int(w * s) // 16 * 16), max(256, int(h * s) // 16 * 16)
    return W, H


def fit_canvas(img: np.ndarray, W: int, H: int) -> np.ndarray:
    """Lanczos resample to exactly W x H (enlarging or reducing)."""
    from PIL import Image
    if img.shape[1] == W and img.shape[0] == H:
        return img
    return np.asarray(Image.fromarray(img).resize((W, H), Image.LANCZOS), dtype=np.uint8).copy()


def canvas_photo(rt: "Runtime", ctx: dict, resolution: str) -> np.ndarray:
    """The render canvas: the original upload (not the 1600 px work copy) at the canvas size for `resolution`."""
    src = None
    if ctx.get("orig_key"):
        data = rt.media.get(ctx["orig_key"])
        if data is not None:
            src = load_rgb(data, 4096)
    if src is None:
        src = ctx["img"]
    h, w = ctx["img"].shape[:2]
    W, H = canvas_size(w, h, resolution)
    return fit_canvas(src, W, H)


def _morph(mask: np.ndarray, op: str, r: int) -> np.ndarray:
    import cv2
    if r <= 0:
        return mask.astype(bool)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    fn = {"dilate": lambda m: cv2.dilate(m, k), "close": lambda m: cv2.morphologyEx(m, cv2.MORPH_CLOSE, k)}[op]
    return fn(mask.astype(np.uint8)).astype(bool)


def render_zone(ctx: dict, brief: dict) -> dict:
    """Where the render replaces the photo, on the work-size grid, plus what the prompt needs to describe it.
    - Whole front: everything except other buildings (a neighbour or boundary wall keeps the photo's pixels), so
      the renovated building, its surroundings and the removed scaffolding all come from one coherent render.
    - Floors, zones or a painted area: the selected part of the main building as a solid region (windows,
      balconies and the scaffolding in front of it included, so nothing is cut out around them), spilling a little
      into the open surroundings but never into the floors or parts that were not chosen. Everything else is the
      photo's own pixels, so unchosen floors stay exactly as they are.
    Returns {"zone", "align" (pixels to align and judge drift on), "scope" (for the prompt), "region"}."""
    A = ctx["A"]
    main = A["building"].astype(bool)
    full = A.get("building_all", main).astype(bool)
    h, w = main.shape
    diag = math.hypot(h, w)
    scope = brief.get("scope") or {}
    mode = scope.get("mode") or "all"
    region = region_for(ctx, brief)
    others = full & ~main
    bands = ctx["summary"].get("bands") or []
    total = int(ctx["summary"].get("floors") or len(bands) or 0)
    info = {"mode": mode, "total": total}
    sel = None
    if ctx.get("user_mask") is not None:
        um = resize_to(ctx["user_mask"].astype(np.uint8), w, h, nearest=True).astype(bool)
        info["mode"] = "mask"
        sel = um & main
        if mode == "floors" and scope.get("floors"):
            sel &= _floors_mask(main, A["v"], bands, scope["floors"])
    elif mode == "floors" and scope.get("floors"):
        sel = _floors_mask(main, A["v"], bands, scope["floors"])
        info["floors"] = [i for i in _floor_indices(scope["floors"], len(bands))]
    elif mode == "zones" and scope.get("zones"):
        sel = np.zeros((h, w), bool)
        for z in scope["zones"]:
            if z in ctx["zones"]:
                sel |= ctx["zones"][z]
        info["zones"] = [z for z in scope["zones"] if z in ctx["zones"]]
        sel = _morph(sel, "close", int(0.02 * diag)) & main
    if sel is None or sel.sum() < 0.002 * h * w:
        info["mode"] = "all"
        zone = ~_morph(others, "dilate", max(1, int(0.003 * diag)))
        align = ~_morph(main, "dilate", int(0.02 * diag)) & ~others
        box = mask_bbox_1000(main)
    else:
        open_air = ~full
        zone = sel | (_morph(sel, "dilate", int(0.012 * diag)) & open_air)
        zone |= _morph(region["cleanup"], "dilate", int(0.004 * diag))
        align = ~_morph(zone, "dilate", int(0.01 * diag))
        # Judge camera drift on the surroundings: if the render restyled the floors that were not chosen (they are
        # replaced by the photo's pixels anyway), that is no reason to throw it away and render again.
        around = align & ~_morph(main, "dilate", int(0.01 * diag))
        if around.sum() >= 0.05 * h * w:
            align = around
        box = mask_bbox_1000(sel)
    if align.sum() < 0.02 * h * w:  # little is kept: align on everything (ECC never accepts a worse warp)
        align = np.ones((h, w), bool)
    info["box"] = box
    info["keep_boxes"] = [b for b in (mask_bbox_1000(m) for m in components(others, int(0.01 * h * w))) if b][:3]
    return {"zone": zone, "align": align, "scope": info, "region": region}


def _floor_indices(floors: list, n: int) -> list:
    out = []
    for fl in floors:
        try:  # the frontend numbers floors from 0 (0 = ground, shown as "G")
            i = int(fl) if isinstance(fl, (int, float)) or str(fl).isdigit() else \
                (0 if str(fl).lower() in ("ground", "g") else n - 1)
        except Exception:
            continue
        if 0 <= i < n and i not in out:
            out.append(i)
    return sorted(out)


def _floors_mask(main: np.ndarray, V: np.ndarray, bands: list, floors: list) -> np.ndarray:
    fm = floor_masks(main, V, bands)
    out = np.zeros_like(main, dtype=bool)
    for i in _floor_indices(floors, len(fm)):
        out |= fm[i]
    return out


def soft_alpha(mask: np.ndarray, W: int, H: int, feather: float) -> np.ndarray:
    """A work-grid mask as a smooth 0..1 blend weight at canvas size (bilinear upsampling, then a Gaussian edge)."""
    import cv2
    a = cv2.resize(mask.astype(np.float32), (W, H), interpolation=cv2.INTER_LINEAR)
    if feather > 0:
        a = cv2.GaussianBlur(a, (0, 0), feather)
    return np.clip(a, 0.0, 1.0)


def blend(gen: np.ndarray, photo: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    out = gen.astype(np.float32) * alpha[..., None] + photo.astype(np.float32) * (1.0 - alpha[..., None])
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def render_on_photo(rt: "Runtime", ctx: dict, spec: dict, brief: dict, path: str, resolution: str,
                    attempt_hook: Optional[Callable] = None, max_attempts: int = 3, strict_checks: bool = True,
                    tag: str = "") -> dict:
    """Render one design on the user's photo at full resolution, lock the scope, check, retry.
    Returns {img, preview, attempts, metrics, alpha, reasons}. A render that passes the hard checks (geometry,
    lettering) is returned at once; soft findings are warnings.

    The photo is enlarged (or reduced) to the canvas for `resolution` and sent alone, with real swatch photos if the
    catalogue has them, using match_input so the render keeps the photo's exact framing at that size. Before, the
    render was shrunk back to the upload's size (a 495 x 619 upload gave 495 x 619 designs), followed a flat
    layout draft and was cut out along the wall mask, so windows, scaffolding and edges looked pasted on."""
    t_job = now()
    cat = rt.catalogue()
    rz = render_zone(ctx, brief)
    photo_w = ctx["img"]
    h, w = photo_w.shape[:2]
    photo = canvas_photo(rt, ctx, resolution)
    H, W = photo.shape[:2]
    diag = math.hypot(W, H)
    alpha = soft_alpha(rz["zone"], W, H, max(1.5, 0.0012 * diag))
    keep_c = cv2_resize_mask(rz["align"], W, H)
    bld = ctx["A"]["building"]
    share = float((rz["zone"] & bld).sum()) / max(1, int(bld.sum()))
    log.info("render %s: %dx%d canvas from a %dx%d photo, scope %s, %.0f%% of the building renders (%.1fs)", tag,
             W, H, w, h, rz["scope"]["mode"], 100 * share, now() - t_job)
    swatches, swatch_rows = [], []
    byid = {p["id"]: p for p in catalogue_products(cat)}
    for slot, where in (("base", "main walls"), ("ground", "ground floor"), ("accent", "accents")):
        p = byid.get(spec["slots"].get(slot) or "")
        if not p or not p.get("img_key") or len(swatches) >= MAX_SWATCHES:
            continue
        data = rt.media.get(p["img_key"])
        if not data or any(r["desc"].startswith(p["name"]) for r in swatch_rows):
            continue
        swatches.append(data)
        swatch_rows.append({"id": f"swatch_{slot}", "from": f"ref_image_{len(swatches)}", "src_bbox": [0, 0, 1000, 1000],
                            "tgt_bbox": rz["scope"].get("box"), "desc": f"{p['name']} sample, for the {where}"})
    refs = [to_jpeg(photo, 93)] + swatches
    remove = [str(x).lower() for x in brief.get("remove") or []]
    result = {"img": None, "preview": True, "attempts": 0, "metrics": {}, "alpha": alpha, "reasons": []}
    providers = []
    if rt.bfl.enabled:
        providers += [("bfl", 0), ("bfl", 1)]
    if rt.gemini.enabled:
        providers.append(("gemini", 1))
    elif rt.bfl.enabled:
        providers.append(("bfl", 2))
    providers = providers[:max(1, max_attempts)]
    for n, (prov, firm) in enumerate(providers):
        if attempt_hook and attempt_hook("rendering" if n == 0 else "retrying", n) is False:
            return {"stale": True}
        prompt = compile_final_prompt(spec, cat, rz["scope"], firm, swatch_rows, remove, brief)
        t_gen = now()
        try:
            if prov == "bfl":
                raw = rt.bfl.generate(path, prompt, refs, "match_input", tag=tag)
            else:
                raw = rt.gemini.edit_image(prompt, refs)
                if raw is None:
                    raise RenderError("gemini_empty")
        except RenderError as e:
            log.warning("render %s attempt %d (%s) failed after %.1fs: %s", tag, n, prov, now() - t_gen, e)
            result["reasons"].append(e.code)
            continue
        except Exception as e:
            log.warning("render %s attempt %d (%s) error after %.1fs: %s", tag, n, prov, now() - t_gen, e)
            result["reasons"].append("provider_error")
            continue
        gen_s = now() - t_gen
        if attempt_hook and attempt_hook("checking", n) is False:
            log.info("render %s attempt %d: plan changed while rendering, dropped", tag, n)
            return {"stale": True}
        gen = load_rgb(raw, 8192)
        got = f"{gen.shape[1]}x{gen.shape[0]}"
        gen = fit_canvas(gen, W, H)
        gen, ncc = ecc_align(gen, photo, keep_c)
        out = blend(gen, photo, alpha)
        ok, reasons, metrics = run_checks(out, photo, None, ncc, rt.gemini, full=strict_checks)
        log.info("render %s attempt %d (%s, %d refs, got %s): generate %.1fs, checks %.1fs, %s%s; %.1fs so far", tag,
                 n, prov, len(refs), got, gen_s, metrics.get("check_s", 0.0), "ok" if ok else "retry",
                 f" [{', '.join(reasons)}]" if reasons else "", now() - t_job)
        result["attempts"] = n + 1
        result["metrics"] = metrics
        result["reasons"] += reasons
        if ok:
            result.update({"img": out, "preview": False})
            return result
    # Every renderer failed or drifted: the labelled true-scale layout draft, on the work-size photo.
    comp = compose(photo_w, ctx["A"], ctx["zones"], rz["region"], spec, cat, ctx["summary"])
    result.update({"img": comp["draft"], "alpha": comp["alpha"].astype(np.float32)})
    log.info("render %s: no attempt passed after %.1fs (%s); showing the layout draft", tag, now() - t_job,
             ", ".join(result["reasons"]) or "no provider")
    return result


def cv2_resize_mask(mask: np.ndarray, W: int, H: int) -> np.ndarray:
    return resize_to(mask.astype(np.uint8), W, H, nearest=True).astype(bool)


def photo_current(sess: Optional[dict], pid: str) -> bool:
    ph = (sess or {}).get("photo") or {}
    return ph.get("photo_id") == pid and ph.get("status") != "rejected"


REEL_MIN_SIDE = 1024  # small uploads are upscaled to this long side before the reel render
HD_MIN_SIDE = 1800    # a final at least this long on its long side is its own HD download
DISPLAY_SIDE = 1600   # long side of the copy the results page shows (the full render is the HD file)


def upscale_to(img: np.ndarray, side: int) -> np.ndarray:
    """Enlarge (Lanczos) so the long side is at least `side`; larger images are returned unchanged."""
    h, w = img.shape[:2]
    if max(h, w) >= side:
        return img
    import cv2
    k = side / float(max(h, w))
    return cv2.resize(img, (int(round(w * k)), int(round(h * k))), interpolation=cv2.INTER_LANCZOS4)


def reel_model_paths() -> list:
    """BFL endpoints for the reel, in order: the full model, then klein as the fallback."""
    out = []
    for p in (env("BFL_REEL_PATH"), env("BFL_REEL_FALLBACK_PATH")):
        if p and p not in out:
            out.append(p)
    return out


def render_reel_from_photo(rt: Runtime, photo: np.ndarray, spec: dict, cat: dict, tag: str = "",
                           brief: Optional[dict] = None) -> Optional[np.ndarray]:
    """FLUX edits the uploaded photo directly: no masks or layout draft, so it needs no photo read. Returns None
    when every provider fails; the caller then falls back."""
    prompt = compile_reel_photo_prompt(spec, cat, brief)
    ref = to_jpeg(upscale_to(photo, REEL_MIN_SIDE), 92)
    if rt.bfl.enabled:
        for path in reel_model_paths():
            t = now()
            try:
                raw = rt.bfl.generate(path, prompt, [ref], env("REEL_RESOLUTION"), tag=f"reel {tag}")
                log.info("reel %s: rendered on %s in %.1fs", tag, path, now() - t)
                return load_rgb(raw, 1600)
            except RenderError as e:
                log.warning("reel %s: render failed on %s after %.1fs: %s", tag, path, now() - t, e)
            except Exception as e:
                log.warning("reel %s: render error on %s after %.1fs: %s", tag, path, now() - t, e)
    if rt.gemini.enabled:
        t = now()
        try:
            raw = rt.gemini.edit_image(prompt, [ref])
            if raw is not None:
                log.info("reel %s: rendered on Gemini in %.1fs", tag, now() - t)
                return load_rgb(raw, 1600)
        except Exception as e:
            log.warning("reel %s: render on Gemini failed after %.1fs: %s", tag, now() - t, e)
    return None


def job_reel(sid: str, rid: str, use_photo: bool, pid: Optional[str] = None, quick: bool = True) -> None:
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    item = _get_path(sess or {}, f"reel.items.{rid}")
    if not item:
        return
    if pid and not photo_current(sess, pid):
        return  # a newer photo replaced this one, or it was rejected
    brief = (sess.get("brief") or {})
    spec = item["spec"]
    cat = rt.catalogue()
    key = f"s/{sid}/reel/{rid}" + (f"-{pid}" if pid else "") + ".jpg"
    tag = f"{sid[:8]} {spec.get('variant', '')} {rid[-6:]}"
    t0 = now()
    preview = True
    out = None
    try:
        if pid and quick:
            data = rt.media.get(photo_keys(sid, pid)["orig"])
            if data is not None:
                out = render_reel_from_photo(rt, load_rgb(data, WORK_SIDE), spec, cat, tag, brief)
                preview = out is None
            if out is None:
                # Every image model failed. Park the item; when the photo read finishes, maybe_render_reel renders
                # it on the compositor path. Mark first, then look, so the read cannot slip between the two.
                rt.store.set(sid, {f"reel.items.{rid}.status": "waiting", f"reel.items.{rid}.waiting_for": pid})
                s_ = rt.store.get_session(sid)
                if photo_current(s_, pid) and (s_.get("photo") or {}).get("status") == "ready" and \
                        rt.store.claim(sid, f"flags.reel_fallback.{pid}.{rid}"):
                    job_reel(sid, rid, True, pid, quick=False)
                return
        if pid and not quick:
            sess = rt.store.get_session(sid)
        if use_photo and out is None:
            ctx = load_photo_ctx(rt, sess, brief)
            if ctx is not None:
                lean = {"scope": {"mode": "all"}, "existing_windows": "keep", "makeover": "replace"}
                paths = reel_model_paths()
                res = render_on_photo(rt, ctx, spec, lean, paths[0], env("REEL_RESOLUTION"),
                                      max_attempts=1, strict_checks=False, tag=f"reel {tag}")
                if res.get("preview") and rt.bfl.enabled and "bfl_rejected" in res.get("reasons", []) and len(paths) > 1:
                    res = render_on_photo(rt, ctx, spec, lean, paths[1], env("REEL_RESOLUTION"), max_attempts=1,
                                          strict_checks=False, tag=f"reel {tag}")
                out, preview = res["img"], res["preview"]
                if preview:
                    log.info("reel %s kept as preview after %d attempt(s): %s", rid, res.get("attempts", 0),
                             ", ".join(res.get("reasons", [])) or "no render")
        if out is None:
            nk, niche = niche_for(brief)
            floors = int((sess.get("photo") or {}).get("floors") or niche["floors"])
            prompt = compile_reel_prompt(spec, cat, niche, floors, brief)
            raw = None
            if rt.bfl.enabled:
                for path in reel_model_paths():
                    try:
                        raw = rt.bfl.generate(path, prompt, [], env("REEL_RESOLUTION"), aspect="4:3")
                        break
                    except RenderError as e:
                        log.warning("reel text render failed on %s: %s", path, e)
            if raw is None and rt.gemini.enabled:
                raw = rt.gemini.edit_image(prompt, [])
            if raw is not None:
                out, preview = load_rgb(raw, 1600), False
            else:
                sc = synthetic_ctx(floors)
                region = edit_region({}, sc["A"]["labels"], sc["A"]["building"], sc["zones"], sc["A"]["v"],
                                     sc["summary"]["bands"], None, 0.01)
                out = compose(sc["img"], sc["A"], sc["zones"], region, spec, cat, sc["summary"])["draft"]
    except Exception as e:
        log.error("reel %s failed: %s\n%s", rid, e, traceback.format_exc())
        rt.store.set(sid, {f"reel.items.{rid}.status": "failed"})
        rt.emit(sid, "reel_failed", {"reel_id": rid})
        return
    s_now = rt.store.get_session(sid)
    if pid and not photo_current(s_now, pid):
        return
    if rid not in (((s_now or {}).get("reel") or {}).get("order") or []):
        log.info("reel %s: the reel was re-planned while this image rendered; dropped", tag)
        return
    log.info("reel %s: %s in %.1fs", tag, "preview" if preview else "ready", now() - t0)
    rt.media.put(key, to_jpeg(out, 88))
    rt.store.set(sid, {f"reel.items.{rid}.status": "ready", f"reel.items.{rid}.url_mediakey": key,
                       f"reel.items.{rid}.preview": preview, f"reel.items.{rid}.photo_id": pid})
    rt.emit(sid, "reel_ready", {"reel_id": rid, "url_mediakey": key, "preview": preview, "photo_id": pid})
    if pid and (rt.store.get_session(sid) or {}).get("photo", {}).get("status") == "rejected":
        # The read rejected the photo between the check above and the save: withdraw this image too.
        rt.store.set(sid, {f"reel.items.{rid}.status": "queued", f"reel.items.{rid}.url_mediakey": "",
                           f"reel.items.{rid}.photo_id": None})


def plan_hash_for(spec: dict, brief: dict, sess: dict) -> str:
    scope = brief.get("scope") or {}
    # The user's own words and dislikes are in the prompt since Nov 30, so changing them re-renders the design.
    return stable_hash({"spec": {k: spec.get(k) for k in ("slots", "zones", "glass", "layout", "makeover",
                                                          "existing_windows", "move")},
                        "wishes": client_lines(brief),
                        "photo": (sess.get("photo") or {}).get("photo_id"), "mask": scope.get("mask_id"),
                        "scope": [scope.get("mode"), scope.get("floors"), scope.get("zones")],
                        "remove": sorted(str(x) for x in brief.get("remove") or []),
                        "width": brief.get("width_m"), "floors": (brief.get("floors") or {}).get("value")
                        if isinstance(brief.get("floors"), dict) else brief.get("floors")})


def queue_finals(sid: str, force: bool = False) -> list:
    """Plan the four finals; queue only the variants whose plan changed. Returns those variants."""
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    if not sess:
        return []
    brief = sess.get("brief") or {}
    cat = rt.catalogue()
    specs = plan_finals(brief, cat, design_context(brief, cat, sess))
    photo_ready = (sess.get("photo") or {}).get("status") == "ready"
    changed, updates = [], {}
    hashes = {v: plan_hash_for(spec, brief, sess) for v, spec in specs.items()}
    for v, spec in specs.items():
        h = hashes[v]
        cur = (sess.get("finals") or {}).get(v) or {}
        if force or cur.get("plan_hash") != h or cur.get("status") in (None, "failed", "waiting"):
            changed.append(v)
            updates[f"finals.{v}"] = {"status": "queued" if photo_ready else "waiting", "attempt": 0, "plan_hash": h,
                                      "spec": jsonable(spec), "products": spec["products"], "preview": False,
                                      "url_mediakey": cur.get("url_mediakey", ""), "queued_at": now()}
            if cur.get("plan_hash") and cur.get("plan_hash") != h and cur.get("status") in BUSY_FINAL:
                log.info("final %s %s: plan changed while %s, restarting", sid[:8], v, cur.get("status"))
    if not changed:
        return []
    rt.store.set(sid, updates)
    if not photo_ready:
        if not (sess.get("photo") or {}).get("photo_id"):
            maybe_render_reel(sid, sess, force_text=True)
        return changed
    for v in changed:
        rt.emit(sid, "final_status", {"variant": v, "status": "queued", "attempt": 0})
        rt.dispatch("final", sid, v, updates[f"finals.{v}"]["plan_hash"])
    rt.dispatch("estimate", sid, stable_hash([hashes.get(v) for v in VARIANTS]))
    return changed


BUSY_FINAL = ("queued", "rendering", "retrying", "checking")


def job_final(sid: str, variant: str, plan_hash: str) -> None:
    rt = Runtime.get()
    t0 = now()
    sess = rt.store.get_session(sid)
    cur = _get_path(sess or {}, f"finals.{variant}") or {}
    if cur.get("plan_hash") != plan_hash:
        return
    tag = f"final {sid[:8]} {variant}"
    if cur.get("queued_at"):
        log.info("%s: started %.1fs after it was queued", tag, t0 - float(cur["queued_at"]))
    brief = sess.get("brief") or {}
    ctx = load_photo_ctx(rt, sess, brief)
    if ctx is None:
        rt.store.set(sid, {f"finals.{variant}.status": "waiting"})
        return
    spec = cur["spec"]

    def hook(status, attempt):
        s = rt.store.get_session(sid)
        if _get_path(s or {}, f"finals.{variant}.plan_hash") != plan_hash:
            return False
        rt.store.set(sid, {f"finals.{variant}.status": status, f"finals.{variant}.attempt": attempt})
        rt.emit(sid, "final_status", {"variant": variant, "status": status, "attempt": attempt})
        return True

    try:
        res = render_on_photo(rt, ctx, spec, brief, env("BFL_FINAL_PATH"), env("FINAL_RESOLUTION"), hook,
                              max_attempts=int(env("MAX_RETRIES")) + 1, tag=tag)
    except Exception as e:
        log.error("final %s failed after %.1fs: %s\n%s", variant, now() - t0, e, traceback.format_exc())
        if hook("failed", cur.get("attempt", 0)):
            rt.emit(sid, "server_error", {"code": "render_failed", "text": f"The {VARIANT_LABEL[variant]} design could not "
                                                                         "be rendered. Change an answer to try again.",
                                          "retryable": True})
        return
    if res.get("stale"):
        return
    s = rt.store.get_session(sid)
    if _get_path(s or {}, f"finals.{variant}.plan_hash") != plan_hash:
        return
    key = f"s/{sid}/final/{variant}-{plan_hash}.jpg"
    full_key = f"s/{sid}/hd/{variant}-{plan_hash}.jpg"
    img = res["img"]
    # The page shows a display copy (a 4 MP JPEG is ~2 MB, slow on mobile data); the full canvas is the HD file.
    rt.media.put(key, to_jpeg(small_copy(img, DISPLAY_SIDE), 88))
    has_full = not res["preview"] and max(img.shape[:2]) >= HD_MIN_SIDE
    if has_full:
        rt.media.put(full_key, to_jpeg(img, 93))
    status = "preview" if res["preview"] else "ready"
    rt.store.set(sid, {f"finals.{variant}.status": status, f"finals.{variant}.url_mediakey": key,
                       f"finals.{variant}.full_mediakey": full_key if has_full else "",
                       f"finals.{variant}.preview": res["preview"], f"finals.{variant}.metrics": jsonable(res["metrics"]),
                       f"finals.{variant}.reasons": res.get("reasons", [])[:12],
                       f"finals.{variant}.alpha_key": key.replace(".jpg", "-mask.png")})
    rt.media.put(key.replace(".jpg", "-mask.png"), to_png(np.clip(small_copy(np.asarray(res["alpha"], np.float32),
                                                                             DISPLAY_SIDE) * 255 + 0.5,
                                                                  0, 255).astype(np.uint8)))
    rt.emit(sid, "final_status", {"variant": variant, "status": status, "attempt": res.get("attempts", 0)})
    rt.emit(sid, "final_ready", {"variant": variant, "url_mediakey": key, "preview": res["preview"],
                                 "products": spec["products"]})
    since_q = f", {now() - float(cur['queued_at']):.1f}s after queueing" if cur.get("queued_at") else ""
    log.info("%s: %s in %.1fs%s, %d attempt(s), warnings: %s", tag, status, now() - t0, since_q,
             res.get("attempts", 0), ", ".join((res.get("metrics") or {}).get("warnings") or []) or "none")


def job_estimate(sid: str, stamp: str) -> None:
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    brief = (sess or {}).get("brief") or {}
    ctx = load_photo_ctx(rt, sess, brief)
    if ctx is None:
        return
    cat = rt.catalogue()
    region = region_for(ctx, brief)
    per = {}
    for v in VARIANTS:
        spec = _get_path(sess, f"finals.{v}.spec")
        if not spec:
            continue
        comp = compose(ctx["img"], ctx["A"], ctx["zones"], region, spec, cat, ctx["summary"])
        per[v] = variant_cost(spec, comp["elements"], cat, float(ctx["summary"].get("height_m") or 0))
    area = float(ctx["A"]["area"][region["edit"]].sum())
    est = combine_estimate(per, area, ctx["summary"])
    s2 = rt.store.get_session(sid)
    now_stamp = stable_hash([_get_path(s2 or {}, f"finals.{v}.plan_hash") for v in VARIANTS])
    if now_stamp != stamp:
        return
    rt.store.set(sid, {"estimate": est})
    rt.emit(sid, "estimate_ready", est)


def job_hd(sid: str, variant: str) -> None:
    rt = Runtime.get()
    sess = rt.store.get_session(sid)
    fin = _get_path(sess or {}, f"finals.{variant}") or {}
    if fin.get("status") not in ("ready", "preview") or not fin.get("url_mediakey"):
        rt.emit(sid, "server_error", {"code": "hd_not_ready", "text": "This design is not ready yet.", "retryable": True})
        return
    ph = sess["photo"]
    key = f"s/{sid}/hd/{variant}-{fin.get('plan_hash', 'x')}.jpg"
    if not fin.get("preview") and fin.get("full_mediakey") and rt.media.get(fin["full_mediakey"]) is not None:
        # Finals are rendered at full resolution already: the download is that render, at once, with no second
        # render (which took another minute and could drift from the design the user picked).
        key = fin["full_mediakey"]
        rt.store.set(sid, {f"finals.{variant}.hd_mediakey": key})
        rt.emit(sid, "hd_ready", {"variant": variant, "url_mediakey": key})
        return
    final = load_rgb(rt.media.get(fin["url_mediakey"]), 8192)
    orig = load_rgb(rt.media.get(photo_keys(sid, ph["photo_id"])["orig"]), 2400)
    H, W = orig.shape[:2]
    import cv2
    up = cv2.resize(final, (W, H), interpolation=cv2.INTER_CUBIC)
    mdata = rt.media.get(fin.get("alpha_key", ""))
    alpha = (resize_to(load_rgb(mdata, 4096).mean(-1).astype(np.uint8), W, H, nearest=True) > 127) if mdata else \
        np.ones((H, W), bool)
    out = None
    if rt.bfl.enabled and not fin.get("preview"):
        try:
            prompt = ("Reproduce image 1 at higher resolution with crisp, realistic material detail. Change nothing: "
                      "same layout, colours, joints, glass, perspective and lighting. Image 2 is the original photo "
                      "for the unchanged surroundings. No text or logos.")
            raw = rt.bfl.generate(env("BFL_FINAL_PATH"), prompt, [to_jpeg(up, 92), to_jpeg(orig, 92)], env("HD_RESOLUTION"))
            gen = resize_to(load_rgb(raw, 4096), W, H)
            gen, ncc = ecc_align(gen, up, np.ones((H, W), bool))
            if ncc > 0.6:
                gen = copy_back(gen, orig, alpha, feather_px=3.0)
                d = rgb_to_lab(gen[alpha].reshape(-1, 3).mean(0)) if alpha.any() else None
                t = rgb_to_lab(up[alpha].reshape(-1, 3).mean(0)) if alpha.any() else None
                if d is None or delta_e2000(d, t) < 8:
                    out = gen
        except Exception as e:
            log.warning("hd render failed, using upscale: %s", e)
    if out is None:
        out = copy_back(up, orig, alpha, feather_px=3.0)
    key = f"s/{sid}/hd/{variant}-{fin.get('plan_hash', 'x')}.jpg"
    rt.media.put(key, to_jpeg(out, 94))
    rt.store.set(sid, {f"finals.{variant}.hd_mediakey": key})
    rt.emit(sid, "hd_ready", {"variant": variant, "url_mediakey": key})


def job_crm(qid: str, payload: dict) -> None:
    url = env("CRM_WEBHOOK_URL")
    if not url:
        return
    try:
        _requests().post(url, json=payload, timeout=20).raise_for_status()
    except Exception as e:
        log.warning("CRM webhook for %s failed: %s", qid, e)


JOBS = {"photo": job_photo, "reference": job_reference, "reel": job_reel, "final": job_final,
        "estimate": job_estimate, "hd": job_hd, "crm": lambda qid, payload: job_crm(qid, payload)}


# ============================================================================
# HTTP API (Starlette ASGI; Modal serves it with @modal.asgi_app)
# ============================================================================

MAX_PHOTO = 15 * 1024 * 1024
MIN_PHOTO_SIDE = 320  # below this the photo is refused
LOW_RES_SIDE = 800    # below this photo_read carries a "low_resolution" notice
MAX_SMALL = 6 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, status: int, code: str, text: str):
        super().__init__(text)
        self.status, self.code, self.text = status, code, text


def build_app():
    import asyncio
    from starlette.applications import Starlette
    from starlette.concurrency import run_in_threadpool
    from starlette.middleware import Middleware
    from starlette.middleware.cors import CORSMiddleware
    from starlette.requests import Request
    from starlette.responses import JSONResponse, Response, StreamingResponse
    from starlette.routing import Route

    rt = Runtime.get()

    def err(status, code, text):
        return JSONResponse({"code": code, "text": text}, status_code=status)

    def base_url(request: Request) -> str:
        pub = env("PUBLIC_BASE_URL")
        if pub:
            return pub.rstrip("/")
        host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
        proto = request.headers.get("x-forwarded-proto") or ("https" if host.endswith("modal.run") else request.url.scheme)
        return f"{proto}://{host}"

    def bearer(request: Request) -> str:
        h = request.headers.get("authorization", "")
        return h[7:].strip() if h.lower().startswith("bearer ") else ""

    async def authed(request: Request) -> dict:
        sid = request.path_params["sid"]
        tok = bearer(request) or request.query_params.get("token", "")
        if not re.fullmatch(r"[0-9a-f]{32}", sid or "") or not check_token(sid, tok):
            raise ApiError(401, "unauthorized", "Your session has expired. Please start again.")
        sess = await run_in_threadpool(rt.store.get_session, sid)
        if not sess:
            raise ApiError(404, "session_not_found", "This session no longer exists. Please start again.")
        return sess

    async def json_body(request: Request, limit: int = 65536) -> dict:
        raw = await request.body()
        if len(raw) > limit:
            raise ApiError(413, "too_large", "Request is too large.")
        try:
            data = json.loads(raw or b"{}")
        except Exception:
            raise ApiError(400, "bad_json", "Request body is not valid JSON.")
        if not isinstance(data, dict):
            raise ApiError(400, "bad_json", "Request body must be a JSON object.")
        return data

    async def upload(request: Request, limit: int) -> bytes:
        ctype = request.headers.get("content-type", "")
        if "multipart/form-data" not in ctype:
            raise ApiError(400, "multipart_required", "Send the file as multipart form data in a field named file.")
        form = await request.form(max_files=1, max_fields=10, max_part_size=limit)
        f = form.get("file")
        if f is None or not hasattr(f, "read"):
            raise ApiError(400, "file_missing", "No file was sent.")
        data = await f.read()
        if len(data) > limit:
            raise ApiError(413, "too_large", "That file is too large.")
        return data

    def handler(fn):
        async def wrapped(request: Request):
            try:
                return await fn(request)
            except ApiError as e:
                return err(e.status, e.code, e.text)
            except Exception as e:
                log.error("%s %s failed: %s\n%s", request.method, request.url.path, e, traceback.format_exc())
                return err(500, "server_error", "Something went wrong on our side. Please try again.")
        return wrapped

    # ------------------------------------------------------------------ routes
    async def health(request: Request):
        remote = bool(env("PERCEPTION_URL"))
        info = {"ok": True, "store": rt.store_kind, "bfl": rt.bfl.enabled, "gemini": rt.gemini.mode,
                "signing_key": bool(env("SIGNING_KEY")),
                "perception_mode": ("modal gpu api" + ("" if perception_headers() else " (no proxy token set)"))
                if remote else ("local models" if env_on("LOCAL_MODELS") else "local heuristics"),
                "perception": rt.last_models or "not used yet"}
        if request.query_params.get("deep") == "1" and remote:
            try:
                info["perception"] = await run_in_threadpool(remote_status)
            except Exception as e:
                info["perception"] = f"unavailable: {type(e).__name__}"
        return JSONResponse(jsonable(info))

    async def catalogue(request: Request):
        cat = await run_in_threadpool(rt.catalogue)
        etag = '"' + stable_hash(cat) + '"'
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag})
        return JSONResponse(public_catalogue(cat, base_url(request)),
                            headers={"ETag": etag, "Cache-Control": "public, max-age=300"})

    async def create_session(request: Request):
        body = await json_body(request, 4096)
        door = body.get("door")
        if door not in ("D1", "D2", "D3"):
            raise ApiError(400, "bad_door", "door must be D1, D2 or D3.")
        doc = await run_in_threadpool(rt.store.create_session, door)
        warm_perception()  # the user just reached the first question: boot the GPU now, not at photo upload
        return JSONResponse({"session_id": doc["_id"], "token": session_token(doc["_id"])}, status_code=201)

    async def get_session(request: Request):
        sess = await authed(request)
        warm_perception(sess)  # a resumed draft may be about to upload its photo
        snap = snapshot(sess)
        return JSONResponse(materialize(jsonable(snap), base_url(request)))

    async def patch_brief(request: Request):
        sess = await authed(request)
        sid = sess["_id"]
        warm_perception(sess)  # every step change: keeps the GPU up until the photo is read
        brief = clean_client_json(await json_body(request))
        v = await run_in_threadpool(rt.store.save_brief, sid, brief)
        if v is None:
            return JSONResponse({"brief_version": sess.get("brief_version", 0), "rerender": [], "stale": True})

        def after():
            s = rt.store.get_session(sid)
            if (s or {}).get("brief_version") != v:
                return []  # a newer brief arrived while this one was saved
            rt.store.set(sid, {"brief": brief})
            s["brief"] = brief
            if brief.get("start_finals"):
                rt.store.set(sid, {"flags.finals_started": True})
                s["flags"] = dict(s.get("flags") or {}, finals_started=True)
            if _get_path(s, "flags.finals_started"):  # the page sends start_finals on entering the review step
                changed = queue_finals(sid)
                ensure_reel(sid)  # normally planned at upload already; this covers a session without one
                return changed
            return []
        rerender = await run_in_threadpool(after)
        return JSONResponse({"brief_version": v, "rerender": rerender})

    async def upload_photo(request: Request):
        sess = await authed(request)
        data = await upload(request, MAX_PHOTO)
        try:
            img = await run_in_threadpool(load_rgb, data, 2400)
        except Exception:
            raise ApiError(415, "not_an_image", "That file is not a photo we can read. Please use a JPEG or PNG.")
        if min(img.shape[:2]) < MIN_PHOTO_SIDE:
            raise ApiError(422, "too_small", "The photo is too small to read. Please use a larger one: "
                                             "800 pixels or more on the short side works best.")
        pid = new_id("ph")
        k = photo_keys(sess["_id"], pid)
        await run_in_threadpool(rt.media.put, k["orig"], to_jpeg(img, 93))
        await run_in_threadpool(rt.store.set, sess["_id"], {"photo": {"photo_id": pid, "status": "reading",
                                                                      "w": int(img.shape[1]), "h": int(img.shape[0])}})
        warm_perception()  # overlaps any remaining GPU boot with the Gemini scene-facts call
        rt.dispatch("photo", sess["_id"], pid)  # its own pool: the read never waits behind renders, nor they on it
        had_photo = bool((sess.get("photo") or {}).get("photo_id"))

        def first_ideas():
            # The first four ideas start now, in parallel with the photo read: they render straight from the upload.
            # A replaced photo redraws the first round on the new photo.
            if had_photo:
                trim_reel_to_first_round(sess["_id"])
            ensure_reel(sess["_id"])
        await run_in_threadpool(first_ideas)
        return JSONResponse({"photo_id": pid}, status_code=202)

    async def reel_more(request: Request):
        """Four more inspiration ideas, planned from the whole brief and the reactions so far, on design moves not
        shown yet. 202 with the new items; they arrive as reel_ready events like the first four."""
        sess = await authed(request)
        sid = sess["_id"]
        items = reel_items(sess)
        if not (sess.get("photo") or {}).get("photo_id") and not _get_path(sess, "flags.finals_started"):
            raise ApiError(409, "no_photo", "Add a photo of your building first.")
        if len(items) >= MAX_REEL_ITEMS:
            raise ApiError(429, "reel_full", "That is all the ideas we can draw for this building. Pick the ones you "
                                             "like and we will build your designs around them.")
        if any(i.get("status") in ("queued", "waiting") and now() - float(i.get("planned_at") or 0) < REEL_BUSY_S
               for i in items):
            raise ApiError(409, "reel_busy", "Your current ideas are still being drawn. More ideas can start as soon "
                                             "as they are ready.")
        new = await run_in_threadpool(add_reel_round, sid)
        return JSONResponse({"items": [reel_public(i) for i in new]}, status_code=202)

    async def upload_mask(request: Request):
        sess = await authed(request)
        data = await upload(request, MAX_SMALL)
        try:
            m = await run_in_threadpool(load_rgb, data, 4096)
        except Exception:
            raise ApiError(415, "not_an_image", "The mask must be a PNG.")
        mid = new_id("mk")
        png = to_png(((m.mean(-1) > 127).astype(np.uint8) * 255))
        await run_in_threadpool(rt.media.put, f"s/{sess['_id']}/mask/{mid}.png", png)
        await run_in_threadpool(rt.store.set, sess["_id"], {"mask": {"mask_id": mid}})
        return JSONResponse({"mask_id": mid})

    async def upload_reference(request: Request):
        sess = await authed(request)
        rid = new_id("rf")
        if "application/json" in request.headers.get("content-type", ""):
            body = await json_body(request, 4096)
            gid = str(body.get("gallery_id") or "")[:64]
            if not gid:
                raise ApiError(400, "gallery_id_missing", "Send a file or a gallery_id.")
            doc = {"reference_id": rid, "status": "reading", "gallery_id": gid}
        else:
            data = await upload(request, MAX_PHOTO)
            try:
                img = await run_in_threadpool(load_rgb, data, 1600)
            except Exception:
                raise ApiError(415, "not_an_image", "That file is not a photo we can read.")
            key = f"s/{sess['_id']}/ref/{rid}.jpg"
            await run_in_threadpool(rt.media.put, key, to_jpeg(img, 90))
            doc = {"reference_id": rid, "status": "reading", "key": key}
        await run_in_threadpool(rt.store.set, sess["_id"], {"reference": doc})
        rt.dispatch("reference", sess["_id"], rid)
        return JSONResponse({"reference_id": rid}, status_code=202)

    async def reactions(request: Request):
        sess = await authed(request)
        body = await json_body(request, 4096)
        rid, reaction = body.get("reel_id"), body.get("reaction")
        if reaction not in ("like", "not", None) or not _get_path(sess, f"reel.items.{rid}"):
            raise ApiError(400, "bad_reaction", "Unknown reel image or reaction.")
        await run_in_threadpool(rt.store.set, sess["_id"], {f"reel.items.{rid}.reaction": reaction})
        return Response(status_code=204)

    async def adopt(request: Request):
        sess = await authed(request)
        body = await json_body(request, 4096)
        rid = body.get("reel_id")
        item = _get_path(sess, f"reel.items.{rid}")
        if not item:
            raise ApiError(404, "reel_not_found", "That inspiration image is no longer available.")
        style = item.get("style") or "modern"

        def go():
            rt.store.set(sess["_id"], {f"adopted.{style}": rid, f"reel.items.{rid}.reaction": "like",
                                       "flags.finals_started": True})
            return queue_finals(sess["_id"])
        rerender = await run_in_threadpool(go)
        return JSONResponse({"variant": style, "rerender": rerender}, status_code=202)

    async def hd(request: Request):
        sess = await authed(request)
        body = await json_body(request, 4096)
        v = body.get("variant")
        if v not in VARIANTS:
            raise ApiError(400, "bad_variant", "Unknown design.")
        if _get_path(sess, f"finals.{v}.status") not in ("ready", "preview"):
            raise ApiError(409, "not_ready", "This design is not ready yet.")
        rt.dispatch("hd", sess["_id"], v)
        return JSONResponse({"variant": v}, status_code=202)

    async def quote(request: Request):
        sess = await authed(request)
        body = clean_client_json(await json_body(request, 32768))
        v = body.get("variant")
        if v not in VARIANTS:
            raise ApiError(400, "bad_variant", "Choose a design for the quotation.")
        contact = body.get("contact")
        if not contact or (isinstance(contact, dict) and not (contact.get("phone") or contact.get("email"))):
            raise ApiError(400, "contact_missing", "Add a phone number or email so we can reach you.")
        record = {**body, "door": sess.get("door"), "brief": sess.get("brief"),
                  "spec": _get_path(sess, f"finals.{v}.spec"), "products": _get_path(sess, f"finals.{v}.products"),
                  "estimate": sess.get("estimate"), "measure": {k: _get_path(sess, f"photo.summary.{k}") for k in
                                                                ("width_m", "height_m", "floors", "scale_confident")}}
        qid = await run_in_threadpool(rt.store.add_quote, sess["_id"], jsonable(record))
        rt.dispatch("crm", qid, jsonable({"quote_id": qid, "session_id": sess["_id"], **record}))
        return JSONResponse({"quote_id": qid})

    async def events(request: Request):
        sess = await authed(request)
        sid = sess["_id"]
        try:
            last = int(request.headers.get("last-event-id") or request.query_params.get("last_event_id") or 0)
        except ValueError:
            last = 0
        base = base_url(request)
        max_age = float(os.environ.get("TERUCON_SSE_MAX_SECONDS", "900"))

        async def stream():
            nonlocal last
            yield "retry: 3000\n\n"
            started, idle = now(), 0.0
            while now() - started < max_age:
                if await request.is_disconnected():
                    break
                evs = await run_in_threadpool(rt.store.events_after, sid, last)
                for e in evs:
                    last = int(e["seq"])
                    data = json.dumps(materialize(e["data"], base), ensure_ascii=False)
                    yield f"id: {last}\nevent: {e['name']}\ndata: {data}\n\n"
                if evs:
                    idle = 0.0
                    continue
                await asyncio.sleep(0.5)
                idle += 0.5
                if idle >= 15:
                    idle = 0.0
                    yield ": ping\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    async def media(request: Request):
        key = request.path_params["key"]
        if not check_media(key, request.query_params.get("exp", ""), request.query_params.get("sig", "")):
            return err(403, "link_expired", "This image link has expired. Reload the page.")
        data = await run_in_threadpool(rt.media.get, key)
        if data is None:
            return err(404, "not_found", "Image not found.")
        return Response(data, media_type=content_type_for(key), headers={"Cache-Control": "private, max-age=86400"})

    def admin_ok(request: Request) -> bool:
        tok = env("ADMIN_TOKEN")
        return bool(tok) and hmac.compare_digest(bearer(request), tok)

    async def admin_catalogue(request: Request):
        if not admin_ok(request):
            return err(401, "unauthorized", "Admin token required.")
        if request.method == "GET":
            return JSONResponse(jsonable(await run_in_threadpool(rt.catalogue, True)))
        cat = await json_body(request, 4 * 1024 * 1024)
        if not isinstance(cat.get("systems"), list) or not all(isinstance(s, dict) and s.get("key") for s in cat["systems"]):
            raise ApiError(400, "bad_catalogue", "catalogue.systems must be a list of systems with keys.")
        for s in cat["systems"]:
            for p in s.get("products", []):
                if not p.get("id") or not re.fullmatch(r"#?[0-9a-fA-F]{6}", str(p.get("hex", ""))):
                    raise ApiError(400, "bad_product", f"Product needs id and #RRGGBB hex: {p.get('id')}")
                p.setdefault("system", s["key"])
                p.setdefault("tier", 1)
                p.setdefault("img_key", "")
        cat.setdefault("version", "admin-" + time.strftime("%Y%m%d-%H%M%S"))
        await run_in_threadpool(rt.store.put_catalogue, clean_client_json(cat, 0, 12, 100000))
        await run_in_threadpool(rt.catalogue, True)
        return JSONResponse({"ok": True, "version": cat["version"]})

    async def admin_swatch(request: Request):
        if not admin_ok(request):
            return err(401, "unauthorized", "Admin token required.")
        pid = request.path_params["pid"]
        data = await upload(request, MAX_SMALL)
        img = await run_in_threadpool(load_rgb, data, 768)

        def go():
            cat = copy.deepcopy(rt.catalogue(True))
            hit = None
            for s in cat.get("systems", []):
                for p in s.get("products", []):
                    if p.get("id") == pid:
                        hit = p
            if hit is None:
                return None
            key = f"catalogue/swatch/{re.sub(r'[^A-Za-z0-9_-]', '_', pid)}-{int(now())}.jpg"
            rt.media.put(key, to_jpeg(img, 90))
            hit["img_key"] = key
            rt.store.put_catalogue(cat)
            rt.catalogue(True)
            return key
        key = await run_in_threadpool(go)
        if key is None:
            return err(404, "product_not_found", "No product with that id.")
        return JSONResponse({"ok": True, "img_key": key})

    async def admin_quotes(request: Request):
        if not admin_ok(request):
            return err(401, "unauthorized", "Admin token required.")
        return JSONResponse(jsonable(await run_in_threadpool(rt.store.list_quotes, 200)))

    routes = [
        Route("/health", handler(health), methods=["GET"]),
        Route("/catalogue", handler(catalogue), methods=["GET"]),
        Route("/sessions", handler(create_session), methods=["POST"]),
        Route("/sessions/{sid}", handler(get_session), methods=["GET"]),
        Route("/sessions/{sid}/brief", handler(patch_brief), methods=["PATCH", "POST"]),
        Route("/sessions/{sid}/photo", handler(upload_photo), methods=["POST"]),
        Route("/sessions/{sid}/mask", handler(upload_mask), methods=["POST"]),
        Route("/sessions/{sid}/reference", handler(upload_reference), methods=["POST"]),
        Route("/sessions/{sid}/reactions", handler(reactions), methods=["POST"]),
        Route("/sessions/{sid}/adopt", handler(adopt), methods=["POST"]),
        Route("/sessions/{sid}/reel/more", handler(reel_more), methods=["POST"]),
        Route("/sessions/{sid}/hd", handler(hd), methods=["POST"]),
        Route("/sessions/{sid}/quote", handler(quote), methods=["POST"]),
        Route("/sessions/{sid}/events", handler(events), methods=["GET"]),
        Route("/media/{key:path}", handler(media), methods=["GET"]),
        Route("/admin/catalogue", handler(admin_catalogue), methods=["GET", "PUT"]),
        Route("/admin/swatch/{pid}", handler(admin_swatch), methods=["POST"]),
        Route("/admin/quotes", handler(admin_quotes), methods=["GET"]),
    ]
    origins = [o.strip() for o in env("CORS_ORIGINS").split(",") if o.strip()] or ["*"]
    middleware = [Middleware(CORSMiddleware, allow_origins=origins, allow_methods=["*"], allow_headers=["*"],
                             expose_headers=["ETag"], max_age=600)]
    return Starlette(routes=routes, middleware=middleware)


def snapshot(sess: dict) -> dict:
    ph = sess.get("photo") or {}
    photo = None
    if ph:
        photo = {k: ph.get(k) for k in ("photo_id", "status", "floors", "floors_confidence", "width_m", "issues",
                                        "outline_url_mediakey", "url_mediakey")}
    reel = {"items": [dict(reel_public(i), **{k: i.get(k) for k in ("status", "url_mediakey", "reaction", "preview")})
                      for i in reel_items(sess)]}
    finals = {}
    for v in VARIANTS:
        f = (sess.get("finals") or {}).get(v)
        finals[v] = {"status": "idle"} if not f else {
            "status": f.get("status"), "attempt": f.get("attempt", 0), "url_mediakey": f.get("url_mediakey", ""),
            "preview": f.get("preview", False), "products": f.get("products", []),
            "hd_mediakey": f.get("hd_mediakey", "")}
    return {"session_id": sess["_id"], "door": sess.get("door"), "brief": sess.get("brief"), "photo": photo,
            "reel": reel, "finals": finals, "estimate": sess.get("estimate"), "last_event_id": sess.get("seq", 0)}


# ============================================================================
# Modal wiring: the GPU photo reader only, as an authenticated HTTP API
# ============================================================================
# Nothing else runs on Modal. The container gets one secret, "terucon-gpu", which deploy.sh builds from an
# allowlist (HF_TOKEN and model switches). It never receives the Vertex AI service account or any other key,
# and it constructs no provider client: it reads pixels and returns arrays.

def perception_app(engine: PerceptionEngine):
    """The GPU endpoint's routes: POST /analyze {image: base64 JPEG, facts: {...}} and GET /status."""
    from starlette.applications import Starlette
    from starlette.concurrency import run_in_threadpool
    from starlette.requests import Request
    from starlette.responses import JSONResponse
    from starlette.routing import Route

    gpu_lock = threading.Lock()  # the container takes several requests at once; inference runs one at a time

    def analyze_locked(image, facts):
        with gpu_lock:
            return analyze_bytes(engine, image, facts)

    async def analyze_route(request: Request):
        raw = await request.body()
        if len(raw) > 40 * 1024 * 1024:
            return JSONResponse({"code": "too_large"}, status_code=413)
        try:
            body = json.loads(raw)
            image = base64.b64decode(body["image"], validate=True)
            facts = body.get("facts") if isinstance(body.get("facts"), dict) else {}
        except Exception:
            return JSONResponse({"code": "bad_request"}, status_code=400)
        res = await run_in_threadpool(analyze_locked, image, facts)
        return JSONResponse({"npz": b64(res["npz"]), "summary": res["summary"], "outline": b64(res["outline"])})

    async def status_route(request: Request):
        return JSONResponse(jsonable(dict(engine.status)))

    return Starlette(routes=[Route("/analyze", analyze_route, methods=["POST"]),
                             Route("/status", status_route, methods=["GET"])])


GPU_SECRET = "terucon-gpu"
GPU_SECRET_KEYS = ("HF_TOKEN", "ENABLE_SAM", "ENABLE_DA3", "ENABLE_MARIGOLD", "ONEFORMER_MODEL", "SAM_MODEL",
                   "MOGE_MODEL", "DA3_MODEL", "MARIGOLD_MODEL")
Perception = None


def _parse_env_file(path: str) -> list[tuple[str, str]]:
    """Return validated (KEY, value) pairs from a dotenv file without touching os.environ."""
    if not path or not os.path.isfile(path):
        return []
    pairs = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line.startswith("export "):
                line = line[7:].lstrip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if not re.fullmatch(r"[A-Z_][A-Z0-9_]*", k) or not v:
                continue
            if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
                v = v[1:-1]
            pairs.append((k, v))
    return pairs


def _modal_deploy_env(name: str, default: str = "") -> str:
    """Read a deploy-time Modal setting: shell environment wins, then .env / terucon.env next to this file."""
    v = os.environ.get(name)
    if v is not None and v.strip() != "":
        return v.strip()
    here = os.path.dirname(os.path.abspath(__file__))
    for fname in (".env", "terucon.env"):
        found = None
        for k, val in _parse_env_file(os.path.join(here, fname)):
            if k == name:
                found = val
        if found is not None and found.strip() != "":
            return found.strip()
    return default


def _modal_int(name: str, default: int, lo: int, hi: Optional[int] = None) -> int:
    raw = _modal_deploy_env(name, "")
    if not raw:
        return default
    try:
        n = int(raw)
    except ValueError:
        log.warning("invalid integer for %s=%r; using %d", name, raw, default)
        return default
    if n < lo:
        return lo
    if hi is not None and n > hi:
        return hi
    return n


def _modal_bool(name: str, default: bool = False) -> bool:
    raw = _modal_deploy_env(name, "")
    if not raw:
        return default
    return raw.lower() in ("1", "true", "yes", "on")


if modal is not None:
    _MODAL_APP_NAME = _modal_deploy_env("MODAL_APP_NAME", "terucon-facade")
    app = modal.App(_MODAL_APP_NAME)
    model_volume = modal.Volume.from_name("terucon-models", create_if_missing=True)

    gpu_image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("libgl1", "libglib2.0-0", "git")
        .pip_install("numpy<2.3", "opencv-python-headless>=4.9", "pillow>=10", "scipy", "requests",
                     "starlette>=0.40")
        .pip_install("torch>=2.4", "torchvision", "transformers>=4.57", "diffusers>=0.33", "accelerate", "timm",
                     "huggingface_hub", "sentencepiece", "safetensors", "einops")
        .run_commands("pip install git+https://github.com/microsoft/MoGe.git || "
                      "echo 'MoGe not installed; geometry falls back to the flat-wall estimate'")
        .run_commands("pip install --no-deps git+https://github.com/ByteDance-Seed/Depth-Anything-3.git || "
                      "echo 'Depth Anything 3 not installed; it will be skipped'")
        .env({"HF_HOME": "/models/hf", "TORCH_HOME": "/models/torch"})
    )

    _MODAL_SCALEDOWN_WINDOW = _modal_int("MODAL_SCALEDOWN_WINDOW", 300, 2, 3600)
    _MODAL_MIN_CONTAINERS = _modal_int("MODAL_MIN_CONTAINERS", 0, 0)
    _MODAL_GPU_SNAPSHOT = _modal_bool("MODAL_GPU_SNAPSHOT", False)
    _MODAL_MEMORY_SNAPSHOT = _modal_bool("MODAL_MEMORY_SNAPSHOT", True) or _MODAL_GPU_SNAPSHOT
    _MODAL_CLS_KWARGS = {
        "image": gpu_image,
        "gpu": _modal_deploy_env("GPU_TYPE", "L40S"),
        "env": {
            "MODAL_MEMORY_SNAPSHOT": "1" if _MODAL_MEMORY_SNAPSHOT else "0",
            "MODAL_GPU_SNAPSHOT": "1" if _MODAL_GPU_SNAPSHOT else "0",
        },
        "secrets": [modal.Secret.from_name(GPU_SECRET)],
        "volumes": {"/models": model_volume},
        "scaledown_window": _MODAL_SCALEDOWN_WINDOW,
        "min_containers": _MODAL_MIN_CONTAINERS,
        "enable_memory_snapshot": _MODAL_MEMORY_SNAPSHOT,
        "timeout": 900,
    }
    if _MODAL_GPU_SNAPSHOT:
        _MODAL_CLS_KWARGS["experimental_options"] = {"enable_gpu_snapshot": True}

    @app.cls(**_MODAL_CLS_KWARGS)
    # Two inputs per container: the server's warm-up ping (GET /status) holds an input while the container boots, so
    # without this the photo's /analyze arriving meanwhile would make Modal boot a second, cold container.
    # target_inputs=1 keeps one read per GPU under load: a third request scales out instead of queueing on the lock.
    @modal.concurrent(max_inputs=2, target_inputs=1)
    class Perception:
        @modal.enter(snap=_MODAL_MEMORY_SNAPSHOT)
        def load(self):
            t0 = now()
            self._load_at = t0
            self.engine = PerceptionEngine(load=True)
            try:
                model_volume.commit()
            except Exception:
                pass
            self._load_s = round(now() - t0, 3)
            log.info("perception lifecycle: load snap=%s device=%s took=%.3fs status=%s",
                     _MODAL_MEMORY_SNAPSHOT, self.engine.device, self._load_s, json.dumps(self.engine.status))

        @modal.enter(snap=False)
        def to_gpu(self):
            t0 = now()
            self._boot_id = uuid.uuid4().hex[:8]
            self._calls = 0
            self._gpu_lock = threading.Lock()
            moved = False
            if self.engine is not None and self.engine.device != "cuda":
                self.engine.to_cuda()
                moved = True
            self._to_gpu_s = round(now() - t0, 3)
            log.info("perception lifecycle: to_gpu boot=%s moved=%s took=%.3fs device=%s",
                     self._boot_id, moved, self._to_gpu_s, self.engine.device if self.engine else None)

        @modal.method()
        def analyze(self, image_bytes: bytes, facts: Optional[dict] = None) -> dict:
            t0 = now()
            lock = getattr(self, "_gpu_lock", None)
            if lock is None:
                lock = self._gpu_lock = threading.Lock()
            with lock:
                self._calls = getattr(self, "_calls", 0) + 1
                call_seq = self._calls
                res = analyze_bytes(self.engine, image_bytes, facts)
            read_s = round(now() - t0, 3)
            boot_id = getattr(self, "_boot_id", None)
            log.info("perception lifecycle: analyze boot=%s call=%d read=%.3fs", boot_id or "?", call_seq, read_s)
            res["timings"] = {
                "boot_id": boot_id,
                "call_seq": call_seq,
                "load_s": getattr(self, "_load_s", None),
                "to_gpu_s": getattr(self, "_to_gpu_s", None),
                "read_s": read_s,
                "moved_to_cuda": getattr(self, "_load_at", None) is not None and (now() - getattr(self, "_load_at", t0)) > (getattr(self, "_to_gpu_s", 0) or 0) + read_s + 2.0,
                "snap_enabled": _MODAL_MEMORY_SNAPSHOT,
                "device": self.engine.device if self.engine else None,
            }
            return res

        # requires_proxy_auth: Modal rejects any request without a workspace proxy token (Modal-Key/Modal-Secret)
        # before it reaches this code.
        @modal.asgi_app(requires_proxy_auth=True)
        def web(self):
            return perception_app(self.engine)


# ============================================================================
# Local commands: serve, selftest, apitest
# ============================================================================

class _FakeMedia:
    def __init__(self):
        self.d = {}

    def get(self, k):
        return self.d.get(k)

    def put(self, k, v):
        self.d[k] = v
        return k


class _FakeBFL:
    """Stands in for FLUX in selftest: returns the reference it was given, recoloured inside the building's bounding
    box (or a fixed stretch of it), at the size it was sent, and records each request."""
    enabled = True

    def __init__(self, box=None):
        self.calls, self.box = [], box

    def generate(self, path, prompt, refs, resolution, aspect="auto", timeout=300, tag=""):
        self.calls.append({"path": path, "prompt": prompt, "n_refs": len(refs), "resolution": resolution})
        img = load_rgb(refs[0], 8192).astype(np.int16)
        H, W = img.shape[:2]
        t, l, b, r = self.box or (0, 0, 1000, 1000)
        y0, y1, x0, x1 = H * t // 1000, H * b // 1000, W * l // 1000, W * r // 1000
        img[y0:y1, x0:x1] = img[y0:y1, x0:x1] // 2 + np.array([110, 40, 20])
        return to_jpeg(np.clip(img, 0, 255).astype(np.uint8), 95)


def selftest_render(cat: dict, specs: dict) -> None:
    """The final-render contract, offline: full-resolution canvas from the original upload, prompt without a layout
    draft, the neighbour and the unchosen floors keep the photo's own pixels, the chosen floors are re-rendered."""
    # Canvas: a 495 x 619 upload renders at about 4 MP in its own aspect, never at the upload's size.
    W, H = canvas_size(495, 619, "2k")
    assert 3_600_000 <= W * H <= 4_194_304 and W % 16 == 0 and H % 16 == 0, (W, H)
    assert abs(W / H - 495 / 619) < 0.01, "the canvas must keep the photo's aspect for the before/after slider"
    assert floor_phrase([1, 2, 3, 4]) == "the 1st to 4th floors" and floor_phrase([0]) == "the ground floor"
    assert floor_phrase([0, 2, 3]) == "the ground floor and the 2nd to 3rd floors"
    # Height field re-joined across two wall planes: a 2 m step at a corner disappears.
    V = np.tile(np.linspace(20, 0, 200, dtype=np.float32)[:, None], (1, 200))
    V[:, 120:] -= 2.0
    main = np.zeros((200, 200), bool)
    main[20:190, 10:190] = True
    Vl = level_heights(V, main)
    assert abs(float(np.median(Vl[50:150, 125] - Vl[50:150, 115])) - (V[0, 0] - V[0, 0])) < 0.3, "plane step kept"
    # A photo with a neighbour joined to the main building by a boundary wall.
    floors = 4
    img = synthetic_facade(floors, 14.0, 1200, 900, neighbour=True)
    arrays, summary, zones = read_photo(PerceptionEngine(load=False), img, {"floors": floors})
    A = {k: (v.astype(np.float32) if v.dtype == np.float16 else v) for k, v in arrays.items()}
    A["building"] = A["building"].astype(bool)
    full = A["building"].copy()
    fix_building_geometry(A, summary)
    main = A["building"]
    left = np.zeros_like(main)
    left[:, :int(0.12 * main.shape[1])] = True
    assert (full & left).sum() > 1000, "the synthetic neighbour should be part of the raw building mask"
    assert not (main & left).any(), "the neighbour must not be part of the main building"
    assert summary["floors"] == floors and len(summary["bands"]) == floors
    zones = build_zones(A["labels"], main, A["u"], A["v"], summary["bands"])
    media = _FakeMedia()
    media.put("orig", to_jpeg(img, 95))
    ctx = {"img": img, "A": A, "summary": summary, "zones": zones, "user_mask": None, "orig_key": "orig"}
    bfl = _FakeBFL()
    rt = type("RT", (), {})()
    rt.media, rt.bfl, rt.gemini, rt.catalogue = media, bfl, Gemini.__new__(Gemini), (lambda: cat)
    rt.gemini.key, rt.gemini.vertex, rt.gemini.sa = "", False, None
    spec = specs["modern"]
    brief = {"scope": {"mode": "floors", "floors": [1, 2, 3]}, "remove": ["vehicles"]}
    res = render_on_photo(rt, ctx, spec, brief, "/v1/flux-3-image", "1.5k", max_attempts=1, tag="selftest")
    out, alpha = res["img"], res["alpha"]
    Wc, Hc = canvas_size(img.shape[1], img.shape[0], "1.5k")
    assert not res["preview"] and out.shape[:2] == (Hc, Wc) == alpha.shape, (out.shape, (Hc, Wc), alpha.shape)
    call = bfl.calls[0]
    assert call["resolution"] == "match_input" and call["n_refs"] == 1, call
    p = call["prompt"]
    assert "draft" not in p.lower() and "image 2" not in p.lower() and "ref_image_0" in p and "src_bbox" in p
    assert "the 1st to 3rd floors" in p and "Leave the ground floor exactly as" in p and "parked vehicles" in p, p
    photo_c = fit_canvas(load_rgb(media.get("orig"), 8192), Wc, Hc)  # the canvas is made from the stored upload
    sel = _floors_mask(main, A["v"], summary["bands"], [1, 2, 3])
    lock = cv2_resize_mask(~_morph(sel | ~A["building_all"], "dilate", 6), Wc, Hc)
    diff = np.abs(out.astype(np.int16) - photo_c.astype(np.int16)).max(-1)
    assert lock.any() and diff[lock & (alpha < 0.002)].max() <= 1, "pixels outside the scope must be the photo's"
    inner = cv2_resize_mask(_morph(~sel, "dilate", 8), Wc, Hc)
    assert diff[~inner & (alpha > 0.99)].mean() > 20, "the chosen floors must be re-rendered"
    ground = cv2_resize_mask(_floors_mask(main, A["v"], summary["bands"], [0]), Wc, Hc)
    nb = cv2_resize_mask(full & left, Wc, Hc)
    assert alpha[ground].mean() < 0.15 and alpha[nb].max() < 0.05, "ground floor or neighbour re-rendered"
    # Whole front: everything but the neighbour comes from the render.
    bfl.calls.clear()
    res2 = render_on_photo(rt, ctx, spec, {"scope": {"mode": "all"}}, "/v1/flux-3-image", "1k", max_attempts=1)
    a2 = res2["alpha"]
    mb = cv2_resize_mask(main, a2.shape[1], a2.shape[0])
    nb2 = cv2_resize_mask(full & left, a2.shape[1], a2.shape[0])
    assert a2[mb].mean() > 0.97 and a2[nb2].mean() < 0.1 and "whole visible facade" in bfl.calls[0]["prompt"]
    with open("selftest_render.jpg", "wb") as fh:
        fh.write(to_jpeg(np.concatenate([photo_c, out], axis=1), 85))
    print(f"render contract: {Wc}x{Hc} canvas, floors 1-3 only, neighbour and ground floor kept "
          f"(preview written to selftest_render.jpg)")


def selftest() -> int:
    """Offline pipeline check on a synthetic facade: perception fallbacks, measurement, brain, compositor, locks,
    checks, estimate. No GPU, keys or network."""
    t0 = now()
    img = synthetic_facade(4, 14.0)
    eng = PerceptionEngine(load=False)
    arrays, summary, zones = read_photo(eng, img, None)
    print(f"read_photo: floors={summary['floors']} width={summary['width_m']}m height={summary['height_m']}m "
          f"windows={summary['windows']} doors={summary['doors']} used={summary['used']}")
    assert summary["windows"] >= 6, "window detection failed"
    cat = default_catalogue()
    brief = {"purpose": {"type": "commercial", "subtype": "Business centre"}, "budget": {"tier": 1},
             "systems": [{"key": "acp", "sub": None}, {"key": "glass", "sub": "semi"}],
             "glass": {"share": "balanced", "appearance": "tinted", "tint": "grey"}, "existing_windows": "keep",
             "specs": {"acp": {"finish": "solid", "groove": "10"}}, "swatches": {"acp": "TIPL-SB826"},
             "colours": {"primary": {"hex": "#D7D1C7", "code": "TIPL-SB826"}, "secondary": {"hex": "#3E3C3D", "code": "TIPL-SB2006"}},
             "pattern": "vertical", "highlight": {"entrance": True}, "avoid": ["mirror", "busy"], "scope": {"mode": "all"},
             "remove": ["vehicles"], "looks": ["panels", "glass"]}
    ctx = design_context(brief, cat, {})
    specs = plan_finals(brief, cat, ctx)
    for v, s in specs.items():
        print(f"  {v:13s} {s['summary']}")
        assert s["slots"]["base"] == "TIPL-SB826" or s["base_system"] != "acp"
    fmoves = [s.get("move") for s in specs.values()]
    assert all(fmoves) and len(set(fmoves)) == 4, f"finals must use four different design moves: {fmoves}"
    assert all(DESIGN_MOVES[m].get("needs") is None or set(DESIGN_MOVES[m]["needs"]) & {"acp"} for m in fmoves), \
        f"a final uses a move the chosen systems cannot build: {fmoves}"
    reel = plan_reel(brief, cat, ctx, list(specs.values()), fmoves, seed="selftest:1")
    print("reel:", [i["label"] for i in reel])
    rmoves = [i["move"] for i in reel]
    assert len(set(rmoves)) == 4, f"reel ideas must use four different design moves: {rmoves}"
    more = plan_reel(brief, cat, ctx, [i["spec"] for i in reel] + list(specs.values()), rmoves + fmoves,
                     seed="selftest:2")
    print("more ideas:", [i["label"] for i in more])
    assert len(set(i["move"] for i in more) & set(rmoves)) <= 1, "a 'more ideas' round repeats the moves just shown"
    byid = {p["id"]: p for p in catalogue_products(cat)}
    assert len(reel) == 4 and [i["style"] for i in reel] == VARIANTS, "reel must hold one idea per style"
    assert len({i["spec"]["slots"]["base"] for i in reel}) >= 3, "reel not diverse"
    assert len({visual_family(byid[i["spec"]["slots"]["base"]]) for i in reel}) >= 3, "reel ideas look alike"
    for i in reel:
        assert i["spec"]["slots"] != specs[i["style"]]["slots"], f"reel {i['style']} repeats its final design"
        assert i["swatches"] and all(re.match(r"^#[0-9A-Fa-f]{6}$", w["hex"]) for w in i["swatches"])
    wish = dict(brief, notes='Make the entrance "grand"\nwith warm lights')
    rp = compile_reel_photo_prompt(reel[0]["spec"], cat, wish)
    assert "scaffolding" in rp and "Keep from image 1" in rp
    assert "Design idea, " in rp and "Make the entrance 'grand' with warm lights" in rp and "too much mirror glass" in rp
    fp = compile_final_prompt(specs["modern"], cat, {"mode": "all"}, brief=wish)
    assert move_text(specs["modern"], cat) in fp and "Make the entrance 'grand'" in fp
    assert plan_hash_for(specs["modern"], wish, {}) != plan_hash_for(specs["modern"], brief, {}), "notes must re-render"
    lines = [ln for ln in (compile_reel_photo_prompt(i["spec"], cat) for i in reel)]
    assert len({ln.split("Design idea, ")[1].split(":")[0] for ln in lines}) == 4, "reel prompts share a design idea"
    assert visual_family(byid["TIPL-SB912"]) == visual_family(byid["WD-WALNUT"]) == "wood"
    assert is_hard_reason("lettering") and is_hard_reason("geometry_drift") and not is_hard_reason("colour_base_cladding")
    small = upscale_to(np.zeros((370, 500, 3), np.uint8), REEL_MIN_SIDE)
    assert max(small.shape[:2]) == REEL_MIN_SIDE and small.shape[1] > small.shape[0]
    A = {k: (v.astype(np.float32) if v.dtype == np.float16 else v) for k, v in arrays.items()}
    A["building"] = A["building"].astype(bool)
    fix_building_geometry(A, summary)
    zones = build_zones(A["labels"], A["building"], A["u"], A["v"], summary["bands"])
    region = edit_region(brief, A["labels"], A["building"], zones, A["v"], summary["bands"], None, 0.01)
    per = {}
    for v, s in specs.items():
        comp = compose(img, A, zones, region, s, cat, summary)
        win = A["labels"] == WINDOW
        assert np.array_equal(comp["draft"][win & ~comp["alpha"]], img[win & ~comp["alpha"]]), "windows changed"
        noisy = np.clip(comp["draft"].astype(np.int16) + np.random.default_rng(0).integers(-6, 7, img.shape), 0, 255).astype(np.uint8)
        gen, ncc = ecc_align(noisy, img, ~comp["alpha"])
        ok, reasons, metrics = run_checks(gen, img, comp, ncc, None)
        print(f"  {v:13s} elements={[e['id'] for e in comp['elements']]} ncc={ncc:.2f} checks={'ok' if ok else reasons}")
        assert ok, f"checks failed for {v}: {reasons}"
        per[v] = variant_cost(s, comp["elements"], cat, summary["height_m"])
        if v == "modern":
            with open("selftest_modern_draft.jpg", "wb") as fh:
                fh.write(to_jpeg(np.concatenate([img, comp["draft"]], axis=1), 85))
    acc = edit_region(dict(brief, makeover="accent"), A["labels"], A["building"], zones, A["v"], summary["bands"], None, 0.01)
    wall = (A["labels"] == WALL) & A["building"]
    assert (acc["edit"] & wall).sum() >= 0.15 * wall.sum(), "an accent upgrade must cover a visible share of the facade"
    est = combine_estimate(per, float(A["area"][region["edit"]].sum()), summary)
    print(f"estimate: Rs {est['low_inr']:,} - {est['high_inr']:,} for {est['area_m2']} m2 ({est['confidence']})")
    assert 0 < est["low_inr"] < est["high_inr"]
    selftest_render(cat, specs)
    print(f"selftest passed in {now() - t0:.1f}s (draft preview written to selftest_modern_draft.jpg)")
    return 0


def apitest(port: int = 8765) -> int:
    """Start the server in-process and walk the whole API contract with requests (drafts, no keys)."""
    import requests
    import uvicorn
    os.environ.setdefault("SIGNING_KEY", "apitest-key")
    os.environ.setdefault("ADMIN_TOKEN", "admin-test")
    if os.environ.get("TERUCON_APITEST_KEEP_KEYS") != "1":
        for k in ("BFL_API_KEY", "GEMINI_API_KEY", "MONGO_URI", "GOOGLE_APPLICATION_CREDENTIALS") + SA_ENV_KEYS:
            os.environ[k] = ""
    server = uvicorn.Server(uvicorn.Config(build_app(), host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    base = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            requests.get(base + "/health", timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    seen, lock = [], threading.Lock()

    def check(r, code):
        assert r.status_code == code, f"{r.request.method} {r.url} -> {r.status_code} {r.text[:300]}"
        return r

    r = check(requests.post(base + "/sessions", json={"door": "D2"}), 201).json()
    sid, tok = r["session_id"], r["token"]
    H = {"Authorization": "Bearer " + tok}
    check(requests.get(base + f"/sessions/{sid}", headers={"Authorization": "Bearer nope"}), 401)

    def listen():
        with requests.get(base + f"/sessions/{sid}/events", params={"token": tok}, stream=True, timeout=120) as resp:
            name, eid = None, None
            for line in resp.iter_lines(decode_unicode=True):
                if line.startswith("event: "):
                    name = line[7:]
                elif line.startswith("id: "):
                    eid = int(line[4:])
                elif line.startswith("data: "):
                    with lock:
                        seen.append((eid, name, json.loads(line[6:])))
    threading.Thread(target=listen, daemon=True).start()

    def wait_for(pred, timeout=90):
        t = now()
        while now() - t < timeout:
            with lock:
                hits = [e for e in seen if pred(e)]
            if hits:
                return hits
            time.sleep(0.2)
        raise AssertionError("timed out waiting for event; seen: " + ", ".join(e[1] for e in seen))

    cat = check(requests.get(base + "/catalogue"), 200)
    assert cat.json()["systems"] and cat.headers.get("ETag")
    check(requests.get(base + "/catalogue", headers={"If-None-Match": cat.headers["ETag"]}), 304)
    brief = {"schema": "brief.v1", "client_rev": 1, "door": "D2", "stage": "start", "start_finals": False,
             "purpose": {"type": "commercial", "subtype": "Business centre"}, "budget": {"tier": 1, "magnitude": 45, "unsure": False}}
    r = check(requests.patch(base + f"/sessions/{sid}/brief", json=brief, headers=H), 200).json()
    assert r["brief_version"] == 1
    photo = to_jpeg(synthetic_facade(4, 14.0), 90)
    r = check(requests.post(base + f"/sessions/{sid}/photo", files={"file": ("photo.jpg", photo, "image/jpeg")}, headers=H), 202).json()
    pid = r["photo_id"]
    pr = wait_for(lambda e: e[1] in ("photo_read", "photo_rejected"))[0]
    assert pr[1] == "photo_read", pr
    out = check(requests.get(pr[2]["outline_url"]), 200)
    assert out.headers["content-type"] == "image/png"
    # The first four ideas are planned at upload, from the answers so far, and render without waiting for later steps.
    planned = wait_for(lambda e: e[1] == "reel_planned")[0][2]
    assert len(planned["items"]) == 4 and all(i.get("swatches") and i.get("style") for i in planned["items"]), planned
    assert len({i.get("move") for i in planned["items"]}) == 4, "the four ideas must use four design moves"
    wait_for(lambda e: e[1] == "reel_ready" and len([x for x in seen if x[1] == "reel_ready"]) >= 4)
    mask = np.zeros((600, 800), np.uint8)
    mask[100:500, 100:700] = 255
    r = check(requests.post(base + f"/sessions/{sid}/mask", files={"file": ("mask.png", to_png(mask), "image/png")}, headers=H), 200).json()
    ref = to_jpeg(synthetic_facade(3, 10.0), 90)
    check(requests.post(base + f"/sessions/{sid}/reference", files={"file": ("ref.jpg", ref, "image/jpeg")}, headers=H), 202)
    wait_for(lambda e: e[1] == "reference_read")
    brief.update({"client_rev": 2, "stage": "dislikes", "start_finals": True, "photo_id": pid,
                  "floors": {"value": 4, "confirmed": True}, "scope": {"mode": "all", "floors": [], "zones": [], "mask_id": None},
                  "systems": [{"key": "acp", "sub": None}, {"key": "glass", "sub": "semi"}],
                  "glass": {"share": "balanced", "appearance": "tinted", "tint": "grey"}, "existing_windows": "keep",
                  "swatches": {"acp": "TIPL-SB826"}, "avoid": ["mirror"]})
    r = check(requests.patch(base + f"/sessions/{sid}/brief", json=brief, headers=H), 200).json()
    assert sorted(r["rerender"]) == sorted(VARIANTS), r
    with lock:
        assert len([e for e in seen if e[1] == "reel_planned"]) == 1, "entering the last step must not re-plan the reel"
    reel_url = next(e[2]["url"] for e in seen if e[1] == "reel_ready")
    check(requests.get(reel_url), 200)
    check(requests.get(reel_url.replace("sig=", "sig=x")), 403)
    rid0 = planned["items"][0]["reel_id"]
    check(requests.post(base + f"/sessions/{sid}/reactions", json={"reel_id": rid0, "reaction": "like"}, headers=H), 204)
    stale = dict(brief, client_rev=1)
    r = check(requests.patch(base + f"/sessions/{sid}/brief", json=stale, headers=H), 200).json()
    assert r.get("stale") and r["rerender"] == []
    wait_for(lambda e: e[1] == "final_ready" and len({x[2]["variant"] for x in seen if x[1] == "final_ready"}) >= 4, 180)
    est = wait_for(lambda e: e[1] == "estimate_ready")[-1][2]
    assert est["low_inr"] > 0 and est["lines"], est
    statuses = {(e[2]["variant"], e[2]["status"]) for e in seen if e[1] == "final_status"}
    assert ("modern", "queued") in statuses and statuses & {("modern", "preview"), ("modern", "ready")}, statuses
    print("final statuses:", sorted(statuses))
    # Later answers never re-plan the reel behind the user's back (avoid, notes, colours)...
    brief.update({"client_rev": 3, "stage": "dislikes", "avoid": ["mirror", "busy"], "notes": "warm wood at the entrance"})
    r = check(requests.patch(base + f"/sessions/{sid}/brief", json=brief, headers=H), 200).json()
    assert r["rerender"], "a new wish (notes) must re-render the finals"
    brief.update({"client_rev": 4, "stage": "review", "colours": {"primary": {"hex": "#3E3C3D", "code": None}}})
    r = check(requests.patch(base + f"/sessions/{sid}/brief", json=brief, headers=H), 200).json()
    print("rerender after colour change:", r["rerender"])
    snap = check(requests.get(base + f"/sessions/{sid}", headers=H), 200).json()
    assert [i["reel_id"] for i in snap["reel"]["items"]] == [i["reel_id"] for i in planned["items"]], "reel re-planned"
    # ...and "More ideas" adds four new ones on design moves not shown yet.
    with lock:
        mark = max(e[0] for e in seen)
    more = check(requests.post(base + f"/sessions/{sid}/reel/more", headers=H), 202).json()
    assert len(more["items"]) == 4, more
    first_moves = {i["move"] for i in planned["items"]}
    assert len({i["move"] for i in more["items"]} & first_moves) <= 1, "more ideas repeat the moves already shown"
    full = wait_for(lambda e: e[1] == "reel_planned" and e[0] > mark)[0][2]
    assert [i["reel_id"] for i in full["items"]][:4] == [i["reel_id"] for i in planned["items"]] and len(full["items"]) == 8
    new_ids = {i["reel_id"] for i in more["items"]}
    wait_for(lambda e: e[1] == "reel_ready" and len({x[2]["reel_id"] for x in seen if x[1] == "reel_ready"} & new_ids) == 4)
    print("more ideas:", [i["label"] for i in more["items"]])
    snap = check(requests.get(base + f"/sessions/{sid}", headers=H), 200).json()
    assert len(snap["reel"]["items"]) == 8
    rid0 = snap["reel"]["items"][0]["reel_id"]
    with lock:
        mark = max(e[0] for e in seen)
    ad = check(requests.post(base + f"/sessions/{sid}/adopt", json={"reel_id": rid0}, headers=H), 202).json()
    print("adopt:", ad)
    if ad["rerender"]:
        wait_for(lambda e: e[1] == "final_ready" and e[0] > mark and e[2]["variant"] in ad["rerender"], 180)
    t = now()
    while now() - t < 60:
        snap = check(requests.get(base + f"/sessions/{sid}", headers=H), 200).json()
        if snap["finals"]["modern"]["status"] in ("ready", "preview"):
            break
        time.sleep(0.5)
    check(requests.post(base + f"/sessions/{sid}/hd", json={"variant": "modern"}, headers=H), 202)
    hdv = wait_for(lambda e: e[1] == "hd_ready")[0][2]
    hdimg = check(requests.get(hdv["url"]), 200)
    assert len(hdimg.content) > 10000
    q = check(requests.post(base + f"/sessions/{sid}/quote", headers=H, json={
        "variant": "modern", "contact": {"name": "Test", "phone": "+91 90000 00000"}, "city": "Bengaluru",
        "boq": True, "brands": ["TIPL"], "metal_base": "aluminium"}), 200).json()
    assert q["quote_id"]
    check(requests.post(base + f"/sessions/{sid}/quote", headers=H, json={"variant": "modern", "contact": {}}), 400)
    qs = check(requests.get(base + "/admin/quotes", headers={"Authorization": "Bearer admin-test"}), 200).json()
    assert qs and qs[0]["_id"] == q["quote_id"]
    check(requests.get(base + "/admin/quotes"), 401)
    adm = check(requests.get(base + "/admin/catalogue", headers={"Authorization": "Bearer admin-test"}), 200).json()
    check(requests.put(base + "/admin/catalogue", json=adm, headers={"Authorization": "Bearer admin-test"}), 200)
    sw = to_jpeg(np.full((64, 64, 3), 200, np.uint8))
    check(requests.post(base + "/admin/swatch/TIPL-SB826", files={"file": ("s.jpg", sw, "image/jpeg")},
                        headers={"Authorization": "Bearer admin-test"}), 200)
    snap = check(requests.get(base + f"/sessions/{sid}", headers=H), 200).json()
    assert snap["photo"]["outline_url"].startswith("http") and len(snap["reel"]["items"]) == 8
    assert all(snap["finals"][v]["status"] in ("ready", "preview", "queued", "rendering", "checking") for v in VARIANTS)
    # A replaced photo keeps only the first round of ideas and redraws them on the new photo.
    first_ids = [i["reel_id"] for i in planned["items"]]
    with lock:
        mark = max(e[0] for e in seen)
    photo2 = to_jpeg(synthetic_facade(5, 16.0, seed=3), 90)
    pid2 = check(requests.post(base + f"/sessions/{sid}/photo", files={"file": ("p2.jpg", photo2, "image/jpeg")},
                               headers=H), 202).json()["photo_id"]
    trimmed = wait_for(lambda e: e[1] == "reel_planned" and e[0] > mark)[0][2]
    assert [i["reel_id"] for i in trimmed["items"]] == first_ids, "a new photo must keep only the first round"
    wait_for(lambda e: e[1] == "reel_ready" and e[0] > mark and e[2].get("photo_id") == pid2 and
             len({x[2]["reel_id"] for x in seen if x[1] == "reel_ready" and x[0] > mark}) >= 4, 120)
    snap = check(requests.get(base + f"/sessions/{sid}", headers=H), 200).json()
    with lock:
        names = sorted({e[1] for e in seen})
        ids = [e[0] for e in seen]
    assert ids == sorted(ids) and len(ids) == len(set(ids)), "event ids not monotonic"
    print("events seen:", names)
    pr_data = next(e[2] for e in seen if e[1] == "photo_read")
    print(f"photo_read: floors={pr_data['floors']} width={pr_data['width_m']} m issues={[i['code'] for i in pr_data['issues']]}")
    for v in VARIANTS:
        u = snap["finals"][v].get("url")
        if u:
            with open(f"apitest_{v}.jpg", "wb") as fh:
                fh.write(requests.get(u).content)
    print(f"apitest passed: {len(ids)} events, estimate Rs {est['low_inr']:,} - {est['high_inr']:,} "
          f"({est['area_m2']} m2, {est['confidence']}); final images saved as apitest_<variant>.jpg")
    server.should_exit = True
    return 0


def load_env_file(path: str) -> int:
    """KEY=value lines into os.environ without overriding what the shell already set. Values are never logged."""
    n = 0
    for k, v in _parse_env_file(path):
        if k not in os.environ:
            os.environ[k] = v
            n += 1
    return n


def main(argv: list) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="Terucon Facade Studio backend")
    sub = ap.add_subparsers(dest="cmd")
    s = sub.add_parser("serve", help="run the API on this server (in-memory store unless MONGO_URI is set)")
    s.add_argument("--host", default="127.0.0.1", help="0.0.0.0 to accept outside connections (put HTTPS in front)")
    s.add_argument("--port", type=int, default=8000)
    s.add_argument("--env-file", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"),
                   help="settings file to load first (default: .env next to this file); the shell's values win")
    sub.add_parser("selftest", help="offline pipeline check on a synthetic facade")
    a = sub.add_parser("apitest", help="start the server and exercise every endpoint and the event stream")
    a.add_argument("--port", type=int, default=8765)
    args = ap.parse_args(argv)
    if args.cmd == "serve":
        import uvicorn
        n = load_env_file(args.env_file)
        log.info("loaded %d settings from %s", n, args.env_file if n else "the environment only")
        bad = [k for k in ("SIGNING_KEY", "ADMIN_TOKEN", "MONGO_URI", "CORS_ORIGINS")
               if re.search(r"replace-with|example\.mongodb\.net|your-frontend-domain", env(k))]
        if bad:
            print("These settings still hold the example placeholder: " + ", ".join(bad) + ". Fill them in or delete them.")
            return 1
        uvicorn.run(build_app(), host=args.host, port=args.port)
        return 0
    if args.cmd == "selftest":
        return selftest()
    if args.cmd == "apitest":
        return apitest(args.port)
    ap.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
