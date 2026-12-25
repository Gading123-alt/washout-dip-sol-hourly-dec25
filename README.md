# Deep-Dip Reversion — Hourly SOL/USDC Paper Bot

Deterministic paper-trading bot for hourly bars (make.fun `bars-replay/v1`).
Buys only capitulation dips — close at z <= -2.0 under its 14-bar mean with
RSI(14) <= 32, excluding 24h collapses worse than -15% — at 25% of equity,
max 4 concurrent positions, deepest dip first. Exits on reversion
(z > -0.2 or RSI > 55 after a 6-bar minimum hold), +8% take-profit, -5% stop,
a +2.5%/1.2% profit lock, or 30 bars held underwater; 3-bar cooldown.
A small trade-count floor near the end of the window guarantees the
8-trade guardrail. No clock, no randomness, no network; paper money only.

![License: MIT](https://img.shields.io/badge/license-MIT-green)
