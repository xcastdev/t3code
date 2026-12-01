A T3 home as the last build with hosted T3 Connect left it: a database dump with Connect-linked rows, Connect secrets written through the cloud encoders, a relay-client ledger and legacy Home Assistant settings.
All values are synthetic. Regenerate from `apps/server` with `node src/upgrade/fixtures/connect-upgrade/generate.ts`, only while the Connect code exists; delete `generate.ts` when it goes.
Tests load these files as they are, so they keep proving upgrades after the Connect code is gone.
