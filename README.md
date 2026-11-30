[![make.fun bounty](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ZhangHaozhi001/sol-paper-steadysield/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ZhangHaozhi001/sol-paper-steadysield/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# SteadyShield — Solana Memecoin Paper-Trading Bot

Entry for make.fun's **$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot**
bounty: a deterministic TypeScript bot for the `agent-fun/replay/v2`
(pumpfun-replay) harness. It paper-trades 10 SOL on a frozen 6-hour replay of
pump.fun bonding-curve data; places go by net PnL, with a prize bar of
beating holding cash and a guardrail bar of round trips on at least 20 coins
with maximum drawdown at most 50%.

## Strategy in one paragraph

Pullback-confirmed momentum inside a hard risk cage, plus a cheap coverage
engine. The bot never chases highs: it buys coins that have already run
+20%..+300% over a 150-slot window and retraced 8–30% off the high with
broad-based buying (≥5 buys, ≥4 distinct buyers, ≥+1.5 SOL net inflow, no
single buyer above 60%), stakes a fixed 0.2 SOL, and exits mechanically
(−10% stop, +80% take-profit, trailing stop armed at +15%, 1,500-slot time
stop, flow-death exit). A drawdown cage halves stakes below 85% of peak
equity and stops main entries below 70%. A separate probe engine locks in
the ≥20-coin round-trip guardrail at near-zero cost (0.02 SOL probes,
±10% / 300-slot exits). Fully deterministic: decisions derive from batch
data only — no clock, no environment, no randomness.

## Layout

- `main.ts` — entry point the grader runs (`node /bot/main.ts`); wires the
  strategy into the vendored SDK's `runBot`.
- `strategy.ts` — the SteadyShield strategy (`createStrategy`, `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts` shim, vendored byte for byte.
- `tools/` — the offline harness port and drivers used for calibration:
  `sim.ts` (replay engine port), `backtest.ts` (full dev-window run at
  1x fees, no-failures, and 2x fees), `stress.ts` (6h/12h/18h/24h prefix
  windows × fee stress).

## Calibration notes (kit dev window, 24h hostile sample)

| Bot | Net PnL | Max DD | Round trips | Coins |
| --- | --- | --- | --- | --- |
| House momentum pilot (defaults) | −9.387 SOL | 95.0% | 80 | 48 |
| House reversion pilot (defaults) | −4.016 SOL | 48.9% | 424 | 198 |
| SteadyShield (final parameters) | **+0.005 SOL** | **4.7%** | 103 | 77 |

The final parameter set (take-profit +80%, stake 0.2 SOL, stop −10%) beat
the prep draft on every stress cell — 6h/12h/18h/24h prefix windows at both
1x and 2x fees — with guardrail coverage clearing in every window. The dev
window is a downtrend sample used only for calibration; the scored window
is a separate 6 hours of chain data collected after entries close.

## License

MIT — see `LICENSE`.
