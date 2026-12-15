from __future__ import annotations

import csv
import html
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ledgerclean.transform import neutralize_csv_cell
from ledgerclean.warehouse import Warehouse


def _svg_bar_chart(title: str, items: list[tuple[str, float]], color: str = "#2563eb") -> str:
    width = 560
    height = 240
    pad_l, pad_r, pad_t, pad_b = 58, 20, 38, 42
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b
    max_val = max((v for _, v in items), default=1.0) or 1.0
    n = max(1, len(items))
    gap = 14
    bar_w = max(16, (plot_w - gap * (n + 1)) / n)

    bars: list[str] = []
    for i, (label, val) in enumerate(items):
        bh = (val / max_val) * plot_h
        x = pad_l + gap + i * (bar_w + gap)
        y = pad_t + plot_h - bh
        bars.append(
            f'<rect x="{x:.1f}" y="{y:.1f}" width="{bar_w:.1f}" height="{bh:.1f}" rx="5" fill="{color}" />'
            f'<text x="{x + bar_w / 2:.1f}" y="{y - 6:.1f}" text-anchor="middle" font-size="11" fill="#0f172a" font-weight="600">${val:,.0f}</text>'
            f'<text x="{x + bar_w / 2:.1f}" y="{pad_t + plot_h + 18:.1f}" text-anchor="middle" font-size="11" fill="#475569">{html.escape(label[:14])}</text>'
        )

    return (
        f'<svg viewBox="0 0 {width} {height}" width="100%" role="img" aria-label="{html.escape(title)}">'
        f'<rect width="{width}" height="{height}" rx="12" fill="#ffffff" stroke="#e2e8f0" />'
        f'<text x="{pad_l}" y="24" font-size="14" font-weight="700" fill="#0f172a">{html.escape(title)}</text>'
        f'<line x1="{pad_l}" y1="{pad_t + plot_h}" x2="{width - pad_r}" y2="{pad_t + plot_h}" stroke="#cbd5e1" />'
        f'{"".join(bars)}'
        f"</svg>"
    )


def _svg_line_chart(title: str, items: list[tuple[str, float]], color: str = "#0d9488") -> str:
    width = 1140
    height = 240
    pad_l, pad_r, pad_t, pad_b = 64, 28, 38, 42
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b
    max_val = max((v for _, v in items), default=1.0) or 1.0
    n = len(items)
    if n == 0:
        return ""
    pts: list[tuple[float, float, str, float]] = []
    for i, (label, val) in enumerate(items):
        x = pad_l + (plot_w / max(1, n - 1)) * i if n > 1 else pad_l + plot_w / 2
        y = pad_t + plot_h - (val / max_val) * plot_h
        pts.append((x, y, label, val))

    poly = " ".join(f"{x:.1f},{y:.1f}" for x, y, _, _ in pts)
    area = f"{pad_l:.1f},{pad_t + plot_h:.1f} {poly} {pts[-1][0]:.1f},{pad_t + plot_h:.1f}"
    step = max(1, n // 10)
    dots = "".join(
        f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3.5" fill="{color}" />'
        for x, y, _, _ in pts
    )
    labels = "".join(
        f'<text x="{x:.1f}" y="{pad_t + plot_h + 18:.1f}" text-anchor="middle" font-size="10" fill="#475569">{html.escape(lbl)}</text>'
        for i, (x, _, lbl, _) in enumerate(pts)
        if i % step == 0 or i == n - 1
    )
    return (
        f'<svg viewBox="0 0 {width} {height}" width="100%" role="img" aria-label="{html.escape(title)}">'
        f'<rect width="{width}" height="{height}" rx="12" fill="#ffffff" stroke="#e2e8f0" />'
        f'<text x="{pad_l}" y="24" font-size="14" font-weight="700" fill="#0f172a">{html.escape(title)}</text>'
        f'<line x1="{pad_l}" y1="{pad_t + plot_h}" x2="{width - pad_r}" y2="{pad_t + plot_h}" stroke="#cbd5e1" />'
        f'<polygon points="{area}" fill="{color}" fill-opacity="0.12" />'
        f'<polyline points="{poly}" fill="none" stroke="{color}" stroke-width="2.5" stroke-linejoin="round" />'
        f"{dots}{labels}</svg>"
    )


def generate_reports(wh: Warehouse, out_dir: Path) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    generated_at = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC")

    kpis_row = wh.conn.execute(
        """
        SELECT
            COUNT(*) AS total_orders,
            COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_orders,
            COALESCE(SUM(CASE WHEN status = 'refunded' THEN 1 ELSE 0 END), 0) AS refunded_orders,
            COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_usd ELSE 0 END), 0.0) AS gross_revenue_usd,
            COALESCE(SUM(CASE WHEN status = 'refunded' THEN amount_usd ELSE 0 END), 0.0) AS refunded_usd,
            COUNT(DISTINCT customer_hash) AS unique_customers,
            COUNT(DISTINCT currency) AS currencies_count
        FROM fact_orders
        """
    ).fetchone()

    run_totals = wh.conn.execute(
        """
        SELECT
            COALESCE(SUM(rows_read), 0) AS rows_read,
            COALESCE(SUM(rows_loaded), 0) AS rows_loaded,
            COALESCE(SUM(rows_duplicate), 0) AS rows_duplicate,
            COALESCE(SUM(rows_quarantined), 0) AS rows_quarantined
        FROM etl_runs
        """
    ).fetchone()

    by_region = [
        dict(r)
        for r in wh.conn.execute(
            """
            SELECT region, COUNT(*) AS orders, ROUND(SUM(amount_usd), 2) AS revenue_usd
            FROM fact_orders WHERE status = 'paid'
            GROUP BY region ORDER BY revenue_usd DESC
            """
        ).fetchall()
    ]
    by_category = [
        dict(r)
        for r in wh.conn.execute(
            """
            SELECT p.category, COUNT(*) AS orders, ROUND(SUM(f.amount_usd), 2) AS revenue_usd
            FROM fact_orders f JOIN dim_products p ON p.sku = f.sku
            WHERE f.status = 'paid'
            GROUP BY p.category ORDER BY revenue_usd DESC
            """
        ).fetchall()
    ]
    by_day = [
        dict(r)
        for r in wh.conn.execute(
            """
            SELECT date_key, ROUND(SUM(amount_usd), 2) AS revenue_usd
            FROM fact_orders WHERE status = 'paid'
            GROUP BY date_key ORDER BY date_key ASC
            """
        ).fetchall()
    ]
    by_currency = [
        dict(r)
        for r in wh.conn.execute(
            """
            SELECT currency, COUNT(*) AS orders, ROUND(SUM(amount_usd), 2) AS revenue_usd
            FROM fact_orders WHERE status = 'paid'
            GROUP BY currency ORDER BY revenue_usd DESC
            """
        ).fetchall()
    ]
    top_products = [
        dict(r)
        for r in wh.conn.execute(
            """
            SELECT p.sku, p.product_name, p.category, SUM(f.quantity) AS units, ROUND(SUM(f.amount_usd), 2) AS revenue_usd
            FROM fact_orders f JOIN dim_products p ON p.sku = f.sku
            WHERE f.status = 'paid'
            GROUP BY p.sku, p.product_name, p.category
            ORDER BY revenue_usd DESC LIMIT 10
            """
        ).fetchall()
    ]
    quarantine_by_reason = [
        dict(r)
        for r in wh.conn.execute(
            "SELECT reason_code, COUNT(*) AS count FROM quarantine_rows GROUP BY reason_code ORDER BY count DESC"
        ).fetchall()
    ]

    gross = round(float(kpis_row["gross_revenue_usd"]), 2)
    refunded = round(float(kpis_row["refunded_usd"]), 2)
    net = round(gross - refunded, 2)
    paid = int(kpis_row["paid_orders"])
    aov = round(gross / paid, 2) if paid else 0.0
    rows_read = int(run_totals["rows_read"])
    rows_q = int(run_totals["rows_quarantined"])
    dq_score = round(((rows_read - rows_q) / rows_read) * 100.0, 2) if rows_read else 100.0

    summary: dict[str, Any] = {
        "generated_at": generated_at,
        "kpis": {
            "total_orders": int(kpis_row["total_orders"]),
            "paid_orders": paid,
            "refunded_orders": int(kpis_row["refunded_orders"]),
            "gross_revenue_usd": gross,
            "refunded_usd": refunded,
            "net_revenue_usd": net,
            "aov_usd": aov,
            "unique_customers": int(kpis_row["unique_customers"]),
            "currencies_count": int(kpis_row["currencies_count"]),
            "data_quality_score_pct": dq_score,
        },
        "pipeline_totals": dict(run_totals),
        "by_region": by_region,
        "by_category": by_category,
        "by_currency": by_currency,
        "top_products": top_products,
        "quarantine_by_reason": quarantine_by_reason,
    }

    # 1. summary.json
    (out_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")

    # 2. clean_orders.csv (CWE-1236 protected, PII masked)
    orders_rows = wh.conn.execute(
        """
        SELECT f.order_id, f.date_key, COALESCE(c.email_masked, '') AS email_masked,
               COALESCE(f.customer_hash, '') AS customer_hash, f.sku, p.product_name, p.category,
               f.region, f.channel, f.quantity, f.original_amount, f.currency,
               f.fx_rate_to_usd, f.amount_usd, f.status, f.note, f.source_file
        FROM fact_orders f
        JOIN dim_products p ON p.sku = f.sku
        LEFT JOIN dim_customers c ON c.customer_hash = f.customer_hash
        ORDER BY f.date_key ASC, f.order_id ASC
        """
    ).fetchall()
    with (out_dir / "clean_orders.csv").open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, lineterminator="\n")
        if orders_rows:
            cols = list(orders_rows[0].keys())
            w.writerow(cols)
            for r in orders_rows:
                w.writerow([neutralize_csv_cell(r[c]) for c in cols])
        else:
            w.writerow(["order_id", "date_key", "amount_usd"])

    # 3. quarantine_rows.csv (CWE-1236 protected, PII-sanitized)
    q_rows = wh.conn.execute(
        "SELECT id, run_id, source_file, row_number, reason_code, reason_detail, raw_json, expires_at_ms FROM quarantine_rows ORDER BY id ASC"
    ).fetchall()
    with (out_dir / "quarantine_rows.csv").open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, lineterminator="\n")
        w.writerow(["id", "run_id", "source_file", "row_number", "reason_code", "reason_detail", "sanitized_json", "expires_at_utc"])
        for r in q_rows:
            exp_ms = r["expires_at_ms"]
            exp_iso = datetime.fromtimestamp(exp_ms / 1000, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if exp_ms else ""
            w.writerow(
                [
                    neutralize_csv_cell(r["id"]),
                    neutralize_csv_cell(r["run_id"]),
                    neutralize_csv_cell(r["source_file"]),
                    neutralize_csv_cell(r["row_number"]),
                    neutralize_csv_cell(r["reason_code"]),
                    neutralize_csv_cell(r["reason_detail"]),
                    neutralize_csv_cell(r["raw_json"]),
                    exp_iso,
                ]
            )

    # 4. report.md
    md_lines = [
        "# LedgerClean ETL — Executive Report",
        "",
        f"_Generated at {generated_at}_",
        "",
        "## KPIs (USD Normalized)",
        "",
        f"- **Gross Revenue (Paid):** ${gross:,.2f}",
        f"- **Refunded:** ${refunded:,.2f}",
        f"- **Net Revenue:** ${net:,.2f}",
        f"- **Paid Orders:** {paid} (AOV: ${aov:,.2f})",
        f"- **Unique Customers (Pseudonymized):** {kpis_row['unique_customers']}",
        f"- **Currencies Normalized:** {kpis_row['currencies_count']}",
        f"- **Data Quality Score:** {dq_score:.2f}% ({rows_q} quarantined / {rows_read} read, {run_totals['rows_duplicate']} duplicates skipped)",
        "",
        "## Revenue by Region",
        "",
        "| Region | Paid Orders | Revenue (USD) |",
        "| --- | ---: | ---: |",
    ]
    for r in by_region:
        md_lines.append(f"| {r['region']} | {r['orders']} | ${r['revenue_usd']:,.2f} |")
    md_lines += ["", "## Top Products", "", "| SKU | Product | Category | Units | Revenue (USD) |", "| --- | --- | --- | ---: | ---: |"]
    for p in top_products:
        md_lines.append(f"| {p['sku']} | {p['product_name']} | {p['category']} | {p['units']} | ${p['revenue_usd']:,.2f} |")
    md_lines += ["", "## Quarantine Summary", "", "| Reason Code | Rows |", "| --- | ---: |"]
    for q in quarantine_by_reason:
        md_lines.append(f"| `{q['reason_code']}` | {q['count']} |")
    (out_dir / "report.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")

    # 5. report.html (standalone, inline SVG)
    region_svg = _svg_bar_chart("Revenue by Region (USD)", [(r["region"], float(r["revenue_usd"])) for r in by_region], "#2563eb")
    cat_svg = _svg_bar_chart("Revenue by Category (USD)", [(r["category"], float(r["revenue_usd"])) for r in by_category], "#7c3aed")
    trend_svg = _svg_line_chart("Daily Paid Revenue Trend (USD)", [(r["date_key"][5:], float(r["revenue_usd"])) for r in by_day], "#0d9488")

    prod_trs = "".join(
        f"<tr><td><code>{html.escape(p['sku'])}</code></td><td>{html.escape(p['product_name'])}</td>"
        f"<td>{html.escape(p['category'])}</td><td class='num'>{p['units']}</td><td class='num'>${p['revenue_usd']:,.2f}</td></tr>"
        for p in top_products
    )
    q_trs = "".join(
        f"<tr><td><code>{html.escape(q['reason_code'])}</code></td><td class='num'>{q['count']}</td></tr>"
        for q in quarantine_by_reason
    ) or "<tr><td colspan='2'>No quarantined rows</td></tr>"

    html_doc = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LedgerClean ETL Report</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#f8fafc; color:#0f172a; margin:0; padding:28px; }}
  .wrap {{ max-width:1140px; margin:0 auto; }}
  h1 {{ margin:0 0 4px; font-size:26px; }}
  .sub {{ color:#64748b; margin:0 0 22px; font-size:13px; }}
  .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:14px; margin-bottom:20px; }}
  .card {{ background:#fff; border:1px solid #e2e8f0; border-radius:12px; padding:16px; }}
  .card .lbl {{ font-size:12px; color:#64748b; text-transform:uppercase; letter-spacing:.04em; }}
  .card .val {{ font-size:24px; font-weight:700; margin-top:6px; }}
  .grid2 {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(360px,1fr)); gap:16px; margin-bottom:18px; }}
  .full {{ margin-bottom:18px; }}
  table {{ width:100%; border-collapse:collapse; font-size:13px; }}
  th, td {{ padding:9px 10px; border-bottom:1px solid #e2e8f0; text-align:left; }}
  th {{ color:#475569; font-weight:600; background:#f8fafc; }}
  .num {{ text-align:right; font-variant-numeric:tabular-nums; }}
  code {{ background:#f1f5f9; padding:2px 6px; border-radius:5px; font-size:12px; }}
  .badge {{ display:inline-block; background:#dcfce7; color:#166534; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; }}
</style>
</head>
<body>
<div class="wrap">
  <h1>LedgerClean ETL — Multi-Currency Warehouse Report</h1>
  <p class="sub">Generated {html.escape(generated_at)} &middot; <span class="badge">DQ Score {dq_score:.1f}%</span> &middot; PII emails masked &amp; pseudonymized (salted SHA-256)</p>
  <div class="kpis">
    <div class="card"><div class="lbl">Gross Revenue</div><div class="val">${gross:,.2f}</div></div>
    <div class="card"><div class="lbl">Net Revenue</div><div class="val">${net:,.2f}</div></div>
    <div class="card"><div class="lbl">Paid Orders</div><div class="val">{paid}</div></div>
    <div class="card"><div class="lbl">Average Order</div><div class="val">${aov:,.2f}</div></div>
    <div class="card"><div class="lbl">Customers</div><div class="val">{kpis_row['unique_customers']}</div></div>
    <div class="card"><div class="lbl">Quarantined</div><div class="val">{rows_q}</div></div>
  </div>
  <div class="grid2">{region_svg}{cat_svg}</div>
  <div class="full">{trend_svg}</div>
  <div class="grid2">
    <div class="card"><h3>Top Products</h3><table><thead><tr><th>SKU</th><th>Product</th><th>Category</th><th class="num">Units</th><th class="num">Revenue</th></tr></thead><tbody>{prod_trs}</tbody></table></div>
    <div class="card"><h3>Quarantine Reasons</h3><table><thead><tr><th>Reason Code</th><th class="num">Rows</th></tr></thead><tbody>{q_trs}</tbody></table></div>
  </div>
</div>
</body>
</html>
"""
    (out_dir / "report.html").write_text(html_doc, encoding="utf-8")
    return summary
