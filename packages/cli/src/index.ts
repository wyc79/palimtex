#!/usr/bin/env node
import { Command } from 'commander';
import { ok } from '@palimtex/core';

export function createProgram(): Command {
  const program = new Command();
  program.name('palimtex').description('PalimTeX CLI').version('0.0.0');

  program
    .command('status')
    .description('Show PalimTeX project status')
    .action(() => {
      console.log(JSON.stringify(ok({ stub: true })));
    });

  return program;
}

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isMain) {
  createProgram().parse(process.argv);
}
