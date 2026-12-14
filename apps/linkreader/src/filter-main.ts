import { createFilter } from './filter.ts';

// Refusals are logged without the address asked for: a receipt link is private.
createFilter({ log: (line) => process.stdout.write(`linkfilter: ${line}\n`) }).listen(Number(process.env.PORT ?? 3129), '0.0.0.0', () => process.stdout.write('linkfilter: listening\n'));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
