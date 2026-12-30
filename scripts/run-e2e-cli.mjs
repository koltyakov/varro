// Keep discovery and the CLI under the same supervisor, including while preparing a shard.
import { prepareShard } from './e2e-sharding.mjs';

process.argv.splice(
  2,
  process.argv.length - 2,
  'test',
  ...(await prepareShard(process.argv.slice(2)))
);
await import(import.meta.resolve('@playwright/test/cli'));
