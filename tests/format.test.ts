import { describe, expect, it } from 'vitest';
import { escapeHtml, splitMessage } from '../src/bot/format/html.js';
import { buildSparkline, formatChangePct, formatPrice } from '../src/bot/format/market.js';

describe('formatting and HTML safety', () => {
  it('escapes hostile HTML payloads', () => {
    expect(escapeHtml('<script>alert("x")</script> & <b>hi</b>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;b&gt;hi&lt;/b&gt;',
    );
  });

  it('splits messages over 4096 chars and keeps <pre> tags balanced', () => {
    const line = 'BTC   65,000.00   +1.23%\n';
    const html = `<b>Report</b>\n<pre>${line.repeat(260)}</pre>\n<i>Done</i>`;
    expect(html.length).toBeGreaterThan(4096);

    const chunks = splitMessage(html, 4096);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(4096);
      const opens = (c.match(/<pre>/g) ?? []).length;
      const closes = (c.match(/<\/pre>/g) ?? []).length;
      expect(opens).toBe(closes);
    }
  });

  it('does not split inside HTML entities', () => {
    const html = 'a'.repeat(50) + '&amp;'.repeat(40);
    const chunks = splitMessage(html, 80);
    for (const c of chunks) {
      expect(c).not.toMatch(/&[a-z]*$/);
    }
  });

  it('formats prices with adaptive decimals', () => {
    expect(formatPrice(65432.1, 'crypto')).toBe('65,432.10');
    expect(formatPrice(0.145, 'crypto')).toBe('0.1450');
    expect(formatPrice(0.00001234, 'crypto')).toBe('0.00001234');
    expect(formatPrice(0.92, 'fiat')).toBe('0.9200');
    expect(formatPrice(152.346, 'fiat')).toBe('152.35');
    expect(formatPrice(600000, 'fiat')).toBe('600,000');
  });

  it('pairs color with explicit arrow and sign', () => {
    expect(formatChangePct(2.5)).toBe('🟢 ▲ +2.50%');
    expect(formatChangePct(-1.25)).toBe('🔴 ▼ -1.25%');
    expect(formatChangePct(0)).toBe('⚪ ─ 0.00%');
    expect(formatChangePct(null)).toBe('⚪ —');
  });

  it('builds sparklines', () => {
    expect(buildSparkline([])).toBe('─');
    expect(buildSparkline([5])).toBe('▄');
    expect(buildSparkline([5, 5, 5])).toBe('▄▄▄');
    const rising = buildSparkline([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rising[0]).toBe('▁');
    expect(rising.at(-1)).toBe('█');
  });
});
