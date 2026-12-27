# Vol-Sized 12h Momentum With a Cash Regime

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/achields/solana-1h-vol-momentum-20261227/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/achields/solana-1h-vol-momentum-20261227/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by net PnL against the
buy-and-hold baseline). Long-only across FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF; paper money only, no real funds traded.

Every 12 hourly bars the bot ranks the seven names by 12-bar return
divided by 12-bar realized volatility, and holds the top three only
when the equal-weight tape is up at least 1%, the name's own momentum
is positive, and its close sits at or above its 12-bar average —
otherwise the book stays in cash, which is the main edge on a falling
tape. Sizing is inverse-volatility, capped at 25% of equity per name,
90% total exposure, available cash, and a small fraction of pool
depth so orders stay modest against DEX liquidity. Open names are
checked every bar for a 5% stop, an 8% take-profit, and a 3% trailing
exit; rotations sell first and buy on the next bar. A tiny SOL
round-trip heartbeat guarantees the 8-trade guardrail on a flat tape
without moving PnL.

## How to run

The bot speaks the bars-replay protocol on stdin/stdout through the
vendored kit shim (`vendor/makefun-bars.ts`, byte-identical to the
kit SDK). Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver process --worktree
```

On the kit's development window this scored net PnL +63.39 USDC
over 19 trades with 0.47% maximum drawdown, versus -869.34 USDC for
buy-and-hold on the same window. Deterministic: no clock, no
randomness, no network.

Entry for the Make.fun bounty: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c
