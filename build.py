#!/usr/bin/env python3
"""
Compilador/empacotador da extensão Captura Completa Local.

Só usa a biblioteca padrão do Python 3.9+. Etapas:
  1. Gera os ícones PNG (16/32/48/128) em icons/ se faltarem (--icons força).
  2. Valida o manifest.json (MV3, permissões mínimas, arquivos referenciados).
  3. Audita o código: sem eval(), new Function(), scripts remotos ou URLs http(s)
     em chamadas de rede.
  4. Empacota tudo em dist/CapturaCompletaLocal-v<versão>.zip (pronto para a
     Chrome Web Store ou para distribuir).

Uso:
  python build.py            # valida + audita + empacota
  python build.py --check    # só valida e audita (não gera zip)
  python build.py --icons    # regenera os ícones
"""
from __future__ import annotations

import argparse
import json
import re
import struct
import sys
import zipfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
ICON_SIZES = (16, 32, 48, 128)

ALLOWED_PERMISSIONS = {"activeTab", "scripting", "downloads", "storage"}
PACKAGE_FILES = [
    "manifest.json",
    "background.js",
    "content.js",
    "viewer.html",
    "viewer.js",
    "viewer.css",
    "lib/db.js",
    "lib/filename.js",
    "lib/pdf.js",
    "lib/markdown.js",
    *[f"icons/icon{s}.png" for s in ICON_SIZES],
]

FORBIDDEN = [
    (re.compile(r"\beval\s*\("), "eval()"),
    (re.compile(r"\bnew\s+Function\s*\("), "new Function()"),
    (re.compile(r"\bFunction\s*\(\s*['\"]"), "Function('...')"),
    (re.compile(r"set(Timeout|Interval)\s*\(\s*['\"`]"), "setTimeout/setInterval com string"),
    (re.compile(r"<script[^>]+src=['\"]https?://", re.I), "script remoto"),
    (re.compile(r"import\s*\(?\s*['\"]https?://"), "import remoto"),
    (re.compile(r"\b(fetch|sendBeacon|WebSocket|EventSource)\s*\(\s*['\"`]https?://"), "chamada de rede externa"),
    (re.compile(r"\bXMLHttpRequest\b"), "XMLHttpRequest"),
]


# ---------------------------------------------------------------- ícones
def _png_bytes(width: int, height: int, rgba: bytes) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + rgba[y * width * 4:(y + 1) * width * 4] for y in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def _icon_coverage(u: float, v: float) -> tuple[float, float]:
    """(fundo, traço) em coordenadas normalizadas 0..1. Fundo: quadrado arredondado;
    traço: cantos de visor + seta para baixo (captura -> download)."""
    r = 0.22
    cx, cy = min(max(u, r), 1 - r), min(max(v, r), 1 - r)
    bg = 1.0 if (u - cx) ** 2 + (v - cy) ** 2 <= r * r else 0.0
    if not bg:
        return 0.0, 0.0

    t = 0.085           # espessura do traço
    a, b = 0.2, 0.8     # moldura do visor
    L = 0.2             # comprimento das hastes dos cantos
    fg = False
    for x0 in (a, b):
        for y0 in (a, b):
            sx = 1 if x0 == a else -1
            sy = 1 if y0 == a else -1
            hx = min(x0, x0 + sx * L) <= u <= max(x0, x0 + sx * L) and abs(v - y0) <= t / 2
            vy = min(y0, y0 + sy * L) <= v <= max(y0, y0 + sy * L) and abs(u - x0) <= t / 2
            fg = fg or hx or vy
    # seta central
    if abs(u - 0.5) <= t / 2 and 0.32 <= v <= 0.62:
        fg = True
    if 0.46 <= v <= 0.68 and abs(u - 0.5) <= (0.68 - v) * 0.95 and (0.68 - v) * 0.95 - abs(u - 0.5) <= t * 1.15:
        fg = True
    return bg, 1.0 if fg else 0.0


def make_icon(size: int) -> bytes:
    ss = 4  # supersampling para bordas suaves
    bg_rgb = (31, 94, 255)
    out = bytearray()
    for y in range(size):
        for x in range(size):
            acc_bg = acc_fg = 0.0
            for j in range(ss):
                for i in range(ss):
                    b, f = _icon_coverage((x + (i + 0.5) / ss) / size, (y + (j + 0.5) / ss) / size)
                    acc_bg += b
                    acc_fg += f
            n = ss * ss
            alpha = acc_bg / n
            fg = acc_fg / max(acc_bg, 1e-9) if acc_bg else 0.0
            rgb = [round(c * (1 - fg) + 255 * fg) for c in bg_rgb]
            out += bytes((*rgb, round(alpha * 255)))
    return _png_bytes(size, size, bytes(out))


def ensure_icons(force: bool) -> None:
    icons = ROOT / "icons"
    icons.mkdir(exist_ok=True)
    for s in ICON_SIZES:
        p = icons / f"icon{s}.png"
        if force or not p.exists():
            p.write_bytes(make_icon(s))
            print(f"  ícone gerado: {p.relative_to(ROOT)}")


# ---------------------------------------------------------------- validação
def validate_manifest() -> dict:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    errors: list[str] = []

    if manifest.get("manifest_version") != 3:
        errors.append("manifest_version deve ser 3.")
    perms = set(manifest.get("permissions", []))
    extra = perms - ALLOWED_PERMISSIONS
    if extra:
        errors.append(f"permissões não previstas: {sorted(extra)}")
    for key in ("host_permissions", "optional_host_permissions", "content_scripts", "externally_connectable"):
        if manifest.get(key):
            errors.append(f"'{key}' não deve existir (a extensão só age sob clique, via activeTab).")
    csp = manifest.get("content_security_policy", {}).get("extension_pages", "")
    if "unsafe-eval" in csp or "http" in csp:
        errors.append("CSP não pode conter 'unsafe-eval' nem origens remotas.")

    referenced = [manifest["background"]["service_worker"]]
    referenced += list(manifest.get("icons", {}).values())
    referenced += list(manifest.get("action", {}).get("default_icon", {}).values())
    for rel in referenced:
        if not (ROOT / rel).is_file():
            errors.append(f"arquivo referenciado não existe: {rel}")

    if errors:
        raise SystemExit("Manifest inválido:\n  - " + "\n  - ".join(errors))
    print(f"  manifest OK: {manifest['name']} v{manifest['version']} · permissões {sorted(perms)}")
    return manifest


def audit_sources() -> None:
    problems: list[str] = []
    for rel in PACKAGE_FILES:
        if not rel.endswith((".js", ".html")):
            continue
        text = (ROOT / rel).read_text(encoding="utf-8")
        # ignora comentários de linha para não acusar a própria documentação
        code = "\n".join(re.sub(r"(^|\s)//.*$", "", ln) for ln in text.splitlines())
        for rx, label in FORBIDDEN:
            for m in rx.finditer(code):
                line = code.count("\n", 0, m.start()) + 1
                problems.append(f"{rel}:{line}: {label}")
    if problems:
        raise SystemExit("Auditoria de segurança falhou:\n  - " + "\n  - ".join(problems))
    print("  auditoria OK: sem eval/new Function, sem scripts remotos, sem rede externa")


def package(manifest: dict) -> Path:
    missing = [f for f in PACKAGE_FILES if not (ROOT / f).is_file()]
    if missing:
        raise SystemExit(f"Arquivos ausentes: {missing}")
    DIST.mkdir(exist_ok=True)
    out = DIST / f"CapturaCompletaLocal-v{manifest['version']}.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for rel in PACKAGE_FILES:
            z.write(ROOT / rel, rel)
    print(f"  pacote: {out.relative_to(ROOT)} ({out.stat().st_size / 1024:.1f} KiB)")
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="só valida e audita")
    ap.add_argument("--icons", action="store_true", help="regenera os ícones")
    args = ap.parse_args()

    print("Captura Completa Local — build")
    ensure_icons(force=args.icons)
    manifest = validate_manifest()
    audit_sources()
    if not args.check:
        package(manifest)
    print("Pronto.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
