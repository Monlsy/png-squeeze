# PNG Squeezer

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Monlsy/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Monlsy/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor for the [make.fun "Squeeze screenshots into the smallest PNG" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

`main.ts` (Node 22, no dependencies) reads each `/input/<id>/image.png` (1280×720 RGBA) and rewrites it as the smallest lossless PNG it can: colour-type reduction (palette / grey / tRNS key), a per-row filter chosen by minimum-sum / fewest-pairs heuristics (plus fixed-filter trials), and zlib level 9. Deterministic: the same input always produces the same output bytes.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty, $100 in USDC.
