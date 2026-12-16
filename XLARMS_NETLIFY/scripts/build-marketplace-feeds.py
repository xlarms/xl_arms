#!/usr/bin/env python3
"""Build marketplace product feeds for XL Arms from the local catalog chunks.

Outputs (site root):
  feed-gundeals.xml   gun.deals Offer Feed XML V2
                      (https://gun.deals/content/offer-feed-xml-specification-v2)
  feed-ammoseek.xml   AmmoSeek-style <productlist> feed
                      (AmmoSeek's full spec is issued at Certified Retailer
                      signup; this follows the publicly documented
                      AmmoSeek-compatible format)

Rules: in-stock only, price > 0, dedupe by SKU keeping the highest-stock
record, valid UPC (8/12/13/14 digits with correct check digit) required.
No supplier names, no cost, no stock quantities.
"""
import glob
import json
import os
import re
import sys
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = "https://xlarms.us"
CDN = "https://xlarms-new.b-cdn.net/products"


def load_catalog():
    seen = {}
    for path in glob.glob(os.path.join(ROOT, "data", "full-index-*.json")):
        if "manifest" in path:
            continue
        with open(path) as fh:
            for p in json.load(fh).get("products", []):
                sku = p.get("sku")
                if not sku:
                    continue
                if sku not in seen or (p.get("stock_qty") or 0) > (
                    seen[sku].get("stock_qty") or 0
                ):
                    seen[sku] = p
    return [
        p
        for p in seen.values()
        if (p.get("stock_qty") or 0) > 0 and (p.get("price") or 0) > 0
    ]


def valid_upc(raw):
    u = re.sub(r"\D", "", str(raw or ""))
    if len(u) not in (8, 12, 13, 14) or int(u) == 0:
        return None
    digits = [int(c) for c in u]
    check = digits.pop()
    total = sum(d * (3 if i % 2 == 0 else 1) for i, d in enumerate(reversed(digits)))
    if (10 - total % 10) % 10 != check:
        return None
    return u


def parse_rounds(title):
    """Rounds per package from an ammo title, e.g. '20/1000', '50RD', '100 RND'."""
    t = (title or "").upper()
    m = re.search(r"\b(\d{1,4})\s*/\s*\d{2,5}\b", t)  # 20/1000 = 20 per box
    if m:
        return int(m.group(1))
    m = re.search(r"\b(\d{1,4})\s*(?:RD|RND|ROUNDS?|CT|COUNT)\b", t)
    if m:
        return int(m.group(1))
    m = re.search(r"\b(\d{1,4})\s*(?:BX|BOX)\b", t)
    if m:
        return int(m.group(1))
    return None


def parse_grains(title):
    m = re.search(r"\b(\d{2,3})\s*GR\b", (title or "").upper())
    return int(m.group(1)) if m else None


def product_url(p):
    return f"{SITE}/product.html?sku={p['sku']}"


def image_url(p):
    imgs = p.get("images") or []
    if imgs:
        return imgs[0]
    return f"{CDN}/{p['sku']}/1.jpg"


def is_ammo(p):
    return (p.get("category") or "") == "Ammunition"


def is_magazine(p):
    cat = p.get("category") or ""
    return "Magazine" in cat and "MAG" in (p.get("title") or "").upper()


def el(parent, tag, text):
    if text is None or str(text).strip() == "":
        return None
    e = ET.SubElement(parent, tag)
    e.text = str(text).strip()
    return e


def build_gundeals(products, stats):
    ns = "https://api.gunengine.com/ingest/XMLSchema/feed/v2/offers"
    ET.register_namespace("", ns)
    root = ET.Element(f"{{{ns}}}offers")
    for p in products:
        upc = valid_upc(p.get("upc"))
        if not upc:
            stats["gundeals_skip_upc"] += 1
            continue
        ammo = is_ammo(p)
        rounds = parse_rounds(p.get("title")) if ammo else None
        if ammo and (not p.get("caliber") or not rounds):
            stats["gundeals_skip_ammo_fields"] += 1
            continue
        offer = ET.SubElement(root, f"{{{ns}}}offer")
        el(offer, f"{{{ns}}}upc", upc)
        el(offer, f"{{{ns}}}name", p.get("title"))
        el(offer, f"{{{ns}}}brand", p.get("brand"))
        el(offer, f"{{{ns}}}url", product_url(p))
        el(offer, f"{{{ns}}}availability", "in stock")
        el(offer, f"{{{ns}}}price", f"{p['price']:.2f}")
        el(offer, f"{{{ns}}}imageUrl", image_url(p))
        if ammo:
            spec = ET.SubElement(offer, f"{{{ns}}}ammunition")
            el(spec, f"{{{ns}}}caliber", p.get("caliber"))
            el(spec, f"{{{ns}}}numberOfRounds", rounds)
        elif p.get("is_firearm"):
            spec = ET.SubElement(offer, f"{{{ns}}}firearm")
            model = " ".join(
                x for x in [p.get("brand"), p.get("model")] if x
            ).strip()
            el(spec, f"{{{ns}}}model", model or None)
            el(spec, f"{{{ns}}}type", (p.get("category") or "").lower() or None)
            el(spec, f"{{{ns}}}action", p.get("action"))
            el(spec, f"{{{ns}}}caliber", p.get("caliber"))
        stats["gundeals"] += 1
    return root


def build_ammoseek(products, stats):
    root = ET.Element("productlist", {"retailer": "xlarms.us"})
    for p in products:
        ammo = is_ammo(p)
        mag = is_magazine(p)
        gun = bool(p.get("is_firearm"))
        if not (ammo or mag or gun):
            continue
        upc = valid_upc(p.get("upc"))
        if not upc:
            stats["ammoseek_skip_upc"] += 1
            continue
        if not p.get("brand") or not p.get("caliber"):
            stats["ammoseek_skip_fields"] += 1
            continue
        rounds = parse_rounds(p.get("title")) if ammo else None
        if ammo and not rounds:
            stats["ammoseek_skip_rounds"] += 1
            continue
        capacity = p.get("capacity") or 0
        if mag and not (isinstance(capacity, (int, float)) and capacity > 0):
            stats["ammoseek_skip_capacity"] += 1
            continue
        prod = ET.SubElement(root, "product")
        el(prod, "type", "ammunition" if ammo else "magazine" if mag else "firearm")
        el(prod, "title", p.get("title"))
        el(prod, "url", product_url(p))
        el(prod, "price", f"{p['price']:.2f}")
        el(prod, "brand", p.get("brand"))
        el(prod, "caliber", p.get("caliber"))
        if ammo:
            el(prod, "numrounds", rounds)
            el(prod, "grains", parse_grains(p.get("title")))
            el(prod, "bullettype", p.get("type"))
        if mag:
            el(prod, "capacity", int(capacity))
        if gun:
            el(prod, "model", p.get("model"))
            el(prod, "action", p.get("action"))
            if p.get("barrel_in"):
                el(prod, "barrel_length", p.get("barrel_in"))
        el(prod, "upc", upc)
        el(prod, "image", image_url(p))
        el(prod, "available", "yes")
        el(prod, "retailer_sku", p["sku"])
        stats["ammoseek"] += 1
        stats[f"ammoseek_{'ammo' if ammo else 'mag' if mag else 'gun'}"] += 1
    return root


def write_xml(root, filename):
    ET.indent(root, space="  ")
    tree = ET.ElementTree(root)
    path = os.path.join(ROOT, filename)
    tree.write(path, encoding="UTF-8", xml_declaration=True)
    # validate by re-parsing
    ET.parse(path)
    return path, os.path.getsize(path)


def main():
    products = load_catalog()
    stats = {k: 0 for k in [
        "gundeals", "gundeals_skip_upc", "gundeals_skip_ammo_fields",
        "ammoseek", "ammoseek_ammo", "ammoseek_mag", "ammoseek_gun",
        "ammoseek_skip_upc", "ammoseek_skip_fields",
        "ammoseek_skip_rounds", "ammoseek_skip_capacity",
    ]}
    print(f"in-stock priced products: {len(products)}")
    for name, builder in [("feed-gundeals.xml", build_gundeals),
                          ("feed-ammoseek.xml", build_ammoseek)]:
        path, size = write_xml(builder(products, stats), name)
        print(f"{name}: {size} bytes -> {path}")
    for k, v in stats.items():
        print(f"{k}: {v}")


if __name__ == "__main__":
    main()
