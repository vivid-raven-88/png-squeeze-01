# PNG Squeeze — smallest lossless PNG for every screenshot

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/vivid-raven-88/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/vivid-raven-88/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A Node 22 program (standard library only) that rewrites each 1280×720 RGBA screenshot as the smallest lossless PNG it can: it picks the representation that fits the image (grey, palette, RGB, RGBA, single-colour tRNS), filters every candidate five fixed ways, deflates with zlib level 9, and keeps the smallest file — pixel-exact, deterministic, and inside the 60-second wall.

[Enter the bounty on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127)
