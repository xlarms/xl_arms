// og-preview.js — Netlify Edge Function (added 2026-11-18)
//
// Serves Open Graph tags to social/messaging crawlers (WhatsApp, Facebook,
// Telegram, X, LinkedIn, Slack, Discord) so a shared product link previews
// with the actual product photo, name and price instead of the generic
// "Product — XL Arms" card with no image.
//
// Why this exists: product.html is a static shell — the product title, price
// and photo are rendered by JavaScript after load. Crawlers do not run JS,
// so they only ever saw the generic <title> and no image. This function
// runs ONLY for crawler user-agents; normal browsers pass through untouched
// via context.next() with no extra work and no added latency.
//
// How it works: for a crawler requesting /product.html?sku=XXX (or
// /product?sku=XXX), fetch the product from the live SKU API, then return
// the same page with og: / twitter: meta tags injected into <head> and the
// <title> replaced with the product name + price. Any failure (no SKU, API
// down, product not found, no </head>) returns the page untouched.

const CRAWLER_SIGNS = [
  "whatsapp",
  "facebookexternalhit",
  "twitterbot",
  "telegrambot",
  "linkedinbot",
  "slackbot",
  "discordbot",
  "skypeuripreview",
  "pinterest",
  "googlebot",
];

const SITE_URL = "https://xlarms.us";
const CDN = "https://xlarms-new.b-cdn.net";
const FALLBACK_IMAGE = SITE_URL + "/images/logo.png";

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function priceText(price) {
  if (typeof price !== "number" || !isFinite(price)) return "";
  const fixed = price.toFixed(2);
  return "$" + (fixed.endsWith(".00") ? fixed.slice(0, -3) : fixed);
}

function pickImage(product, sku) {
  const imgs = product.images;
  if (Array.isArray(imgs) && imgs[0] && String(imgs[0]).startsWith("http")) {
    return imgs[0];
  }
  const hi = product.hires;
  if (Array.isArray(hi) && hi[0] && String(hi[0]).startsWith("http")) {
    return hi[0];
  }
  // No usable image in the record: most products still have a hi-res photo
  // on the CDN even when the standard one is missing (the record then holds
  // a placeholder). If the hi-res file 404s, the preview simply shows no
  // image — title/description still render.
  if (Array.isArray(imgs) && imgs[0]) {
    return CDN + "/products-hi/" + encodeURIComponent(sku) + "/1.jpg";
  }
  return FALLBACK_IMAGE;
}

export default async (request, context) => {
  const ua = (request.headers.get("user-agent") || "").toLowerCase();
  if (!CRAWLER_SIGNS.some((sig) => ua.includes(sig))) {
    return context.next();
  }

  const url = new URL(request.url);
  const sku = (url.searchParams.get("sku") || "").trim().toUpperCase();
  if (!sku) return context.next();

  let product = null;
  try {
    const apiUrl = new URL("/api/products?sku=" + encodeURIComponent(sku), url.origin);
    const res = await fetch(apiUrl.toString(), {
      headers: { accept: "application/json" },
    });
    if (res.ok) {
      const data = await res.json();
      product = data && Array.isArray(data.products) ? data.products[0] : null;
    }
  } catch {
    return context.next();
  }
  if (!product || !product.title) return context.next();

  const price = priceText(product.price);
  const inStock =
    typeof product.stock_qty === "number" ? product.stock_qty > 0 : true;
  const title = price ? product.title + " — " + price : product.title;
  const desc = inStock
    ? title +
      " at XL Arms, Norcross, GA. Call (678) 691-6375 to order. Firearms ship to your FFL."
    : product.title +
      " is out of stock at XL Arms — sign up on the page to be notified when it is back.";
  const image = pickImage(product, sku);
  const pageUrl = SITE_URL + "/product.html?sku=" + encodeURIComponent(sku);

  const tags = [
    '<meta name="description" content="' + esc(desc) + '">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="XL Arms">',
    '<meta property="og:title" content="' + esc(title) + ' | XL Arms">',
    '<meta property="og:description" content="' + esc(desc) + '">',
    '<meta property="og:url" content="' + esc(pageUrl) + '">',
    '<meta property="og:image" content="' + esc(image) + '">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + esc(title) + ' | XL Arms">',
    '<meta name="twitter:description" content="' + esc(desc) + '">',
    '<meta name="twitter:image" content="' + esc(image) + '">',
  ].join("\n");

  const response = await context.next();
  const html = await response.text();
  if (!html.includes("</head>")) return response;
  let out = html.replace(
    /<title>[^<]*<\/title>/,
    "<title>" + esc(title) + " | XL Arms</title>",
  );
  // product.html ships generic description/og tags (2026-12-16 canonical
  // fix added og:url). Strip them so crawlers see exactly one of each,
  // carrying this product's name, price and photo.
  out = out.replace(
    /<meta\s+(?:name="description"|property="og:[^"]*"|name="twitter:[^"]*")[^>]*>\s*/g,
    "",
  );
  out = out.replace("</head>", tags + "\n</head>");
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(out, { status: response.status, headers });
};
