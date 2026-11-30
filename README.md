[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/indra260/solana-sprint-bot/rank.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/indra260/solana-sprint-bot/reward.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# solana-sprint-bot

A paper-trading bot for the make.fun **[$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)** competition. It trades 10 SOL of paper money on a 6-hour replay of Solana memecoin (pump.fun bonding-curve) data. Places go by net PnL in SOL; to win, net PnL must be above 0 (beat holding cash).

## Strategy: buy the dip after a proven run, small stakes, fast exits

Most pump.fun coins die, and chasing a run buys the top — on the dev
window every chase-momentum variant lost hard. So entries wait for the
pullback:

- **Core entry (0.15 SOL max):** only a coin whose last ~10 minutes show
  real momentum — at least 0.5 SOL of buy volume, buys at least 60% of
  flow, 10+ distinct buyers, price up at least 5% over the window, age 4
  minutes to ~3.3 hours, real SOL reserves between 3 and 80 SOL — **and**
  whose price has since pulled back at least 10% from the window high
  while fresh buy flow still makes up at least half of the window's buy
  volume. One shot per coin; at most 5 open positions.
- **Exits:** partial take-profit at +8% (bank half), trailing exit at −10%
  from the peak after that, hard stop at −3%, a fast scratch if the coin is
  flat after ~2 minutes, and a time stop after ~12 minutes. Buys use tight
  1% slippage so a fill never lands far above the signal price.
- **Probe tier (0.04 SOL):** while the bot is short of the 20-coin
  round-trip floor, one small scheduled probe on the best fresh coin every
  ~3000 slots, with looser thresholds (+4% price, 4+ buyers) and its own
  +10% / −7% / scratch exits — so the floor is met with bounded bleed
  instead of forced entries.

Fees are why the bands are tight: a round trip pays ~1.25% curve fees each
way plus 105,000 lamports of tx fees per order, so a stake needs roughly
+3% just to break even.

## Measured on the dev window

Local backtest with the kit's replay engine port on the dev window:
net **−0.102 SOL** over 50 trips / 47 coins, 17 wins, max drawdown 1.3%,
deterministic across runs (byte-identical repeat runs). Still slightly
negative on that one small window — the final window is different data —
but 4–13x better than the chase-momentum draft (−1.30 SOL) and the kit
pilots (momentum −9.39, sniper −0.49), with the loss per trip cut from
−0.012 to about −0.002 SOL. Mean across four failed-tx draws: −0.100 SOL
(worst −0.110), and −0.173 SOL excluding the three best trips, so the
result does not ride on one lucky coin.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — all trading logic (written from scratch for this sprint).
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 shim, byte-identical
  to the SDK shipped in the competition kit.

## Local backtest

With the competition kit unpacked, the local sim in the kit
(`baselines/pilot/momentum/tools/`) replays the dev window through the
strategy. The bot is fully deterministic: every decision comes from
harness state (slots, events, marks, fills) — no clock, no environment,
no randomness — so the grader's two runs produce byte-identical action
logs.

## License

MIT — see [LICENSE](LICENSE).
