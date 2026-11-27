# makefun-png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/its-kinan/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/its-kinan/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder in pure TypeScript (Node 22, stdlib only) that squeezes 1280×720 screenshots into the smallest PNG it can, without changing a single pixel. Built for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

## How it works

- **Colour-type reduction:** palette (type 3) for images with at most 256 colours, grey (type 0) or grey+alpha (type 4) for grey images, RGB (type 2) when the alpha channel is constant or keyable by a single tRNS value.
- **Per-row filter choice:** fixed filters, minimum-sum, fewest-distinct-pairs, and a per-row brute force that weighs each filter by its real zlib size given the 32 KiB written before it. Candidates are screened by zlib level 6.
- **Its own deflate:** LZ77 with hash chains and lazy matching, plus an optimal-parsing (shortest-path) pass in the manner of zopfli, priced by length-limited Huffman code lengths from package-merge; each block is emitted with the cheaper of dynamic or fixed Huffman coding. The stream is self-checked by inflating it back, falling back to zlib level 9 if it ever disagrees.
- **Deterministic:** no clock reads, no randomness, no network; work is budgeted by input size, never by the wall clock, so two runs write byte-identical outputs.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` for `i001`–`i008` and writes `/output/<id>/image.png`, creating the output directories itself. Practice score on the kit's practice set: ~726/1000 per instance (scale baseline: 667, house baseline fixed-paeth: 420).
