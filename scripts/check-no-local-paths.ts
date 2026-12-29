#!/usr/bin/env bun
// Fails when a tracked file holds a machine-specific home folder path. The rules are in lib/local-paths.ts.
import { execFileSync } from 'node:child_process';
import { findLocalPathViolations, formatLocalPathReport } from './lib/local-paths';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const violations = findLocalPathViolations(root);
process.stdout.write(`${formatLocalPathReport(violations)}\n`);
process.exitCode = violations.length > 0 ? 1 : 0;
