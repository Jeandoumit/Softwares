"""PanoMask installer for bad connections. Everything goes to the 'downloads' and
'models' folders; run it again after any interruption and it continues."""
import hashlib, html, os, re, shutil, subprocess, sys, time, urllib.error, urllib.request
from pathlib import Path
from urllib.parse import unquote, urljoin

HERE = Path(__file__).resolve().parent
DL, MODELS, LOG = HERE / "downloads", HERE / "models", HERE / "install_log.txt"
HF = "https://huggingface.co/facebook/mask2former-swin-{}-cityscapes-semantic/resolve/main/"
PYPI, CUDA = "https://pypi.org/simple/torch/", "https://download.pytorch.org/whl/cu128/torch/"
WAIT = 10


def opened(url, start=0):
    h = {"User-Agent": "PanoMask", "Accept-Encoding": "identity"}
    if start:
        h["Range"] = f"bytes={start}-"
    return urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=30)


def patient(fn):
    """Repeat fn until the connection lets it through."""
    while True:
        try:
            return fn()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404, 410):
                raise
            why = e
        except OSError as e:
            if getattr(e, "errno", None) == 28:
                sys.exit("The disk is full. Free some space, then run this again.")
            if "CERTIFICATE" in str(e):
                sys.exit("Secure connection refused. Check the computer's date and time; an "
                         f"antivirus or office network can also cause this. ({e})")
            why = e
        except Exception as e:                     # connection cut mid-file
            why = e
        print(f"\n  Connection lost ({why}). Trying again in {WAIT} s; "
              "nothing is lost.", flush=True)
        time.sleep(WAIT)


def fetch(url, dest, sha=None):
    if dest.exists():
        print(f"  {dest.name}: already here")
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")

    def attempt():
        have = part.stat().st_size if part.exists() else 0
        try:
            r = opened(url, have)
        except urllib.error.HTTPError as e:
            if e.code == 416 and have:             # nothing left, or a bad part
                total = (e.headers.get("Content-Range") or "").rpartition("/")[2]
                if total == str(have):
                    return
                part.unlink()
                raise ConnectionError("restarting this file")
            raise
        with r:
            if have and r.status != 206:           # server cannot continue
                have = 0
            size = r.headers.get("Content-Length")
            total = have + int(size) if size else None
            shown = 0
            with open(part, "ab" if have else "wb") as f:
                while chunk := r.read(1 << 18):
                    f.write(chunk)
                    have += len(chunk)
                    if time.time() - shown > 1:
                        shown = time.time()
                        of = f" of {total/1e6:.0f} MB ({have/total:.0%})" if total else " MB"
                        print(f"\r  {dest.name[:45]}: {have/1e6:.0f}{of}   ", end="", flush=True)
            if total and have < total:
                raise ConnectionError("file incomplete")

    while True:
        patient(attempt)
        if sha:
            digest = hashlib.sha256()
            with open(part, "rb") as f:
                while chunk := f.read(1 << 20):
                    digest.update(chunk)
            if digest.hexdigest() != sha:
                print("\n  File damaged, downloading it again.")
                part.unlink()
                continue
        os.replace(part, dest)
        print(f"\r  {dest.name}: done" + " " * 30)
        return dest


def torch_wheel(index):
    """Newest torch wheel in the index that fits this Python and computer."""
    from pip._vendor.packaging.tags import sys_tags
    from pip._vendor.packaging.utils import parse_wheel_filename

    def page():
        with opened(index) as r:
            return r.read().decode()
    tags, best = set(sys_tags()), None
    for tag in re.findall(r"<a\s[^>]*>", patient(page)):
        if "data-yanked" in tag:
            continue
        url = html.unescape(re.search(r'href="([^"]+)"', tag)[1])
        link, _, frag = url.partition("#")
        name = unquote(link.rsplit("/", 1)[-1])
        if not name.endswith(".whl"):
            continue
        try:
            _, ver, _, t = parse_wheel_filename(name)
        except Exception:
            continue
        if ver.is_prerelease or not t & tags:
            continue
        if best is None or ver > best[0]:
            sha = frag[7:] if frag.startswith("sha256=") else None
            best = ver, urljoin(index, link), name, sha
    if not best:
        sys.exit("No PyTorch for this Python. Install 64-bit Python 3.12 from python.org, "
                 "delete the .venv folder and run this again.")
    return best[1:]


def pip(*args):
    p = subprocess.Popen([sys.executable, "-u", "-m", "pip", "--disable-pip-version-check",
                          *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True, encoding="utf-8", errors="replace",
                         env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    with open(LOG, "a", encoding="utf-8") as log:
        for line in p.stdout:
            log.write(line)
            print("  " + line.rstrip()[:150].encode("ascii", "replace").decode(), flush=True)
    return p.wait()


def check_python():
    v = sys.version_info
    if not (3, 10) <= v[:2] <= (3, 14) or sys.maxsize < 2**32:
        sys.exit(f"This Python ({v[0]}.{v[1]}, {'64' if sys.maxsize > 2**32 else '32'}-bit) "
                 "does not fit. Install 64-bit Python 3.12 from python.org, delete the "
                 ".venv folder, then start PanoMask.bat again.")


def main(mode):
    size = "large" if mode == "full" else "tiny"
    DL.mkdir(exist_ok=True)
    print("\nStep 1 of 4: PyTorch (the biggest file)")
    note = DL / f"torch_{mode}.txt"                # stay on the same file next time
    saved = note.read_text().strip() if note.exists() else ""
    if saved and (DL / saved).exists():
        wheel = DL / saved
        print(f"  {saved}: already here")
    else:
        url, name, sha = torch_wheel(CUDA if mode == "full" else PYPI)
        wheel = fetch(url, DL / name, sha)
        note.write_text(name)

    print("\nStep 2 of 4: AI model")
    folder = MODELS / size
    fetch(HF.format(size) + "config.json", folder / "config.json")
    if not (folder / "pytorch_model.bin").exists():
        try:
            fetch(HF.format(size) + "model.safetensors", folder / "model.safetensors")
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            fetch(HF.format(size) + "pytorch_model.bin", folder / "pytorch_model.bin")

    print("\nStep 3 of 4: smaller parts")
    req = ["-r", str(HERE / "requirements.txt"), str(wheel)]
    done = DL / f"all_{mode}.txt"
    tries = 0
    while not done.exists():
        if pip("download", "-d", str(DL), "--find-links", str(DL), "--only-binary", ":all:",
               "--retries", "10", "--timeout", "30", *req) == 0:
            done.write_text("ok")
            break
        tries += 1
        if tries == 30:
            sys.exit("Still not complete. Run this again later; it continues.")
        print(f"  Trying again in {WAIT} s; finished files are kept.", flush=True)
        time.sleep(WAIT)

    print("\nStep 4 of 4: installing (no internet needed)")
    if pip("install", "--no-index", "--find-links", str(DL), *req):
        sys.exit("Installing the parts failed. If the lines above mention a long path or "
                 "'No such file', move the PanoMask folder to C:\\PanoMask and delete .venv. "
                 "If they mention space, free some disk space.")
    (Path(sys.prefix) / "ready.txt").write_text("ok")
    print("\nInstalled. The program now works without internet.")


if __name__ == "__main__":
    why = None
    try:
        check_python()
        main("full" if sys.argv[1:] == ["full"] else "light")
    except SystemExit as e:
        why = str(e)
    except urllib.error.HTTPError as e:
        why = f"The server refused the file: {e} {e.url}"
    except KeyboardInterrupt:
        why = "Stopped by you."
    except Exception as e:
        import traceback
        with open(LOG, "a", encoding="utf-8") as f:
            traceback.print_exc(file=f)
        why = f"{type(e).__name__}: {e}"
    if why:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(f"\nPython {sys.version}\nFolder {HERE}\nREASON: {why}\n")
        print(f"\n{'=' * 60}\nREASON: {why}\n{'=' * 60}")
        sys.exit(1)
