# bitfacet benchmark

Run `pnpm run bench 100000` for one size or `pnpm run bench` for all three. Each query requests up to 50 rows and counts for nine enum facets and three number facets. The catalog and query generator use fixed seeds.

## Current 100,000-row run

Measured on 2026-11-14 with Node 24.19.0 on an Apple M3 Pro. These are in-process engine timings.

| Workload | bitfacet | Array-of-objects baseline |
|---|---:|---:|
| Typical filtered query, median | 0.58 ms | 101 ms |
| Random queries, p50 | 1.33 ms | 149 ms |
| Random queries, p95 | 3.70 ms | 320 ms |

The typical query filters by thread, material, length and price, then sorts by price. The random workload mixes enum and range filters, search, sorting and pagination. The engine ran 300 random queries after warm-up. The baseline ran the first 40 of the same queries. Loading and validating the shard took 17 ms with lazy indexes and 42 ms with eager indexes.

In a separate paired check, the typical query averaged 0.624 ms at commit `3ed1156` and 0.617 ms with the fixes, using the median of ten 100-query batch averages per version. Both engines used the same shard in the same process and alternated which ran first. The batch ranges overlapped (0.610–0.749 ms and 0.595–0.717 ms respectively).

Browser interaction latency also includes worker messaging, rendering and scheduling. Measure those in the consuming application, especially on mobile hardware.

## Earlier measurements across catalog sizes

The following measurements came from the earlier Node 22.23 run on an Intel Xeon at 2.30 GHz. The engine load columns show lazy load time and total eager load time.

| rows | file: binary (brotli) | file: JSON (gzip) | load: JSON.parse | engine load, lazy / eager total | typical query: engine | typical query: naive | random queries, engine p50 / p95 | random queries, naive p50 / p95 |
|---|---|---|---|---|---|---|---|---|
| 10k | 373 KB (85 KB) | 2.3 MB (210 KB) | 5.4 ms | 3.4 / 13 ms | 0.16 ms | 8.4 ms | 0.11 / 0.28 ms | 9.1 / 23 ms |
| 100k | 3.6 MB (802 KB) | 22.8 MB (2.0 MB) | 91 ms | 3.8 / 39 ms | 0.64 ms | 89 ms | 0.78 / 2.1 ms | 162 / 318 ms |
| 1M | 36.2 MB (7.9 MB) | 228 MB (20.5 MB) | 1,483 ms | 72 / 910 ms | 7.4 ms | 1,152 ms | 9.1 / 23 ms | 2,047 / 4,897 ms |
