"""Simple desktop GUI (tkinter) for the colouring pipeline."""

from __future__ import annotations

import json
import logging
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

log = logging.getLogger("pc360")
PREFS = Path.home() / ".pc360_gui.json"

VIDEO_TYPES = [("360 video", "*.mp4 *.mov *.MP4 *.MOV *.insv"), ("All files", "*.*")]
CLOUD_TYPES = [("Point clouds", "*.las *.laz *.ply *.e57 *.pcd *.xyz *.txt *.csv *.pts"),
               ("All files", "*.*")]
OUT_TYPES = [("LAS", "*.las"), ("LAZ", "*.laz"), ("PLY", "*.ply"), ("PCD", "*.pcd"),
             ("XYZ text", "*.xyz")]


class QueueHandler(logging.Handler):
    def __init__(self, q):
        super().__init__()
        self.q = q

    def emit(self, record):
        self.q.put(("log", self.format(record)))


def _open_folder(path: Path):
    path.mkdir(parents=True, exist_ok=True)
    if sys.platform.startswith("win"):
        os.startfile(str(path))  # noqa: S606
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


def main():
    try:
        import tkinter as tk
        from tkinter import filedialog, messagebox, ttk
    except ImportError:
        print("The GUI needs tkinter. On Linux: sudo apt install python3-tk. "
              "You can also use the command line: pc360 run --help")
        return 1

    from .pipeline import Settings, run_all

    root = tk.Tk()
    root.title("360 Point Cloud Colorizer")
    root.minsize(860, 680)
    q: queue.Queue = queue.Queue()
    handler = QueueHandler(q)
    handler.setFormatter(logging.Formatter("%(asctime)s  %(message)s", "%H:%M:%S"))
    log.addHandler(handler)
    log.setLevel(logging.INFO)
    try:
        import pycolmap
        pycolmap.logging.minloglevel = 1
    except Exception:
        pass

    prefs = {}
    if PREFS.exists():
        try:
            prefs = json.loads(PREFS.read_text())
        except Exception:
            prefs = {}

    V = {}

    def var(name, default, kind=tk.StringVar):
        v = kind(value=prefs.get(name, default))
        V[name] = v
        return v

    pad = {"padx": 6, "pady": 3}
    main_frame = ttk.Frame(root, padding=10)
    main_frame.pack(fill="both", expand=True)

    # ---------------------------------------------------------------- files
    files = ttk.LabelFrame(main_frame, text="Files", padding=8)
    files.pack(fill="x")
    files.columnconfigure(1, weight=1)

    def file_row(row, label, name, kind, types=None):
        ttk.Label(files, text=label).grid(row=row, column=0, sticky="w", **pad)
        e = ttk.Entry(files, textvariable=var(name, ""))
        e.grid(row=row, column=1, sticky="ew", **pad)

        def browse():
            if kind == "open":
                p = filedialog.askopenfilename(filetypes=types)
            elif kind == "save":
                p = filedialog.asksaveasfilename(filetypes=types, defaultextension=".las")
            else:
                p = filedialog.askdirectory()
            if p:
                V[name].set(p)
                if name == "scan" and not V["out"].get():
                    sp = Path(p)
                    ext = sp.suffix.lower() if sp.suffix.lower() in (".las", ".laz", ".ply") else ".las"
                    V["out"].set(str(sp.with_name(sp.stem + "_colored" + ext)))
        ttk.Button(files, text="Browse...", command=browse).grid(row=row, column=2, **pad)

    file_row(0, "360 video (equirectangular MP4)", "video", "open", VIDEO_TYPES)
    file_row(1, "Point cloud to colour", "scan", "open", CLOUD_TYPES)
    file_row(2, "Output file", "out", "save", OUT_TYPES)
    file_row(3, "Working folder (optional)", "work", "dir")

    # ------------------------------------------------------------- settings
    st = ttk.LabelFrame(main_frame, text="Settings", padding=8)
    st.pack(fill="x", pady=(8, 0))
    for c in (1, 3):
        st.columnconfigure(c, weight=1)

    def entry(row, col, label, name, default):
        ttk.Label(st, text=label).grid(row=row, column=col, sticky="w", **pad)
        e = ttk.Entry(st, textvariable=var(name, default), width=10)
        e.grid(row=row, column=col + 1, sticky="w", **pad)

    def combo(row, col, label, name, default, values):
        ttk.Label(st, text=label).grid(row=row, column=col, sticky="w", **pad)
        cb = ttk.Combobox(st, textvariable=var(name, default), values=values, width=9, state="readonly")
        cb.grid(row=row, column=col + 1, sticky="w", **pad)

    entry(0, 0, "Frames per second from video", "fps", "1")
    entry(0, 2, "Camera height above floor, m (blank = auto)", "camera_height", "")
    combo(1, 0, "Scan vertical axis", "up", "z", ["z", "y", "-y", "x", "-z", "-x"])
    entry(1, 2, "Ignore below horizon (deg)", "mask_below_deg", "50")
    entry(2, 0, "Max camera distance (m)", "max_range", "25")
    combo(2, 2, "Blending", "blend", "auto", ["auto", "median", "mean", "best"])
    combo(3, 0, "Points no frame saw", "unseen", "keep", ["keep", "gray", "drop"])
    entry(3, 2, "SfM features per view", "max_features", "1024")
    gpu = var("gpu", False, tk.BooleanVar)
    ttk.Checkbutton(st, text="Use GPU (CUDA build of pycolmap)", variable=gpu).grid(
        row=4, column=0, columnspan=2, sticky="w", **pad)
    local = var("local_refine", True, tk.BooleanVar)
    ttk.Checkbutton(st, text="Per-frame refinement (corrects drift)", variable=local).grid(
        row=4, column=2, columnspan=2, sticky="w", **pad)

    adv = ttk.LabelFrame(main_frame, text="Optional", padding=8)
    adv.pack(fill="x", pady=(8, 0))
    adv.columnconfigure(1, weight=1)

    def adv_row(row, label, name):
        ttk.Label(adv, text=label).grid(row=row, column=0, sticky="w", **pad)
        ttk.Entry(adv, textvariable=var(name, "")).grid(row=row, column=1, sticky="ew", **pad)
        ttk.Button(adv, text="Browse...", command=lambda: V[name].set(
            filedialog.askopenfilename() or V[name].get())).grid(row=row, column=2, **pad)

    adv_row(0, "Mask image (white = ignore)", "mask_image")
    adv_row(1, "Manual point pairs file", "pairs")
    adv_row(2, "Manual 4x4 matrix file", "matrix")

    # -------------------------------------------------------------- actions
    act = ttk.Frame(main_frame)
    act.pack(fill="x", pady=8)
    status = tk.StringVar(value="Ready.")
    prog = ttk.Progressbar(main_frame, mode="indeterminate")
    buttons = []

    def collect() -> Settings | None:
        s = Settings()
        try:
            s.video = V["video"].get().strip() or None
            s.scan = V["scan"].get().strip() or None
            s.out = V["out"].get().strip() or None
            s.work = V["work"].get().strip() or None
            s.fps = float(V["fps"].get())
            ch = V["camera_height"].get().strip()
            s.camera_height = float(ch) if ch else None
            s.up = V["up"].get()
            s.mask_below_deg = float(V["mask_below_deg"].get())
            s.max_range = float(V["max_range"].get())
            s.blend = V["blend"].get()
            s.unseen = V["unseen"].get()
            s.max_features = int(V["max_features"].get())
            s.gpu = bool(gpu.get())
            s.local_refine = bool(local.get())
            s.mask_image = V["mask_image"].get().strip() or None
            s.pairs = V["pairs"].get().strip() or None
            s.matrix = V["matrix"].get().strip() or None
        except ValueError as e:
            messagebox.showerror("Invalid setting", str(e))
            return None
        return s

    def save_prefs():
        try:
            PREFS.write_text(json.dumps({k: v.get() for k, v in V.items()}, indent=1))
        except Exception:
            pass

    state = {"t0": None, "step": ""}

    def start(steps):
        s = collect()
        if s is None:
            return
        need_video = "extract" in steps
        need_scan = any(x in steps for x in ("align", "check", "colorize"))
        if need_video and not s.video:
            messagebox.showerror("Missing input", "Choose the 360 video.")
            return
        if need_scan and not s.scan:
            messagebox.showerror("Missing input", "Choose the point cloud.")
            return
        if "colorize" in steps and not s.out:
            messagebox.showerror("Missing output", "Choose the output file.")
            return
        save_prefs()
        for b in buttons:
            b.state(["disabled"])
        prog.start(12)
        state["t0"] = time.time()

        def worker():
            try:
                run_all(s, steps)
                q.put(("done", s))
            except Exception as e:  # report to the UI
                log.exception("Failed")
                q.put(("error", str(e)))

        threading.Thread(target=worker, daemon=True).start()

    def add_button(text, steps, primary=False):
        b = ttk.Button(act, text=text, command=lambda: start(steps))
        b.pack(side="left", padx=(0, 6), ipadx=8 if primary else 0, ipady=4 if primary else 0)
        buttons.append(b)

    add_button("Run all", ("extract", "sfm", "align", "check", "colorize"), primary=True)
    ttk.Separator(act, orient="vertical").pack(side="left", fill="y", padx=8)
    add_button("1 Extract frames", ("extract",))
    add_button("2 SfM", ("sfm",))
    add_button("3 Align", ("align",))
    add_button("4 Check", ("check",))
    add_button("5 Colorize", ("colorize",))
    ttk.Button(act, text="Open working folder",
               command=lambda: _open_folder((collect() or Settings()).work_dir())).pack(side="right")

    prog.pack(fill="x")
    ttk.Label(main_frame, textvariable=status).pack(anchor="w", pady=(4, 2))
    txt = tk.Text(main_frame, height=16, wrap="word", font=("TkFixedFont", 9))
    sb = ttk.Scrollbar(main_frame, command=txt.yview)
    txt.configure(yscrollcommand=sb.set)
    sb.pack(side="right", fill="y")
    txt.pack(fill="both", expand=True)

    def poll():
        try:
            while True:
                kind, payload = q.get_nowait()
                if kind == "log":
                    txt.insert("end", payload + "\n")
                    txt.see("end")
                    if "===" in payload:
                        state["step"] = payload.split("===")[1].strip().title()
                elif kind in ("done", "error"):
                    prog.stop()
                    for b in buttons:
                        b.state(["!disabled"])
                    el = time.time() - (state["t0"] or time.time())
                    state["t0"] = None
                    if kind == "done":
                        status.set(f"Finished in {el / 60:.1f} min.")
                        msg = "Done."
                        if payload.out and Path(payload.out).exists():
                            msg += f"\n\nColoured point cloud:\n{payload.out}"
                        msg += ("\n\nCheck images (alignment) are in:\n"
                                f"{payload.work_dir() / 'check'}")
                        messagebox.showinfo("Finished", msg)
                    else:
                        status.set("Failed - see the log.")
                        messagebox.showerror("Error", payload)
        except queue.Empty:
            pass
        if state["t0"]:
            el = int(time.time() - state["t0"])
            status.set(f"Working: {state['step'] or '...'}   {el // 60:02d}:{el % 60:02d} elapsed "
                       "(the SfM step can take a while; details also appear in the terminal)")
        root.after(150, poll)

    def on_close():
        save_prefs()
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    log.info("Choose the video and the point cloud, then press 'Run all'.")
    poll()
    root.mainloop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
