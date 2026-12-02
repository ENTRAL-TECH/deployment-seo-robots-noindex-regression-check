# deployment-seo-robots-noindex-regression-check

Deterministic SEO regression checker for web deployments. After each deploy, it checks a list of critical page URLs for accidental **noindex** (meta robots or X-Robots-Tag), **robots.txt Disallow**, and reports HTTP status per page. Returns one JSON row per URL with a clear pass/fail status and an evidence line. No browser, no JavaScript rendering — plain HTTP fetches, so results are reproducible and cheap.

**Apify Store:** [deployment-seo-robots-noindex-regression-check](https://apify.com/entral/deployment-seo-robots-noindex-regression-check) (actor id `ih4GenaEXJH3BKdYc`)

## What this does

After every deploy, it verifies that your critical pages are still indexable. For each URL you supply it checks:

- HTTP status (200 expected; 404/410 flagged as `missing`)
- `robots.txt` — whether the page path is Disallowed
- `<meta name="robots" content="noindex">` in the HTML
- `X-Robots-Tag: noindex` response header

It returns one JSON row per URL with a pass/fail verdict and a human-readable `evidence` string, plus a top-level summary with pass/fail counts. No browser, no JavaScript rendering — plain HTTP fetches, so results are reproducible and cheap.

## Who it is for

Small web agencies and solo developers who deploy client sites and want a fast, deterministic post-deploy check that no page accidentally lost its indexability. No setup, no browser, no third-party dependencies — just Node.js 18+ and a list of URLs.

## Input

```json
{
  "criticalPages": ["https://example.com/page1", "https://example.com/page2"],
  "timeoutMs": 20000
}
```

- `criticalPages` (required): array of page URLs to check.
- `timeoutMs` (optional): per-page HTTP timeout in milliseconds, default `20000`.

## Output

One JSON row per URL, plus a top-level summary:

```json
{
  "url": "https://example.com/page1",
  "status": "ok",
  "http_status": 200,
  "robots_disallowed": false,
  "noindex": false,
  "noindex_source": null,
  "robots_txt_http_status": 200,
  "evidence": "HTTP 200 from https://example.com/page1; robots.txt HTTP 200: allowed; no noindex found"
}
```

`status` values: `ok` (indexable), `blocked` (noindex or robots Disallow), `missing` (404/410), `error` (timeout or network failure).

A `summary` object with `pass`, `fail`, `total_pages` counts is included at the top level.

## Real run evidence

These outputs come from actual Apify runs of build `n6pML6iamDRZxAcdM` of actor `ih4GenaEXJH3BKdYc`:

| Run | Input | Result |
|-----|-------|--------|
| `0b1dAWsy0yu8t74ll` | 4 redhat.com pages (all live) | 4/4 pass, 0 fail — see `examples/output-customer.json` |
| `Oz81Yk13iFoJT0eHq` | 4 edge-case URLs (noindex via X-Robots-Tag, noindex via meta robots, 404, robots Disallow) | 0/4 pass, 4/4 fail — see `examples/output-edge.json` |

The edge run demonstrates that the actor correctly flags each failure mode with the right `noindex_source` or `robots_disallowed` value.

## Run locally

The example script runs the actor against a public URL and prints the same deterministic JSON the Apify actor returns:

```bash
./example/run-check.sh https://example.com
```

Or run the actor directly with a JSON input file:

```bash
node src/actor.js examples/input-customer.json
```

Or run the test suite (spins up a local HTTP server, no external network needed):

```bash
npm test
```

## How it works

For each URL in `criticalPages`:
1. Fetch the page (HTTP GET, follows redirects, respects `timeoutMs`).
2. Fetch the site's `robots.txt` and check whether the URL path is Disallowed.
3. Parse the HTML for `<meta name="robots" content="noindex">` and the `X-Robots-Tag` response header.
4. Emit one row with the result and a human-readable `evidence` string.

No third-party dependencies. Node.js 18+.

## License

UNLICENSED — see `package.json`.
