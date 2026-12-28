#!/usr/bin/env python3
"""PanoMask - sky / people / vehicle masks for 360 (equirectangular) panoramas,
written for Agisoft Metashape: white = used, black = ignored.

No arguments: opens a window.      Command line: python pano_mask.py --help
"""
import argparse, math, os, sys, threading, time
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

EXTS = {".jpg", ".jpeg", ".png", ".tif", ".tiff"}
GROUPS = {
    "sky": {"sky"},
    "people": {"person", "rider"},
    "vehicles": {"car", "truck", "bus", "train", "motorcycle", "bicycle"},
}
MODELS = {
    "large": "facebook/mask2former-swin-large-cityscapes-semantic",
    "small": "facebook/mask2former-swin-small-cityscapes-semantic",
    "tiny": "facebook/mask2former-swin-tiny-cityscapes-semantic",
}
# (field of view, working panorama width, [(pitch, number of views around)])
QUALITY = {
    "normal": (90, 4096, [(0, 8), (45, 6), (-45, 6)]),
    "high": (65, 6144, [(0, 10), (40, 8), (-40, 8), (75, 4), (-75, 4)]),
}
TILE = 1024


# ---------- file helpers (safe for non-English Windows paths) ----------
def read_image(path):
    img = cv2.imdecode(np.fromfile(str(path), np.uint8),
                       cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    if img is None:
        raise ValueError("cannot read this image")
    return img


def write_image(path, img, params=()):
    ok, buf = cv2.imencode(path.suffix, img, list(params))
    if not ok:
        raise ValueError(f"cannot encode {path.name}")
    tmp = path.with_name(path.name + ".part")   # no half-written masks if stopped
    buf.tofile(str(tmp))
    os.replace(tmp, path)


# ---------- panorama <-> flat views ----------
class Projector:
    """Neural networks misread stretched 360 images, so the panorama is cut into
    overlapping flat views, and the results are blended back."""

    def __init__(self, quality):
        fov, self.w, self.rings = QUALITY[quality]
        self.h = self.w // 2
        self.f = TILE / 2 / math.tan(math.radians(fov / 2))
        self.cache = {p: self._maps(p) for p, _ in self.rings}

    def _maps(self, pitch):
        t = math.radians(pitch)
        c, s = math.cos(t), math.sin(t)
        # flat view pixel -> panorama pixel
        a = (np.arange(TILE, dtype=np.float32) + .5 - TILE / 2) / self.f
        x, down = np.meshgrid(a, a)
        y, z = -down * c + s, c + down * s
        lon = np.arctan2(x, z)
        lat = np.arctan2(y, np.hypot(x, z))
        px = (lon / (2 * math.pi) + .5) * self.w - .5
        py = (.5 - lat / math.pi) * self.h - .5
        # panorama pixel -> flat view pixel
        lon = ((np.arange(self.w, dtype=np.float32) + .5) / self.w - .5) * 2 * math.pi
        lat = (.5 - (np.arange(self.h, dtype=np.float32) + .5) / self.h) * math.pi
        cl, sl = np.cos(lat)[:, None], np.sin(lat)[:, None]
        X, Z0 = cl * np.sin(lon), cl * np.cos(lon)
        Y, Z = sl * c - Z0 * s, sl * s + Z0 * c
        Zs = np.where(Z > 1e-3, Z, 1)
        u, v = X / Zs, -Y / Zs
        lim = TILE / 2 / self.f
        inside = (Z > 1e-3) & (abs(u) < lim) & (abs(v) < lim)
        # centre of a view counts more than its edge
        wt = np.where(inside, (1 - abs(u) / lim) * (1 - abs(v) / lim) + 1e-3, 0)
        rows = np.flatnonzero(inside.any(1))
        r = slice(rows[0], rows[-1] + 1)
        return (px, py, r, (u[r] * self.f + TILE / 2 - .5).astype(np.float32),
                (v[r] * self.f + TILE / 2 - .5).astype(np.float32),
                wt[r].astype(np.float32))

    def segment(self, pano, predict, n_groups, stop=lambda: False):
        small = cv2.resize(pano, (self.w, self.h), interpolation=cv2.INTER_AREA)
        acc = [np.zeros((self.h, self.w), np.float32) for _ in range(n_groups)]
        total = np.zeros((self.h, self.w), np.float32)
        for pitch, count in self.rings:
            px, py, r, u, v, wt = self.cache[pitch]
            for i in range(count):
                if stop():
                    raise InterruptedError
                shift = round(i * self.w / count)
                view = cv2.remap(small, (px + shift).astype(np.float32),
                                 py.astype(np.float32), cv2.INTER_LINEAR,
                                 borderMode=cv2.BORDER_WRAP)
                probs = predict(view)
                total[r] += np.roll(wt, shift, 1)
                for k in range(n_groups):
                    back = cv2.remap(probs[k], u, v, cv2.INTER_LINEAR,
                                     borderMode=cv2.BORDER_REPLICATE) * wt
                    acc[k][r] += np.roll(back, shift, 1)
        return [a / np.maximum(total, 1e-6) for a in acc]


# ---------- AI model ----------
def local_model(name):
    """Folder of a model that install.py has fully downloaded, or None."""
    d = Path(__file__).resolve().parent / "models" / name
    ok = (d / "config.json").exists() and any(
        (d / f).exists() for f in ("model.safetensors", "pytorch_model.bin"))
    return str(d) if ok else None


class Segmenter:
    def __init__(self, model, groups, log=print, net=None):
        import torch
        self.torch = torch
        self.dev = ("cuda" if torch.cuda.is_available() else
                    "mps" if torch.backends.mps.is_available() else "cpu")
        if model == "auto":
            want = ["large", "tiny"] if self.dev == "cuda" else ["tiny", "large"]
            model = next((m for m in want if local_model(m)), want[0])
        if net is None:
            from transformers import Mask2FormerForUniversalSegmentation as M
            log(f"Loading AI model '{model}' on {self.dev.upper()}"
                + ("..." if local_model(model) else " (downloading it first)..."))
            net = M.from_pretrained(local_model(model) or MODELS.get(model, model))
        self.net = net.to(self.dev).eval()
        labels = {int(i): n.lower().strip() for i, n in net.config.id2label.items()}
        self.ids = [[i for i, n in labels.items() if n in GROUPS[g]] for g in groups]
        if not all(self.ids):
            raise ValueError(f"model {model} lacks a needed class")
        self.mean = torch.tensor([.485, .456, .406], device=self.dev).view(1, 3, 1, 1)
        self.std = torch.tensor([.229, .224, .225], device=self.dev).view(1, 3, 1, 1)

    def __call__(self, bgr):
        t = self.torch
        with t.inference_mode():
            x = t.from_numpy(bgr[:, :, ::-1].copy()).to(self.dev)
            x = (x.permute(2, 0, 1)[None].float() / 255 - self.mean) / self.std
            out = self.net(pixel_values=x)
            cls = out.class_queries_logits.softmax(-1)[0, :, :-1]
            seg = t.einsum("qc,qhw->chw", cls, out.masks_queries_logits[0].sigmoid())
            seg = seg / seg.sum(0, keepdim=True).clamp_min(1e-6)
            res = t.stack([seg[i].sum(0) for i in self.ids])[None]
            res = t.nn.functional.interpolate(res, size=bgr.shape[:2], mode="bilinear",
                                              align_corners=False)[0]
            return res.float().cpu().numpy()


# ---------- mask clean-up ----------
def grow(mask, px):
    """Enlarge a mask by px pixels, continuing across the left/right seam."""
    if px <= 0:
        return mask
    p = px + 1
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * px + 1, 2 * px + 1))
    return cv2.dilate(np.concatenate([mask[:, -p:], mask, mask[:, :p]], 1), k)[:, p:-p]


def sky_fringe(img, sky, reach, tol):
    """Pixels near the sky that have the colour of the nearby sky: gaps between
    leaves, wires, roof edges. These are what turns into blue points."""
    if reach <= 0 or tol <= 0 or not sky.any():
        return np.zeros_like(sky)
    H, W = sky.shape
    s = max(1, W // 2048)
    size = (W // s, H // s)
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    m = cv2.resize(sky, size, interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    core = (m > .99).astype(np.float32)
    sl = cv2.resize(lab, size, interpolation=cv2.INTER_AREA).astype(np.float32)
    pad = max(4, 2 * reach // s)
    k = (2 * pad + 1,) * 2

    def blur(a):
        a = np.concatenate([a[:, -pad:], a, a[:, :pad]], 1)
        return cv2.blur(a, k, borderType=cv2.BORDER_REPLICATE)[:, pad:-pad]

    n = blur(core)
    local = blur(sl * core[..., None]) / np.maximum(n, 1e-6)[..., None]
    local = cv2.resize(local, (W, H)).clip(0, 255).astype(np.uint8)
    known = cv2.resize((n > 1e-3).astype(np.uint8), (W, H),
                       interpolation=cv2.INTER_NEAREST)
    d = cv2.absdiff(lab, local)
    # brightness varies more than hue across the sky, so it is judged less strictly
    like = cv2.inRange(d, (0, 0, 0), (2 * tol, tol, tol))
    return like & grow(sky, reach) & (known * 255)


def build_mask(img, probs, groups, o):
    """255 = ignore. probs are at working size, one per group."""
    H, W = img.shape[:2]
    parts = {}
    for g, p in zip(groups, probs):
        m = (cv2.resize(p, (W, H), interpolation=cv2.INTER_LINEAR)
             > (o.sky_threshold if g == "sky" else o.object_threshold))
        m = m.astype(np.uint8) * 255
        if g == "sky":
            m |= sky_fringe(img, m, o.fringe_reach, o.fringe_tolerance)
            m = grow(m, o.sky_grow)
        else:
            m = grow(m, o.object_grow)
        parts[g] = m
    if o.nadir > 0:
        m = np.zeros((H, W), np.uint8)
        m[H - round(H * min(o.nadir, 90) / 180):] = 255
        parts["nadir"] = m
    out = np.zeros((H, W), np.uint8)
    for m in parts.values():
        out |= m
    return out, parts


def preview(img, parts):
    w = min(2048, img.shape[1])
    size = (w, round(w * img.shape[0] / img.shape[1]))
    base = cv2.resize(img, size, interpolation=cv2.INTER_AREA)
    for g, col in (("sky", (255, 60, 200)), ("people", (0, 0, 255)),
                   ("vehicles", (0, 200, 255)), ("nadir", (80, 220, 80))):
        if g in parts:
            m = cv2.resize(parts[g], size, interpolation=cv2.INTER_NEAREST) > 0
            base[m] = (base[m] * .45 + np.array(col) * .55).astype(np.uint8)
    return base


# ---------- batch ----------
def run(o, log=print, progress=lambda i, n: None, stop=lambda: False, predict=None):
    src, dst = Path(o.input), Path(o.output)
    if not src.is_dir():
        raise ValueError(f"Folder not found: {src}")
    if src.resolve() == dst.resolve():
        raise ValueError("Choose a masks folder different from the images folder.")
    groups = [g for g in GROUPS if getattr(o, g)]
    if not groups and o.nadir <= 0:
        raise ValueError("Select at least one thing to mask.")
    files = sorted(p for p in src.iterdir() if p.suffix.lower() in EXTS)
    if not files:
        raise ValueError("No JPG, PNG or TIFF images in that folder.")
    twins = [s for s, n in Counter(p.stem.lower() for p in files).items() if n > 1]
    if twins:
        raise ValueError("Several images share one name and would share one mask: "
                         + ", ".join(twins[:5]))
    dst.mkdir(parents=True, exist_ok=True)
    (dst / "previews").mkdir(exist_ok=True)
    proj, done, failed = None, 0, []
    for i, f in enumerate(files):
        if stop():
            log("Stopped.")
            break
        progress(i, len(files))
        out = dst / f"{f.stem}_mask.png"
        if out.exists() and not o.overwrite:
            log(f"[{i+1}/{len(files)}] {f.name}: mask exists, skipped")
            continue
        try:
            t = time.time()
            img = read_image(f)
            H, W = img.shape[:2]
            if abs(W / H - 2) > .02:
                raise ValueError(f"{W}x{H} is not a full 2:1 panorama")
        except Exception as e:
            failed.append(f.name)
            log(f"[{i+1}/{len(files)}] {f.name}: SKIPPED, {e}")
            continue
        if groups and proj is None:          # errors here stop the whole batch
            predict = predict or Segmenter(o.model, groups, log)
            proj = Projector(o.quality)
        try:
            probs = proj.segment(img, predict, len(groups), stop) if groups else []
            mask, parts = build_mask(img, probs, groups, o)
            write_image(dst / "previews" / f"{f.stem}.jpg", preview(img, parts))
            write_image(out, 255 - mask, (cv2.IMWRITE_PNG_COMPRESSION, 3))
        except InterruptedError:
            log("Stopped.")
            break
        except Exception as e:
            failed.append(f.name)
            log(f"[{i+1}/{len(files)}] {f.name}: FAILED, {e}")
            continue
        done += 1
        log(f"[{i+1}/{len(files)}] {f.name}: {mask.mean()/2.55:.0f}% masked, "
            f"{time.time()-t:.1f} s")
    else:
        progress(len(files), len(files))
    log(f"Finished: {done} masks written, {len(failed)} failed.")
    if failed:
        log("Failed: " + ", ".join(failed))
    log(f"Metashape filename template:  {{filename}}_mask.png\nFolder: {dst}")
    return failed


def parser():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("input", help="folder with 2:1 panoramas")
    p.add_argument("output", help="folder for the masks")
    for g in GROUPS:
        p.add_argument(f"--no-{g}", dest=g, action="store_false")
    p.add_argument("--model", default="auto", help="auto, large, small or tiny")
    p.add_argument("--quality", choices=QUALITY, default="normal")
    p.add_argument("--sky-grow", type=int, default=6, help="pixels (default 6)")
    p.add_argument("--object-grow", type=int, default=12, help="pixels (default 12)")
    p.add_argument("--fringe-reach", type=int, default=40,
                   help="how far from the sky to look for sky-coloured pixels; 0 = off")
    p.add_argument("--fringe-tolerance", type=int, default=14,
                   help="higher removes more bluish pixels")
    p.add_argument("--nadir", type=float, default=0,
                   help="mask this many degrees around the bottom (tripod, car roof)")
    p.add_argument("--sky-threshold", type=float, default=.5)
    p.add_argument("--object-threshold", type=float, default=.4)
    p.add_argument("--overwrite", action="store_true")
    return p


# ---------- window ----------
def gui():
    import queue
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk
    root = tk.Tk()
    root.title("PanoMask - masks for Agisoft Metashape")
    root.columnconfigure(1, weight=1)
    d = parser().parse_args(["", ""])
    q, stop = queue.Queue(), threading.Event()
    v = {k: tk.StringVar(value=str(getattr(d, k))) for k in
         ("input", "output", "model", "quality", "sky_grow", "object_grow",
          "fringe_reach", "fringe_tolerance", "nadir")}
    b = {k: tk.BooleanVar(value=getattr(d, k)) for k in (*GROUPS, "overwrite")}
    row = 0

    def browse(k):
        p = filedialog.askdirectory()
        if p:
            v[k].set(p)
            if k == "input" and not v["output"].get():
                v["output"].set(p.rstrip("/") + "_masks")

    for k, text in (("input", "Panorama folder"), ("output", "Masks folder")):
        ttk.Label(root, text=text).grid(row=row, column=0, sticky="w", padx=8, pady=4)
        ttk.Entry(root, textvariable=v[k], width=60).grid(row=row, column=1, sticky="ew")
        ttk.Button(root, text="Browse...", command=lambda k=k: browse(k)).grid(
            row=row, column=2, padx=8)
        row += 1
    ttk.Label(root, text="Mask").grid(row=row, column=0, sticky="w", padx=8)
    fr = ttk.Frame(root)
    fr.grid(row=row, column=1, sticky="w", pady=4)
    for k, text in (("sky", "Sky"), ("people", "People"), ("vehicles", "Vehicles"),
                    ("overwrite", "Replace existing masks")):
        ttk.Checkbutton(fr, text=text, variable=b[k]).pack(side="left", padx=(0, 14))
    row += 1
    for k, text, vals in (
            ("quality", "Quality (high = small, distant objects)", list(QUALITY)),
            ("model", "AI model (large needs a graphics card)", ["auto", *MODELS]),
            ("sky_grow", "Enlarge sky (pixels)", None),
            ("object_grow", "Enlarge people / vehicles (pixels)", None),
            ("fringe_reach", "Blue-edge search distance (pixels)", None),
            ("fringe_tolerance", "Blue-edge strength (0 = off)", None),
            ("nadir", "Bottom circle: tripod / car roof (degrees)", None)):
        ttk.Label(root, text=text).grid(row=row, column=0, sticky="w", padx=8, pady=2)
        w = (ttk.Combobox(root, textvariable=v[k], values=vals, state="readonly", width=12)
             if vals else ttk.Entry(root, textvariable=v[k], width=14))
        w.grid(row=row, column=1, sticky="w")
        row += 1
    bar = ttk.Progressbar(root)
    bar.grid(row=row, column=0, columnspan=3, sticky="ew", padx=8, pady=6)
    box = tk.Text(root, height=12, width=90, state="disabled")
    box.grid(row=row + 1, column=0, columnspan=3, sticky="nsew", padx=8)
    root.rowconfigure(row + 1, weight=1)
    btn = ttk.Button(root, text="Start")
    btn.grid(row=row + 2, column=1, pady=8)

    def work(o):
        try:
            run(o, lambda s: q.put(("log", s)), lambda i, n: q.put(("bar", (i, n))),
                stop.is_set)
        except Exception as e:
            q.put(("log", f"ERROR: {e}"))
        q.put(("end", None))

    def click():
        if btn["text"] != "Start":
            stop.set()
            btn.config(text="Stopping...", state="disabled")
            return
        o = argparse.Namespace(**vars(d))
        try:
            for k, x in v.items():
                setattr(o, k, type(getattr(d, k))(x.get().strip()))
        except ValueError:
            messagebox.showerror("PanoMask", "The pixel and degree boxes need numbers.")
            return
        if not o.input or not o.output:
            messagebox.showerror("PanoMask", "Choose both folders first.")
            return
        for k, x in b.items():
            setattr(o, k, x.get())
        stop.clear()
        btn.config(text="Stop")
        threading.Thread(target=work, args=(o,), daemon=True).start()

    def poll():
        while not q.empty():
            kind, x = q.get()
            if kind == "log":
                box.config(state="normal")
                box.insert("end", x + "\n")
                box.see("end")
                box.config(state="disabled")
            elif kind == "bar":
                bar.config(maximum=x[1], value=x[0])
            else:
                btn.config(text="Start", state="normal")
        root.after(100, poll)

    btn.config(command=click)
    poll()
    root.mainloop()


if __name__ == "__main__":
    if len(sys.argv) == 1:
        gui()
    else:
        try:
            sys.exit(1 if run(parser().parse_args()) else 0)
        except ValueError as e:
            sys.exit(f"ERROR: {e}")
