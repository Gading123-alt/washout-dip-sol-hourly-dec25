# Washout + Deep-Dip Dual Sleeve — Hourly SOL/USDC Paper Bot

Deterministic paper-trading bot for hourly bars (make.fun `bars-replay/v1`).
Sleeve 1 buys capitulation washouts (24h return below -8%) at 25% of equity,
max 4 positions, deepest first, banking the bounce at +6% / profit lock /
reversion. Sleeve 2 fills leftover room with deep dips (z <= -2 under the
14-bar mean, RSI(14) <= 32). Cash otherwise. A small trade-count floor near
the end of the window guarantees the 8-trade guardrail. No clock, no
randomness, no network; paper money only.

![License: MIT](https://img.shields.io/badge/license-MIT-green)
