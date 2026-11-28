# png-squeeze-asta

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![license: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

A lossless PNG recompressor written from scratch for the
[make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty
"Squeeze screenshots into the smallest PNG, 27 November 2026".
It reads eight 1280×720 RGBA screenshots and writes the smallest lossless
PNG it can for each, inside one 60-second wall budget.

## Practice score

**687,910** on the kit's practice set (kit scorer, 8/8 answered, all
pixel-exact), vs the house baseline (fixed-paeth) at 420,399 and the kit's
scale compressor at ~667,000. Per instance: i001 682, i002 712, i003 675,
i004 665, i005 722, i006 676, i007 673, i008 699. Whole set runs in ~28 s
on one CPU. The graded set is different screenshots, so the graded score
will differ — this number is the practice set only, honestly measured.

## How it works

`main.ts` (Node 22, built-ins only, no dependencies, no network) does
everything itself:

- **Own PNG decoder** — parses IHDR/IDAT, inflates the stored-block zlib
  stream, un-filters all five filter types, expands colour types
  0/2/3/4/6 to RGBA.
- **Colour-type reduction** — palette (≤256 colours, entries ordered by
  horizontal index-adjacency cost, tRNS trimmed to the last non-opaque
  entry), grey when R=G=B and all alpha is opaque (preferred over a
  palette — same one byte a pixel, minus the PLTE chunk), grey+alpha,
  RGB when alpha is all opaque, RGBA otherwise.
- **Filter choice** — two strategies are tried per image: no filter at
  all, and a per-row fewest-distinct-byte-pairs choice. The winner is
  whichever our own DEFLATE compresses smaller. Unfiltered data wins
  on flat, grey and transparent-background screenshots because raw bytes
  keep long cross-row matches intact; the pairs heuristic wins on rich
  colour. A cheap proxy (zlib level 1) misranks these two, so the choice
  is made by the real compressor.
- **Own DEFLATE** — lazy-matching LZ77 (3-byte hash chains, fixed depth
  512, nice length 258) feeding a dynamic-Huffman encoder (length-limited
  codes with a Kraft repair, canonical codes, code-length alphabet RLE)
  over fixed 128 KiB blocks, wrapped in a zlib stream with adler32, and
  an own PNG writer (CRC32, only IHDR/PLTE/tRNS/IDAT/IEND chunks).

## Determinism

Every work budget is a fixed count — fixed chain depth, fixed block
size, fixed filter candidates. The program never reads the clock, the
environment, or any file outside `/bot`, `/input`, `/output`. Two runs
on the practice set write byte-identical outputs (verified with
`diff -r`).

## Verification

- Practice set scored with the kit's own scorer (`program/scorer/score.ts`):
  score 687,910, `passed: 1`, 8/8 answered.
- Pixel-exactness: every output decoded and compared against its input
  pixel by pixel, all four channels — 0 differing bytes on all 8.
- Format: every output passes the kit's own checker
  (`scorer/checker/png.mjs`) — correct chunks, CRCs, single zlib stream,
  bit depth 8, non-interlaced.
- Determinism: two full runs, outputs byte-identical.
- Repo size: ~59 KB, well under the 1 MiB limit.

## Run it

```sh
node main.ts   # reads $MAKEFUN_INPUT_DIR (default /input), writes $MAKEFUN_OUTPUT_DIR (default /output)
```
