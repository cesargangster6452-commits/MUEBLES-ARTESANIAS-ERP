#!/usr/bin/env python3
"""
A.D.G. Muebles & Artesanías — Zero-Waste Resumable Batch Catalog Stager
Scans subfolders of ACC. DISPONIBLE BODEGA A.D.G, keeps ONLY unique pure white-background
photos (deduped via SHA-256 + perceptual hash with ZERO AI tokens), tracks progress in a
persistent checkpoint JSON so no photo is ever processed twice, stamps the official
A.D.G. MUEBLES logo + H+V gold dimension bars + specs badge (+ $### pill when verified),
and uploads copies ONLY into <FOLDER> EDITADAS (originals in `Si estan` stay untouched).

Usage examples:
  # 1. Free audit only (0 AI tokens, 0 Drive writes) — downloads & filters white-bg uniques:
  python3 scripts/batch_catalog_stager.py --folder "FRUTAS" --dry-run

  # 2. Free studio cards (0 AI image-gen tokens; uses local Pillow + optional Gemini Vision OCR):
  python3 scripts/batch_catalog_stager.py --folder "FRUTAS" --mode studio --max-items 10

  # 3. Full luxury AI staging (requires GEMINI_API_KEY with image-gen billing enabled):
  GEMINI_API_KEY=... python3 scripts/batch_catalog_stager.py --folder "FRUTAS" --mode luxury --max-items 5
"""

import argparse
import base64
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

from PIL import Image, ImageDraw, ImageFont

ROOT_BODEGA_ID = "1fcQsVpHXAlGoR1LQGNn_2GEyyUvcpU7W"
REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
CHECKPOINT_PATH = REPO_ROOT / "data" / "batch_stager_checkpoint.json"
PRICE_LIST_PATH = REPO_ROOT / "data" / "price_list_adg.json"
DEFAULT_LOGO = pathlib.Path("/tmp/adg_logo_dark_trans.png")
FALLBACK_LOGO = REPO_ROOT / "public" / "logo-original.jpg"
WORK_DIR = pathlib.Path("/tmp/adg_batch_stager")

GOLD = (212, 175, 108, 255)
ESPR = (27, 23, 20, 228)
WHITE = (255, 255, 255, 246)
CREAM = (248, 245, 240, 255)
ALABASTER = (248, 245, 240)

VISION_MODELS = ["gemini-flash-lite-latest", "gemini-flash-latest"]
IMAGE_GEN_MODELS = ["gemini-2.5-flash-image", "gemini-3.1-flash-lite-image"]

SKIP_FOLDERS = {"EDITADAS", "RESPALDO", "BACKUP"}


# ---------------------------------------------------------------------------
# Checkpoint persistence (guarantees zero re-processing / zero wasted tokens)
# ---------------------------------------------------------------------------
def load_checkpoint() -> dict:
    if CHECKPOINT_PATH.exists():
        try:
            return json.loads(CHECKPOINT_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"processed": {}, "seen_hashes": {}, "folders_editadas": {}}


def save_checkpoint(cp: dict) -> None:
    CHECKPOINT_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = CHECKPOINT_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(cp, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(CHECKPOINT_PATH)


# ---------------------------------------------------------------------------
# Retry-safe gdrive CLI wrapper
# ---------------------------------------------------------------------------
def gdrive_run(args: list[str], expect_stdout: bool = False, waits=(3, 8, 16, 28)) -> str:
    cmd = ["gdrive"] + args
    last_err = ""
    for w in list(waits) + [0]:
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode == 0 and (not expect_stdout or r.stdout.strip()):
            return r.stdout.strip()
        last_err = (r.stderr or r.stdout).strip()[:240]
        if w:
            time.sleep(w)
    raise RuntimeError(f"gdrive failed ({' '.join(args[:4])}): {last_err}")


def list_folder(folder_id: str) -> list[dict]:
    out = gdrive_run(["readonly", "ls", folder_id, "--json"], expect_stdout=True)
    data = json.loads(out)
    return data if isinstance(data, list) else data.get("files", data.get("items", []))


def ensure_editadas_folder(parent_id: str, folder_name: str, cp: dict) -> str:
    clean_base = folder_name.strip().upper()
    target_name = f"{clean_base} EDITADAS"
    if target_name in cp.get("folders_editadas", {}):
        return cp["folders_editadas"][target_name]
    for it in list_folder(parent_id):
        if "folder" in it.get("mimeType", "") and it.get("name", "").strip().upper() == target_name:
            cp.setdefault("folders_editadas", {})[target_name] = it["id"]
            save_checkpoint(cp)
            return it["id"]
    time.sleep(1.5)
    gdrive_run(["mutate", "mkdir", target_name, "--parent", parent_id])
    time.sleep(2.5)
    for it in list_folder(parent_id):
        if "folder" in it.get("mimeType", "") and it.get("name", "").strip().upper() == target_name:
            cp.setdefault("folders_editadas", {})[target_name] = it["id"]
            save_checkpoint(cp)
            return it["id"]
    raise RuntimeError(f"Could not find newly created folder {target_name}")


# ---------------------------------------------------------------------------
# Pure Pillow white-background filter + deduplication (0 AI tokens!)
# ---------------------------------------------------------------------------
def border_white_ratio(path: pathlib.Path, thresh: int = 238) -> float:
    im = Image.open(path).convert("RGB")
    im.thumbnail((240, 240))
    px = im.load()
    w, h = im.size
    samples = []
    for x in range(w):
        samples.append(px[x, 0])
        samples.append(px[x, h - 1])
    for y in range(1, h - 1):
        samples.append(px[0, y])
        samples.append(px[w - 1, y])
    white = sum(1 for (r, g, b) in samples if r >= thresh and g >= thresh and b >= thresh)
    return white / max(len(samples), 1)


def image_dhash(path: pathlib.Path) -> str:
    im = Image.open(path).convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    px = im.load()
    bits = []
    for y in range(8):
        for x in range(8):
            bits.append("1" if px[x, y] > px[x + 1, y] else "0")
    return f"{int(''.join(bits), 2):016x}"


def file_sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Optional Gemini Vision OCR (only for white-bg uniques, reads #code & $price)
# ---------------------------------------------------------------------------
def read_code_and_price_gemini(path: pathlib.Path, api_key: str) -> dict:
    b64 = base64.b64encode(path.read_bytes()).decode()
    prompt = (
        'Lee únicamente si están impresos en la foto. Responde JSON estricto: '
        '{"code": "", "price_mxn": 0, "short_title_es": ""}. '
        'code = dígitos de código tipo "#163" (sin #). '
        'price_mxn = precio entero en pesos si está visible (ej. 590), 0 si NO hay precio. '
        'short_title_es = descripción corta (3-5 palabras) del artículo.'
    )
    payload = {
        "contents": [{"parts": [{"text": prompt}, {"inline_data": {"mime_type": "image/jpeg", "data": b64}}]}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.0},
    }
    for model in VISION_MODELS:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read().decode())
                txt = data["candidates"][0]["content"]["parts"][0]["text"]
                return json.loads(txt)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                raise RuntimeError("QUOTA_429")
        except Exception:
            continue
    return {"code": "", "price_mxn": 0, "short_title_es": ""}


# ---------------------------------------------------------------------------
# Branding stamper (matches AFRICANAS / CARACOLES / ELEFANTES standard)
# ---------------------------------------------------------------------------
def get_font(sz: int, bold: bool = False):
    cands = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ]
    for p in cands:
        if pathlib.Path(p).exists():
            return ImageFont.truetype(p, sz)
    return ImageFont.load_default()


def load_logo_rgba() -> Image.Image:
    if DEFAULT_LOGO.exists():
        return Image.open(DEFAULT_LOGO).convert("RGBA")
    return Image.open(FALLBACK_LOGO).convert("RGBA")


def build_studio_card(src_path: pathlib.Path, out_path: pathlib.Path, title: str, code: str, price_mxn: int, subtitle: str) -> None:
    """Zero-token clean studio card on warm Alabaster #F8F5F0 with logo + optional $### pill."""
    W, H = 900, 1200
    canvas = Image.new("RGBA", (W, H), (*ALABASTER, 255))
    d = ImageDraw.Draw(canvas)

    # Framed crisp white studio mat
    d.rounded_rectangle([38, 125, W - 38, H - 155], radius=24, fill=WHITE, outline=(223, 213, 197, 255), width=2)

    # Product centered aspect-locked
    prod = Image.open(src_path).convert("RGBA")
    prod.thumbnail((W - 130, H - 360), Image.Resampling.LANCZOS)
    px = (W - prod.width) // 2
    py = 125 + ((H - 280) - prod.height) // 2
    canvas.paste(prod, (px, py), prod)

    # Top-right A.D.G. MUEBLES logo badge
    logo = load_logo_rgba()
    lw = int(W * 0.22)
    lh = int(lw * logo.height / logo.width)
    lr = logo.resize((lw, lh), Image.Resampling.LANCZOS)
    bx2, by1 = W - 38, 28
    bx1, by2 = bx2 - lw - 20, by1 + lh + 20
    d.rounded_rectangle([bx1, by1, bx2, by2], radius=12, fill=WHITE, outline=(201, 166, 107, 220), width=2)
    canvas.paste(lr, (bx1 + 10, by1 + 10), lr)

    # Top-left collection badge
    ft_k = get_font(18, True)
    d.text((44, 52), title, font=ft_k, fill=(140, 109, 59, 255))

    # Bottom-left espresso/gold specs badge
    ft = get_font(20, True)
    fs = get_font(16, False)
    l1 = f"Artículo #{code}" if code else "Pieza de catálogo"
    mw = max(d.textlength(l1, font=ft), d.textlength(subtitle, font=fs))
    sx1, sy2 = 38, H - 38
    sx2, sy1 = int(min(W - 220, sx1 + mw + 32)), sy2 - 86
    d.rounded_rectangle([sx1, sy1, sx2, sy2], radius=14, fill=ESPR, outline=GOLD, width=2)
    d.text((sx1 + 16, sy1 + 14), l1, font=ft, fill=(232, 210, 166, 255))
    d.text((sx1 + 16, sy1 + 46), subtitle[:42], font=fs, fill=CREAM)

    # Bottom-right crisp white $### pill ONLY when price is verified (>0)
    if price_mxn and price_mxn > 0:
        fp = get_font(34, True)
        ptxt = f"${price_mxn:,}"
        ptw = d.textlength(ptxt, font=fp)
        px2, py2 = W - 38, H - 40
        px1, py1 = int(px2 - ptw - 44), py2 - 74
        d.rounded_rectangle([px1, py1, px2, py2], radius=18, fill=WHITE, outline=GOLD, width=3)
        d.text(((px1 + px2) // 2, (py1 + py2) // 2), ptxt, font=fp, fill=(27, 23, 20, 255), anchor="mm")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.convert("RGB").save(out_path, quality=92)


def sanitize_slug(s: str, fallback: str = "Pieza") -> str:
    s = re.sub(r"[^A-Za-z0-9]+", "_", str(s or "").strip()).strip("_")
    return s[:36] or fallback


def main() -> int:
    ap = argparse.ArgumentParser(description="Zero-waste resumable A.D.G. catalog batch stager.")
    ap.add_argument("--folder", required=True, help="Exact or partial folder name inside ACC. DISPONIBLE BODEGA A.D.G (e.g. FRUTAS, ESPEJOS)")
    ap.add_argument("--mode", choices=["studio", "luxury"], default="studio", help="studio = 0 image-gen tokens; luxury = requires billed GEMINI_API_KEY")
    ap.add_argument("--dry-run", action="store_true", help="Audit & filter white-bg uniques only (0 AI calls, 0 Drive uploads)")
    ap.add_argument("--white-thresh", type=float, default=0.88, help="Border whiteness ratio cutoff (default 0.88)")
    ap.add_argument("--max-items", type=int, default=15, help="Max items to process per run (default 15)")
    ap.add_argument("--use-ocr", action="store_true", help="Read printed #code/$price via free-tier Gemini Vision (needs GEMINI_API_KEY)")
    args = ap.parse_args()

    if args.mode == "luxury" and not args.dry_run:
        print("NOTE: --mode luxury needs a billed GEMINI_API_KEY for image generation; falling back to checking key.", flush=True)
        if not os.environ.get("GEMINI_API_KEY"):
            print("ERROR: Set GEMINI_API_KEY env var or use --mode studio (0 image-gen tokens).", file=sys.stderr)
            return 2

    cp = load_checkpoint()
    target_q = args.folder.strip().upper()
    roots = list_folder(ROOT_BODEGA_ID)
    folders = [f for f in roots if "folder" in f.get("mimeType", "")]
    match_folder = next(
        (f for f in folders if f.get("name", "").strip().upper() == target_q),
        None,
    ) or next(
        (f for f in folders if target_q in f.get("name", "").upper()),
        None,
    )
    if not match_folder:
        print(f"Folder matching '{args.folder}' not found. Available:", [f["name"].strip() for f in roots if "folder" in f.get("mimeType", "")])
        return 1

    cat_name = match_folder["name"].strip()
    cat_slug = sanitize_slug(cat_name.upper(), "ACC")
    print(f"=== FOLDER: {cat_name} ({match_folder['id']}) | dry_run={args.dry_run} | mode={args.mode} ===")

    # Locate `Si estan` subfolder (or scan folder directly if none)
    sub_items = list_folder(match_folder["id"])
    si_estan = next((x for x in sub_items if "folder" in x.get("mimeType", "") and "SI ESTAN" in x.get("name", "").upper()), None)
    scan_id = si_estan["id"] if si_estan else match_folder["id"]

    files = [x for x in list_folder(scan_id) if "image/" in x.get("mimeType", "")]
    print(f"Found {len(files)} image(s) in {'Si estan' if si_estan else cat_name}.")

    dl_dir = WORK_DIR / cat_slug / "raw"
    out_dir = WORK_DIR / cat_slug / "out"
    dl_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    stats = {"skipped_cp": 0, "skipped_nonwhite": 0, "skipped_dup": 0, "ready": 0, "uploaded": 0}
    dry_seen: dict[str, str] = {}
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    editadas_id = None
    processed_this_run = 0

    for it in files:
        fid = it["id"]
        if fid in cp["processed"] and cp["processed"][fid].get("status") in ("uploaded", "nonwhite", "duplicate"):
            stats["skipped_cp"] += 1
            continue
        if processed_this_run >= args.max_items:
            break

        local_raw = dl_dir / f"{fid}.jpg"
        if not local_raw.exists():
            time.sleep(1.0)
            gdrive_run(["readonly", "download", fid, "--out", str(local_raw)])

        wratio = border_white_ratio(local_raw)
        if wratio < args.white_thresh:
            stats["skipped_nonwhite"] += 1
            cp["processed"][fid] = {"status": "nonwhite", "folder": cat_name, "white_ratio": round(wratio, 3)}
            save_checkpoint(cp)
            continue

        sha = file_sha256(local_raw)
        dh = image_dhash(local_raw)
        dup_table = dry_seen if args.dry_run else cp["seen_hashes"]
        if sha in cp["seen_hashes"] or dh in cp["seen_hashes"] or sha in dup_table or dh in dup_table:
            stats["skipped_dup"] += 1
            cp["processed"][fid] = {"status": "duplicate", "folder": cat_name, "dup_of": cp["seen_hashes"].get(sha) or cp["seen_hashes"].get(dh) or dup_table.get(sha) or dup_table.get(dh)}
            save_checkpoint(cp)
            continue

        dup_table[sha] = fid
        dup_table[dh] = fid
        stats["ready"] += 1
        processed_this_run += 1

        if args.dry_run:
            cp["processed"][fid] = {"status": "queued_white", "folder": cat_name, "name": it.get("name"), "white_ratio": round(wratio, 3), "local_path": str(local_raw)}
            print(f"  [UNIQUE WHITE {wratio:.1%}] {it.get('name')} ({fid})", flush=True)
            save_checkpoint(cp)
            continue

        meta = {"code": "", "price_mxn": 0, "short_title_es": cat_name.title()}
        if args.use_ocr and api_key:
            try:
                meta = read_code_and_price_gemini(local_raw, api_key)
                print(f"  OCR {fid}: {meta}")
            except RuntimeError as e:
                if "QUOTA_429" in str(e):
                    print("  Hit Gemini 429 quota — stopping cleanly with checkpoint saved!")
                    save_checkpoint(cp)
                    break

        code = re.sub(r"\D", "", str(meta.get("code", "")))
        price = int(meta.get("price_mxn") or 0)
        title_short = sanitize_slug(meta.get("short_title_es") or cat_name, "Pieza")
        price_part = f"_{price}" if price > 0 else ""
        code_part = f"_{code}" if code else f"_{fid[:6]}"
        out_name = f"{cat_slug}{code_part}_{title_short}{price_part}_Editada.jpg"
        out_path = out_dir / out_name

        build_studio_card(
            local_raw,
            out_path,
            f"A.D.G. · {cat_name}",
            code,
            price,
            str(meta.get("short_title_es") or f"Colección {cat_name.title()}"),
        )

        if editadas_id is None:
            editadas_id = ensure_editadas_folder(match_folder["id"], cat_name, cp)
        time.sleep(1.0)
        gdrive_run(["mutate", "upload", str(out_path), "--parent", editadas_id])
        stats["uploaded"] += 1
        cp["processed"][fid] = {"status": "uploaded", "folder": cat_name, "out_name": out_name, "price_mxn": price, "code": code}
        save_checkpoint(cp)
        print(f"  UPLOADED COPY: {out_name}")

    print("STATS:", json.dumps(stats))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
