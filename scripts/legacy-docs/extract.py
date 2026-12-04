"""Extrae los zips de documentos del sistema anterior (mftp_zip_*.zip).

Cada zip trae carpetas con el GUID de una partida de cotizacion
(cotizacionesPartidas.token) y dentro los documentos de esa partida.

Uso: python -I scripts/legacy-docs/extract.py <carpeta_zips> <carpeta_salida>

Escribe <carpeta_salida>/<GUID>/<archivo> y <carpeta_salida>/manifest.json.
Copias identicas dentro de la misma carpeta se guardan una sola vez.
"""
import hashlib
import json
import os
import re
import sys
import zipfile
from collections import Counter

GUID_RE = re.compile(r"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$")
ALLOWED = {".pdf", ".png", ".jpg", ".jpeg", ".dwg", ".dxf", ".step", ".stp", ".xlsx", ".xls", ".docx", ".doc"}


def safe_name(name):
    base = os.path.basename(name.replace("\\", "/"))
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._") or "archivo"
    return base[:150]


def main(src, out):
    os.makedirs(out, exist_ok=True)
    manifest = []
    seen = set()  # (guid, sha1)
    stats = Counter()
    for zname in sorted(os.listdir(src)):
        if not zname.lower().endswith(".zip"):
            continue
        with zipfile.ZipFile(os.path.join(src, zname)) as z:
            for info in z.infolist():
                if info.is_dir():
                    continue
                parts = info.filename.replace("\\", "/").split("/")
                if parts[0] == "__MACOSX" or parts[-1].startswith("._"):
                    continue
                guid = parts[0].upper() if len(parts) >= 2 else ""
                if not GUID_RE.match(guid):
                    stats["sinCarpetaGuid"] += 1
                    manifest.append({"zip": zname, "entry": info.filename, "skip": "sin carpeta GUID"})
                    continue
                ext = os.path.splitext(parts[-1])[1].lower()
                if ext not in ALLOWED:
                    stats["tipoNoPermitido:" + ext] += 1
                    manifest.append({"zip": zname, "entry": info.filename, "skip": "tipo " + ext})
                    continue
                data = z.read(info)
                sha1 = hashlib.sha1(data).hexdigest()
                if (guid, sha1) in seen:
                    stats["duplicadoMismaCarpeta"] += 1
                    continue
                seen.add((guid, sha1))
                fname = safe_name(parts[-1])
                folder = os.path.join(out, guid)
                os.makedirs(folder, exist_ok=True)
                target = os.path.join(folder, fname)
                n = 1
                while os.path.exists(target):
                    stem, e = os.path.splitext(fname)
                    n += 1
                    target = os.path.join(folder, f"{stem}-{n}{e}")
                with open(target, "wb") as fh:
                    fh.write(data)
                stats["archivos"] += 1
                stats["bytes"] += len(data)
                manifest.append({
                    "zip": zname,
                    "guid": guid,
                    "file": os.path.basename(target),
                    "path": os.path.relpath(target, out).replace("\\", "/"),
                    "size": len(data),
                    "sha1": sha1,
                    "ext": ext,
                })
    with open(os.path.join(out, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False)
    print(dict(stats))
    print("carpetas", len({m["guid"] for m in manifest if "guid" in m}))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
