import { DB } from '@maven-indexer/engine';
import { Indexer } from '@maven-indexer/engine';
import { GlobalOpts, resolveDbPath } from './shared.js';
import { print } from '@maven-indexer/engine';

export interface StatsOpts extends GlobalOpts {
  /** Also report the largest tables and indexes; scans the whole DB. */
  tables?: boolean;
}

export async function run(opts: StatsOpts): Promise<void> {
  DB.getInstance(resolveDbPath());

  const indexer = Indexer.getInstance();
  const stats = indexer.getStats({ includeTableSizes: Boolean(opts.tables) });

  print('stats', stats, opts);
}
