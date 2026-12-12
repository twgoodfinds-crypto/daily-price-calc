#!/usr/bin/env python3
"""Safely refresh Coupang prices across the full products.json catalog without overwriting curated specs/copy.

Multi-tier matching strategy:
1. Bulk zero-search-quota pools: Goldbox + Taiwan bestcategories (matches any product_id across the entire catalog).
2. Curated overrides from scripts/price_sources.json (custom search queries, required_tokens, and price bounds).
3. Round-robin auto-search probes for remaining unmatched catalog items (stalest-probed first, rate-limit safe).
4. Health & suspected-delisted tracking persisted to scripts/price_health.json.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

PROJECT_ROOT = Path(__file__).resolve().parent.parent
PRODUCTS_PATH = PROJECT_ROOT / "src" / "data" / "products.json"
SOURCES_PATH = Path(__file__).resolve().parent / "price_sources.json"
URL_MAP_PATH = Path(__file__).resolve().parent / ".url_map.json"
PRICE_HEALTH_PATH = Path(__file__).resolve().parent / "price_health.json"

TAIPEI_TZ = timezone(timedelta(hours=8))
DEFAULT_DOMAIN = "https://api-gateway.tw.coupang.com"

# All 15 valid Coupang Taiwan bestcategories (1001–1015), covering household, baby, food,
# beauty, appliances, toys/gifts, office, pet, and health supplements (1014).
DEFAULT_BESTCATEGORIES: tuple[str, ...] = tuple(str(cid) for cid in range(1001, 1016))

AUTO_PRICE_MIN_RATIO = 0.60
AUTO_PRICE_MAX_RATIO = 1.65
DEFAULT_SEARCH_BATCH_SIZE = 40
DEFAULT_SEARCH_DELAY_SECONDS = 0.4
DEFAULT_DELISTED_THRESHOLD = 3

_QUERY_NOISE_RE = re.compile(
    r"台灣公司貨|原廠公司貨|韓國原廠直供|韓國直供|官方直營|原廠保固|限量\s*\d+\+\d+套裝|"
    r"箱購|多入組|超值組|組合裝|經濟包|分享箱|分享包|補充包|家庭號|量販包"
)
_BRACKET_TAIL_RE = re.compile(r"[（(][^()（）]*[）)]")
_BRAND_SKIP_SET = frozenset({"未標示", "無名", "無品牌", "綜合品牌", "unknown", ""})


class CoupangRateLimitError(RuntimeError):
    """Raised when Coupang Partners API rejects a request due to rate limiting (HTTP 429)."""


@dataclass(frozen=True)
class CoupangCandidate:
    product_id: str
    product_name: str
    price: int
    product_image: str = ""


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def parse_env_file(env_path: Path) -> dict[str, str]:
    """Minimal .env parser using only stdlib so CI requires zero pip packages."""
    if not env_path.is_file():
        return {}
    parsed: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if not key:
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        if value:
            parsed[key] = value
    return parsed


def load_coupang_credentials(project_root: Path) -> tuple[str, str, str]:
    """Load COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY from env or local .env files."""
    merged: dict[str, str] = {}
    for candidate in (
        project_root.parent / "Coupang_Affiliate" / ".env",
        project_root / ".env",
    ):
        merged.update(parse_env_file(candidate))

    access_key = (os.environ.get("COUPANG_ACCESS_KEY") or merged.get("COUPANG_ACCESS_KEY", "")).strip()
    secret_key = (os.environ.get("COUPANG_SECRET_KEY") or merged.get("COUPANG_SECRET_KEY", "")).strip()
    domain = (
        os.environ.get("COUPANG_API_DOMAIN")
        or merged.get("COUPANG_API_DOMAIN")
        or DEFAULT_DOMAIN
    ).strip().rstrip("/")
    return access_key, secret_key, domain


def sign_coupang_request(method: str, path_and_query: str, access_key: str, secret_key: str) -> str:
    if "?" in path_and_query:
        path, query = path_and_query.split("?", 1)
    else:
        path, query = path_and_query, ""
    timestamp = time.strftime("%y%m%dT%H%M%SZ", time.gmtime())
    message = f"{timestamp}{method.upper()}{path}{query}"
    signature = hmac.new(
        secret_key.encode("utf-8"),
        message.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return (
        f"CEA algorithm=HmacSHA256, "
        f"access-key={access_key}, "
        f"signed-date={timestamp}, "
        f"signature={signature}"
    )


def coupang_get_json(
    domain: str,
    path: str,
    query_params: dict[str, Any],
    access_key: str,
    secret_key: str,
) -> dict[str, Any]:
    filtered = {k: v for k, v in query_params.items() if v is not None and v != ""}
    path_and_query = f"{path}?{urllib.parse.urlencode(filtered)}" if filtered else path
    headers = {
        "Authorization": sign_coupang_request("GET", path_and_query, access_key, secret_key),
        "Content-Type": "application/json;charset=UTF-8",
        "X-MARKET": "TW",
    }
    req = urllib.request.Request(f"{domain}{path_and_query}", headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:300]
        if exc.code == 429 or "too many" in body.lower() or "rate limit" in body.lower():
            raise CoupangRateLimitError(f"Coupang API HTTP {exc.code} rate limit at {path}: {body}") from exc
        raise RuntimeError(f"Coupang API HTTP {exc.code} at {path}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error calling Coupang API {path}: {exc}") from exc

    r_code = str(payload.get("rCode", "0"))
    if r_code != "0":
        r_msg = str(payload.get("rMessage", ""))
        if "429" in r_code or "limit" in r_msg.lower() or "too many" in r_msg.lower():
            raise CoupangRateLimitError(f"Coupang API rCode={r_code} rate limit at {path}: {r_msg}")
        raise RuntimeError(f"Coupang API rCode={r_code} at {path}: {r_msg}")
    return payload


def extract_candidates(payload: dict[str, Any]) -> list[CoupangCandidate]:
    data = payload.get("data")
    rows: list[dict[str, Any]] = []
    if isinstance(data, list):
        rows = [r for r in data if isinstance(r, dict)]
    elif isinstance(data, dict):
        for key in ("result", "productData", "products", "items"):
            nested = data.get(key)
            if isinstance(nested, list):
                rows = [r for r in nested if isinstance(r, dict)]
                break

    out: list[CoupangCandidate] = []
    for raw in rows:
        pid = str(raw.get("productId") or "").strip()
        name = str(raw.get("productName") or "").strip()
        raw_img = str(raw.get("productImage") or "").strip()
        if raw_img.startswith("//"):
            raw_img = f"https:{raw_img}"
        raw_price = raw.get("productPrice")
        try:
            price = int(round(float(raw_price)))
        except (TypeError, ValueError):
            continue
        if pid and name and price > 0:
            out.append(
                CoupangCandidate(
                    product_id=pid,
                    product_name=name,
                    price=price,
                    product_image=raw_img,
                )
            )
    return out


def fetch_source_pool(
    source_type: str,
    source_arg: str,
    domain: str,
    access_key: str,
    secret_key: str,
) -> list[CoupangCandidate]:
    if source_type == "bestcategories":
        path = f"/v2/providers/affiliate_open_api/apis/openapi/v1/products/bestcategories/{source_arg}"
        payload = coupang_get_json(domain, path, {"limit": 100, "imageSize": "512x512"}, access_key, secret_key)
        return extract_candidates(payload)
    if source_type == "goldbox":
        path = "/v2/providers/affiliate_open_api/apis/openapi/v1/products/goldbox"
        payload = coupang_get_json(domain, path, {"imageSize": "512x512"}, access_key, secret_key)
        return extract_candidates(payload)
    if source_type == "search":
        path = "/v2/providers/affiliate_open_api/apis/openapi/v1/products/search"
        payload = coupang_get_json(
            domain,
            path,
            {"keyword": source_arg, "limit": 10, "imageSize": "512x512"},
            access_key,
            secret_key,
        )
        return extract_candidates(payload)
    raise ValueError(f"Unsupported source_type: {source_type}")


def load_url_map_slug_to_pid(url_map_path: Path = URL_MAP_PATH) -> dict[str, str]:
    """Load optional local scripts/.url_map.json fallback mapping slug -> Coupang product_id."""
    if not url_map_path.is_file():
        return {}
    try:
        raw = json.loads(url_map_path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}
    if not isinstance(raw, dict):
        return {}

    slug_to_pid: dict[str, str] = {}
    for key, slug in raw.items():
        if not isinstance(key, str) or not isinstance(slug, str) or not slug.strip():
            continue
        if key.startswith("pid:"):
            pid = key[4:].strip()
            if pid:
                slug_to_pid.setdefault(slug.strip(), pid)
    for key, slug in raw.items():
        if not isinstance(key, str) or not isinstance(slug, str) or not slug.strip():
            continue
        match = re.search(r"/products/(\d+)", key)
        if match:
            slug_to_pid.setdefault(slug.strip(), match.group(1))
    return slug_to_pid


def resolve_product_id(
    item: dict[str, Any],
    spec: dict[str, Any] | None,
    url_map_slug_to_pid: dict[str, str],
) -> str:
    direct = str(item.get("coupang_product_id") or "").strip()
    if direct:
        return direct
    if spec and str(spec.get("product_id") or "").strip():
        return str(spec["product_id"]).strip()
    slug = str(item.get("slug") or "").strip()
    return url_map_slug_to_pid.get(slug, "")


def _extract_primary_brand_token(brand: str) -> str:
    cleaned = (brand or "").strip()
    if cleaned.lower() in _BRAND_SKIP_SET:
        return ""
    # For bilingual brands like "Lenor 蘭諾" or "花仙子 Farcent", keep Chinese token if present,
    # otherwise keep the full English brand (e.g. "SPORTS RESEARCH", "Torriden").
    cjk_parts = re.findall(r"[\u4e00-\u9fff]{2,}", cleaned)
    if cjk_parts:
        return cjk_parts[0]
    return re.sub(r"\s+", " ", cleaned)[:20].strip()


def build_auto_search_query(item: dict[str, Any]) -> str:
    """Build a concise Coupang TW search keyword from a catalog item's brand & name."""
    raw_brand = str(item.get("brand") or "").strip()
    raw_name = str(item.get("name") or "").strip()

    brand_tok = _extract_primary_brand_token(raw_brand)
    # Strip trailing parenthesized spec & noisy commercial modifiers so search doesn't over-constrain.
    name_clean = _BRACKET_TAIL_RE.sub(" ", raw_name)
    name_clean = _QUERY_NOISE_RE.sub(" ", name_clean)
    name_clean = re.sub(r"[【】\[\]「」『』/\\|+＋•·・,，。:：!！?？]+", " ", name_clean)
    name_clean = re.sub(r"\s+", " ", name_clean).strip()

    if not name_clean:
        name_clean = re.sub(r"\s+", " ", raw_name).strip()

    # Keep first ~22 chars of cleaned name without cutting an ASCII word in half.
    tokens = name_clean.split(" ")
    selected: list[str] = []
    if brand_tok and brand_tok.lower() not in name_clean.lower():
        selected.append(brand_tok)

    budget = 28
    current_len = sum(len(t) for t in selected) + max(0, len(selected) - 1)
    for tok in tokens:
        if not tok:
            continue
        if brand_tok and tok.lower() == brand_tok.lower() and selected:
            continue
        add_len = len(tok) + (1 if selected else 0)
        if selected and current_len + add_len > budget:
            if len(selected) == 1 and len(tok) > 10:
                selected.append(tok[:12])
            break
        selected.append(tok)
        current_len += add_len

    query = " ".join(selected).strip()
    return query[:36].strip() or raw_name[:28].strip()


def pick_matching_candidate(
    pool: list[CoupangCandidate],
    spec: dict[str, Any],
    current_price: int,
    *,
    allow_deep_promo: bool = False,
) -> tuple[CoupangCandidate | None, str]:
    """Match a CoupangCandidate using explicit price_sources.json spec.

    Returns (candidate_or_None, rejection_reason).
    """
    target_pid = str(spec["product_id"]).strip()
    tokens = [str(t).strip().lower() for t in spec.get("required_tokens", []) if str(t).strip()]
    min_price = int(spec.get("min_price", 1))
    if allow_deep_promo and tokens:
        # 大促或限時特賣時只要包數/規格關鍵字完全吻合，放寬最低價下限以捕捉深折活動價
        min_price = max(30, int(min_price * 0.72))
    max_price = int(spec.get("max_price", 999999))

    pid_hits = [cand for cand in pool if cand.product_id == target_pid]
    if not pid_hits:
        return None, ""

    matches: list[CoupangCandidate] = []
    saw_price_out_of_range = False
    for cand in pid_hits:
        lowered_name = cand.product_name.lower()
        if any(tok not in lowered_name for tok in tokens):
            continue
        if not (min_price <= cand.price <= max_price):
            saw_price_out_of_range = True
            continue
        matches.append(cand)

    if not matches:
        return None, ("price_guard_skipped" if saw_price_out_of_range else "token_mismatch")

    matches.sort(key=lambda c: abs(c.price - current_price))
    return matches[0], ""


def pick_auto_matching_candidate(
    pool: list[CoupangCandidate],
    target_pid: str,
    current_price: int,
) -> tuple[CoupangCandidate | None, str]:
    """Match an auto-tracked product by exact product_id with a safe price ratio guardrail."""
    pid_hits = [cand for cand in pool if cand.product_id == target_pid]
    if not pid_hits:
        return None, ""

    if current_price > 0:
        min_price = max(25, int(round(current_price * AUTO_PRICE_MIN_RATIO)))
        max_price = max(current_price + 100, int(round(current_price * AUTO_PRICE_MAX_RATIO)))
    else:
        min_price, max_price = 1, 999999

    safe_hits = [cand for cand in pid_hits if min_price <= cand.price <= max_price]
    if not safe_hits:
        return None, "price_guard_skipped"

    safe_hits.sort(key=lambda c: abs(c.price - current_price))
    return safe_hits[0], ""


def save_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f"{path.suffix}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def load_price_health(path: Path = PRICE_HEALTH_PATH) -> dict[str, dict[str, Any]]:
    if not path.is_file():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}
    items = doc.get("items") if isinstance(doc, dict) else None
    if not isinstance(items, dict):
        return {}
    return {str(k): dict(v) for k, v in items.items() if isinstance(v, dict)}


def _parse_taipei_ts(raw: str | None) -> datetime | None:
    if not raw:
        return None
    text = raw.strip()
    for fmt in ("%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M", "%Y-%m-%d"):
        try:
            dt_obj = datetime.strptime(text[: len(fmt) + 2].strip(), fmt)
            return dt_obj.replace(tzinfo=TAIPEI_TZ)
        except ValueError:
            continue
    match = re.match(r"^(\d{4})[-/](\d{2})[-/](\d{2})(?:[T\s](\d{2}):(\d{2}))?", text)
    if match:
        y, mo, d = int(match.group(1)), int(match.group(2)), int(match.group(3))
        hh = int(match.group(4) or 0)
        mm = int(match.group(5) or 0)
        try:
            return datetime(y, mo, d, hh, mm, tzinfo=TAIPEI_TZ)
        except ValueError:
            return None
    return None


def _apply_matched_candidate(
    item: dict[str, Any],
    match: CoupangCandidate,
    *,
    in_goldbox: bool,
    today_str: str,
    checked_at_str: str,
    promo_1d_str: str,
    promo_3d_str: str,
    promo_label_override: str,
    touch_date: bool,
    touch_checked_at: bool,
    refresh_images: bool,
) -> tuple[bool, bool]:
    """Apply a verified Coupang candidate to a product dict.

    Returns (item_updated, price_changed).
    """
    slug = str(item.get("slug", ""))
    cur_price = int(item.get("coupang_price", 0))
    cur_image = str(item.get("image_url") or "").strip()
    item_updated = False
    price_changed = False

    if match.price != cur_price:
        dropped = match.price < cur_price
        drop_pct = ((cur_price - match.price) / cur_price) if cur_price > 0 else 0.0
        print(f"🔄 [{slug}] NT${cur_price} -> NT${match.price} ({match.product_name})")
        if dropped and (drop_pct >= 0.03 or (cur_price - match.price) >= 15 or in_goldbox):
            item["previous_price"] = cur_price
            item["promo_tag"] = promo_label_override or ("Goldbox 限時特賣" if in_goldbox else "限時降價")
            item["promo_until"] = promo_1d_str if in_goldbox else promo_3d_str
        elif not dropped:
            item.pop("previous_price", None)
            item.pop("promo_tag", None)
            item.pop("promo_until", None)

        item["coupang_price"] = match.price
        if int(item.get("regular_price", 0)) <= match.price:
            item["regular_price"] = int(round(match.price * 1.2))
        if match.product_image:
            item["image_url"] = match.product_image
        item["updated_at"] = today_str
        item["checked_at"] = checked_at_str
        item_updated = True
        price_changed = True
    else:
        expected_gold_tag = promo_label_override or "Goldbox 限時特賣"
        if in_goldbox and item.get("promo_tag") != expected_gold_tag:
            item["promo_tag"] = expected_gold_tag
            item["promo_until"] = promo_1d_str
            print(f"🔥 [{slug}] 標記今日 Goldbox 限時特賣 (NT${cur_price})")
            item_updated = True
        elif not in_goldbox and item.get("promo_until") and str(item["promo_until"]) < today_str:
            item.pop("previous_price", None)
            item.pop("promo_tag", None)
            item.pop("promo_until", None)
            print(f"🧹 [{slug}] 清除已逾期活動標籤")
            item_updated = True

        if not cur_image and match.product_image:
            print(f"🖼️  [{slug}] 補上商品圖片網址")
            item["image_url"] = match.product_image
            item_updated = True
        elif refresh_images and match.product_image and match.product_image != cur_image:
            print(f"🖼️  [{slug}] 同步更新商品圖片網址")
            item["image_url"] = match.product_image
            item_updated = True
        if touch_date and (
            item.get("updated_at") != today_str or item.get("checked_at") != checked_at_str
        ):
            item["updated_at"] = today_str
            item["checked_at"] = checked_at_str
            item_updated = True
        elif touch_checked_at and item.get("checked_at") != checked_at_str:
            item["checked_at"] = checked_at_str
            item_updated = True

    return item_updated, price_changed


def _write_github_step_summary(
    summary: dict[str, Any],
    price_changes: list[str],
    suspected_delisted: list[dict[str, Any]],
) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    if not summary_path:
        return
    lines = [
        "### 📊 酷澎全站自動核價摘要",
        "",
        f"- **全站商品**：{summary['total_products']} 款（具 `product_id`：{summary['with_product_id']} 款）",
        f"- **本次成功核對**：{summary['matched_this_run']} 款（熱銷榜／Goldbox：{summary['matched_via_bulk']}，搜尋補查：{summary['matched_via_search']}）",
        f"- **本次價格異動**：{summary['price_changed_this_run']} 款",
        f"- **全站新鮮度**：24 小時內已核對 **{summary['checked_within_24h']}** 款｜72 小時內已核對 **{summary['checked_within_72h']}** 款",
        f"- **搜尋 API 呼叫**：{summary['search_queries_used']} 次{'（觸發限流已提前停止）' if summary['rate_limited'] else ''}",
        f"- **疑似下架／久未命中**：{summary['suspected_delisted_count']} 款",
        "",
    ]
    if price_changes:
        lines.append("#### 🔄 價格異動明細")
        lines.extend(f"- {row}" for row in price_changes[:30])
        lines.append("")
    if suspected_delisted:
        lines.append("#### ⚠️ 疑似下架／連續搜尋未命中商品（可考慮清理）")
        lines.append("| 商品 | 最後核對 | 連續未命中 | 連結 |")
        lines.append("| :--- | :--- | :---: | :--- |")
        for row in suspected_delisted[:30]:
            title = f"{row.get('brand', '')} {row.get('name', '')}".strip()
            lines.append(
                f"| `{row['slug']}` {title} | {row.get('last_checked_at') or '-'} | "
                f"{row.get('miss_streak', 0)} 次 | [酷澎]({row.get('coupang_affiliate_url', '')}) |"
            )
        lines.append("")
    try:
        with Path(summary_path).open("a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
    except OSError:
        pass


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="全站自動更新 daily-price-calc 酷澎售價並追蹤疑似下架品")
    parser.add_argument("--dry-run", action="store_true", help="僅預覽價格差異與核價統計，不寫入檔案")
    parser.add_argument(
        "--touch-date",
        action="store_true",
        help="即使價格無變動，也為成功比對到的商品刷新 updated_at 與 checked_at",
    )
    parser.add_argument(
        "--touch-checked-at",
        action="store_true",
        help="即使價格無變動，也為成功核對到的商品刷新 checked_at 時間（不更動 updated_at，避免誤標今日新增）",
    )
    parser.add_argument(
        "--refresh-images",
        action="store_true",
        help="一併將所有比對到的商品 image_url 同步成 API 最新回傳的圖片網址",
    )
    parser.add_argument(
        "--promo-label",
        default="",
        help="指定大檔降價時的活動標籤（例如：黑五特價、雙12特價；也可由 COUPANG_PROMO_LABEL 環境變數帶入）",
    )
    parser.add_argument(
        "--search-batch-size",
        type=int,
        default=DEFAULT_SEARCH_BATCH_SIZE,
        help=f"每次執行針對未上熱銷榜商品的分批輪詢搜尋上限（預設：{DEFAULT_SEARCH_BATCH_SIZE}；設為 0 可停用自動補搜）",
    )
    parser.add_argument(
        "--search-delay",
        type=float,
        default=DEFAULT_SEARCH_DELAY_SECONDS,
        help=f"兩次搜尋 API 請求之間的間隔秒數（預設：{DEFAULT_SEARCH_DELAY_SECONDS}s）",
    )
    parser.add_argument(
        "--delisted-threshold",
        type=int,
        default=DEFAULT_DELISTED_THRESHOLD,
        help=f"連續幾次主動搜尋未命中即列入疑似下架清單（預設：{DEFAULT_DELISTED_THRESHOLD}）",
    )
    parser.add_argument(
        "--bestcategories",
        default="",
        help="覆蓋預設掃描的酷澎 bestcategories 分類代碼（逗號分隔）",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    _configure_stdio_utf8()
    args = build_arg_parser().parse_args(argv)
    promo_label_override = (args.promo_label or os.environ.get("COUPANG_PROMO_LABEL", "")).strip()
    search_batch_size = max(0, int(args.search_batch_size))
    search_delay = max(0.0, float(args.search_delay))
    delisted_threshold = max(1, int(args.delisted_threshold))

    access_key, secret_key, domain = load_coupang_credentials(PROJECT_ROOT)
    if not access_key or not secret_key:
        print(
            "❌ 缺少 COUPANG_ACCESS_KEY 或 COUPANG_SECRET_KEY。\n"
            "   若在 GitHub Actions 執行，請到 Repo Settings -> Secrets and variables -> Actions 新增這兩個 Secret。",
            file=sys.stderr,
        )
        return 1

    products: list[dict[str, Any]] = json.loads(PRODUCTS_PATH.read_text(encoding="utf-8"))
    sources: list[dict[str, Any]] = (
        json.loads(SOURCES_PATH.read_text(encoding="utf-8")) if SOURCES_PATH.is_file() else []
    )
    source_by_slug = {str(item["slug"]): item for item in sources if item.get("slug")}
    url_map_slug_to_pid = load_url_map_slug_to_pid(URL_MAP_PATH)
    prev_health = load_price_health(PRICE_HEALTH_PATH)

    now_taipei = datetime.now(TAIPEI_TZ)
    today_date = now_taipei.date()
    today_str = today_date.isoformat()
    checked_at_str = now_taipei.strftime("%Y-%m-%d %H:%M")
    promo_3d_str = (today_date + timedelta(days=3)).isoformat()
    promo_1d_str = (today_date + timedelta(days=1)).isoformat()

    # Build category list: default TW categories + any extra bestcategories referenced in price_sources.json
    if args.bestcategories.strip():
        bestcat_ids = [c.strip() for c in args.bestcategories.split(",") if c.strip()]
    else:
        bestcat_set: list[str] = list(DEFAULT_BESTCATEGORIES)
        for spec in sources:
            if str(spec.get("source_type")) == "bestcategories":
                cid = str(spec.get("source_arg") or "").strip()
                if cid and cid not in bestcat_set:
                    bestcat_set.append(cid)
        bestcat_ids = bestcat_set

    # ------------------------------------------------------------------
    # Tier 1: Fetch bulk zero-search-quota pools (Goldbox + bestcategories)
    # ------------------------------------------------------------------
    goldbox_pool: list[CoupangCandidate] = []
    bulk_sources_succeeded = 0
    try:
        goldbox_pool = fetch_source_pool("goldbox", "goldbox", domain, access_key, secret_key)
        bulk_sources_succeeded += 1
        print(f"⚡ Goldbox 撈取成功：{len(goldbox_pool)} 筆")
    except Exception as exc:  # noqa: BLE001
        print(f"⚠️  查詢 goldbox 失敗：{exc}")

    goldbox_by_pid: dict[str, list[CoupangCandidate]] = {}
    for cand in goldbox_pool:
        goldbox_by_pid.setdefault(cand.product_id, []).append(cand)

    bulk_by_pid: dict[str, list[tuple[str, CoupangCandidate]]] = {}
    for cid in bestcat_ids:
        try:
            cat_pool = fetch_source_pool("bestcategories", cid, domain, access_key, secret_key)
            bulk_sources_succeeded += 1
            for cand in cat_pool:
                bulk_by_pid.setdefault(cand.product_id, []).append((f"bestcategories:{cid}", cand))
            print(f"📦 bestcategories:{cid} 撈取成功：{len(cat_pool)} 筆")
        except CoupangRateLimitError as exc:
            print(f"⏳ bestcategories:{cid} 遇限流：{exc}")
            break
        except Exception as exc:  # noqa: BLE001
            print(f"⚠️  查詢 bestcategories:{cid} 略過：{exc}")

    # Search cache shared across Tier 2 & Tier 3; every search hit also enriches search_by_pid!
    search_pool_cache: dict[str, list[CoupangCandidate]] = {}
    search_by_pid: dict[str, list[tuple[str, CoupangCandidate]]] = {}
    search_queries_used = 0
    rate_limited = False

    def run_search_query(keyword: str) -> tuple[list[CoupangCandidate], bool]:
        """Run a Coupang search query (cached). Returns (candidates, ok_without_error)."""
        nonlocal search_queries_used, rate_limited
        norm_kw = re.sub(r"\s+", " ", keyword).strip()
        if not norm_kw:
            return [], False
        if norm_kw in search_pool_cache:
            return search_pool_cache[norm_kw], True
        if rate_limited:
            return [], False
        if search_queries_used > 0 and search_delay > 0:
            time.sleep(search_delay)
        try:
            cands = fetch_source_pool("search", norm_kw, domain, access_key, secret_key)
            search_queries_used += 1
            search_pool_cache[norm_kw] = cands
            for cand in cands:
                search_by_pid.setdefault(cand.product_id, []).append((f"search:{norm_kw}", cand))
            return cands, True
        except CoupangRateLimitError as exc:
            rate_limited = True
            print(f"⏳ 搜尋 API 觸發限流（已執行 {search_queries_used} 次搜尋），本次提前結束補搜：{exc}")
            return [], False
        except Exception as exc:  # noqa: BLE001
            print(f"⚠️  搜尋 '{norm_kw}' 失敗：{exc}")
            return [], False

    def match_from_candidates(
        cands: list[CoupangCandidate],
        *,
        pid: str,
        spec: dict[str, Any] | None,
        cur_price: int,
        allow_deep_promo: bool,
    ) -> tuple[CoupangCandidate | None, str]:
        if spec is not None:
            return pick_matching_candidate(cands, spec, cur_price, allow_deep_promo=allow_deep_promo)
        return pick_auto_matching_candidate(cands, pid, cur_price)

    # Resolve product_ids & prepare health records
    next_health: dict[str, dict[str, Any]] = {}
    item_pids: dict[str, str] = {}
    with_pid_count = 0
    for item in products:
        slug = str(item.get("slug", "")).strip()
        spec = source_by_slug.get(slug)
        pid = resolve_product_id(item, spec, url_map_slug_to_pid)
        item_pids[slug] = pid
        if pid:
            with_pid_count += 1
            if not item.get("coupang_product_id"):
                item["coupang_product_id"] = pid
        old_rec = prev_health.get(slug, {})
        next_health[slug] = {
            "product_id": pid,
            "last_hit_at": str(old_rec.get("last_hit_at") or item.get("checked_at") or ""),
            "last_hit_source": str(old_rec.get("last_hit_source") or ""),
            "last_probed_at": str(old_rec.get("last_probed_at") or ""),
            "miss_streak": int(old_rec.get("miss_streak") or 0),
            "last_query": str(old_rec.get("last_query") or ""),
            "last_status": str(old_rec.get("last_status") or ""),
        }

    matched_slugs: set[str] = set()
    matched_via_bulk = 0
    matched_via_search = 0
    changed_count = 0
    price_changed_count = 0
    price_change_notes: list[str] = []
    products_file_dirty = False

    def record_match(
        item: dict[str, Any],
        match: CoupangCandidate,
        *,
        in_goldbox: bool,
        source_label: str,
        via_bulk: bool,
        query_used: str = "",
    ) -> None:
        nonlocal matched_via_bulk, matched_via_search, changed_count, price_changed_count, products_file_dirty
        slug = str(item.get("slug", ""))
        cur_price = int(item.get("coupang_price", 0))
        updated, price_changed = _apply_matched_candidate(
            item,
            match,
            in_goldbox=in_goldbox,
            today_str=today_str,
            checked_at_str=checked_at_str,
            promo_1d_str=promo_1d_str,
            promo_3d_str=promo_3d_str,
            promo_label_override=promo_label_override,
            touch_date=args.touch_date,
            touch_checked_at=args.touch_checked_at,
            refresh_images=args.refresh_images,
        )
        if updated:
            changed_count += 1
            products_file_dirty = True
        if price_changed:
            price_changed_count += 1
            price_change_notes.append(f"`{slug}` {item.get('brand', '')} {item.get('name', '')}: NT${cur_price} → NT${match.price}")

        matched_slugs.add(slug)
        if via_bulk:
            matched_via_bulk += 1
        else:
            matched_via_search += 1

        rec = next_health[slug]
        rec["last_hit_at"] = checked_at_str
        rec["last_hit_source"] = source_label
        rec["last_probed_at"] = checked_at_str
        rec["miss_streak"] = 0
        rec["last_status"] = "matched"
        if query_used:
            rec["last_query"] = query_used

    # ------------------------------------------------------------------
    # Pass 1: Match ALL 279 items against Goldbox + Bestcategories pools
    # ------------------------------------------------------------------
    for item in products:
        slug = str(item.get("slug", ""))
        pid = item_pids.get(slug, "")
        if not pid:
            continue
        spec = source_by_slug.get(slug)
        cur_price = int(item.get("coupang_price", 0))

        gb_cands = goldbox_by_pid.get(pid, [])
        gb_match, gb_reason = (
            match_from_candidates(gb_cands, pid=pid, spec=spec, cur_price=cur_price, allow_deep_promo=True)
            if gb_cands
            else (None, "")
        )

        bulk_entries = bulk_by_pid.get(pid, [])
        bulk_cands = [c for _, c in bulk_entries]
        has_tokens = bool(spec and [t for t in spec.get("required_tokens", []) if str(t).strip()])
        bulk_match, bulk_reason = (
            match_from_candidates(bulk_cands, pid=pid, spec=spec, cur_price=cur_price, allow_deep_promo=has_tokens)
            if bulk_cands
            else (None, "")
        )

        if gb_match is not None and (bulk_match is None or gb_match.price <= bulk_match.price):
            record_match(item, gb_match, in_goldbox=True, source_label="goldbox", via_bulk=True)
        elif bulk_match is not None:
            matched_src = next((src for src, c in bulk_entries if c == bulk_match), "bestcategories")
            record_match(item, bulk_match, in_goldbox=False, source_label=matched_src, via_bulk=True)
        elif gb_reason == "price_guard_skipped" or bulk_reason == "price_guard_skipped":
            sample_price = (gb_cands[0].price if gb_cands else bulk_cands[0].price)
            print(f"⚠️  [{slug}] pid={pid} 價格落差過大 (NT${cur_price} -> NT${sample_price})，疑似規格選項不同，略過改價")
            rec = next_health[slug]
            rec["last_probed_at"] = checked_at_str
            rec["miss_streak"] = 0
            rec["last_status"] = "price_guard_skipped"
            matched_slugs.add(slug)

    print(f"✅ Tier 1（Goldbox + 各分類熱銷榜）完成：命中 {matched_via_bulk}/{len(products)} 筆")

    # ------------------------------------------------------------------
    # Pass 2: Curated price_sources.json search rules for still-unmatched items
    # ------------------------------------------------------------------
    curated_search_items: list[tuple[dict[str, Any], dict[str, Any], str]] = []
    for item in products:
        slug = str(item.get("slug", ""))
        if slug in matched_slugs:
            continue
        spec = source_by_slug.get(slug)
        if not spec:
            continue
        stype = str(spec.get("source_type") or "")
        if stype == "search":
            query = str(spec.get("source_arg") or "").strip()
        elif stype == "goldbox":
            query = build_auto_search_query(item)
        else:
            continue
        if query:
            curated_search_items.append((item, spec, query))

    for item, spec, query in curated_search_items:
        slug = str(item.get("slug", ""))
        pid = item_pids.get(slug, "")
        cur_price = int(item.get("coupang_price", 0))

        # Check if an earlier search already discovered this pid!
        cached_entries = search_by_pid.get(pid, [])
        has_tokens = bool([t for t in spec.get("required_tokens", []) if str(t).strip()])
        if cached_entries:
            cached_match, _ = match_from_candidates(
                [c for _, c in cached_entries],
                pid=pid,
                spec=spec,
                cur_price=cur_price,
                allow_deep_promo=has_tokens,
            )
            if cached_match is not None:
                matched_src = next((src for src, c in cached_entries if c == cached_match), "search:cache")
                record_match(item, cached_match, in_goldbox=False, source_label=matched_src, via_bulk=False, query_used=query)
                continue

        if rate_limited:
            break

        cands, ok = run_search_query(query)
        if not ok:
            continue

        match, reason = match_from_candidates(cands, pid=pid, spec=spec, cur_price=cur_price, allow_deep_promo=has_tokens)
        rec = next_health[slug]
        rec["last_probed_at"] = checked_at_str
        rec["last_query"] = query
        if match is not None:
            record_match(item, match, in_goldbox=False, source_label=f"search:{query}", via_bulk=False, query_used=query)
        elif reason in ("price_guard_skipped", "token_mismatch"):
            rec["miss_streak"] = 0
            rec["last_status"] = reason
            print(f"⚠️  [{slug}] 搜尋命中 pid={pid} 但未通過安全條件（{reason}），維持 NT${cur_price}")
        else:
            rec["miss_streak"] = int(rec.get("miss_streak") or 0) + 1
            rec["last_status"] = "search_miss"

    # ------------------------------------------------------------------
    # Pass 3: Round-robin auto-search probes for remaining unmatched catalog items
    # ------------------------------------------------------------------
    remaining_candidates: list[dict[str, Any]] = [
        item
        for item in products
        if str(item.get("slug", "")) not in matched_slugs
        and item_pids.get(str(item.get("slug", "")), "")
        and next_health[str(item.get("slug", ""))].get("last_probed_at") != checked_at_str
    ]

    # Stalest-probed first -> oldest checked_at -> deterministic slug order
    remaining_candidates.sort(
        key=lambda it: (
            str(next_health[str(it["slug"])].get("last_probed_at") or ""),
            str(it.get("checked_at") or it.get("updated_at") or ""),
            str(it["slug"]),
        )
    )

    auto_probed = 0
    for item in remaining_candidates:
        slug = str(item.get("slug", ""))
        pid = item_pids[slug]
        cur_price = int(item.get("coupang_price", 0))
        spec = source_by_slug.get(slug)

        # Free opportunistic check against search results already collected in this run!
        cached_entries = search_by_pid.get(pid, [])
        if cached_entries:
            cached_match, cached_reason = match_from_candidates(
                [c for _, c in cached_entries],
                pid=pid,
                spec=spec,
                cur_price=cur_price,
                allow_deep_promo=True,
            )
            if cached_match is not None:
                matched_src = next((src for src, c in cached_entries if c == cached_match), "search:cache")
                record_match(item, cached_match, in_goldbox=False, source_label=matched_src, via_bulk=False)
                continue
            if cached_reason == "price_guard_skipped":
                rec = next_health[slug]
                rec["last_probed_at"] = checked_at_str
                rec["miss_streak"] = 0
                rec["last_status"] = cached_reason
                continue

        if search_batch_size <= 0 or auto_probed >= search_batch_size or rate_limited:
            continue

        query = build_auto_search_query(item)
        cands, ok = run_search_query(query)
        if not ok:
            if rate_limited:
                break
            continue

        auto_probed += 1
        match, reason = match_from_candidates(cands, pid=pid, spec=spec, cur_price=cur_price, allow_deep_promo=True)
        rec = next_health[slug]
        rec["last_probed_at"] = checked_at_str
        rec["last_query"] = query

        if match is not None:
            record_match(item, match, in_goldbox=False, source_label=f"search:{query}", via_bulk=False, query_used=query)
        elif reason in ("price_guard_skipped", "token_mismatch"):
            rec["miss_streak"] = 0
            rec["last_status"] = reason
            print(f"⚠️  [{slug}] 自動搜尋命中 pid={pid} 但略過改價（{reason}），維持 NT${cur_price}")
        else:
            rec["miss_streak"] = int(rec.get("miss_streak") or 0) + 1
            rec["last_status"] = "search_miss"

    # ------------------------------------------------------------------
    # Build freshness summary & suspected-delisted report
    # ------------------------------------------------------------------
    cutoff_24h = now_taipei - timedelta(hours=24)
    cutoff_72h = now_taipei - timedelta(hours=72)
    checked_24h = 0
    checked_72h = 0
    suspected_delisted: list[dict[str, Any]] = []

    for item in products:
        slug = str(item.get("slug", ""))
        ts = _parse_taipei_ts(item.get("checked_at") or item.get("updated_at"))
        if ts is not None:
            if ts >= cutoff_24h:
                checked_24h += 1
            if ts >= cutoff_72h:
                checked_72h += 1

        rec = next_health.get(slug, {})
        streak = int(rec.get("miss_streak") or 0)
        if streak >= delisted_threshold:
            suspected_delisted.append(
                {
                    "slug": slug,
                    "category": item.get("category", ""),
                    "brand": item.get("brand", ""),
                    "name": item.get("name", ""),
                    "product_id": item_pids.get(slug, ""),
                    "coupang_price": item.get("coupang_price", 0),
                    "last_checked_at": item.get("checked_at") or item.get("updated_at") or "",
                    "last_probed_at": rec.get("last_probed_at", ""),
                    "miss_streak": streak,
                    "last_query": rec.get("last_query", ""),
                    "coupang_affiliate_url": item.get("coupang_affiliate_url", ""),
                }
            )

    suspected_delisted.sort(key=lambda r: (-int(r["miss_streak"]), str(r["last_checked_at"]), str(r["slug"])))

    total_matched = matched_via_bulk + matched_via_search
    skipped_count = len(products) - total_matched
    summary = {
        "total_products": len(products),
        "with_product_id": with_pid_count,
        "matched_this_run": total_matched,
        "matched_via_bulk": matched_via_bulk,
        "matched_via_search": matched_via_search,
        "price_changed_this_run": price_changed_count,
        "items_updated_this_run": changed_count,
        "search_queries_used": search_queries_used,
        "rate_limited": rate_limited,
        "checked_within_24h": checked_24h,
        "checked_within_72h": checked_72h,
        "suspected_delisted_count": len(suspected_delisted),
    }

    health_doc = {
        "updated_at": checked_at_str,
        "delisted_threshold": delisted_threshold,
        "summary": summary,
        "suspected_delisted": suspected_delisted,
        "items": next_health,
    }

    print(
        f"\n📊 全站查價完成：本次成功核對 {total_matched}/{len(products)} 筆"
        f"（熱銷榜/Goldbox {matched_via_bulk} + 搜尋補查 {matched_via_search}）| "
        f"價格異動 {price_changed_count} 筆 | 寫入更新 {changed_count} 筆 | 未命中/待輪詢 {skipped_count} 筆\n"
        f"🕒 全站新鮮度：24h 內已核對 {checked_24h}/{len(products)} 款 | "
        f"72h 內已核對 {checked_72h}/{len(products)} 款 | "
        f"搜尋 API 使用 {search_queries_used} 次 | "
        f"疑似下架（連續 {delisted_threshold}+ 次未命中）：{len(suspected_delisted)} 款"
    )
    if suspected_delisted:
        print("⚠️  疑似下架／久未命中商品（前 10 筆）：")
        for row in suspected_delisted[:10]:
            print(
                f"   - [{row['slug']}] {row['brand']} {row['name']} "
                f"(miss={row['miss_streak']}, last_checked={row['last_checked_at']})"
            )

    _write_github_step_summary(summary, price_change_notes, suspected_delisted)

    if not args.dry_run:
        if products_file_dirty:
            save_json_atomic(PRODUCTS_PATH, products)
            print(f"💾 已更新 {PRODUCTS_PATH}")
        save_json_atomic(PRICE_HEALTH_PATH, health_doc)
        print(f"🩺 已更新 {PRICE_HEALTH_PATH}")
    else:
        print("ℹ️  [DRY-RUN] 未寫入 products.json 與 price_health.json。")

    if total_matched == 0 and bulk_sources_succeeded == 0:
        print("❌ 沒有任何 API 來源連線成功，請檢查酷澎 API 金鑰或網路連線。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
